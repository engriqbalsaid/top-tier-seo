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

const HILLS = "/areas/villa-maintenance-services-dubai-hills-estate", EMIRATES = "/areas/villa-maintenance-services-emirates-hills";
const AC_HILLS = "/areas/ac-maintenance-services-dubai-hills-estate";
const OLD1 = "/services/villa-maintenance-dubai/dubai-hills-estate", OLD2 = "/services/villa-maintenance-dubai-hills-estate";
const OLD3 = "/services/villa-maintenance-dubai/emirates-hills", GONE = "/services/villa-maintenance-dubai/old-gone", UNCHECKED = "/services/villa-hills-old";
const QUERY = "dubai hills villa maintenance";

type Row = { query: string; page_count: number; pages: { path: string; impressions: number; position: string }[] };

beforeAll(async () => {
  db = await freshDb();
  await createUser(db, "admin@toptier.test");
  viewer = await createUser(db, "viewer@toptier.test");
  await db.query("update public.profiles set role = 'viewer' where id = $1", [viewer]);
  await svc(() => q("select public.ingest_sitemap($1::jsonb)", [json([HILLS, EMIRATES, AC_HILLS].map((p) => ({ url: SITE + p, path: p, locale: "en", page_type: "service_area" })))]));
  const row = (path: string, impressions: number, position: number) =>
    ({ url: SITE + path, path, locale: "en", page_type: "other", date: "2027-07-01", query: QUERY, query_locale: "en", clicks: 0, impressions, position });
  // what Search Console reported: three old URLs that redirect, one that is gone, one never checked, and two live pages
  await svc(() => q("select public.ingest_gsc('query_page', $1::jsonb)", [json([
    row(OLD1, 22, 31), row(OLD2, 21, 50), row(OLD3, 15, 80), row(AC_HILLS, 14, 60), row(HILLS, 6, 12), row(GONE, 30, 40), row(UNCHECKED, 9, 70),
  ])]));
  // page totals too: the old-URL check keeps findings only on old URLs Search Console still shows
  await svc(() => q("select public.ingest_gsc('page', $1::jsonb)", [json([OLD1, OLD2, OLD3, GONE].map((p) =>
    ({ url: SITE + p, path: p, locale: "en", page_type: "other", date: "2027-07-01", clicks: 0, impressions: 10, position: 30 })))]));
  for (const r of await q<{ id: string; path: string }>("select id, path from public.seo_pages")) ids[r.path] = r.id;
  await svc(() => q("select public.record_old_url_checks($1::jsonb, 28)", [json([
    { page_id: ids[OLD1], final_url: SITE + HILLS, issues: [{ code: "old_url_impressions", severity: "info", details: {} }] },
    { page_id: ids[OLD2], final_url: SITE + HILLS, issues: [{ code: "old_url_impressions", severity: "info", details: {} }] },
    { page_id: ids[OLD3], final_url: SITE + EMIRATES, issues: [{ code: "old_url_impressions", severity: "info", details: {} }] },
    { page_id: ids[GONE], final_url: null, issues: [{ code: "old_url_error", severity: "warning", details: { status: 404 } }] },
  ])]));
});

describe("cannibalization_candidates with old URLs", () => {
  it("counts each redirected old URL as the live page it reaches, and leaves out old URLs without a live destination", async () => {
    const rows = await as(db, "authenticated", viewer, () => q<Row>("select * from public.cannibalization_candidates('2027-06-01', '2027-07-31')"));
    expect(rows).toHaveLength(1);
    const [r] = rows;
    expect(r.query).toBe(QUERY);
    // Dubai Hills villa page = its two old URLs (22 + 21) + its own 6; the Emirates Hills page via its old URL; the AC page;
    // the never-checked old URL stays (its destination is unknown); the 404 is not a competing page
    expect(r.pages.map((p) => [p.path, Number(p.impressions)])).toEqual([[HILLS, 49], [EMIRATES, 15], [AC_HILLS, 14], [UNCHECKED, 9]]);
    expect(r.page_count).toBe(4);
    expect(Number(r.pages[0].position)).toBeCloseTo((22 * 31 + 21 * 50 + 6 * 12) / 49, 1);
  });

  it("still shows an old URL that has not been checked, as before", async () => {
    await svc(() => q("delete from public.gsc_daily_query_page where page_id <> $1 and page_id <> $2", [ids[UNCHECKED], ids[HILLS]]));
    await svc(() => q("update public.gsc_daily_query_page set impressions = 60 where page_id = $1", [ids[UNCHECKED]]));
    await svc(() => q("update public.gsc_daily_query_page set impressions = 40 where page_id = $1", [ids[HILLS]]));
    const [r] = await as(db, "authenticated", viewer, () => q<Row>("select * from public.cannibalization_candidates('2027-06-01', '2027-07-31')"));
    expect(r.pages.map((p) => p.path)).toEqual([UNCHECKED, HILLS]);
  });
});
