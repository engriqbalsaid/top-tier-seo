import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { formatAddress, metricRows, missingGbpEnv, pickLocation, reviewRow, type GbpLocation } from "@/lib/google/gbp";
import { gbpSync } from "@/lib/runner/jobs/gbp-sync";
import { fetchListing, isPrivateAddress, makeNapCheck } from "@/lib/runner/jobs/nap-check";
import type { TaskContext } from "@/lib/runner/tasks";
import { addressMatches, canonicalNap, compareNap, findNapInText, napStatus, nameMatches, normPhone, phonesInText } from "@/lib/seo/nap";
import { citationNapSchema } from "@/lib/schemas";

const SITE = "https://www.toptiertechservices.com";
const NAP = { name: "Top Tier Technical Services LLC", phone: "+971 4 123 4567", address: "Office 12, Al Quoz Industrial Area 3, Dubai" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// ------------------------------------------------------------------------- NAP
describe("NAP matching", () => {
  it("folds UAE phone formats onto one number", () => {
    for (const p of ["+971 4 123 4567", "00971-4-1234567", "04 123 4567", "(04) 123-4567", "971 4 1234567"]) expect(normPhone(p)).toBe("41234567");
    expect(normPhone("+971 50 123 4567")).toBe("501234567");
    expect(normPhone("050 123 4567")).toBe("501234567");
    expect(normPhone("123")).toBeNull();
    expect(phonesInText('Call <a href="tel:+97141234567">us</a> or 050-123-4567 today')).toEqual(expect.arrayContaining(["41234567", "501234567"]));
  });

  it("compares names without legal forms or punctuation, and addresses by their identifying words", () => {
    expect(nameMatches(NAP.name, "Top Tier Technical Services")).toBe(true);
    expect(nameMatches(NAP.name, "TOP TIER TECHNICAL SERVICES L.L.C.")).toBe(true);
    expect(nameMatches(NAP.name, "Top Tier Cleaning")).toBe(false);
    expect(addressMatches(NAP.address, "Al Quoz Industrial Area 3, Office 12 - Dubai - UAE")).toBe(true);
    expect(addressMatches(NAP.address, "Business Bay, Dubai")).toBe(false);
    expect(addressMatches("Dubai, UAE", "anything")).toBeNull();   // nothing identifying to compare
  });

  it("finds the business's details in a listing page and grades them", () => {
    const html = `<html><head><script>var phone="0000000"</script></head><body><h1>Top Tier Technical Services L.L.C</h1>
      <p>Al Quoz Industrial Area 3 &amp; Office 12, Dubai</p><a href="tel:+97141234567">Call</a></body></html>`;
    const found = findNapInText(NAP, html);
    expect(found).toEqual({ name: true, phone: true, address: true });
    expect(napStatus(found)).toBe("match");
    const other = findNapInText(NAP, "<h1>Top Tier Technical Services</h1><p>Call 04 999 8888, Business Bay</p>");
    expect(other).toEqual({ name: true, phone: false, address: false });
    expect(napStatus(other)).toBe("partial");
    expect(napStatus(findNapInText(NAP, "<p>Another company</p>"))).toBe("not_found");
    expect(napStatus({ name: null, phone: null, address: null })).toBeNull();
  });

  it("checks details typed from a listing", () => {
    expect(compareNap(NAP, { name: "Top Tier Technical Services", phone: "04-1234567", address: null })).toEqual({ name: true, phone: true, address: null });
    expect(napStatus(compareNap(NAP, { name: "Top Tier Technical Services", phone: "04-7654321", address: null }))).toBe("partial");
  });

  it("uses Settings first, then the Business Profile", () => {
    const c = canonicalNap({ business_name: "Top Tier", business_phone: " ", business_address: null }, { title: "Top Tier Technical Services", primary_phone: "04 123 4567", address: "Al Quoz" });
    expect(c).toMatchObject({ name: "Top Tier", phone: "04 123 4567", address: "Al Quoz", source: { name: "settings", phone: "gbp", address: "gbp" } });
    expect(canonicalNap(null, null)).toMatchObject({ name: null, phone: null, address: null });
  });
});

// ----------------------------------------------------------- listing fetch guard
describe("listing fetch guard", () => {
  const ctx = (fetchImpl: typeof fetch) => ({ fetch: fetchImpl, signal: new AbortController().signal });
  const publicDns = async () => ["93.184.216.34"];

  it("knows private and public addresses", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1"]) expect(isPrivateAddress(ip)).toBe(true);
    for (const ip of ["93.184.216.34", "2606:4700::6810:84e5"]) expect(isPrivateAddress(ip)).toBe(false);
  });

  it("refuses http, private hosts and redirects to them", async () => {
    const never = (async () => { throw new Error("should not fetch"); }) as unknown as typeof fetch;
    await expect(fetchListing("http://example.ae/x", ctx(never), publicDns)).rejects.toThrow(/https/);
    await expect(fetchListing("https://localhost/x", ctx(never), publicDns)).rejects.toThrow(/public/);
    await expect(fetchListing("https://intranet.example/x", ctx(never), async () => ["10.0.0.5"])).rejects.toThrow(/public/);
    await expect(fetchListing("https://169.254.169.254/latest", ctx(never), publicDns)).rejects.toThrow(/public/);
    const redirect = (async () => new Response(null, { status: 302, headers: { location: "https://127.0.0.1/admin" } })) as unknown as typeof fetch;
    await expect(fetchListing("https://directory.ae/top-tier", ctx(redirect), publicDns)).rejects.toThrow(/public/);
  });

  it("follows a public redirect and reads the page", async () => {
    const seen: string[] = [];
    const f = (async (u: string) => {
      seen.push(u);
      return u.endsWith("/old") ? new Response(null, { status: 301, headers: { location: "/new" } }) : new Response("<h1>ok</h1>", { status: 200 });
    }) as unknown as typeof fetch;
    expect(await fetchListing("https://directory.ae/old", ctx(f), publicDns)).toEqual({ status: 200, html: "<h1>ok</h1>" });
    expect(seen).toEqual(["https://directory.ae/old", "https://directory.ae/new"]);
  });
});

