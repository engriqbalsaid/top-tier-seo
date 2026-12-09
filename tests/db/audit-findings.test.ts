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
const open = async (code?: string) => (await q<{ path: string; issue_code: string; severity: string; details: Record<string, unknown> }>(
  `select p.path, a.issue_code, a.severity, a.details from public.audit_issues a join public.seo_pages p on p.id = a.page_id
    where a.resolved_at is null ${code ? "and a.issue_code = $1" : ""} order by p.path, a.issue_code`, code ? [code] : []));
const inspect = (path: string, result: Record<string, unknown>) =>
  svc(() => q("select public.record_url_inspection($1, $2::jsonb)", [ids[path], json(result)]));
const overview = async () => (await asUser(viewer, () => q<{ o: Record<string, unknown> }>("select public.technical_overview() as o")))[0].o;

beforeAll(async () => {
  db = await freshDb();
  await createUser(db, "admin@toptier.test");
  editor = await createUser(db, "editor@toptier.test");
  viewer = await createUser(db, "viewer@toptier.test");
  await db.query("update public.profiles set role = 'editor' where id = $1", [editor]);
  const pages = [
    { path: "/", type: "home" }, { path: "/services/ac-cleaning-dubai", type: "service" },
    { path: "/areas/ac-cleaning-services-jumeirah", type: "service_area" }, { path: "/areas/ac-cleaning-services-marina", type: "service_area" },
  ];
  await svc(() => q("select public.ingest_sitemap($1::jsonb)", [json(pages.map((p) => ({ url: SITE + p.path, path: p.path, locale: "en", page_type: p.type })))]));
  // Search Console rows for two old URLs (not in the sitemap) and one current page
  const day = (d: number) => `2027-04-${String(d).padStart(2, "0")}`;
  const row = (path: string, date: string, impressions: number, clicks = 0) =>
    ({ date, url: SITE + path, path, locale: "en", page_type: "other", clicks, impressions, position: 8 });
  await svc(() => q("select public.ingest_gsc('page', $1::jsonb)", [json([
    row("/services/ac-cleaning-jumeirah-dubai", day(10), 40, 1), row("/services/ac-cleaning-dubai/marina", day(12), 25),
    row("/services/old-gone", day(1), 9),                    // impressions, but only long before the last 28 days
    row("/services/ac-cleaning-dubai", day(30), 300, 12),
  ])]));
  for (const r of await q<{ id: string; path: string }>("select id, path from public.seo_pages")) ids[r.path] = r.id;
});

describe("Google-chosen canonical", () => {
  it("opens a finding when Google picks another canonical or files the page as a duplicate, and resolves it when it agrees", async () => {
    await inspect("/areas/ac-cleaning-services-jumeirah", { verdict: "NEUTRAL", coverageState: "Duplicate, Google chose different canonical than user",
      googleCanonical: `${SITE}/services/ac-cleaning-dubai`, userCanonical: `${SITE}/areas/ac-cleaning-services-jumeirah` });
    await inspect("/areas/ac-cleaning-services-marina", { verdict: "NEUTRAL", coverageState: "Duplicate without user-selected canonical" });
    // same URL apart from a trailing slash and the case of percent-encoding: not a mismatch
    await inspect("/services/ac-cleaning-dubai", { verdict: "PASS", coverageState: "Submitted and indexed", googleCanonical: `${SITE}/services/ac-cleaning-dubai/` });
    expect((await open("google_canonical_other")).map((i) => [i.path, i.details.google_canonical ?? null, i.details.coverage])).toEqual([
      ["/areas/ac-cleaning-services-jumeirah", `${SITE}/services/ac-cleaning-dubai`, "Duplicate, Google chose different canonical than user"],
      ["/areas/ac-cleaning-services-marina", null, "Duplicate without user-selected canonical"],
    ]);
    expect(await overview()).toMatchObject({ google_duplicates: 2, warning: 2, inspected: 3 });

    await inspect("/areas/ac-cleaning-services-marina", { verdict: "PASS", coverageState: "Submitted and indexed", googleCanonical: `${SITE}/areas/ac-cleaning-services-marina` });
    expect((await open("google_canonical_other")).map((i) => i.path)).toEqual(["/areas/ac-cleaning-services-jumeirah"]);
  });

  it("is not resolved by the weekly crawl, which does not check it", async () => {
    await svc(() => q("select public.record_page_audit($1, $2::jsonb, '[]', null, null)", [ids["/areas/ac-cleaning-services-jumeirah"], json({ http_status: 200 })]));
    expect((await open("google_canonical_other")).map((i) => i.path)).toEqual(["/areas/ac-cleaning-services-jumeirah"]);
  });
});

describe("near-duplicate pages", () => {
  it("records findings for the pages checked and resolves the ones no longer found", async () => {
    const [j, m, s] = [ids["/areas/ac-cleaning-services-jumeirah"], ids["/areas/ac-cleaning-services-marina"], ids["/services/ac-cleaning-dubai"]];
    const record = (issues: unknown[]) => svc(() => q<{ r: { opened: number; resolved: number } }>(
      "select public.record_findings(array['near_duplicate'], $1::uuid[], $2::jsonb) as r", [[j, m, s], json(issues)]));
    const dup = (page_id: string, similar_to: string) => ({ page_id, code: "near_duplicate", severity: "warning", details: { similar_to, similarity: "92%" } });
    expect((await record([dup(j, "/areas/ac-cleaning-services-marina"), dup(m, "/areas/ac-cleaning-services-jumeirah")]))[0].r).toEqual({ opened: 2, resolved: 0 });
    expect((await record([dup(j, "/areas/ac-cleaning-services-marina")]))[0].r).toEqual({ opened: 0, resolved: 1 });
    expect((await open("near_duplicate")).map((i) => i.path)).toEqual(["/areas/ac-cleaning-services-jumeirah"]);
  });

  it("only takes codes owned by finding checks", async () => {
    await expect(svc(() => q("select public.record_findings(array['title_missing'], '{}'::uuid[], '[]')"))).rejects.toThrow(/finding codes/);
  });
});

