import { beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { as, createUser, freshDb } from "./harness";

let db: PGlite;
let admin: string, editor: string, viewer: string;
let kwAc: string, kwArabic: string, compA: string, compB: string;
const SITE = "https://www.toptiertechservices.com";

const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const svc = <T>(fn: () => Promise<T>) => as(db, "service_role", null, fn);
const asUser = <T>(id: string, fn: () => Promise<T>) => as(db, "authenticated", id, fn);
const json = (v: unknown) => JSON.stringify(v);

beforeAll(async () => {
  db = await freshDb();
  admin = await createUser(db, "admin@toptier.test");
  editor = await createUser(db, "editor@toptier.test");
  viewer = await createUser(db, "viewer@toptier.test");
  await db.query("update public.profiles set role = 'editor' where id = $1", [editor]);
  [{ id: kwAc }] = await q<{ id: string }>("insert into public.seo_keywords (keyword, locale, tracked) values ('AC Repair Dubai', 'en', true) returning id");
  [{ id: kwArabic }] = await q<{ id: string }>("insert into public.seo_keywords (keyword, locale, tracked) values ('صيانة مكيفات', 'ar', true) returning id");
  [{ id: compA }] = await q<{ id: string }>("insert into public.competitors (domain, name) values ('rival-a.ae', 'Rival A') returning id");
  [{ id: compB }] = await q<{ id: string }>("insert into public.competitors (domain, name) values ('rival-b.com', 'Rival B') returning id");
});

describe("rankings", () => {
  it("stores our position, the matching page and competitor positions, idempotently", async () => {
    await svc(() => q("select public.ingest_sitemap($1::jsonb)", [json([{ url: `${SITE}/services/ac`, path: "/services/ac", locale: "en", page_type: "service" }])]));
    const rows = [
      { keyword_id: kwAc, checked_on: "2026-11-10", position: 6, ranking_url: `${SITE}/services/ac`, serp_features: ["local_pack"],
        competitors: [{ competitor_id: compA, position: 2, url: "https://rival-a.ae/ac" }, { competitor_id: compA, position: 9, url: "https://rival-a.ae/x" }] },
      { keyword_id: kwArabic, checked_on: "2026-11-10", position: null, ranking_url: null, competitors: [{ competitor_id: compB, position: 4 }] },
      { keyword_id: kwAc, checked_on: "2026-11-17", position: 3, ranking_url: `${SITE}/services/ac`, competitors: [{ competitor_id: compA, position: 5 }] },
      { keyword_id: kwArabic, checked_on: "2026-11-17", position: null, competitors: [{ competitor_id: compB, position: 3 }] },
    ];
    await svc(() => q("select public.ingest_rankings($1::jsonb)", [json(rows)]));
    await svc(() => q("select public.ingest_rankings($1::jsonb)", [json(rows)]));
    expect((await q("select * from public.keyword_rank_history")).length).toBe(4);
    const [h] = await q<{ page_id: string | null; serp_features: string[] }>("select page_id, serp_features from public.keyword_rank_history where keyword_id = $1 and checked_on = '2026-11-10'", [kwAc]);
    expect(h.page_id).not.toBeNull();
    expect(h.serp_features).toEqual(["local_pack"]);
    // the competitor's best position for the keyword is kept
    const [c] = await q<{ position: number }>("select position from public.competitor_keyword_positions where competitor_id = $1 and checked_on = '2026-11-10'", [compA]);
    expect(c.position).toBe(2);
  });

  it("reports latest rank and the rank a week earlier in the keyword overview, with Search Console figures", async () => {
    await svc(() => q("select public.ingest_gsc('query', $1::jsonb)", [json([
      { date: "2026-11-15", query: "ac repair dubai", query_locale: "en", clicks: 4, impressions: 100, position: 5 },
      { date: "2026-11-16", query: "ac repair dubai", query_locale: "en", clicks: 6, impressions: 300, position: 3 },
    ])]));
    const rows = await asUser(viewer, () => q<{ id: string; rank: number; rank_prev: number; gsc_clicks: string; gsc_position: string }>(
      "select * from public.keyword_overview('2026-11-01', '2026-11-30')"));
    const ac = rows.find((r) => r.id === kwAc)!;
    expect([ac.rank, ac.rank_prev, Number(ac.gsc_clicks), Number(ac.gsc_position)]).toEqual([3, 6, 10, 3.5]);
    const series = await asUser(viewer, () => q<{ date: string; serp_position: number | null; gsc_position: string | null }>(
      "select date::text, serp_position, gsc_position from public.keyword_rank_series($1, '2026-11-15', '2026-11-17')", [kwAc]));
    expect(series.map((s) => [s.date, s.serp_position, s.gsc_position === null ? null : Number(s.gsc_position)]))
      .toEqual([["2026-11-15", null, 5], ["2026-11-16", null, 3], ["2026-11-17", 3, null]]);
  });
});

describe("authority and backlinks", () => {
  it("keeps one metrics snapshot per domain and day and shows the change", async () => {
    const snap = (date: string, da: number) => ({ domain: "toptiertechservices.com", snapshot_date: date, domain_authority: da, linking_root_domains: 40, spam_score: 1 });
    await svc(() => q("select public.ingest_domain_metrics($1::jsonb)", [json([snap("2026-11-08", 18), snap("2026-11-15", 20), snap("2026-11-15", 20)])]));
    const [{ o }] = await asUser(viewer, () => q<{ o: { latest: { domain_authority: string }; previous: { domain_authority: string } } }>(
      "select public.backlink_overview('toptiertechservices.com') as o"));
    expect([Number(o.latest.domain_authority), Number(o.previous.domain_authority)]).toEqual([20, 18]);
  });

  it("tracks new referring domains and marks lost ones only from a complete list", async () => {
    const r1 = await svc(() => q<{ r: Record<string, number> }>("select public.ingest_referring_domains($1::jsonb, '2026-11-01', true) as r",
      [json([{ domain: "Dubai-Directory.ae", domain_authority: 30 }, { domain: "blog.example.com", domain_authority: 12 }, { domain: "shared.ae", domain_authority: 40 }])]));
    expect(r1[0].r).toEqual({ seen: 3, new: 3, lost: 0 });
    // a truncated list never marks anything lost
    const r2 = await svc(() => q<{ r: Record<string, number> }>("select public.ingest_referring_domains($1::jsonb, '2026-11-08', false) as r", [json([{ domain: "dubai-directory.ae" }])]));
    expect(r2[0].r).toMatchObject({ lost: 0 });
    const r3 = await svc(() => q<{ r: Record<string, number> }>("select public.ingest_referring_domains($1::jsonb, '2026-11-15', true) as r",
      [json([{ domain: "dubai-directory.ae", domain_authority: 31 }, { domain: "shared.ae", domain_authority: 40 }])]));
    expect(r3[0].r).toEqual({ seen: 2, new: 0, lost: 1 });
    const lost = await q<{ domain: string; lost_on: string }>("select domain, lost_on::text from public.referring_domains where lost_on is not null");
    expect(lost).toEqual([{ domain: "blog.example.com", lost_on: "2026-11-15" }]);
    // seen again: no longer lost
    await svc(() => q("select public.ingest_referring_domains($1::jsonb, '2026-11-22', false)", [json([{ domain: "blog.example.com" }])]));
    expect((await q("select * from public.referring_domains where lost_on is not null")).length).toBe(0);
  });

  it("finds the link gap: domains linking to competitors but not to us", async () => {
    await svc(async () => {
      await q("select public.ingest_competitor_linking_domains($1, $2::jsonb, '2026-11-15')", [compA, json([{ domain: "gap.ae", domain_authority: 50 }, { domain: "shared.ae" }, { domain: "only-a.ae", domain_authority: 70 }])]);
      await q("select public.ingest_competitor_linking_domains($1, $2::jsonb, '2026-11-15')", [compB, json([{ domain: "gap.ae", domain_authority: 50 }, { domain: "shared.ae" }])]);
    });
    const gap = await asUser(viewer, () => q<{ domain: string; competitor_count: number; competitors: string[]; status: string }>("select * from public.link_gap(2)"));
    expect(gap.map((g) => [g.domain, g.competitor_count, g.competitors, g.status])).toEqual([["gap.ae", 2, ["rival-a.ae", "rival-b.com"], "new"]]);
    const one = await asUser(viewer, () => q<{ domain: string }>("select domain from public.link_gap(1)"));
    expect(one.map((g) => g.domain)).toEqual(["gap.ae", "only-a.ae"]);
  });

  it("lets editors record decisions on opportunities and sorts rejected ones last", async () => {
    await asUser(editor, () => q("insert into public.backlink_opportunities (domain, status, notes) values ('gap.ae', 'rejected', 'paid links only')"));
    const gap = await asUser(viewer, () => q<{ domain: string; status: string; notes: string }>("select domain, status, notes from public.link_gap(1)"));
    expect(gap.map((g) => [g.domain, g.status])).toEqual([["only-a.ae", "new"], ["gap.ae", "rejected"]]);
    await asUser(viewer, () => expect(db.query("insert into public.backlink_opportunities (domain) values ('x.ae')")).rejects.toThrow(/row-level security/));
    await asUser(editor, async () => expect((await db.query("delete from public.backlink_opportunities")).affectedRows).toBe(0));
  });

  it("summarises competitors: authority and head-to-head on tracked keywords", async () => {
    await svc(() => q("select public.ingest_domain_metrics($1::jsonb)", [json([
      { domain: "rival-a.ae", snapshot_date: "2026-11-08", domain_authority: 25 }, { domain: "rival-a.ae", snapshot_date: "2026-11-15", domain_authority: 27 }])]));
    const rows = await asUser(viewer, () => q<{ domain: string; domain_authority: string; da_change: string; keywords_both: number; keywords_they_win: number; keywords_we_win: number }>(
      "select * from public.competitor_overview()"));
    const a = rows.find((r) => r.domain === "rival-a.ae")!;
    expect([Number(a.domain_authority), Number(a.da_change), a.keywords_both, a.keywords_they_win, a.keywords_we_win]).toEqual([27, 2, 1, 0, 1]);
    const b = rows.find((r) => r.domain === "rival-b.com")!;
    expect([b.keywords_both, b.keywords_they_win]).toEqual([0, 1]); // we do not rank for the Arabic keyword
  });
});

describe("keyword metrics", () => {
  it("updates volume and difficulty from Moz, clamping difficulty to 0-100", async () => {
    await svc(() => q("select public.ingest_keyword_metrics($1::jsonb)", [json([{ keyword_id: kwAc, search_volume: 880, difficulty: 140, locale: "en-US" }])]));
    const [k] = await q<{ search_volume: number; difficulty: string; metrics_source: string }>("select search_volume, difficulty, metrics_source from public.seo_keywords where id = $1", [kwAc]);
    expect([k.search_volume, Number(k.difficulty), k.metrics_source]).toEqual([880, 100, "moz:en-US"]);
  });
});

describe("cannibalization", () => {
  it("flags queries where two same-language pages split impressions, and supports dismissing them", async () => {
    const page = (path: string, locale = "en") => ({ url: SITE + encodeURI(path), path, locale, page_type: "service" });
    const rows = [
      { ...page("/services/ac-maintenance-dubai"), date: "2026-11-10", query: "ac maintenance dubai", query_locale: "en", clicks: 5, impressions: 300, position: 6 },
      { ...page("/areas/ac-cleaning-services-jumeirah"), date: "2026-11-10", query: "ac maintenance dubai", query_locale: "en", clicks: 2, impressions: 200, position: 8 },
      { ...page("/ar/خدمات/صيانة", "ar"), date: "2026-11-10", query: "ac maintenance dubai", query_locale: "en", clicks: 0, impressions: 400, position: 20 },
      { ...page("/services/plumbing"), date: "2026-11-10", query: "plumber dubai", query_locale: "en", clicks: 9, impressions: 500, position: 3 },
      { ...page("/contact"), date: "2026-11-10", query: "plumber dubai", query_locale: "en", clicks: 0, impressions: 10, position: 40 },
    ];
    await svc(() => q("select public.ingest_gsc('query_page', $1::jsonb)", [json(rows)]));
    const c = await asUser(viewer, () => q<{ query: string; page_count: number; top_share: string; severity: number; pages: { path: string }[]; dismissed: boolean }>(
      "select * from public.cannibalization_candidates('2026-11-01', '2026-11-30')"));
    // the Arabic page (other language) is ignored; plumber dubai has one dominant page
    expect(c.map((x) => [x.query, x.page_count, Number(x.top_share)])).toEqual([["ac maintenance dubai", 2, 0.6]]);
    expect(c[0].pages.map((p) => p.path)).toEqual(["/services/ac-maintenance-dubai", "/areas/ac-cleaning-services-jumeirah"]);
    expect(c[0].severity).toBeGreaterThan(50);

    const [{ id }] = await q<{ id: string }>("select id from public.gsc_queries where query = 'ac maintenance dubai'");
    await asUser(viewer, () => expect(db.query("insert into public.cannibalization_dismissals (query_id) values ($1)", [id])).rejects.toThrow(/row-level security/));
    await asUser(editor, () => q("insert into public.cannibalization_dismissals (query_id, note) values ($1, 'area page is intended')", [id]));
    const [d] = await asUser(viewer, () => q<{ dismissed: boolean; dismissal_note: string }>("select dismissed, dismissal_note from public.cannibalization_candidates('2026-11-01', '2026-11-30')"));
    expect(d).toEqual({ dismissed: true, dismissal_note: "area page is intended" });
  });
});

describe("quota and access", () => {
  it("reports Moz usage for the month against the configured limit", async () => {
    await db.query("update public.seo_settings set moz_monthly_row_limit = 10000");
    await svc(() => q("select public.record_api_usage('moz', 'linking_domains', 3, 1500, 0)"));
    const [{ s }] = await asUser(viewer, () => q<{ s: { used: number; limit: number } }>("select public.moz_quota_status() as s"));
    expect([Number(s.used), s.limit]).toEqual([1500, 10000]);
  });

  it("keeps every ingest function away from signed-in users and all data from anonymous callers", async () => {
    await asUser(admin, async () => {
      for (const sql of ["select public.ingest_rankings('[]')", "select public.ingest_domain_metrics('[]')", "select public.ingest_keyword_metrics('[]')",
        "select public.ingest_referring_domains('[]', current_date, true)", `select public.ingest_competitor_linking_domains('${compA}', '[]', current_date)`]) {
        await expect(db.query(sql)).rejects.toThrow(/permission denied/);
      }
      await expect(db.query("insert into public.referring_domains (domain, first_seen_on, last_seen_on) values ('x', current_date, current_date)")).rejects.toThrow(/row-level security/);
    });
    await as(db, "anon", null, async () => {
      for (const t of ["keyword_rank_history", "referring_domains", "competitor_linking_domains", "backlink_opportunities", "domain_metrics_history"]) {
        expect((await q(`select * from public.${t}`)).length, t).toBe(0);
      }
      await expect(db.query("select public.link_gap()")).rejects.toThrow(/permission denied/);
    });
  });
});