// ----------------------------------------------------------------------- fakes
interface Call { fn: string; args: Record<string, unknown> }
function fakeDb(tables: Record<string, unknown>, rpcResults: Record<string, unknown> = {}) {
  const calls: Call[] = [];
  const chain = (table: string) => {
    const result = { data: tables[table] ?? null, error: null };
    const c: Record<string, unknown> = {};
    for (const m of ["select", "eq", "is", "not", "neq", "order", "limit"]) c[m] = () => c;
    c.maybeSingle = async () => result;
    c.then = (res: (v: unknown) => unknown) => Promise.resolve(result).then(res);
    return c;
  };
  const db = {
    from: (t: string) => chain(t),
    rpc: async (fn: string, args: Record<string, unknown>) => {
      calls.push({ fn, args });
      const r = rpcResults[fn];
      return { data: typeof r === "function" ? r(args) : r ?? 0, error: null };
    },
  } as unknown as SupabaseClient;
  return { db, calls };
}
const taskCtx = (db: SupabaseClient, fetchImpl: typeof fetch, extra: Partial<TaskContext> = {}): TaskContext => ({
  db, siteId: "00000000-0000-0000-0000-000000000001", runId: "run", dryRun: false, signal: new AbortController().signal, cursor: {}, log: () => {}, params: {},
  env: {}, fetch: fetchImpl, now: () => new Date("2026-12-09T08:00:00Z"), ...extra,
});