describe("old URLs still getting impressions", () => {
  it("lists old URLs with impressions in the last 28 days of data, never-checked first", async () => {
    const rows = await svc(() => q<{ url: string; impressions: number; clicks: number }>("select url, impressions, clicks from public.old_url_candidates(28, 10)"));
    expect(rows.map((r) => [r.url.replace(SITE, ""), Number(r.impressions), Number(r.clicks)])).toEqual([
      ["/services/ac-cleaning-jumeirah-dubai", 40, 1], ["/services/ac-cleaning-dubai/marina", 25, 0],
    ]);
  });

  it("links redirects to their final page, records problems and counts them in the overview", async () => {
    const old1 = ids["/services/ac-cleaning-jumeirah-dubai"], old2 = ids["/services/ac-cleaning-dubai/marina"];
    const [{ r }] = await svc(() => q<{ r: Record<string, number> }>("select public.record_old_url_checks($1::jsonb, 28) as r", [json([
      { page_id: old1, final_url: `${SITE}/areas/ac-cleaning-services-jumeirah/`,
        issues: [{ code: "old_url_impressions", severity: "info", details: { impressions: 40, to: `${SITE}/areas/ac-cleaning-services-jumeirah` } }] },
      { page_id: old2, final_url: null, issues: [{ code: "old_url_not_redirected", severity: "warning", details: { impressions: 25, status: 200 } }] },
    ])]));
    expect(r).toEqual({ opened: 2, resolved: 0, resolved_stale: 0 });
    const target = await q<{ path: string; target: string | null }>(
      "select p.path, t.path as target from public.seo_pages p left join public.seo_pages t on t.id = p.redirect_target_id where p.id = any($1::uuid[]) order by p.path", [[old1, old2]]);
    expect(target).toEqual([{ path: "/services/ac-cleaning-dubai/marina", target: null }, { path: "/services/ac-cleaning-jumeirah-dubai", target: "/areas/ac-cleaning-services-jumeirah" }]);
    const o = await overview();
    expect(o).toMatchObject({ old_urls: 2, info: 1 });
    expect(o.by_code).toContainEqual({ code: "old_url_not_redirected", severity: "warning", pages: 1 });
    // checked URLs move to the back of the queue
    const next = await svc(() => q<{ url: string }>("select url from public.old_url_candidates(28, 1)"));
    expect(next[0].url).toBe(`${SITE}/services/ac-cleaning-jumeirah-dubai`);
  });

  it("resolves the finding once the URL is fixed, or is back in the sitemap", async () => {
    const old2 = ids["/services/ac-cleaning-dubai/marina"];
    await svc(() => q("select public.record_old_url_checks($1::jsonb, 28)", [json([{ page_id: old2, final_url: `${SITE}/areas/ac-cleaning-services-marina`,
      issues: [{ code: "old_url_impressions", severity: "info", details: { impressions: 25 } }] }])]));
    expect((await open()).filter((i) => i.path === "/services/ac-cleaning-dubai/marina").map((i) => i.issue_code)).toEqual(["old_url_impressions"]);
    // the old URL returns to the sitemap: its old-URL finding is stale
    const pages = (await q<{ url: string; path: string; locale: string; page_type: string }>("select url, path, locale, page_type from public.seo_pages where in_sitemap"));
    await svc(() => q("select public.ingest_sitemap($1::jsonb)", [json([...pages, { url: `${SITE}/services/ac-cleaning-dubai/marina`, path: "/services/ac-cleaning-dubai/marina", locale: "en", page_type: "other" }])]));
    const [{ r }] = await svc(() => q<{ r: Record<string, number> }>("select public.record_old_url_checks('[]'::jsonb, 28) as r"));
    expect(r.resolved_stale).toBe(1);
  });

  it("credits a redirected URL's query impressions to its final page in growth opportunities", async () => {
    const row = (path: string, impressions: number) => ({ date: "2027-04-20", url: SITE + path, path, locale: "en", page_type: "other",
      query: "ac cleaning jumeirah", query_locale: "en", clicks: 0, impressions, position: 9 });
    await svc(() => q("select public.ingest_gsc('query', $1::jsonb)", [json([row("/x", 70)])]));
    await svc(() => q("select public.ingest_gsc('query_page', $1::jsonb)", [json([
      row("/services/ac-cleaning-jumeirah-dubai", 40), row("/areas/ac-cleaning-services-jumeirah", 30)])]));
    const rows = await asUser(viewer, () => q<{ path: string; page_count: number }>(
      "select path, page_count from public.growth_opportunities('2027-04-01', '2027-04-30', 10) where query = 'ac cleaning jumeirah'"));
    // 40 on the old URL + 30 on the new page = one page, not the retired URL
    expect(rows).toEqual([{ path: "/areas/ac-cleaning-services-jumeirah", page_count: 1 }]);
  });

  it("keeps the writers away from signed-in users", async () => {
    await asUser(editor, async () => {
      await expect(db.query("select public.record_findings(array['near_duplicate'], '{}'::uuid[], '[]')")).rejects.toThrow(/permission denied/);
      await expect(db.query("select * from public.old_url_candidates(28, 10)")).rejects.toThrow(/permission denied/);
      await expect(db.query("select public.record_old_url_checks('[]', 28)")).rejects.toThrow(/permission denied/);
    });
  });
});
