import { beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { as, createUser, freshDb } from "./harness";

let db: PGlite;
let viewer: string;
const ids: Record<string, string> = {};
const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const svc = <T>(fn: () => Promise<T>) => as(db, "service_role", null, fn);
const asUser = <T>(id: string, fn: () => Promise<T>) => as(db, "authenticated", id, fn);
const SITE = "https://www.toptiertechservices.com";

const ev = (date: string, event_name: string, landing_path: string, page_path: string, events: number, is_key_event = true) =>
  ({ date, event_name, landing_path, page_path, is_key_event, events });

beforeAll(async () => {
  db = await freshDb();
  await createUser(db, "admin@toptier.test");
  viewer = await createUser(db, "viewer@toptier.test");
  await db.query("update public.profiles set role = 'viewer' where id = $1", [viewer]);
  const page = async (key: string, path: string, type: string, locale = "en", title: string | null = null) => {
    ids[key] = (await q<{ id: string }>(
      "insert into public.seo_pages (url, path, locale, page_type, in_sitemap, h1) values ($1, $2, $3, $4, true, $5) returning id",
      [SITE + encodeURI(path), path, locale, type, title]))[0].id;
  };
  await page("home", "/", "home");
  await page("ac", "/services/ac-cleaning", "service", "en", "AC Cleaning in Dubai");
  await page("split", "/services/split-ac-cleaning-dubai", "service", "en", "Split AC Cleaning");
  await page("heater", "/services/water-heater-repair-dubai", "service", "en", "Water Heater Repair");
  await page("acArea", "/areas/ac-cleaning-services-jumeirah", "service_area");
  await page("heaterArea", "/areas/water-heater-services-al-barsha", "service_area");
  await page("area", "/areas/jumeirah", "area");
  await page("blog", "/blog/ac-tips", "blog");
  await page("acAr", "/ar/خدمات/تنظيف-المكيفات", "service", "ar");
  await q("update public.seo_pages set alternate_page_id = $1 where id = $2", [ids.ac, ids.acAr]);
  await q("insert into public.ga4_daily_landing (date, landing_path, channel_group, page_id, sessions, engaged_sessions, total_users, key_events) values " +
    "('2026-11-20', '/services/ac-cleaning', 'Organic Search', $1, 40, 30, 38, 5), ('2026-11-20', '(not set)', 'Direct', null, 10, 2, 10, 0), " +
    "('2026-11-20', '/', 'Organic Search', $2, 50, 40, 45, 2)", [ids.ac, ids.home]);
});

describe("GA4 key events", () => {
  it("only the service role ingests, and rows are upserted with page ids", async () => {
    const rows = [
      ev("2026-11-20", "whatsapp_click", "/services/ac-cleaning", "/services/ac-cleaning", 3),
      ev("2026-11-20", "whatsapp_click", "/services/ac-cleaning", "/services/ac-cleaning", 1),   // same key: summed
      ev("2026-11-20", "phone_click", "(not set)", "/areas/ac-cleaning-services-jumeirah", 2),
      ev("2026-11-20", "form_submit", "/", "/ar/خدمات/تنظيف-المكيفات", 1),
      ev("2026-11-21", "email_click", "/", "/blog/ac-tips", 1, false),
      ev("2026-11-21", "whatsapp_click", "/", "/areas/water-heater-services-al-barsha", 4),
      ev("2026-11-21", "phone_click", "/", "/services/split-ac-cleaning-dubai", 1),
      ev("2026-10-20", "whatsapp_click", "/services/ac-cleaning", "/services/ac-cleaning", 2),   // previous period
    ];
    await expect(asUser(viewer, () => q("select public.ingest_ga4_events($1::jsonb)", [JSON.stringify(rows)]))).rejects.toThrow(/permission denied/);
    const [{ n }] = await svc(() => q<{ n: number }>("select public.ingest_ga4_events($1::jsonb) as n", [JSON.stringify(rows)]));
    expect(n).toBe(7);
    // a second import of the same day replaces the counts instead of adding to them
    await svc(() => q("select public.ingest_ga4_events($1::jsonb)", [JSON.stringify([ev("2026-11-20", "whatsapp_click", "/services/ac-cleaning", "/services/ac-cleaning", 6)])]));
    const [r] = await q<{ events: string; page_id: string; landing_page_id: string }>(
      "select events, page_id, landing_page_id from public.ga4_daily_events where event_name = 'whatsapp_click' and date = '2026-11-20'");
    expect([Number(r.events), r.page_id, r.landing_page_id]).toEqual([6, ids.ac, ids.ac]);
    await expect(asUser(viewer, () => q("insert into public.ga4_daily_events (date, event_name, landing_path, page_path, events) values ('2026-11-01','x','/','/',1)")))
      .rejects.toThrow(/row-level security|permission denied/);
    expect((await asUser(viewer, () => q("select * from public.ga4_daily_events"))).length).toBe(7);
  });

  it("summarises conversions by event, with the previous period and (not set) landings", async () => {
    const rows = await asUser(viewer, () => q<{ event_name: string; kind: string; events: string; prev_events: string; not_set_landing: string; is_key_event: boolean }>(
      "select * from public.ga4_key_events_summary('2026-11-01', '2026-11-30')"));
    const by = Object.fromEntries(rows.map((r) => [r.event_name, [r.kind, Number(r.events), Number(r.prev_events), Number(r.not_set_landing), r.is_key_event]]));
    expect(by).toEqual({
      whatsapp_click: ["whatsapp", 10, 2, 0, true], phone_click: ["call", 3, 0, 2, true],
      form_submit: ["quote", 1, 0, 0, true], email_click: ["email", 1, 0, 0, false],
    });
  });

  it("attributes (not set) landings to the page the event fired on", async () => {
    const rows = await asUser(viewer, () => q<{ path: string; total: string; from_event_page: string; whatsapp: string; calls: string; quotes: string; emails: string; sessions: string; prev_total: string }>(
      "select * from public.ga4_key_events_by_landing('2026-11-01', '2026-11-30', 50)"));
    const by = Object.fromEntries(rows.map((r) => [r.path, [Number(r.total), Number(r.whatsapp), Number(r.calls), Number(r.quotes), Number(r.emails), Number(r.from_event_page), Number(r.sessions), Number(r.prev_total)]]));
    expect(by).toEqual({
      "/": [7, 4, 1, 1, 1, 0, 50, 0],
      "/services/ac-cleaning": [6, 6, 0, 0, 0, 0, 40, 2],
      "/areas/ac-cleaning-services-jumeirah": [2, 0, 2, 0, 0, 2, 0, 0],
    });
    expect(rows.map((r) => r.path)).toEqual(["/", "/services/ac-cleaning", "/areas/ac-cleaning-services-jumeirah"]);
  });

  it("maps pages to services: area pages by slug, Arabic pages by their English pair", async () => {
    const map = await asUser(viewer, () => q<{ page_id: string; service_page_id: string | null; group_key: string }>("select * from public.page_service_map()"));
    const by = Object.fromEntries(map.map((m) => [m.page_id, [m.service_page_id, m.group_key]]));
    expect(by[ids.acArea]).toEqual([ids.ac, "service"]);          // exact slug beats split-ac-cleaning-dubai
    expect(by[ids.heaterArea]).toEqual([ids.heater, "service"]);  // water-heater -> water-heater-repair-dubai
    expect(by[ids.acAr]).toEqual([ids.ac, "service"]);
    expect(by[ids.split]).toEqual([ids.split, "service"]);
    expect(by[ids.home]).toEqual([null, "home"]);
    expect(by[ids.area]).toEqual([null, "area"]);
    expect(by[ids.blog]).toEqual([null, "blog"]);
  });

  it("totals conversions per service by the page the event fired on", async () => {
    const rows = await asUser(viewer, () => q<{ group_key: string; path: string | null; title: string | null; total: string; whatsapp: string; calls: string; quotes: string; prev_total: string; pages: string }>(
      "select * from public.ga4_key_events_by_service('2026-11-01', '2026-11-30')"));
    const by = Object.fromEntries(rows.map((r) => [r.path ?? r.group_key, [r.title, Number(r.total), Number(r.whatsapp), Number(r.calls), Number(r.quotes), Number(r.prev_total), Number(r.pages)]]));
    expect(by).toEqual({
      "/services/ac-cleaning": ["AC Cleaning in Dubai", 9, 6, 2, 1, 2, 3],   // page + its area page + its Arabic page
      "/services/water-heater-repair-dubai": ["Water Heater Repair", 4, 4, 0, 0, 0, 1],
      "/services/split-ac-cleaning-dubai": ["Split AC Cleaning", 1, 0, 1, 0, 0, 1],
      blog: [null, 1, 0, 0, 0, 0, 1],
    });
  });

  it("explains (not set) landing pages", async () => {
    await expect(asUser(viewer, () => q("select public.ingest_ga4_notset('[]'::jsonb)"))).rejects.toThrow(/permission denied/);
    const before = await asUser(viewer, () => q<{ o: { diagnosed: boolean; sessions: number; not_set_sessions: number } }>("select public.ga4_notset_overview('2026-11-01', '2026-11-30') as o"));
    expect(before[0].o).toMatchObject({ sessions: 100, not_set_sessions: 10, diagnosed: false, events: [] });
    await svc(() => q("select public.ingest_ga4_notset($1::jsonb)", [JSON.stringify([
      { date: "2026-11-20", event_name: "user_engagement", events: 9, sessions: 7 },
      { date: "2026-11-20", event_name: "whatsapp_click", events: 2, sessions: 2 },
      { date: "2026-11-20", event_name: "user_engagement", events: 1, sessions: 1 },
    ])]));
    const [{ o }] = await asUser(viewer, () => q<{ o: { diagnosed: boolean; events: { event_name: string; events: number; sessions: number }[] } }>(
      "select public.ga4_notset_overview('2026-11-01', '2026-11-30') as o"));
    expect(o.diagnosed).toBe(true);
    expect(o.events.map((e) => [e.event_name, Number(e.events), Number(e.sessions)])).toEqual([["user_engagement", 10, 8], ["whatsapp_click", 2, 2]]);
  });

  it("reports the imported range", async () => {
    const [{ r }] = await asUser(viewer, () => q<{ r: { first: string; last: string } }>("select public.ga4_events_range() as r"));
    expect(r).toEqual({ first: "2026-10-20", last: "2026-11-21" });
  });
});