// ------------------------------------------------------------- Business Profile
describe("Business Profile parsing", () => {
  it("reads daily metrics, storing days Google leaves without a value as 0", () => {
    expect(metricRows({ multiDailyMetricTimeSeries: [{ dailyMetricTimeSeries: [
      { dailyMetric: "CALL_CLICKS", timeSeries: { datedValues: [{ date: { year: 2026, month: 12, day: 1 }, value: "4" }, { date: { year: 2026, month: 12, day: 2 } }] } },
      { dailyMetric: "BUSINESS_FOOD_ORDERS", timeSeries: { datedValues: [{ date: { year: 2026, month: 12, day: 1 }, value: "9" }] } },
    ] }] })).toEqual([{ date: "2026-12-01", metric: "CALL_CLICKS", value: 4 }, { date: "2026-12-02", metric: "CALL_CLICKS", value: 0 }]);
  });

  it("reads reviews with stars and replies, hiding anonymous names", () => {
    expect(reviewRow({ reviewId: "r1", starRating: "FOUR", comment: "Good", createTime: "2026-12-01T10:00:00Z", reviewer: { displayName: "Sara" },
      reviewReply: { comment: "Thanks", updateTime: "2026-12-01T12:00:00Z" } }))
      .toEqual({ review_id: "r1", star_rating: 4, comment: "Good", reviewer_name: "Sara", create_time: "2026-12-01T10:00:00Z", update_time: null, reply_comment: "Thanks", reply_time: "2026-12-01T12:00:00Z" });
    expect(reviewRow({ name: "accounts/1/locations/2/reviews/r2", starRating: "FIVE", createTime: "2026-12-02T00:00:00Z", reviewer: { displayName: "A Google user", isAnonymous: true } }))
      .toMatchObject({ review_id: "r2", star_rating: 5, reviewer_name: null, reply_comment: null });
    expect(reviewRow({ reviewId: "r3" })).toBeNull();
  });

  it("formats the storefront address and picks the right location", () => {
    expect(formatAddress({ addressLines: ["Office 12", "Al Quoz Industrial Area 3"], locality: "Dubai", administrativeArea: "Dubai", regionCode: "AE" })).toBe("Office 12, Al Quoz Industrial Area 3, Dubai");
    const loc = (id: string, website: string | null): GbpLocation => ({ account_name: "accounts/1", location_name: `locations/${id}`, title: `L${id}`, primary_phone: null, address: null, website_uri: website, maps_uri: null, place_id: null });
    expect(pickLocation([loc("11111", null)], null, SITE).location_name).toBe("locations/11111");
    expect(pickLocation([loc("11111", "https://other.ae"), loc("22222", "https://toptiertechservices.com/")], null, SITE).location_name).toBe("locations/22222");
    expect(pickLocation([loc("11111", null), loc("22222", null)], "22222", SITE).location_name).toBe("locations/22222");
    expect(() => pickLocation([loc("11111", null), loc("22222", null)], null, SITE)).toThrow(/Several .* L11111 \(11111\)/);
    expect(() => pickLocation([loc("11111", null)], "99999", SITE)).toThrow(/99999/);
  });

  it("names missing env vars without their values", () => {
    expect(missingGbpEnv({ GBP_OAUTH_CLIENT_ID: "x", GBP_OAUTH_CLIENT_SECRET: " " })).toEqual(["GBP_OAUTH_CLIENT_SECRET", "GBP_OAUTH_REFRESH_TOKEN"]);
  });
});

const GBP_ENV = { GBP_OAUTH_CLIENT_ID: "client-id", GBP_OAUTH_CLIENT_SECRET: "client-secret-value", GBP_OAUTH_REFRESH_TOKEN: "refresh-token-value" };

