import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  AdsApiError, AdsConfigError, adsClient, adsConfig, adsConfigured, historicalMetrics, keywordIdeas, parseMetrics,
} from "@/lib/google/ads";
import { googleAdsKeywords, ideaRows } from "@/lib/runner/jobs/google-ads-keywords";
import type { TaskContext } from "@/lib/runner/tasks";

const ENV = {
  GOOGLE_ADS_DEVELOPER_TOKEN: "dev-token", GOOGLE_ADS_CLIENT_ID: "cid.apps.googleusercontent.com", GOOGLE_ADS_CLIENT_SECRET: "secret",
  GOOGLE_ADS_REFRESH_TOKEN: "refresh", GOOGLE_ADS_CUSTOMER_ID: "123-456-7890",
};
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });

interface Call { url: string; headers: Record<string, string>; body: unknown }
function fakeGoogle(handler: (url: string, body: Record<string, unknown>) => Response | undefined) {
  const calls: Call[] = [];
  const f = (async (url: string, init: RequestInit) => {
    const body = init.body instanceof URLSearchParams ? Object.fromEntries(init.body) : JSON.parse(String(init.body ?? "{}"));
    calls.push({ url, headers: init.headers as Record<string, string>, body });
    if (url === "https://oauth2.googleapis.com/token") return json({ access_token: "ya29.test", expires_in: 3600 });
    return handler(url, body) ?? json({ error: { message: "unexpected" } }, 500);
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe("Google Ads config", () => {
  it("names missing variables (never values) and normalises the customer ID", () => {
    expect(() => adsConfig({ ...ENV, GOOGLE_ADS_REFRESH_TOKEN: "" })).toThrow(new AdsConfigError("Google Ads is not set up: missing GOOGLE_ADS_REFRESH_TOKEN"));
    expect(() => adsConfig({ ...ENV, GOOGLE_ADS_CUSTOMER_ID: "12345" })).toThrow(/10-digit/);
    const c = adsConfig({ ...ENV, GOOGLE_ADS_LOGIN_CUSTOMER_ID: "999-888-7777" });
    expect([c.customerId, c.loginCustomerId, c.version]).toEqual(["1234567890", "9998887777", "v26"]);
    expect(adsConfigured(ENV)).toBe(true);
    expect(adsConfigured({})).toBe(false);
  });
});

describe("Keyword Planner", () => {
  it("sends the developer token, manager ID, UAE and language, and maps close variants back to each keyword", async () => {
    const { f, calls } = fakeGoogle((url) => url.endsWith(":generateKeywordHistoricalMetrics") ? json({ results: [
      { text: "ac repair dubai", closeVariants: ["ac repairs dubai"], keywordMetrics: { avgMonthlySearches: "1900", competition: "HIGH", competitionIndex: "87",
        lowTopOfPageBidMicros: "2350000", highTopOfPageBidMicros: "9120000", monthlySearchVolumes: [{ year: "2026", month: "NOVEMBER", monthlySearches: "2400" }] } },
      { text: "rare thing", keywordMetrics: {} },
    ] }) : undefined);
    const client = await adsClient({ ...ENV, GOOGLE_ADS_LOGIN_CUSTOMER_ID: "9998887777" }, f);
    const m = await historicalMetrics(client, ["AC Repair Dubai", "ac repairs dubai", "rare thing", "  "], "ar");
    const call = calls[1];
    expect(call.url).toBe("https://googleads.googleapis.com/v26/customers/1234567890:generateKeywordHistoricalMetrics");
    expect(call.headers).toMatchObject({ authorization: "Bearer ya29.test", "developer-token": "dev-token", "login-customer-id": "9998887777" });
    expect(call.body).toEqual({ keywords: ["ac repair dubai", "ac repairs dubai", "rare thing"], language: "languageConstants/1019",
      geoTargetConstants: ["geoTargetConstants/2784"], keywordPlanNetwork: "GOOGLE_SEARCH", includeAdultKeywords: false });
    expect(m.get("ac repair dubai")).toEqual({ keyword: "ac repair dubai", avgMonthlySearches: 1900, competition: "HIGH", competitionIndex: 87,
      lowBid: 2.35, highBid: 9.12, monthly: [{ month: "2026-11", searches: 2400 }] });
    expect(m.get("ac repairs dubai")?.avgMonthlySearches).toBe(1900);
    expect(m.get("rare thing")?.avgMonthlySearches).toBeNull();   // no numbers invented
  });

  it("pages through keyword ideas up to the limit", async () => {
    let page = 0;
    const { f, calls } = fakeGoogle((url) => url.endsWith(":generateKeywordIdeas")
      ? json(++page === 1 ? { results: [{ text: "Villa Painting Dubai", keywordIdeaMetrics: { avgMonthlySearches: "320" } }], nextPageToken: "p2" }
        : { results: [{ text: "painters in dubai", keywordIdeaMetrics: { avgMonthlySearches: "880" } }, { text: "x", keywordIdeaMetrics: {} }] })
      : undefined);
    const ideas = await keywordIdeas(await adsClient(ENV, f), { keywords: ["villa painting"], url: "https://www.toptiertechservices.com/", locale: "en", max: 2 });
    expect(ideas.map((i) => [i.keyword, i.avgMonthlySearches])).toEqual([["villa painting dubai", 320], ["painters in dubai", 880]]);
    expect(calls[1].body).toMatchObject({ keywordAndUrlSeed: { keywords: ["villa painting"], url: "https://www.toptiertechservices.com/" }, pageSize: 2 });
    expect(calls[2].body).toMatchObject({ pageToken: "p2", pageSize: 1 });
  });

  it("retries rate limits, then reports Google's reason without the request", async () => {
    let n = 0;
    const { f } = fakeGoogle(() => (++n < 2 ? json({ error: { message: "slow down" } }, 429)
      : json({ error: { status: "PERMISSION_DENIED", message: "x", details: [{ errors: [{ errorCode: { authorizationError: "DEVELOPER_TOKEN_NOT_APPROVED" }, message: "The developer token is only approved for test accounts." }] }] } }, 403)));
    const client = await adsClient(ENV, f, async () => {});
    const err = await historicalMetrics(client, ["a b"], "en").catch((e) => e);
    expect(err).toBeInstanceOf(AdsApiError);
    expect(err.message).toBe("Google Ads API 403 DEVELOPER_TOKEN_NOT_APPROVED: The developer token is only approved for test accounts.");
    expect(err.message).not.toContain("dev-token");
    expect(n).toBe(2);
  });

  it("parses empty metrics as unknown, not zero", () => {
    expect(parseMetrics("k", undefined)).toEqual({ keyword: "k", avgMonthlySearches: null, competition: null, competitionIndex: null, lowBid: null, highBid: null, monthly: [] });
  });
});

describe("keyword ideas to save", () => {
  it("skips tiny, duplicate and already-tracked ideas", () => {
    const i = (keyword: string, avg: number | null) => ({ keyword, avgMonthlySearches: avg, competition: null, competitionIndex: null, lowBid: null, highBid: null, monthly: [] });
    const rows = ideaRows([i("ac repair dubai", 900), i("ac fix", 5), i("duct cleaning", 140), i("duct cleaning", 140), i("no data", null)],
      new Set(["ac repair dubai|en"]), "en", "seed", "AED");
    expect(rows.map((r) => r.keyword)).toEqual(["duct cleaning"]);
    expect(rows[0]).toMatchObject({ normalized: "duct cleaning", locale: "en", currency: "AED" });
    expect(rows[0]).not.toHaveProperty("status");   // a dismissed idea stays dismissed
  });
});

describe("google_ads_keywords job", () => {
  const ctx = (db: unknown, f: typeof fetch, env: Record<string, string> = ENV): TaskContext =>
    ({ db: db as SupabaseClient, runId: "r", dryRun: false, signal: new AbortController().signal, cursor: {}, log: () => {}, params: { max_ideas: 0 }, env, fetch: f, now: () => new Date("2026-12-07T04:15:00Z") });

  it("is skipped, naming what is missing, until it is set up", async () => {
    const r = await googleAdsKeywords(ctx({}, fetch, {}));
    expect(r.status).toBe("skipped");
    expect(r.summary).toContain("GOOGLE_ADS_DEVELOPER_TOKEN");
  });

  it("stores Google's volumes and marks keywords without data as checked, inventing nothing", async () => {
    const ops: { table: string; op: string; payload: unknown }[] = [];
    const kws = [{ id: "k1", normalized: "ac repair dubai", locale: "en" }, { id: "k2", normalized: "rare long query", locale: "en" }];
    const chain = (table: string) => {
      const c: Record<string, unknown> = {};
      for (const m of ["select", "or", "order", "limit", "eq"]) c[m] = () => c;
      c.update = (p: unknown) => { ops.push({ table, op: "update", payload: p }); return c; };
      c.in = () => c;
      c.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: table === "seo_keywords" ? kws : null, error: null }).then(res);
      return c;
    };
    const rpc = async (fn: string, args: unknown) => { ops.push({ table: fn, op: "rpc", payload: args }); return { data: null, error: null }; };
    const { f } = fakeGoogle((url) => url.endsWith("/googleAds:search") ? json({ results: [{ customer: { currencyCode: "AED" } }] })
      : url.endsWith(":generateKeywordHistoricalMetrics") ? json({ results: [{ text: "ac repair dubai", keywordMetrics: { avgMonthlySearches: "1900", competition: "HIGH", competitionIndex: "87" } }] })
      : undefined);
    const r = await googleAdsKeywords(ctx({ from: chain, rpc }, f));
    expect(r.status).toBe("succeeded");
    expect(r.counts).toMatchObject({ keywords_measured: 1, keywords_without_data: 1, currency: "AED" });
    const ingest = ops.find((o) => o.table === "ingest_ads_keyword_metrics")!.payload as { p_rows: { keyword_id: string; search_volume: number; currency: string }[] };
    expect(ingest.p_rows).toEqual([expect.objectContaining({ keyword_id: "k1", search_volume: 1900, competition: "HIGH", currency: "AED" })]);
    const marked = ops.find((o) => o.table === "seo_keywords" && o.op === "update")!.payload as Record<string, unknown>;
    expect(Object.keys(marked)).toEqual(["ads_updated_at"]);
    expect(ops.find((o) => o.table === "record_api_usage")!.payload).toMatchObject({ p_provider: "google_ads" });
  });
});
