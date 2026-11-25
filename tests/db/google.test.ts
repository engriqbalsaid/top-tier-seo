import { beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { as, createUser, freshDb } from "./harness";

let db: PGlite;
let viewer: string;
const SITE = "https://www.toptiertechservices.com";

const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const svc = <T>(fn: () => Promise<T>) => as(db, "service_role", null, fn);
const asViewer = <T>(fn: () => Promise<T>) => as(db, "authenticated", viewer, fn);
const json = (v: unknown) => JSON.stringify(v);

const page = (path: string, locale: "en" | "ar", type = "service") => ({ url: SITE + encodeURI(path), path, locale, page_type: type });
const acEn = page("/services/ac-maintenance-dubai", "en");
const acAr = page("/ar/خدمات/صيانة-المكيفات", "ar");

beforeAll(async () => {
  db = await freshDb();
  await createUser(db, "admin@toptier.test");
  viewer = await createUser(db, "viewer@toptier.test");
});

describe("sitemap import", () => {
  it("adds pages, pairs English and Arabic, and records a snapshot", async () => {
    const entries = [
      { ...page("/", "en", "home"), alternate_url: SITE + "/ar" },
      { ...page("/ar", "ar", "home"), alternate_url: SITE + "/" },
      { ...acEn, alternate_url: acAr.url },
      { ...acAr, alternate_url: acEn.url },
    ];
    const [{ r }] = await svc(() => q<{ r: { count: number; added: number; removed: number } }>(
      "select public.ingest_sitemap($1::jsonb, $2) as r", [json(entries), [SITE + "/sitemap.xml"]]));
    expect(r).toMatchObject({ count: 4, added: 4, removed: 0 });
    const pairs = await q<{ path: string; alt: string }>(
      "select p.path, a.path as alt from public.seo_pages p join public.seo_pages a on a.id = p.alternate_page_id order by p.path");
    expect(pairs).toContainEqual({ path: "/services/ac-maintenance-dubai", alt: "/ar/خدمات/صيانة-المكيفات" });
    expect(pairs.length).toBe(4);
  });

  it("flags pages that left the sitemap without deleting them, and reports the change", async () => {
    const entries = [
      { ...page("/", "en", "home"), alternate_url: SITE + "/ar" },
      { ...page("/ar", "ar", "home"), alternate_url: SITE + "/" },
      { ...acEn, alternate_url: acAr.url },
      { ...page("/blog/new-post", "en", "blog") },
    ];
    const [{ r }] = await svc(() => q<{ r: { added: number; removed: number; removed_urls: string[] } }>(
      "select public.ingest_sitemap($1::jsonb) as r", [json(entries)]));
    expect(r).toMatchObject({ added: 1, removed: 1, removed_urls: [acAr.url] });
    const [ar] = await q<{ in_sitemap: boolean }>("select in_sitemap from public.seo_pages where url = $1", [acAr.url]);
    expect(ar.in_sitemap).toBe(false);
    expect((await q("select * from public.sitemap_snapshots")).length).toBe(2);
  });

  it("refuses an empty sitemap so a failed download cannot wipe the inventory", async () => {
    await svc(() => expect(db.query("select public.ingest_sitemap('[]'::jsonb)")).rejects.toThrow(/empty/));
    expect((await q("select * from public.seo_pages where in_sitemap")).length).toBe(4); // unchanged by the refused import
  });
});

describe("Search Console import", () => {
  const siteRows = [
    { date: "2026-11-01", device: "MOBILE", clicks: 10, impressions: 100, position: 5 },
    { date: "2026-11-01", device: "DESKTOP", clicks: 5, impressions: 300, position: 9 },
    { date: "2026-11-02", device: "MOBILE", clicks: 8, impressions: 100, position: 4 },
  ];

  it("is idempotent: importing the same day twice replaces, never doubles", async () => {
    await svc(() => q("select public.ingest_gsc('site', $1::jsonb)", [json(siteRows)]));
    await svc(() => q("select public.ingest_gsc('site', $1::jsonb)", [json(siteRows)]));
    const [t] = await q<{ c: string; i: string }>("select sum(clicks) c, sum(impressions) i from public.gsc_daily_site");
    expect([Number(t.c), Number(t.i)]).toEqual([23, 500]);
  });

  it("merges duplicate keys in one batch with impression-weighted position", async () => {
    const rows = [
      { ...acEn, date: "2026-11-01", clicks: 3, impressions: 100, position: 2 },
      { ...acEn, date: "2026-11-01", clicks: 1, impressions: 300, position: 10 },
    ];
    await svc(() => q("select public.ingest_gsc('page', $1::jsonb)", [json(rows)]));
    const [r] = await q<{ clicks: number; impressions: number; position: string }>(
      "select g.clicks, g.impressions, g.position from public.gsc_daily_page g join public.seo_pages p on p.id = g.page_id where p.url = $1", [acEn.url]);
    expect(r).toMatchObject({ clicks: 4, impressions: 400 });
    expect(Number(r.position)).toBe(8); // (2*100 + 10*300) / 400
  });

  it("creates unknown pages and queries on the fly, with the query language", async () => {
    const rows = [
      { ...page("/contact", "en", "static"), date: "2026-11-01", query: "ac repair dubai", query_locale: "en", clicks: 2, impressions: 20, position: 3 },
      { ...acAr, date: "2026-11-01", query: "صيانة مكيفات دبي", query_locale: "ar", clicks: 1, impressions: 15, position: 6 },
    ];
    await svc(() => q("select public.ingest_gsc('query_page', $1::jsonb)", [json(rows)]));
    await svc(() => q("select public.ingest_gsc('query', $1::jsonb)", [json(rows)]));
    const qs = await q<{ query: string; locale: string }>("select query, locale from public.gsc_queries order by locale");
    expect(qs).toEqual([{ query: "صيانة مكيفات دبي", locale: "ar" }, { query: "ac repair dubai", locale: "en" }]);
    const [contact] = await q<{ in_sitemap: boolean; page_type: string }>("select in_sitemap, page_type from public.seo_pages where path = '/contact'");
    expect(contact).toEqual({ in_sitemap: false, page_type: "static" });
    expect((await q("select * from public.gsc_daily_query_page")).length).toBe(2);
  });

  it("rejects unknown kinds", async () => {
    await svc(() => expect(db.query("select public.ingest_gsc('bogus', '[]'::jsonb)")).rejects.toThrow(/unknown kind/));
  });
});

describe("GA4 import", () => {
  it("links landing pages to the inventory by path and is idempotent", async () => {
    const rows = [
      { date: "2026-11-01", landing_path: "/services/ac-maintenance-dubai", channel_group: "Organic Search", sessions: 12, engaged_sessions: 9, total_users: 11, key_events: 2 },
      { date: "2026-11-01", landing_path: "(not set)", channel_group: "Direct", sessions: 3, engaged_sessions: 1, total_users: 3, key_events: 0 },
    ];
    await svc(() => q("select public.ingest_ga4($1::jsonb)", [json(rows)]));
    await svc(() => q("select public.ingest_ga4($1::jsonb)", [json(rows)]));
    const r = await q<{ landing_path: string; sessions: number; linked: boolean }>(
      "select landing_path, sessions, page_id is not null as linked from public.ga4_daily_landing order by sessions desc");
    expect(r).toEqual([
      { landing_path: "/services/ac-maintenance-dubai", sessions: 12, linked: true },
      { landing_path: "(not set)", sessions: 3, linked: false },
    ]);
  });
});

describe("URL inspection", () => {
  it("stores history and updates the page summary", async () => {
    const [{ id }] = await q<{ id: string }>("select id from public.seo_pages where url = $1", [acEn.url]);
    await svc(() => q("select public.record_url_inspection($1, $2::jsonb)", [id, json({
      verdict: "PASS", coverageState: "Submitted and indexed", googleCanonical: acEn.url, lastCrawlTime: "2026-11-20T10:00:00Z",
    })]));
    const [p] = await q<{ index_verdict: string; index_coverage_state: string }>("select index_verdict, index_coverage_state from public.seo_pages where id = $1", [id]);
    expect(p).toEqual({ index_verdict: "PASS", index_coverage_state: "Submitted and indexed" });
    expect((await q("select * from public.index_status_history where page_id = $1", [id])).length).toBe(1);
  });
});

describe("reports for signed-in users", () => {
  it("summarises a period against the previous one", async () => {
    const [{ s }] = await asViewer(() => q<{ s: Record<string, unknown> }>("select public.gsc_summary('2026-11-02', '2026-11-02') as s"));
    expect(s).toMatchObject({ clicks: 8, impressions: 100, prev: { clicks: 15, impressions: 400 } });
    expect(Number(s.position)).toBe(4);
    expect(Number((s.prev as { position: number }).position)).toBe(8); // (5*100 + 9*300) / 400
  });

  it("filters by language using the page inventory", async () => {
    const [{ s }] = await asViewer(() => q<{ s: { clicks: number } }>("select public.gsc_summary('2026-11-01', '2026-11-01', 'en') as s"));
    expect(s.clicks).toBe(4); // ac-maintenance (en) only; /contact has no page-level row
  });

  it("returns a gap-free daily series", async () => {
    const r = await asViewer(() => q<{ date: string; clicks: string }>("select date::text, clicks from public.gsc_timeseries('2026-10-31', '2026-11-02')"));
    expect(r.map((x) => [x.date, Number(x.clicks)])).toEqual([["2026-10-31", 0], ["2026-11-01", 15], ["2026-11-02", 8]]);
  });

  it("lists top pages, queries, devices, GA4 data and the index overview", async () => {
    await asViewer(async () => {
      expect((await q("select * from public.gsc_top_pages('2026-11-01', '2026-11-30')")).length).toBe(1);
      expect((await q("select * from public.gsc_top_queries('2026-11-01', '2026-11-30', 'ar')")).length).toBe(1);
      expect((await q<{ device: string }>("select * from public.gsc_devices('2026-11-01', '2026-11-30')"))[0].device).toBe("MOBILE");
      const [{ s }] = await q<{ s: { sessions: number; key_events: number } }>("select public.ga4_summary('2026-11-01', '2026-11-30', 'Organic Search') as s");
      expect(s.sessions).toBe(12);
      expect(Number(s.key_events)).toBe(2);
      expect((await q("select * from public.ga4_channels('2026-11-01', '2026-11-30')")).length).toBe(2);
      expect((await q("select * from public.ga4_top_landing('2026-11-01', '2026-11-30')")).length).toBe(2);
      const [{ o }] = await q<{ o: Record<string, number> }>("select public.indexing_overview() as o");
      expect(o).toMatchObject({ in_sitemap: 4, inspected: 1, indexed: 1, missing_pair: 1 });
      const [{ r }] = await q<{ r: Record<string, string> }>("select public.google_data_range() as r");
      expect(r).toMatchObject({ gsc_first: "2026-11-01", gsc_last: "2026-11-02" });
    });
  });
});

describe("access control", () => {
  it("keeps ingest functions away from signed-in users", async () => {
    await asViewer(async () => {
      await expect(db.query("select public.ingest_gsc('site', '[]'::jsonb)")).rejects.toThrow(/permission denied/);
      await expect(db.query("select public.ingest_sitemap('[]'::jsonb)")).rejects.toThrow(/permission denied/);
      await expect(db.query("select public.ingest_ga4('[]'::jsonb)")).rejects.toThrow(/permission denied/);
      await expect(db.query("insert into public.gsc_daily_site (date, device, clicks, impressions, position) values ('2026-01-01','MOBILE',1,1,1)")).rejects.toThrow(/row-level security/);
    });
  });

  it("gives anonymous callers no data and no report functions", async () => {
    await as(db, "anon", null, async () => {
      expect((await q("select * from public.gsc_daily_site")).length).toBe(0);
      expect((await q("select * from public.gsc_queries")).length).toBe(0);
      await expect(db.query("select public.gsc_summary('2026-11-01', '2026-11-02')")).rejects.toThrow(/permission denied/);
    });
  });
});
