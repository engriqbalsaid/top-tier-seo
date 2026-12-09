import { beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { as, createUser, freshDb } from "./harness";

let db: PGlite;
let admin: string, viewer: string;
let kw: string, kwAr: string;
const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const svc = <T>(fn: () => Promise<T>) => as(db, "service_role", null, fn);
const asUser = <T>(id: string, fn: () => Promise<T>) => as(db, "authenticated", id, fn);

beforeAll(async () => {
  db = await freshDb();
  admin = await createUser(db, "admin@toptier.test");
  viewer = await createUser(db, "viewer@toptier.test");
  await db.query("update public.profiles set role = 'viewer' where id = $1", [viewer]);
  [{ id: kw }] = await q<{ id: string }>("insert into public.seo_keywords (keyword, locale, tracked) values ('AC Repair Dubai', 'en', true) returning id");
  [{ id: kwAr }] = await q<{ id: string }>("insert into public.seo_keywords (keyword, locale, tracked) values ('صيانة مكيفات', 'ar', true) returning id");
});

describe("map pack and Search Console by device", () => {
  it("records the map pack with each ranking, and keeps older rows without it", async () => {
    await svc(() => q("select public.ingest_rankings($1::jsonb)", [JSON.stringify([
      { keyword_id: kw, checked_on: "2026-11-20", device: "desktop", position: 9, ranking_url: null, serp_features: [] },
      { keyword_id: kw, checked_on: "2026-11-21", device: "desktop", position: 7, ranking_url: null, serp_features: ["local_pack"],
        local_pack_shown: true, local_pack_position: 2, local_pack_top: ["Cool Air", "Top Tier Technical Services", "Rival"], competitors: [] },
      { keyword_id: kwAr, checked_on: "2026-11-21", device: "desktop", position: null, ranking_url: null, serp_features: [], local_pack_shown: false, local_pack_top: [] },
    ])]));
    const rows = await q<{ checked_on: string; local_pack_shown: boolean | null; local_pack_position: number | null; local_pack_top: string[] }>(
      "select checked_on::text, local_pack_shown, local_pack_position, local_pack_top from public.keyword_rank_history where keyword_id = $1 order by checked_on", [kw]);
    expect(rows).toEqual([
      { checked_on: "2026-11-20", local_pack_shown: null, local_pack_position: null, local_pack_top: [] },
      { checked_on: "2026-11-21", local_pack_shown: true, local_pack_position: 2, local_pack_top: ["Cool Air", "Top Tier Technical Services", "Rival"] },
    ]);
  });

  it("keeps device positions only for queries in the keyword library", async () => {
    const [{ n }] = await svc(() => q<{ n: number }>("select public.ingest_gsc_keyword_devices($1::jsonb) as n", [JSON.stringify([
      { date: "2026-11-20", query: " ac  repair DUBAI ", device: "MOBILE", clicks: 1, impressions: 40, position: 12.5 },
      { date: "2026-11-21", query: "ac repair dubai", device: "MOBILE", clicks: 2, impressions: 60, position: 10 },
      { date: "2026-11-21", query: "ac repair dubai", device: "DESKTOP", clicks: 3, impressions: 50, position: 5.2 },
      { date: "2026-11-21", query: "not a keyword", device: "MOBILE", clicks: 9, impressions: 900, position: 1 },
      { date: "2026-11-21", query: "صيانة مكيفات", device: "tablet", clicks: 0, impressions: 3, position: 20 },
    ])]));
    expect(n).toBe(4);
    // re-reading a day replaces it
    await svc(() => q("select public.ingest_gsc_keyword_devices($1::jsonb)", [JSON.stringify([
      { date: "2026-11-21", query: "ac repair dubai", device: "DESKTOP", clicks: 4, impressions: 50, position: 6 }])]));
    const [c] = await asUser(viewer, () => q<Record<string, unknown>>(
      "select rank, local_pack_shown, local_pack_position, gsc_desktop_position, gsc_desktop_impressions, gsc_mobile_position, gsc_mobile_impressions from public.keyword_rank_compare('2026-11-01', '2026-11-30') where keyword_id = $1", [kw]));
    expect(c).toMatchObject({ rank: 7, local_pack_shown: true, local_pack_position: 2 });
    expect(Number(c.gsc_desktop_position)).toBe(6);
    expect(Number(c.gsc_desktop_impressions)).toBe(50);
    expect(Number(c.gsc_mobile_position)).toBe(11);   // (12.5*40 + 10*60) / 100
    expect(Number(c.gsc_mobile_impressions)).toBe(100);

    const series = await asUser(viewer, () => q<{ date: string; gsc_desktop_position: string | null; gsc_mobile_position: string | null; local_pack_position: number | null }>(
      "select date::text, gsc_desktop_position, gsc_mobile_position, local_pack_position from public.keyword_device_series($1, '2026-11-20', '2026-11-21')", [kw]));
    expect(series.map((d) => [d.date, d.gsc_desktop_position && Number(d.gsc_desktop_position), Number(d.gsc_mobile_position), d.local_pack_position]))
      .toEqual([["2026-11-20", null, 12.5, null], ["2026-11-21", 6, 10, 2]]);
  });

  it("lets only the server write; signed-in users read; admins set the business name and CID", async () => {
    await expect(asUser(admin, () => q("select public.ingest_gsc_keyword_devices('[]'::jsonb)"))).rejects.toThrow(/permission denied/);
    await expect(asUser(admin, () => q("select public.ingest_rankings('[]'::jsonb)"))).rejects.toThrow(/permission denied/);
    await expect(asUser(admin, () => q("insert into public.gsc_keyword_device_daily (keyword_id, date, device, clicks, impressions, position) values ($1, '2026-11-22', 'MOBILE', 0, 1, 1)", [kw])))
      .rejects.toThrow(/row-level security|permission denied/);
    expect((await asUser(viewer, () => q("select * from public.gsc_keyword_device_daily"))).length).toBe(4);
    expect(await as(db, "anon", null, () => q("select * from public.gsc_keyword_device_daily")).catch(() => [])).toEqual([]);
    await expect(as(db, "anon", null, () => q("select * from public.keyword_rank_compare('2026-11-01', '2026-11-30')"))).rejects.toThrow(/permission denied/);

    await asUser(admin, () => q("update public.seo_settings set business_name = 'Top Tier Technical Services', business_cid = '1234567890123'"));
    await expect(asUser(admin, () => q("update public.seo_settings set business_cid = 'abc'"))).rejects.toThrow(/check/);
    expect(await asUser(viewer, () => q("update public.seo_settings set business_name = 'X Y' returning 1"))).toEqual([]);
  });
});
