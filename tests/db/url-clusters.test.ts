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
const EN = "/areas/ac-maintenance-services-al-barari", AR = "/ar/المناطق/صيانة-المكيفات-في-البراري";

type Clusters = { members: { path: string; target_id: string | null; impressions: number; issues: { code: string }[]; inbound: number; linked_from: string[] }[];
  targets: { path: string; live: boolean; alternate_id: string | null; google_duplicate: boolean }[] };

beforeAll(async () => {
  db = await freshDb();
  await createUser(db, "admin@toptier.test");
  editor = await createUser(db, "editor@toptier.test");
  viewer = await createUser(db, "viewer@toptier.test");
  await db.query("update public.profiles set role = 'editor' where id = $1", [editor]);
  await db.query("update public.profiles set role = 'viewer' where id = $1", [viewer]);
  await svc(() => q("select public.ingest_sitemap($1::jsonb)", [json([
    { url: SITE + EN, path: EN, locale: "en", page_type: "service_area", alternate_url: SITE + encodeURI(AR) },
    { url: SITE + encodeURI(AR), path: AR, locale: "ar", page_type: "service_area", alternate_url: SITE + EN },
    { url: `${SITE}/blog/ac-tips`, path: "/blog/ac-tips", locale: "en", page_type: "blog" },
  ])]));
  const row = (path: string, impressions: number) => ({ date: "2027-05-01", url: SITE + encodeURI(path), path, locale: path.startsWith("/ar") ? "ar" : "en", page_type: "other", clicks: 0, impressions, position: 9 });
  await svc(() => q("select public.ingest_gsc('page', $1::jsonb)", [json([row("/services/ac-cleaning/al-barari", 40), row("/services/ac-cleaning-dubai/al-barari", 5), row("/services/gone", 3)])]));
  for (const r of await q<{ id: string; path: string }>("select id, path from public.seo_pages")) ids[r.path] = r.id;
  // the audit's old-URL check: two reach the page (one through a chain), one is an error
  await svc(() => q("select public.record_old_url_checks($1::jsonb, 28)", [json([
    { page_id: ids["/services/ac-cleaning/al-barari"], final_url: SITE + EN, issues: [{ code: "old_url_impressions", severity: "info", details: {} }] },
    { page_id: ids["/services/ac-cleaning-dubai/al-barari"], final_url: SITE + EN, issues: [{ code: "old_url_redirect_chain", severity: "warning", details: { hops: 2 } }] },
    { page_id: ids["/services/gone"], final_url: null, issues: [{ code: "old_url_error", severity: "warning", details: { status: 404 } }] },
  ])]));
  // the blog post still links to an old URL
  await svc(() => q("select public.record_page_audit($1, '{\"http_status\":200}'::jsonb, '[]', $2::jsonb, null)",
    [ids["/blog/ac-tips"], json([{ target_url: `${SITE}/services/ac-cleaning/al-barari`, anchor_text: "AC cleaning in Al Barari" }])]));
  await svc(() => q("select public.record_url_inspection($1, $2::jsonb)", [ids[EN], json({ verdict: "NEUTRAL", coverageState: "Duplicate, Google chose different canonical than user", googleCanonical: `${SITE}/services/ac-maintenance-dubai` })]));
});

describe("url_cluster_pages", () => {
  it("returns old URLs with where they end up, their findings and the pages linking to them, readable by every role", async () => {
    const [{ r }] = await asUser(viewer, () => q<{ r: Clusters }>("select public.url_cluster_pages(28) as r"));
    expect(r.members.map((m) => [m.path, m.target_id === ids[EN], Number(m.impressions), m.issues.map((i) => i.code), Number(m.inbound), m.linked_from])).toEqual([
      ["/services/ac-cleaning/al-barari", true, 40, ["old_url_impressions"], 1, ["/blog/ac-tips"]],
      ["/services/ac-cleaning-dubai/al-barari", true, 5, ["old_url_redirect_chain"], 0, []],
      ["/services/gone", false, 3, ["old_url_error"], 0, []],
    ]);
    // the English page and its Arabic version, with Google's view
    expect(r.targets.map((t) => [t.path, t.live, t.alternate_id !== null, t.google_duplicate]).sort()).toEqual([
      [EN, true, true, true], [AR, true, true, false]].sort());
  });

  it("is not available to anonymous visitors", async () => {
    await expect(as(db, "anon", null, () => q("select public.url_cluster_pages(28)"))).rejects.toThrow(/permission denied/);
  });
});

describe("consolidation change requests", () => {
  it("are a change kind editors can draft, through the normal approval workflow", async () => {
    const changes = [{ type: "redirect", page_id: ids["/services/ac-cleaning-dubai/al-barari"], locale: "en", from_path: "/services/ac-cleaning-dubai/al-barari",
      from_url: `${SITE}/services/ac-cleaning-dubai/al-barari`, to_path: EN, to_url: SITE + EN, impressions: 5 }];
    const [cr] = await asUser(editor, () => q<{ id: string; status: string }>(
      "insert into public.change_requests (kind, title, page_id, changes, created_by) values ('consolidate', 'Consolidate old URLs', $1, $2::jsonb, $3) returning id, status",
      [ids[EN], json(changes), editor]));
    expect(cr.status).toBe("draft");
    // the publishing steps stay with the server
    await expect(asUser(editor, () => q("update public.change_requests set status = 'approved' where id = $1", [cr.id]))).rejects.toThrow();
    // viewers cannot draft
    await expect(asUser(viewer, () => q("insert into public.change_requests (kind, title, page_id, changes, created_by) values ('consolidate', 'x x x', null, $1::jsonb, $2)",
      [json(changes), viewer]))).rejects.toThrow();
  });

  it("other kinds are still refused", async () => {
    await expect(asUser(editor, () => q("insert into public.change_requests (kind, title, changes, created_by) values ('delete_page', 'x x x', '[{}]', $1)", [editor]))).rejects.toThrow(/kind_check/);
  });
});
