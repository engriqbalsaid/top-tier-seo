import { beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { as, createUser, freshDb } from "./harness";

let db: PGlite;
let viewer: string;
const SITE = "https://www.toptiertechservices.com";
const ids: Record<string, string> = {};

const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const svc = <T>(fn: () => Promise<T>) => as(db, "service_role", null, fn);
const json = (v: unknown) => JSON.stringify(v);

beforeAll(async () => {
  db = await freshDb();
  await createUser(db, "admin@toptier.test");
  viewer = await createUser(db, "viewer@toptier.test");
  const pages = ["/", "/services/ac-cleaning-dubai", "/areas/ac-cleaning-services-jumeirah", "/blog/not-audited-yet"];
  await svc(() => q("select public.ingest_sitemap($1::jsonb)", [json(pages.map((path) => ({ url: SITE + path, path, locale: "en", page_type: "other" })))]));
  const qrow = (path: string, date: string, query: string, impressions: number) =>
    ({ date, url: SITE + path, path, locale: "en", page_type: "other", query, query_locale: "en", clicks: 0, impressions, position: 7 });
  await svc(() => q("select public.ingest_gsc('query_page', $1::jsonb)", [json([
    qrow("/services/ac-cleaning-dubai", "2027-08-01", "ac cleaning dubai", 120), qrow("/services/ac-cleaning-dubai", "2027-08-02", "ac cleaning dubai", 30),
    qrow("/services/ac-cleaning-dubai", "2027-08-02", "ac duct cleaning", 90),
    qrow("/areas/ac-cleaning-services-jumeirah", "2027-08-03", "ac cleaning jumeirah", 40),
    qrow("/areas/ac-cleaning-services-jumeirah", "2027-06-01", "old query outside the range", 500),
    qrow("/blog/not-audited-yet", "2027-08-03", "blog query", 70),
  ])]));
  const pageRow = (path: string, date: string, impressions: number) => ({ date, url: SITE + path, path, locale: "en", page_type: "other", clicks: 0, impressions, position: 8 });
  await svc(() => q("select public.ingest_gsc('page', $1::jsonb)", [json([
    pageRow("/services/ac-cleaning-dubai", "2027-08-02", 240), pageRow("/services/ac-cleaning-jumeirah-dubai", "2027-08-05", 25),
    pageRow("/areas/ac-cleaning-services-jumeirah", "2027-07-20", 10),
  ])]));
  for (const r of await q<{ id: string; path: string }>("select id, path from public.seo_pages")) ids[r.path] = r.id;
  for (const path of pages.slice(0, 3)) await svc(() => q("select public.record_page_audit($1, $2::jsonb, '[]', null, null)", [ids[path], json({ http_status: 200 })]));
});

describe("page_search_totals (link suggestions)", () => {
  it("returns each live, audited page's impressions and top search in the range, as content_scores does (pages without searches count as 0)", async () => {
    const rows = await svc(() => q<{ page_id: string; impressions: number; top_query: string }>(
      "select page_id, impressions, top_query from public.page_search_totals('2027-07-01', '2027-08-31') order by impressions desc"));
    expect(rows.map((r) => [r.page_id, Number(r.impressions), r.top_query])).toEqual([
      [ids["/services/ac-cleaning-dubai"], 240, "ac cleaning dubai"], [ids["/areas/ac-cleaning-services-jumeirah"], 40, "ac cleaning jumeirah"],
    ]);
    const scores = await svc(() => q<{ page_id: string; impressions: number | null; top_query: string | null }>(
      "select page_id, impressions, top_query from public.content_scores('2027-07-01', '2027-08-31') where top_query is not null order by impressions desc"));
    expect(scores.map((r) => [r.page_id, Number(r.impressions), r.top_query])).toEqual(rows.map((r) => [r.page_id, Number(r.impressions), r.top_query]));
  });

  it("is for server jobs only", async () => {
    await expect(as(db, "authenticated", viewer, () => q("select * from public.page_search_totals('2027-07-01', '2027-08-31')"))).rejects.toThrow(/permission denied/);
    await expect(as(db, "authenticated", viewer, () => q("select public.gsc_last_page_date()"))).rejects.toThrow(/permission denied/);
  });
});

describe("old URL checks", () => {
  it("finds the latest Search Console day with an index probe per page", async () => {
    expect((await svc(() => q<{ d: string }>("select public.gsc_last_page_date()::text as d")))[0].d).toBe("2027-08-05");
  });

  it("looks up a redirect's final page through the url_key index", async () => {
    await db.exec("set enable_seqscan = off");
    try {
      const plan = (await q<{ "QUERY PLAN": string }>(
        "explain select id from public.seo_pages where company_id = public.default_company_id() and public.url_key(url) = public.url_key($1)",
        [`${SITE}/services/ac-cleaning-dubai/`])).map((r) => r["QUERY PLAN"]).join("\n");
      expect(plan).toMatch(/seo_pages_url_key_idx/);
    } finally {
      await db.exec("reset enable_seqscan");
    }
  });

  it("links an old URL to its final page, ignoring a trailing slash", async () => {
    const old = ids["/services/ac-cleaning-jumeirah-dubai"];
    const [{ r }] = await svc(() => q<{ r: Record<string, number> }>("select public.record_old_url_checks($1::jsonb, 28) as r", [json([
      { page_id: old, final_url: `${SITE}/services/ac-cleaning-dubai/`, issues: [{ code: "old_url_impressions", severity: "info", details: { impressions: 25 } }] },
    ])]));
    expect(r).toEqual({ opened: 1, resolved: 0, resolved_stale: 0 });
    const [t] = await q<{ path: string }>("select t.path from public.seo_pages p join public.seo_pages t on t.id = p.redirect_target_id where p.id = $1", [old]);
    expect(t.path).toBe("/services/ac-cleaning-dubai");
  });
});

describe("background job timeout", () => {
  it("gives the service role (server jobs) 60 seconds, not the 8-second default", async () => {
    const rows = await q<{ setconfig: string[] }>(
      "select s.setconfig from pg_db_role_setting s join pg_roles r on r.oid = s.setrole where r.rolname = 'service_role' and s.setdatabase = 0");
    expect(rows[0]?.setconfig).toContain("statement_timeout=60s");
  });
});
