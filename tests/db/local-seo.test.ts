import { beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { as, createUser, freshDb } from "./harness";

let db: PGlite;
let viewer: string, editor: string;
const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const svc = <T>(fn: () => Promise<T>) => as(db, "service_role", null, fn);
const asUser = <T>(id: string, fn: () => Promise<T>) => as(db, "authenticated", id, fn);

const review = (id: string, stars: number, created: string, reply: string | null = null, replied: string | null = null) =>
  ({ review_id: id, star_rating: stars, comment: `c${id}`, reviewer_name: "R", create_time: created, update_time: null, reply_comment: reply, reply_time: replied });

beforeAll(async () => {
  db = await freshDb();
  await createUser(db, "admin@toptier.test");
  viewer = await createUser(db, "viewer@toptier.test");
  editor = await createUser(db, "editor@toptier.test");
  await db.query("update public.profiles set role = 'viewer' where id = $1", [viewer]);
  await db.query("update public.profiles set role = 'editor' where id = $1", [editor]);
});

describe("Local SEO: Business Profile", () => {
  it("only the service role writes Business Profile data; everyone signed in reads it", async () => {
    await expect(asUser(editor, () => q("select public.ingest_gbp_metrics('[]'::jsonb)"))).rejects.toThrow(/permission denied/);
    await expect(asUser(editor, () => q("select public.record_gbp_profile('{}'::jsonb)"))).rejects.toThrow(/permission denied/);
    await expect(asUser(editor, () => q("insert into public.gbp_reviews (review_id, create_time) values ('x', now())"))).rejects.toThrow(/row-level security|permission denied/);
    await svc(() => q("select public.record_gbp_profile($1::jsonb)", [JSON.stringify({ account_name: "accounts/111", location_name: "locations/222",
      title: "Top Tier Technical Services", primary_phone: "04 123 4567", address: "Al Quoz 3, Dubai", average_rating: 4.8, total_reviews: 57 })]));
    // a later run without the rating keeps the last known one
    await svc(() => q("select public.record_gbp_profile($1::jsonb)", [JSON.stringify({ account_name: "accounts/111", location_name: "locations/222", title: "Top Tier Technical Services" })]));
    const [p] = await asUser(viewer, () => q<{ title: string; average_rating: string; total_reviews: number }>("select title, average_rating, total_reviews from public.gbp_profile"));
    expect([p.title, Number(p.average_rating), p.total_reviews]).toEqual(["Top Tier Technical Services", 4.8, 57]);
  });

  it("upserts daily metrics and totals them against the previous period", async () => {
    const rows = [
      { date: "2026-12-01", metric: "CALL_CLICKS", value: 3 }, { date: "2026-12-02", metric: "CALL_CLICKS", value: 2 },
      { date: "2026-12-01", metric: "BUSINESS_DIRECTION_REQUESTS", value: 4 }, { date: "2026-12-02", metric: "WEBSITE_CLICKS", value: 6 },
      { date: "2026-12-02", metric: "BUSINESS_IMPRESSIONS_MOBILE_MAPS", value: 100 }, { date: "2026-12-02", metric: "BUSINESS_IMPRESSIONS_DESKTOP_SEARCH", value: 20 },
      { date: "2026-11-24", metric: "CALL_CLICKS", value: 1 },
    ];
    expect((await svc(() => q<{ n: number }>("select public.ingest_gbp_metrics($1::jsonb) as n", [JSON.stringify(rows)])))[0].n).toBe(7);
    await svc(() => q("select public.ingest_gbp_metrics($1::jsonb)", [JSON.stringify([{ date: "2026-12-02", metric: "CALL_CLICKS", value: 5 }])]));
    await expect(svc(() => q("select public.ingest_gbp_metrics($1::jsonb)", [JSON.stringify([{ date: "2026-12-02", metric: "MADE_UP", value: 5 }])]))).rejects.toThrow(/check/);
    const [{ o }] = await asUser(viewer, () => q<{ o: { metrics: Record<string, { cur: number; prev: number | null }>; metrics_last: string } }>("select public.gbp_overview('2026-11-26', '2026-12-02') as o"));
    expect(o.metrics.CALL_CLICKS).toEqual({ cur: 8, prev: 1 });
    expect(o.metrics.BUSINESS_DIRECTION_REQUESTS).toEqual({ cur: 4, prev: null });
    expect(o.metrics_last).toBe("2026-12-02");
    const series = await asUser(viewer, () => q<{ date: string; calls: number; directions: number; website: number; views: number }>(
      "select date::text, calls::int, directions::int, website::int, views::int from public.gbp_metric_series('2026-12-01', '2026-12-03')"));
    expect(series).toEqual([
      { date: "2026-12-01", calls: 3, directions: 4, website: 0, views: 0 },
      { date: "2026-12-02", calls: 5, directions: 0, website: 6, views: 120 },
      { date: "2026-12-03", calls: 0, directions: 0, website: 0, views: 0 },
    ]);
  });

  it("tracks reviews, replies and the response rate, and marks reviews Google no longer returns", async () => {
    const all = [
      review("r1", 5, "2026-11-28T10:00:00Z", "Thanks!", "2026-11-28T14:00:00Z"),
      review("r2", 4, "2026-11-30T10:00:00Z"),
      review("r3", 1, "2026-12-01T10:00:00Z", "Sorry, we will call you", "2026-12-03T10:00:00Z"),
      review("r4", 5, "2026-10-01T10:00:00Z"),
    ];
    await svc(() => q("select public.ingest_gbp_reviews($1::jsonb, true)", [JSON.stringify(all)]));
    await svc(() => q("select public.ingest_gbp_reviews($1::jsonb, true)", [JSON.stringify(all.slice(0, 3))]));   // r4 deleted on Google
    const [{ o }] = await asUser(viewer, () => q<{ o: { reviews: Record<string, unknown> } }>("select public.gbp_overview('2026-11-26', '2026-12-02') as o"));
    expect(o.reviews).toMatchObject({ total: 3, replied: 2, unanswered: 1, period_new: 3, period_replied: 2, by_stars: { 1: 1, 4: 1, 5: 1 } });
    expect(Number(o.reviews.average)).toBeCloseTo(3.33, 2);
    expect(Number(o.reviews.median_reply_hours)).toBe(26);   // 4 h and 48 h
    expect((await q<{ removed: boolean }>("select removed_at is not null as removed from public.gbp_reviews where review_id = 'r4'"))[0].removed).toBe(true);
    // a partial import (not every page read) never marks reviews removed
    await svc(() => q("select public.ingest_gbp_reviews($1::jsonb, false)", [JSON.stringify(all.slice(0, 1))]));
    expect((await q<{ n: number }>("select count(*)::int n from public.gbp_reviews where removed_at is null"))[0].n).toBe(3);
  });

  it("tracks posts", async () => {
    await svc(() => q("select public.ingest_gbp_posts($1::jsonb, true)", [JSON.stringify([
      { post_name: "accounts/111/locations/222/localPosts/p1", summary: "AC offer", topic_type: "OFFER", state: "LIVE", create_time: "2026-12-01T09:00:00Z" },
      { post_name: "accounts/111/locations/222/localPosts/p0", summary: "Old", topic_type: "STANDARD", state: "LIVE", create_time: "2026-09-01T09:00:00Z" },
    ])]));
    const [{ o }] = await asUser(viewer, () => q<{ o: { posts: { total: number; period: number; last_post: string } } }>("select public.gbp_overview('2026-11-26', '2026-12-02') as o"));
    expect(o.posts).toMatchObject({ total: 2, period: 1 });
    expect(o.posts.last_post).toMatch(/^2026-12-01/);
  });
});

describe("Local SEO: NAP consistency and settings", () => {
  it("lets editors record what a listing shows, and only the runner record checks", async () => {
    const [{ id }] = await q<{ id: string }>("select id from public.citation_sources where name = 'Yellow Pages UAE'");
    await asUser(viewer, () => q("update public.citation_sources set listed_phone = '04 1234567' where id = $1", [id]));
    expect((await q<{ listed_phone: string | null }>("select listed_phone from public.citation_sources where id = $1", [id]))[0].listed_phone).toBeNull();
    await asUser(editor, () => q("update public.citation_sources set listed_phone = '04 1234567', listing_url = 'https://www.yellowpages-uae.com/x' where id = $1", [id]));
    expect((await q<{ listed_phone: string }>("select listed_phone from public.citation_sources where id = $1", [id]))[0].listed_phone).toBe("04 1234567");
    await expect(asUser(editor, () => q("select public.record_nap_check($1, 'match', null, null)", [id]))).rejects.toThrow(/permission denied/);
    await svc(() => q("select public.record_nap_check($1, 'partial', $2::jsonb, null)", [id, JSON.stringify({ name: true, phone: false, address: null })]));
    const [c] = await q<{ nap_status: string; nap_found: Record<string, unknown>; checked: boolean }>(
      "select nap_status, nap_found, nap_checked_at is not null as checked from public.citation_sources where id = $1", [id]);
    expect(c).toEqual({ nap_status: "partial", nap_found: { name: true, phone: false, address: null }, checked: true });
    await expect(svc(() => q("select public.record_nap_check($1, 'great', null, null)", [id]))).rejects.toThrow(/check/);
  });

  it("validates the business phone, address and location ID", async () => {
    await q("update public.seo_settings set business_phone = '+971 4 123 4567', business_address = 'Al Quoz 3, Dubai', gbp_location_id = '1234567890'");
    await expect(q("update public.seo_settings set business_phone = 'call us'")).rejects.toThrow(/check/);
    await expect(q("update public.seo_settings set gbp_location_id = 'locations/123'")).rejects.toThrow(/check/);
  });

  it("adds the two jobs, switched off, and the usage provider", async () => {
    const jobs = await q<{ task_key: string; enabled: boolean; module: string }>("select task_key, enabled, module from public.scheduled_tasks where company_id = public.default_company_id() and task_key in ('gbp_sync', 'nap_check') order by task_key");
    expect(jobs).toEqual([{ task_key: "gbp_sync", enabled: false, module: "local_seo" }, { task_key: "nap_check", enabled: false, module: "local_seo" }]);
    await svc(() => q("select public.record_api_usage('google_gbp', 'business_profile', 3, 0, 0)"));
  });
});
