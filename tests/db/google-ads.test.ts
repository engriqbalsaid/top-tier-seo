import { beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { as, createUser, freshDb } from "./harness";

let db: PGlite;
let editor: string, viewer: string;
const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const svc = <T>(fn: () => Promise<T>) => as(db, "service_role", null, fn);
let kw: string;

beforeAll(async () => {
  db = await freshDb();
  await createUser(db, "admin@toptier.test");
  editor = await createUser(db, "editor@toptier.test");
  viewer = await createUser(db, "viewer@toptier.test");
  await db.query("update public.profiles set role = 'editor' where id = $1", [editor]);
  await db.query("update public.profiles set role = 'viewer' where id = $1", [viewer]);
  [{ id: kw }] = await q<{ id: string }>(
    "insert into public.seo_keywords (keyword, normalized, locale, tracked, source, search_volume, difficulty, metrics_source) " +
    "values ('AC repair Dubai', 'ac repair dubai', 'en', true, 'manual', 300, 42, 'moz:en-US') returning id");
});

describe("Google Ads keyword metrics", () => {
  it("stores Google's volume, paid competition and bids, and keeps Moz difficulty", async () => {
    const rows = [{ keyword_id: kw, search_volume: 1900, competition: "HIGH", competition_index: 88, low_bid: 1.25, high_bid: 6.4,
      currency: "AED", monthly: [{ month: "2026-10", searches: 2400 }] }];
    await expect(as(db, "authenticated", editor, () => q("select public.ingest_ads_keyword_metrics($1::jsonb)", [JSON.stringify(rows)]))).rejects.toThrow();
    const [{ n }] = await svc(() => q<{ n: number }>("select public.ingest_ads_keyword_metrics($1::jsonb) as n", [JSON.stringify(rows)]));
    expect(n).toBe(1);
    const [k] = await q("select search_volume, difficulty::float as difficulty, metrics_source, ads_competition, ads_competition_index, ads_low_bid::float as lo, ads_high_bid::float as hi, ads_currency, ads_monthly, ads_updated_at is not null as stamped from public.seo_keywords where id = $1", [kw]);
    expect(k).toMatchObject({ search_volume: 1900, difficulty: 42, metrics_source: "google_ads:AE", ads_competition: "HIGH", ads_competition_index: 88,
      lo: 1.25, hi: 6.4, ads_currency: "AED", ads_monthly: [{ month: "2026-10", searches: 2400 }], stamped: true });
  });

  it("shows the Ads figures in the keyword library", async () => {
    const [r] = await as(db, "authenticated", viewer, () => q("select search_volume, metrics_source, ads_competition, ads_low_bid::float as lo, ads_currency from public.keyword_overview('2026-11-01', '2026-11-30')"));
    expect(r).toEqual({ search_volume: 1900, metrics_source: "google_ads:AE", ads_competition: "HIGH", lo: 1.25, ads_currency: "AED" });
  });

  it("accepts google_ads as a usage provider and keyword source, and rejects bad values", async () => {
    await svc(() => q("select public.record_api_usage('google_ads', 'keyword_planner', 3, 10, 0)"));
    expect(await q("select count(*)::int as n from public.api_usage where provider = 'google_ads'")).toEqual([{ n: 1 }]);
    await q("insert into public.seo_keywords (keyword, normalized, locale, source) values ('villa painting', 'villa painting', 'en', 'google_ads')");
    await expect(q("update public.seo_keywords set ads_competition = 'EXTREME' where id = $1", [kw])).rejects.toThrow();
    await expect(q("update public.seo_keywords set ads_currency = 'aed' where id = $1", [kw])).rejects.toThrow();
  });

  it("schedules the weekly job", async () => {
    expect(await q("select schedule from public.scheduled_tasks where company_id = public.default_company_id() and task_key = 'google_ads_keywords'")).toEqual([{ schedule: "15 4 * * 1" }]);
  });
});

describe("keyword ideas", () => {
  let idea: string;
  it("are written by the runner only", async () => {
    await expect(as(db, "authenticated", editor, () => q("insert into public.keyword_ideas (keyword, normalized, locale) values ('x', 'x', 'en')")))
      .rejects.toThrow(/row-level security/);
    [{ id: idea }] = await svc(() => q<{ id: string }>(
      "insert into public.keyword_ideas (keyword, normalized, locale, avg_monthly_searches, competition, seed) values ('ac gas refill dubai', 'ac gas refill dubai', 'en', 390, 'MEDIUM', 'https://x/') returning id"));
    await expect(svc(() => q("insert into public.keyword_ideas (keyword, normalized, locale) values ('ac gas refill dubai', 'ac gas refill dubai', 'en')"))).rejects.toThrow(/unique/);
    await expect(svc(() => q("insert into public.keyword_ideas (keyword, normalized, locale) values ('Bad', 'Bad', 'en')"))).rejects.toThrow();
  });

  it("are readable by any role; editors change status, viewers cannot", async () => {
    expect(await as(db, "authenticated", viewer, () => q("select keyword from public.keyword_ideas"))).toEqual([{ keyword: "ac gas refill dubai" }]);
    await as(db, "authenticated", viewer, () => q("update public.keyword_ideas set status = 'dismissed' where id = $1", [idea]));
    expect(await q("select status from public.keyword_ideas where id = $1", [idea])).toEqual([{ status: "new" }]);
    await as(db, "authenticated", editor, () => q("update public.keyword_ideas set status = 'dismissed', updated_by = $2 where id = $1", [idea, editor]));
    expect(await q("select status from public.keyword_ideas where id = $1", [idea])).toEqual([{ status: "dismissed" }]);
    await expect(q("update public.keyword_ideas set status = 'maybe' where id = $1", [idea])).rejects.toThrow();
    expect(await as(db, "anon", null, () => q("select * from public.keyword_ideas"))).toEqual([]);   // no policy for anonymous visitors
  });

  it("keep their status when the runner refreshes the figures", async () => {
    await svc(() => q("insert into public.keyword_ideas (keyword, normalized, locale, avg_monthly_searches) values ('ac gas refill dubai', 'ac gas refill dubai', 'en', 480) " +
      "on conflict (company_id, normalized, locale) do update set avg_monthly_searches = excluded.avg_monthly_searches"));
    expect(await q("select status, avg_monthly_searches from public.keyword_ideas where id = $1", [idea])).toEqual([{ status: "dismissed", avg_monthly_searches: 480 }]);
  });
});