function gbpFetch(opts: { reviewsStatus?: number; tokenError?: string } = {}) {
  const urls: string[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    urls.push(url);
    if (url === "https://oauth2.googleapis.com/token") {
      const body = new URLSearchParams(String(init!.body));
      expect(body.get("grant_type")).toBe("refresh_token");
      expect(body.get("refresh_token")).toBe("refresh-token-value");
      return opts.tokenError ? json({ error: opts.tokenError, error_description: "Token has been expired or revoked." }, 400) : json({ access_token: "access", expires_in: 3600 });
    }
    expect((init!.headers as Record<string, string>).authorization).toBe("Bearer access");
    if (url.startsWith("https://mybusinessaccountmanagement.googleapis.com/v1/accounts")) return json({ accounts: [{ name: "accounts/111" }] });
    if (url.startsWith("https://mybusinessbusinessinformation.googleapis.com/v1/accounts/111/locations?")) {
      expect(url).toContain("readMask=name,title,phoneNumbers,storefrontAddress,websiteUri,metadata");
      return json({ locations: [{ name: "locations/222", title: "Top Tier Technical Services", phoneNumbers: { primaryPhone: "04 123 4567" },
        storefrontAddress: { addressLines: ["Al Quoz 3"], locality: "Dubai" }, websiteUri: SITE, metadata: { mapsUri: "https://maps.google.com/?cid=1", placeId: "ChIJ" } }] });
    }
    if (url.startsWith("https://businessprofileperformance.googleapis.com/v1/locations/222:fetchMultiDailyMetricsTimeSeries?")) {
      const q = new URL(url).searchParams;
      expect(q.getAll("dailyMetrics")).toContain("CALL_CLICKS");
      expect(q.get("dailyRange.startDate.year")).toMatch(/^20\d\d$/);
      return json({ multiDailyMetricTimeSeries: [{ dailyMetricTimeSeries: [{ dailyMetric: "CALL_CLICKS", timeSeries: { datedValues: [{ date: { year: 2026, month: 12, day: 8 }, value: "3" }] } }] }] });
    }
    if (url.startsWith("https://mybusiness.googleapis.com/v4/accounts/111/locations/222/reviews")) {
      if (opts.reviewsStatus) return json({ error: { code: opts.reviewsStatus, message: "The caller does not have permission" } }, opts.reviewsStatus);
      return json({ reviews: [{ reviewId: "r1", starRating: "FIVE", createTime: "2026-12-01T10:00:00Z", reviewer: { displayName: "Sara" } }], averageRating: 4.8, totalReviewCount: 57 });
    }
    if (url.startsWith("https://mybusiness.googleapis.com/v4/accounts/111/locations/222/localPosts")) return json({ localPosts: [{ name: "accounts/111/locations/222/localPosts/p1", summary: "AC offer", state: "LIVE", createTime: "2026-12-03T00:00:00Z" }] });
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;
  return { f, urls };
}

describe("gbp_sync job", () => {
  it("skips with the names of the missing settings", async () => {
    const { db } = fakeDb({});
    const r = await gbpSync(taskCtx(db, fetch));
    expect(r.status).toBe("skipped");
    expect(r.summary).toContain("GBP_OAUTH_CLIENT_ID, GBP_OAUTH_CLIENT_SECRET, GBP_OAUTH_REFRESH_TOKEN");
  });

  it("imports the profile, daily actions, reviews and posts (first run: 18 months of history)", async () => {
    const { db, calls } = fakeDb({ seo_settings: { site_url: SITE, gbp_location_id: null } }, {
      gbp_metrics_range: { first: null, last: null }, ingest_gbp_metrics: (a: { p_rows: unknown[] }) => a.p_rows.length,
    });
    const { f, urls } = gbpFetch();
    const r = await gbpSync(taskCtx(db, f, { env: GBP_ENV }));
    expect(r.status).toBe("succeeded");
    expect(r.counts).toMatchObject({ location: "Top Tier Technical Services", reviews: 1, posts: 1, metrics_from: "2025-06-17", failed_steps: 0 });
    const ranges = urls.filter((u) => u.includes("fetchMultiDailyMetricsTimeSeries")).map((u) => new URL(u).searchParams)
      .map((q) => `${q.get("dailyRange.startDate.year")}-${q.get("dailyRange.startDate.month")}-${q.get("dailyRange.startDate.day")}..${q.get("dailyRange.endDate.year")}-${q.get("dailyRange.endDate.month")}-${q.get("dailyRange.endDate.day")}`);
    expect(ranges.length).toBe(3);   // 540 days in 180-day chunks, ending yesterday
    expect(ranges.some((r) => r.startsWith("2025-6-17.."))).toBe(true);
    expect(ranges.some((r) => r.endsWith("..2026-12-8"))).toBe(true);
    expect(calls.find((c) => c.fn === "ingest_gbp_reviews")?.args).toEqual({ p_complete: true, p_rows: [expect.objectContaining({ review_id: "r1", star_rating: 5 })] });
    expect(calls.find((c) => c.fn === "record_gbp_profile")?.args.p).toMatchObject({ location_name: "locations/222", account_name: "accounts/111",
      primary_phone: "04 123 4567", address: "Al Quoz 3, Dubai", average_rating: 4.8, total_reviews: 57 });
    expect(calls.find((c) => c.fn === "record_api_usage")?.args).toMatchObject({ p_provider: "google_gbp" });
  });

  it("refreshes recent days only once history exists, and keeps going when reviews are not allowed", async () => {
    const { db, calls } = fakeDb({ seo_settings: { site_url: SITE, gbp_location_id: "222" } }, { gbp_metrics_range: { first: "2025-06-17", last: "2026-12-05" } });
    const { f, urls } = gbpFetch({ reviewsStatus: 403 });
    const r = await gbpSync(taskCtx(db, f, { env: GBP_ENV }));
    expect(r.status).toBe("succeeded");
    expect(r.counts).toMatchObject({ metrics_from: "2026-11-25", posts: 1, failed_steps: 1 });
    expect(r.errors).toEqual([{ step: "reviews", message: expect.stringMatching(/403/) }]);
    expect(r.summary).toMatch(/failed: reviews/);
    expect(urls.filter((u) => u.includes("fetchMultiDailyMetricsTimeSeries")).length).toBe(1);
    expect(calls.some((c) => c.fn === "ingest_gbp_posts")).toBe(true);
    expect(calls.some((c) => c.fn === "record_gbp_profile")).toBe(true);
  });

  it("explains a revoked refresh token without echoing any secret", async () => {
    const { db } = fakeDb({ seo_settings: { site_url: SITE, gbp_location_id: null } });
    const { f } = gbpFetch({ tokenError: "invalid_grant" });
    const err = await gbpSync(taskCtx(db, f, { env: GBP_ENV })).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/invalid_grant.*refresh token was revoked/);
    for (const secret of Object.values(GBP_ENV)) expect((err as Error).message).not.toContain(secret);
  });
});

