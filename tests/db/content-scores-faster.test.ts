import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { as, createUser, freshDb } from "./harness";

// The faster content_scores (migration 20270928000001) must give exactly the scores of the version it replaces.
let db: PGlite;
let viewer: string;
const SITE = "https://www.toptiertechservices.com";
const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const svc = <T>(fn: () => Promise<T>) => as(db, "service_role", null, fn);
const json = (v: unknown) => JSON.stringify(v);
const PAGES = [
  { path: "/services/ac-cleaning-dubai", locale: "en", page_type: "service", text: "AC cleaning for split units: we clean the coil, drain tray and filters, with AC services for Dubai villas." },
  { path: "/areas/ac-cleaning-services-jumeirah", locale: "en", page_type: "service_area", text: "AC cleaning in Jumeirah villas: filters, coils and ducts." },
  { path: "/blog/water-tank-tips", locale: "en", page_type: "blog", text: "Clean the water tank twice a year and check the pump." },
  { path: "/ar/خدمات/تنظيف-المكيفات", locale: "ar", page_type: "service", text: "تنظيف المكيفات ومجاري الهواء في الفلل والشقق في دبي." },
];
const SEARCHES: [number, string, string, number, number][] = [   // page index, search, locale, impressions, position
  [0, "ac cleaning dubai", "en", 400, 6], [0, "ac coil cleaning", "en", 120, 9], [0, "ac duct cleaning prices", "en", 90, 12],
  [0, "split ac services", "en", 60, 15], [1, "ac cleaning jumeirah", "en", 300, 7], [1, "ac cleaning dubai", "en", 50, 18],
  [1, "best duct cleaning in jumeirah", "en", 40, 11], [2, "water tank cleaning", "en", 80, 8], [2, "tank pumps", "en", 30, 14],
  [3, "تنظيف المكيفات دبي", "ar", 200, 5], [3, "تنظيف مجاري المكيفات", "ar", 70, 10], [3, "صيانة المكيفات", "ar", 50, 13],
];

beforeAll(async () => {
  db = await freshDb();
  await createUser(db, "admin@toptier.test");
  viewer = await createUser(db, "viewer@toptier.test");
  await db.query("update public.profiles set role = 'viewer' where id = $1", [viewer]);
  await svc(() => q("select public.ingest_sitemap($1::jsonb)", [json(PAGES.map((p) => ({ url: SITE + encodeURI(p.path), path: p.path, locale: p.locale, page_type: p.page_type })))]));
  const ids = new Map((await q<{ id: string; path: string }>("select id, path from public.seo_pages")).map((r) => [r.path, r.id]));
  for (const p of PAGES) {
    await svc(() => q("select public.record_page_audit($1, $2::jsonb, '[]', '[]', null)", [ids.get(p.path), json({ http_status: 200, title: "AC Cleaning in Dubai | Top Tier",
      h1: ["AC Cleaning"], word_count: 500, meta_description: `AC cleaning in Dubai. ${"x".repeat(90)}`, schema_types: [] })]));
    await q("insert into public.page_content (page_id, text) values ($1, $2) on conflict (page_id) do update set text = excluded.text", [ids.get(p.path), p.text]);
  }
  const rows = SEARCHES.flatMap(([i, query, locale, impressions, position]) => ["2027-05-10", "2027-05-20"].map((date) => ({
    url: SITE + encodeURI(PAGES[i].path), path: PAGES[i].path, locale: PAGES[i].locale, page_type: PAGES[i].page_type, date, query, query_locale: locale,
    clicks: 1, impressions, position })));
  await svc(() => q("select public.ingest_gsc('query_page', $1::jsonb)", [json(rows)]));
  // the version this migration replaces, under another name
  const old = readFileSync(path.join(process.cwd(), "supabase/migrations/20270803000001_content_scores_speed.sql"), "utf8");
  await db.exec(old.slice(old.indexOf("create or replace function public.content_scores")).replace("function public.content_scores(", "function public.content_scores_old("));
});

describe("faster content_scores", () => {
  it("gives the same scores, checks and missing-search counts as before, as a signed-in user", async () => {
    const run = (fn: string) => as(db, "authenticated", viewer, () => q(`select * from public.${fn}('2027-05-01', '2027-05-31') order by page_id`));
    const [now, before] = [await run("content_scores"), await run("content_scores_old")];
    expect(now.length).toBe(4);
    expect(now).toEqual(before);
    // the check still finds searches whose words are missing (and keeps Arabic "ال" and plurals matching)
    const missing = Object.fromEntries((now as { path: string; striking_missing: number }[]).map((r) => [r.path, r.striking_missing]));
    expect(missing["/services/ac-cleaning-dubai"]).toBe(1);          // only "ac duct cleaning prices": no "duct" or "price"; "split ac services" matches "services"
    expect(missing["/areas/ac-cleaning-services-jumeirah"]).toBe(0);  // "duct" is found in "ducts"
    expect(missing["/blog/water-tank-tips"]).toBe(1);                // "water tank cleaning": the page says "clean"; "tank pumps" matches "pump"
    expect(missing["/ar/خدمات/تنظيف-المكيفات"]).toBe(1);            // "صيانة المكيفات": no "صيانة"
  });

  it("gives one page's score the same way", async () => {
    const [{ id }] = await q<{ id: string }>("select id from public.seo_pages where path = '/services/ac-cleaning-dubai'");
    const one = (fn: string) => as(db, "authenticated", viewer, () => q(`select * from public.${fn}('2027-05-01', '2027-05-31', $1)`, [id]));
    expect(await one("content_scores")).toEqual(await one("content_scores_old"));
  });

  it("may run for up to 30 seconds when the API calls it", async () => {
    const [{ proconfig }] = await q<{ proconfig: string[] }>("select proconfig from pg_proc where proname = 'content_scores'");
    expect(proconfig).toContain("statement_timeout=30s");
  });
});
