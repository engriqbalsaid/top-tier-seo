import { beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { as, createUser, freshDb } from "./harness";

let db: PGlite;
let editor: string, viewer: string;
const SITE = "https://www.toptiertechservices.com";
const ids: Record<string, string> = {};
const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const svc = <T>(fn: () => Promise<T>) => as(db, "service_role", null, fn);
const asUser = <T>(id: string, fn: () => Promise<T>) => as(db, "authenticated", id, fn);
const json = (v: unknown) => JSON.stringify(v);
const HUB = "/services/ac-cleaning-dubai", AREA = "/areas/ac-cleaning-services-jumeirah", BLOG = "/blog/ac-tips";
type Score = { page_id: string; score: number; failed: string[] };
const scores = async () => new Map((await asUser(viewer, () => q<Score>("select page_id, score, failed from public.content_scores('2027-05-01', '2027-05-31')")))
  .map((s) => [s.page_id, s]));

beforeAll(async () => {
  db = await freshDb();
  await createUser(db, "admin@toptier.test");
  editor = await createUser(db, "editor@toptier.test");
  viewer = await createUser(db, "viewer@toptier.test");
  await db.query("update public.profiles set role = 'editor' where id = $1", [editor]);
  await db.query("update public.profiles set role = 'viewer' where id = $1", [viewer]);
  await svc(() => q("select public.ingest_sitemap($1::jsonb)", [json([
    { url: SITE + HUB, path: HUB, locale: "en", page_type: "service" },
    { url: SITE + AREA, path: AREA, locale: "en", page_type: "service_area" },
    { url: SITE + BLOG, path: BLOG, locale: "en", page_type: "blog" },
  ])]));
  for (const r of await q<{ id: string; path: string }>("select id, path from public.seo_pages")) ids[r.path] = r.id;
  for (const path of [HUB, AREA, BLOG]) {
    await svc(() => q("select public.record_page_audit($1, $2::jsonb, '[]', '[]', null)",
      [ids[path], json({ http_status: 200, title: "AC Cleaning in Jumeirah | Top Tier Services", h1: ["AC Cleaning in Jumeirah"], word_count: 900,
        meta_description: `AC cleaning in Jumeirah. ${"x".repeat(110)}`, schema_types: ["FAQPage"] })]));
  }
  await svc(() => q("select public.ingest_gsc('query_page', $1::jsonb)", [json([
    { url: SITE + HUB, path: HUB, locale: "en", page_type: "service", date: "2027-05-10", query: "ac cleaning jumeirah", query_locale: "en", clicks: 2, impressions: 300, position: 8 },
    { url: SITE + AREA, path: AREA, locale: "en", page_type: "service_area", date: "2027-05-10", query: "ac cleaning jumeirah", query_locale: "en", clicks: 1, impressions: 200, position: 9 },
    { url: SITE + BLOG, path: BLOG, locale: "en", page_type: "blog", date: "2027-05-10", query: "ac tips", query_locale: "en", clicks: 1, impressions: 100, position: 9 },
  ])]));
});

describe("content score penalties", () => {
  it("does not penalise pages without duplicate or competing findings", async () => {
    const s = await scores();
    expect(s.get(ids[BLOG])!.failed).not.toEqual(expect.arrayContaining(["duplicate_content"]));
    expect(s.get(ids[BLOG])!.failed).not.toContain("cannibalized");
    expect(s.get(ids[BLOG])!.failed).not.toContain("thin_content");
  });

  it("penalises cannibalised pages unless the search was dismissed as intended", async () => {
    const before = await scores();
    expect(before.get(ids[HUB])!.failed).toContain("cannibalized");
    expect(before.get(ids[AREA])!.failed).toContain("cannibalized");
    const [{ id }] = await q<{ id: string }>("select id from public.gsc_queries where query = 'ac cleaning jumeirah'");
    await asUser(editor, () => q("insert into public.cannibalization_dismissals (query_id, note) values ($1, 'test')", [id]));
    const after = await scores();
    expect(after.get(ids[HUB])!.failed).not.toContain("cannibalized");
    expect(after.get(ids[HUB])!.score - before.get(ids[HUB])!.score).toBe(10);
    await q("delete from public.cannibalization_dismissals");
  });

  it("penalises near-duplicate pages, counts few unique words as thin, and lifts both when the finding is resolved", async () => {
    const before = await scores();
    const finding = (unique: number) => svc(() => q("select public.record_findings($1, $2, $3::jsonb)", [["near_duplicate"], [ids[HUB], ids[AREA], ids[BLOG]],
      json(unique ? [{ page_id: ids[AREA], code: "near_duplicate", severity: "warning", details: { similar_to: HUB, similarity: "91%", unique_words: unique } }] : [])]));
    expect(before.get(ids[AREA])!.score).toBeGreaterThan(35);
    await finding(120);
    const dup = await scores();
    expect(dup.get(ids[AREA])!.failed).toEqual(expect.arrayContaining(["duplicate_content", "thin_content", "cannibalized"]));
    expect(dup.get(ids[AREA])!.score).toBe(Math.max(0, before.get(ids[AREA])!.score - 35));   // duplicate 20 + thin 15 (never below 0)
    expect(dup.get(ids[HUB])!.failed).not.toContain("duplicate_content");
    await finding(0);
    expect((await scores()).get(ids[AREA])!.score).toBe(before.get(ids[AREA])!.score);
  });

  it("penalises a page Google files as a duplicate of another URL", async () => {
    await svc(() => q("select public.record_url_inspection($1, $2::jsonb)", [ids[BLOG], json({ verdict: "NEUTRAL", coverageState: "Duplicate, Google chose different canonical than user", googleCanonical: SITE + HUB })]));
    expect((await scores()).get(ids[BLOG])!.failed).toContain("duplicate_content");
  });

  it("does not penalise a page Google still shows under its own old URL that redirects to it, and switches back when it no longer does", async () => {
    const OLD = `${SITE}/services/ac-cleaning-dubai/jumeirah`;
    const inspect = (redirectsHere: boolean) => svc(() => q("select public.record_url_inspection($1, $2::jsonb)", [ids[AREA], json({
      verdict: "NEUTRAL", coverageState: "Duplicate, Google chose different canonical than user", googleCanonical: OLD,
      ...(redirectsHere ? { googleCanonicalRedirectsHere: true } : {}) })]));
    const findings = async () => q<{ issue_code: string; severity: string; google_canonical: string }>(
      "select issue_code, severity, details->>'google_canonical' as google_canonical from public.audit_issues where page_id = $1 and resolved_at is null and issue_code like 'google_%' order by issue_code", [ids[AREA]]);
    await q("delete from public.audit_issues where page_id = $1 and issue_code = 'near_duplicate'", [ids[AREA]]);

    await inspect(true);
    expect(await findings()).toEqual([{ issue_code: "google_prefers_old_url", severity: "info", google_canonical: OLD }]);
    expect((await scores()).get(ids[AREA])!.failed).not.toContain("duplicate_content");

    await inspect(false);   // the old URL stopped redirecting here: a real duplicate again
    expect(await findings()).toEqual([{ issue_code: "google_canonical_other", severity: "warning", google_canonical: OLD }]);
    expect((await scores()).get(ids[AREA])!.failed).toContain("duplicate_content");

    await svc(() => q("select public.record_url_inspection($1, $2::jsonb)", [ids[AREA], json({ verdict: "PASS", coverageState: "Submitted and indexed", googleCanonical: SITE + AREA })]));
    expect(await findings()).toEqual([]);
  });
});