describe("nap_check job", () => {
  const citations = [
    { id: "c1", name: "Yellow Pages UAE", listing_url: "https://www.yellowpages-uae.com/top-tier", status: "live" },
    { id: "c2", name: "Connect.ae", listing_url: "https://www.connect.ae/top-tier", status: "live" },
    { id: "c3", name: "2GIS", listing_url: "https://2gis.ae/dubai/firm/1", status: "submitted" },
    { id: "c4", name: "Internal", listing_url: "https://intranet.example/x", status: "live" },
  ];
  const lookup = async (h: string) => (h === "intranet.example" ? ["10.0.0.5"] : ["93.184.216.34"]);
  const pages = (async (u: string) => {
    if (u.includes("yellowpages")) return new Response(`<h1>Top Tier Technical Services LLC</h1><p>Office 12, Al Quoz Industrial Area 3</p><a href="tel:+97141234567">Call</a>${" ".repeat(6000)}`);
    if (u.includes("connect.ae")) return new Response("Forbidden", { status: 403 });
    return new Response(`<h1>Top Tier Technical Services</h1><p>Phone: 04 999 8888</p>${" ".repeat(6000)}`);
  }) as unknown as typeof fetch;

  it("records match, partial, blocked and refused listings", async () => {
    const { db, calls } = fakeDb({ seo_settings: { business_name: NAP.name, business_phone: NAP.phone, business_address: NAP.address }, gbp_profile: null, citation_sources: citations });
    const r = await makeNapCheck(lookup)(taskCtx(db, pages));
    expect(r.status).toBe("succeeded");
    expect(r.counts).toMatchObject({ checked: 4, match: 1, partial: 1, blocked: 1, unreachable: 1 });
    const by = Object.fromEntries(calls.filter((c) => c.fn === "record_nap_check").map((c) => [c.args.p_id, [c.args.p_status, c.args.p_found, c.args.p_error]]));
    expect(by.c1).toEqual(["match", { name: true, phone: true, address: true }, null]);
    expect(by.c2).toEqual(["blocked", null, "the directory refused automated access (HTTP 403)"]);
    expect(by.c3).toEqual(["partial", { name: true, phone: false, address: false }, null]);
    expect(by.c4).toEqual(["unreachable", null, "not a public address"]);
  });

  it("skips until the business details are known", async () => {
    const { db } = fakeDb({ seo_settings: { business_name: null, business_phone: null, business_address: null }, gbp_profile: null, citation_sources: citations });
    expect((await makeNapCheck(lookup)(taskCtx(db, pages))).status).toBe("skipped");
  });
});

describe("listed details form", () => {
  const id = "6f1c1f9e-6a2b-4c3d-9e8f-0a1b2c3d4e5f";
  it("accepts what a listing shows, clears empty fields and rejects a phone without digits", () => {
    expect(citationNapSchema.parse({ id, listed_name: " Top Tier ", listed_phone: "04-123 4567", listed_address: "" }))
      .toEqual({ id, listed_name: "Top Tier", listed_phone: "04-123 4567", listed_address: null });
    expect(citationNapSchema.safeParse({ id, listed_phone: "call us" }).success).toBe(false);
  });
});
