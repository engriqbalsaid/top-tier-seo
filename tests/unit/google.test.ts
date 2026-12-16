import { describe, expect, it } from "vitest";
import { createVerify, generateKeyPairSync } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { GoogleConfigError, serviceAccountFromEnv, signAssertion, tokenProvider } from "@/lib/google/auth";
import { runReport } from "@/lib/google/ga4";
import { searchAnalytics } from "@/lib/google/gsc";
import { googleJson, GoogleApiError } from "@/lib/google/http";
import { addDays, chunkRange, daysBetween, ga4Date } from "@/lib/seo/dates";
import { parseSitemap, sitemapEntries } from "@/lib/seo/sitemap";
import { classifyPath, normalizePath, queryLocale, toPageRef } from "@/lib/seo/urls";
import { ga4EventRowsFor, ga4NotSetRowsFor, ga4RowsFor, ga4Sync, KEY_EVENT_NAMES } from "@/lib/runner/jobs/ga4-sync";
import { gscRowsFor, gscSync, keywordDeviceRows } from "@/lib/runner/jobs/gsc-sync";
import { indexInspection } from "@/lib/runner/jobs/index-inspection";
import { planRanges } from "@/lib/runner/jobs/common";
import type { TaskContext } from "@/lib/runner/tasks";

const SITE = "https://www.toptiertechservices.com";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const SA = { client_email: "seo@project.iam.gserviceaccount.com", private_key: PEM };
const ENV = { GOOGLE_SERVICE_ACCOUNT_JSON_B64: Buffer.from(JSON.stringify(SA)).toString("base64") };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("service account auth", () => {
  it("signs a verifiable RS256 assertion with the right claims", () => {
    const jwt = signAssertion(SA, "scope-a", 1_000_000);
    const [h, c, s] = jwt.split(".");
    expect(createVerify("RSA-SHA256").update(`${h}.${c}`).verify(publicKey, Buffer.from(s, "base64url"))).toBe(true);
    expect(JSON.parse(Buffer.from(c, "base64url").toString())).toEqual({
      iss: SA.client_email, scope: "scope-a", aud: "https://oauth2.googleapis.com/token", iat: 1_000_000, exp: 1_003_600,
    });
  });

  it("explains a missing or broken key", () => {
    expect(() => serviceAccountFromEnv({})).toThrow(GoogleConfigError);
    expect(() => serviceAccountFromEnv({ GOOGLE_SERVICE_ACCOUNT_JSON_B64: "not json" })).toThrow(/base64-encoded JSON/);
    expect(() => serviceAccountFromEnv({ GOOGLE_SERVICE_ACCOUNT_JSON_B64: Buffer.from("{}").toString("base64") })).toThrow(/client_email/);
    expect(serviceAccountFromEnv(ENV).client_email).toBe(SA.client_email);
  });

  it("accepts the key pasted with quotes, line breaks or as plain JSON", () => {
    const b64 = ENV.GOOGLE_SERVICE_ACCOUNT_JSON_B64!;
    for (const v of [`"${b64}"`, `'${b64}'`, ` ${b64.slice(0, 60)}\n${b64.slice(60, 900)} ${b64.slice(900)}\n`, JSON.stringify(SA)]) {
      expect(serviceAccountFromEnv({ GOOGLE_SERVICE_ACCOUNT_JSON_B64: v }).client_email).toBe(SA.client_email);
    }
    // a broken value says how long it is and how to fix it, without showing it
    expect(() => serviceAccountFromEnv({ GOOGLE_SERVICE_ACCOUNT_JSON_B64: "abc!!" })).toThrow(/5 characters and does not start with "ey".*Paste it again/);
  });

  it("caches the access token until shortly before it expires", async () => {
    let calls = 0;
    const token = tokenProvider(SA, "s", async () => { calls++; return json({ access_token: `t${calls}`, expires_in: 3600 }); });
    expect(await token()).toBe("t1");
    expect(await token()).toBe("t1");
    expect(calls).toBe(1);
  });

  it("reports Google's error message when the token request fails", async () => {
    const token = tokenProvider(SA, "s", async () => json({ error: "invalid_grant", error_description: "Invalid JWT Signature." }, 400));
    await expect(token()).rejects.toThrow(/Invalid JWT Signature/);
  });
});

describe("Google API requests", () => {
  it("retries rate limits and server errors, then succeeds", async () => {
    const statuses = [429, 503, 200];
    let n = 0;
    const r = await googleJson<{ ok: boolean }>({
      url: "https://x", token: async () => "t", retries: 3,
      fetchImpl: async () => (statuses[n++] === 200 ? json({ ok: true }) : json({ error: { message: "slow down" } }, statuses[n - 1])),
    });
    expect(r).toEqual({ ok: true });
    expect(n).toBe(3);
  }, 20_000);

  it("fails at once on a permission error with Google's message", async () => {
    let n = 0;
    const p = googleJson({ url: "https://x", token: async () => "t", fetchImpl: async () => { n++; return json({ error: { message: "User does not have sufficient permission for site" } }, 403); } });
    await expect(p).rejects.toThrow(GoogleApiError);
    await expect(googleJson({ url: "https://x", token: async () => "t", fetchImpl: async () => json({ error: { message: "nope" } }, 403) })).rejects.toThrow(/403: nope/);
    expect(n).toBe(1);
  });

  it("pages through Search Analytics results", async () => {
    const bodies: { startRow: number }[] = [];
    const rows = await searchAnalytics({
      siteUrl: "sc-domain:toptiertechservices.com", token: async () => "t",
      fetchImpl: async (url, init) => {
        expect(String(url)).toContain("/sites/sc-domain%3Atoptiertechservices.com/searchAnalytics/query");
        const body = JSON.parse(String(init!.body));
        bodies.push(body);
        const count = body.startRow === 0 ? 25_000 : 3;
        return json({ rows: Array.from({ length: count }, () => ({ keys: ["2026-11-01"], clicks: 1, impressions: 1, ctr: 1, position: 1 })) });
      },
    }, "2026-11-01", "2026-11-01", ["date"]);
    expect(rows.length).toBe(25_003);
    expect(bodies.map((b) => b.startRow)).toEqual([0, 25_000]);
  });

  it("maps GA4 report rows to named fields and pages through them", async () => {
    let calls = 0;
    const rows = await runReport({
      propertyId: "412345678", token: async () => "t",
      fetchImpl: async (url) => {
        calls++;
        expect(String(url)).toBe("https://analyticsdata.googleapis.com/v1beta/properties/412345678:runReport");
        return json({
          dimensionHeaders: [{ name: "date" }], metricHeaders: [{ name: "sessions" }], rowCount: 1,
          rows: [{ dimensionValues: [{ value: "20261101" }], metricValues: [{ value: "7" }] }],
        });
      },
    }, "2026-11-01", "2026-11-01", ["date"], ["sessions"]);
    expect(rows).toEqual([{ date: "20261101", sessions: "7" }]);
    expect(calls).toBe(1);
  });
});

describe("URLs and page types", () => {
  it("normalises URLs to one encoded form and folds host variants onto the site", () => {
    const encoded = toPageRef(`${SITE}/ar/%D8%AE%D8%AF%D9%85%D8%A7%D8%AA#top`, SITE);
    const decoded = toPageRef("http://toptiertechservices.com/ar/خدمات", SITE);
    expect(encoded).toEqual({ url: `${SITE}/ar/%D8%AE%D8%AF%D9%85%D8%A7%D8%AA`, path: "/ar/خدمات", locale: "ar" });
    expect(decoded?.url).toBe(encoded?.url);
    expect(toPageRef("https://competitor.ae/services", SITE)).toBeNull();
    expect(toPageRef("not a url", SITE)).toBeNull();
  });

  it("classifies English and Arabic paths", () => {
    expect(classifyPath("/")).toBe("home");
    expect(classifyPath("/services/ac-maintenance-dubai")).toBe("service");
    expect(classifyPath("/areas/ac-cleaning-services-jumeirah")).toBe("service_area");
    expect(classifyPath("/areas/dubai-marina")).toBe("area");
    expect(classifyPath("/blog")).toBe("blog_index");
    expect(classifyPath("/blog/ac-tips/")).toBe("blog");
    expect(classifyPath("/contact")).toBe("static");
    expect(classifyPath("/ar")).toBe("home");
    expect(classifyPath("/ar/خدمات/صيانة-المكيفات")).toBe("service");
    expect(classifyPath("/ar/المدونة")).toBe("blog_index");
  });

  it("detects query language and normalises paths", () => {
    expect(queryLocale("ac repair dubai")).toBe("en");
    expect(queryLocale("صيانة مكيفات")).toBe("ar");
    expect(normalizePath("/services/ac/?utm=1")).toBe("/services/ac");
    expect(normalizePath("/ar/%D8%AE")).toBe("/ar/خ");
  });
});

describe("sitemap", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">
<url><loc>${SITE}/services/ac-maintenance-dubai</loc>
<xhtml:link rel="alternate" hreflang="en-AE" href="${SITE}/services/ac-maintenance-dubai" />
<xhtml:link rel="alternate" hreflang="ar-AE" href="${SITE}/ar/%D8%AE%D8%AF%D9%85%D8%A7%D8%AA/%D8%B5%D9%8A%D8%A7%D9%86%D8%A9" />
<xhtml:link rel="alternate" hreflang="x-default" href="${SITE}/services/ac-maintenance-dubai" /></url>
<url><loc>${SITE}/ar/%D8%AE%D8%AF%D9%85%D8%A7%D8%AA/%D8%B5%D9%8A%D8%A7%D9%86%D8%A9</loc>
<xhtml:link rel="alternate" hreflang="en-AE" href="${SITE}/services/ac-maintenance-dubai" />
<xhtml:link rel="alternate" hreflang="ar-AE" href="${SITE}/ar/%D8%AE%D8%AF%D9%85%D8%A7%D8%AA/%D8%B5%D9%8A%D8%A7%D9%86%D8%A9" /></url>
<url><loc>https://elsewhere.com/x</loc></url>
</urlset>`;

  it("parses URLs with hreflang alternates and pairs the languages", () => {
    const parsed = parseSitemap(xml);
    expect(parsed.kind).toBe("urlset");
    const entries = sitemapEntries(parsed.kind === "urlset" ? parsed.urls : [], SITE);
    expect(entries).toHaveLength(2); // the off-site URL is dropped
    const [en, ar] = entries;
    expect(en).toMatchObject({ locale: "en", page_type: "service", alternate_url: ar.url });
    expect(ar).toMatchObject({ locale: "ar", page_type: "service", path: "/ar/خدمات/صيانة", alternate_url: en.url });
  });

  it("recognises a sitemap index and rejects other XML", () => {
    expect(parseSitemap(`<sitemapindex><sitemap><loc>${SITE}/s1.xml</loc></sitemap></sitemapindex>`)).toEqual({ kind: "index", sitemaps: [`${SITE}/s1.xml`] });
    expect(() => parseSitemap("<html></html>")).toThrow(/Not a sitemap/);
  });
});

describe("date planning", () => {
  it("chunks ranges newest first and plans refresh, gap and backfill", () => {
    expect(chunkRange("2026-01-01", "2026-01-10", 4)).toEqual([
      { start: "2026-01-07", end: "2026-01-10" }, { start: "2026-01-03", end: "2026-01-06" }, { start: "2026-01-01", end: "2026-01-02" },
    ]);
    expect(ga4Date("20261101")).toBe("2026-11-01");
    const base = { end: "2026-11-20", earliest: "2026-11-01", refreshDays: 5, chunkDays: 10, addDays, daysBetween, chunk: chunkRange };
    expect(planRanges({ ...base, first: null, last: null })).toEqual([
      { start: "2026-11-16", end: "2026-11-20", kind: "refresh" },
      { start: "2026-11-06", end: "2026-11-15", kind: "backfill" },
      { start: "2026-11-01", end: "2026-11-05", kind: "backfill" },
    ]);
    expect(planRanges({ ...base, first: "2026-11-08", last: "2026-11-12" })).toEqual([
      { start: "2026-11-16", end: "2026-11-20", kind: "refresh" },
      { start: "2026-11-13", end: "2026-11-15", kind: "gap" },
      { start: "2026-11-01", end: "2026-11-07", kind: "backfill" },
    ]);
    expect(planRanges({ ...base, first: "2026-11-01", last: "2026-11-19" })).toEqual([{ start: "2026-11-16", end: "2026-11-20", kind: "refresh" }]);
  });
});

describe("row mapping", () => {
  it("maps Search Console rows for each kind and drops other hosts", () => {
    const rows = [
      { keys: ["2026-11-01", "ac repair dubai", `${SITE}/services/ac-maintenance-dubai`], clicks: 2, impressions: 10, ctr: 0.2, position: 3.5 },
      { keys: ["2026-11-01", "x", "https://other.com/"], clicks: 1, impressions: 1, ctr: 1, position: 1 },
    ];
    expect(gscRowsFor("query_page", rows, SITE)).toEqual([{
      date: "2026-11-01", clicks: 2, impressions: 10, position: 3.5, url: `${SITE}/services/ac-maintenance-dubai`,
      path: "/services/ac-maintenance-dubai", locale: "en", page_type: "service", query: "ac repair dubai", query_locale: "en",
    }]);
    expect(gscRowsFor("site", [{ keys: ["2026-11-01", "MOBILE"], clicks: 1, impressions: 2, ctr: 0.5, position: 4 }], SITE))
      .toEqual([{ date: "2026-11-01", device: "MOBILE", clicks: 1, impressions: 2, position: 4 }]);
  });

  it("maps GA4 rows with decoded landing paths", () => {
    expect(ga4RowsFor([{ date: "20261101", landingPage: "/ar/%D8%AE/", sessionDefaultChannelGroup: "Organic Search", sessions: "3", engagedSessions: "2", totalUsers: "3", keyEvents: "1" }]))
      .toEqual([{ date: "2026-11-01", landing_path: "/ar/خ", channel_group: "Organic Search", sessions: 3, engaged_sessions: 2, total_users: 3, key_events: 1 }]);
  });
});

// ------------------------------------------------------------------ jobs with fakes

interface Call { fn: string; args: Record<string, unknown> }

/** A chainable stand-in for the Supabase client: every query resolves to the data registered for its table. */
function fakeDb(tables: Record<string, unknown>, rpcResults: Record<string, unknown> = {}) {
  const calls: Call[] = [];
  const chain = (table: string) => {
    const result = { data: tables[table] ?? null, error: null };
    const c: Record<string, unknown> = {};
    for (const m of ["select", "eq", "is", "order", "limit"]) c[m] = () => c;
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

function ctx(db: SupabaseClient, fetchImpl: typeof fetch, extra: Partial<TaskContext> = {}): TaskContext {
  return {
    db, siteId: "00000000-0000-0000-0000-000000000001", runId: "run", dryRun: false, signal: new AbortController().signal, cursor: {}, log: () => {}, params: {},
    env: ENV, fetch: fetchImpl, now: () => new Date("2026-11-25T08:00:00Z"), ...extra,
  };
}

const settings = { site_url: `${SITE}/`, gsc_site_url: "sc-domain:toptiertechservices.com", ga4_property_id: "412345678" };
const tokenOk = (url: string) => url.startsWith("https://oauth2.googleapis.com/token") ? json({ access_token: "t", expires_in: 3600 }) : null;

describe("gsc_sync job", () => {
  it("skips without a configured property", async () => {
    const { db } = fakeDb({ seo_settings: { ...settings, gsc_site_url: null } });
    expect((await gscSync(ctx(db, fetch))).status).toBe("skipped");
  });

  it("imports recent days first, then history, for all four row kinds", async () => {
    const { db, calls } = fakeDb({ seo_settings: settings }, {
      google_data_range: { gsc_first: "2026-11-01", gsc_last: "2026-11-20", ga4_first: null, ga4_last: null },
      ingest_gsc: (a: { p_rows: unknown[] }) => a.p_rows.length,
    });
    const requested: { startDate: string; endDate: string; dimensions: string[] }[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const t = tokenOk(url); if (t) return t;
      const body = JSON.parse(String(init!.body));
      requested.push(body);
      const keys = body.dimensions.map((d: string) => (d === "date" ? body.endDate : d === "device" ? "MOBILE" : d === "page" ? `${SITE}/contact` : "q"));
      return json({ rows: [{ keys, clicks: 1, impressions: 5, ctr: 0.2, position: 3 }] });
    }) as typeof fetch;

    const r = await gscSync(ctx(db, fetchImpl, { params: { max_ranges_per_run: 2, fresh: false } }));
    expect(r.status).toBe("succeeded");
    expect(requested.every((b) => (b as { dataState?: string }).dataState === "final")).toBe(true);
    // final data only: end = 25 Nov - 2 days; refresh the last 7 days; then the newest 30-day history chunk before 1 Nov
    expect([...new Set(requested.map((b) => `${b.startDate}..${b.endDate}`))]).toEqual(["2026-11-17..2026-11-23", "2026-10-02..2026-10-31"]);
    expect(requested.filter((b) => b.startDate === "2026-11-17").map((b) => b.dimensions.join("+"))).toEqual(["date+device", "date+page", "date+query", "date+query+page"]);
    const ingests = calls.filter((c) => c.fn === "ingest_gsc").map((c) => c.args.p_kind);
    expect(ingests).toEqual(["site", "page", "query", "query_page", "site", "page", "query", "query_page"]);
    expect(r.counts).toMatchObject({ ranges_done: 2, through: "2026-11-23" });
    expect(Number(r.counts!.ranges_remaining)).toBeGreaterThan(0);
    expect(calls.find((c) => c.fn === "record_api_usage")?.args).toMatchObject({ p_provider: "google_gsc", p_requests: 8 });
  });

  it("imports desktop and mobile positions for the keyword library, and a failure there does not fail the import", async () => {
    const { db, calls } = fakeDb({ seo_settings: settings, seo_keywords: [{ normalized: "ac repair dubai" }] }, {
      google_data_range: { gsc_first: "2025-01-01", gsc_last: "2026-11-20" },
      ingest_gsc: (a: { p_rows: unknown[] }) => a.p_rows.length,
      ingest_gsc_keyword_devices: (a: { p_rows: unknown[] }) => a.p_rows.length,
    });
    const requested: { startDate: string; endDate: string; dimensions: string[] }[] = [];
    let failDevices = false;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const t = tokenOk(String(input)); if (t) return t;
      const body = JSON.parse(String(init!.body));
      requested.push(body);
      if (body.dimensions.join("+") !== "date+query+device") return json({ rows: [] });
      if (failDevices) return json({ error: { message: "Quota exceeded" } }, 429);
      return json({ rows: [
        { keys: ["2026-11-20", "AC  Repair Dubai", "MOBILE"], clicks: 2, impressions: 40, ctr: 0.05, position: 9.4 },
        { keys: ["2026-11-20", "ac repair dubai", "DESKTOP"], clicks: 3, impressions: 30, ctr: 0.1, position: 4.2 },
        { keys: ["2026-11-20", "something else", "MOBILE"], clicks: 0, impressions: 5, ctr: 0, position: 30 },
      ] });
    }) as typeof fetch;
    const r = await gscSync(ctx(db, fetchImpl, { params: { max_ranges_per_run: 1 } }));
    const dev = requested.find((b) => b.dimensions.join("+") === "date+query+device")!;
    expect([dev.startDate, dev.endDate]).toEqual(["2026-10-28", "2026-11-24"]);   // the last 28 days
    expect(calls.find((c) => c.fn === "ingest_gsc_keyword_devices")?.args.p_rows).toEqual([
      { date: "2026-11-20", query: "AC  Repair Dubai", device: "MOBILE", clicks: 2, impressions: 40, position: 9.4 },
      { date: "2026-11-20", query: "ac repair dubai", device: "DESKTOP", clicks: 3, impressions: 30, position: 4.2 },
    ]);
    expect(r).toMatchObject({ status: "succeeded", counts: { keyword_device_rows: 2 } });

    failDevices = true;
    const f = await gscSync(ctx(db, fetchImpl, { params: { max_ranges_per_run: 1 } }));
    expect(f.status).toBe("succeeded");
    expect(String(f.counts!.keyword_devices_error)).toMatch(/Quota/);
    // device_days 0 turns the step off
    requested.length = 0;
    await gscSync(ctx(db, fetchImpl, { params: { max_ranges_per_run: 1, device_days: 0 } }));
    expect(requested.some((b) => b.dimensions.includes("device") && b.dimensions.includes("query"))).toBe(false);
    expect(keywordDeviceRows([], new Set(["x"]))).toEqual([]);
  });

  it("by default includes Google's preliminary days up to yesterday and records where they start", async () => {
    const { db, calls } = fakeDb({ seo_settings: settings }, {
      google_data_range: { gsc_first: "2025-01-01", gsc_last: "2026-11-20" },
      ingest_gsc: (a: { p_rows: unknown[] }) => a.p_rows.length,
    });
    const requested: { startDate: string; endDate: string; dataState: string; dimensions: string[] }[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const t = tokenOk(String(input)); if (t) return t;
      const body = JSON.parse(String(init!.body));
      requested.push(body);
      // Google reports the first incomplete day on date-grouped queries
      return json({ rows: [], metadata: { firstIncompleteDate: body.dimensions.includes("query") ? "2026-11-22" : "2026-11-23" } });
    }) as typeof fetch;
    const r = await gscSync(ctx(db, fetchImpl, { params: { max_ranges_per_run: 1 } }));
    expect(new Set(requested.map((b) => `${b.startDate}..${b.endDate} ${b.dataState}`))).toEqual(new Set(["2026-11-18..2026-11-24 all"]));
    expect(calls.find((c) => c.fn === "set_gsc_incomplete_from")?.args).toEqual({ p_date: "2026-11-22" });
    expect(r.counts).toMatchObject({ through: "2026-11-24", preliminary_from: "2026-11-22" });
    expect(r.summary).toMatch(/through 2026-11-24 \(preliminary from 2026-11-22\)/);
  });

  it("clears the preliminary marker when everything is final", async () => {
    const { db, calls } = fakeDb({ seo_settings: settings }, { google_data_range: { gsc_first: "2025-01-01", gsc_last: "2026-11-20" } });
    const fetchImpl = (async (input: RequestInfo | URL) => tokenOk(String(input)) ?? json({ rows: [] })) as typeof fetch;
    await gscSync(ctx(db, fetchImpl, { params: { max_ranges_per_run: 1 } }));
    expect(calls.find((c) => c.fn === "set_gsc_incomplete_from")?.args).toEqual({ p_date: null });
  });

  it("writes nothing on a dry run", async () => {
    const { db, calls } = fakeDb({ seo_settings: settings }, { google_data_range: { gsc_first: "2026-01-01", gsc_last: "2026-11-23" } });
    const fetchImpl = (async (input: RequestInfo | URL) => tokenOk(String(input)) ?? json({ rows: [] })) as typeof fetch;
    await gscSync(ctx(db, fetchImpl, { dryRun: true }));
    expect(calls.some((c) => c.fn === "ingest_gsc")).toBe(false);
    expect(calls.some((c) => c.fn === "set_gsc_incomplete_from")).toBe(false);
  });

  it("fails with a clear message when the Google key is missing", async () => {
    const { db } = fakeDb({ seo_settings: settings });
    await expect(gscSync(ctx(db, fetch, { env: {} }))).rejects.toThrow(/GOOGLE_SERVICE_ACCOUNT_JSON_B64/);
  });
});

describe("ga4_sync job", () => {
  it("imports landing-page rows by channel", async () => {
    const { db, calls } = fakeDb({ seo_settings: settings }, {
      google_data_range: { ga4_first: "2026-01-01", ga4_last: "2026-11-24" }, ingest_ga4: (a: { p_rows: unknown[] }) => a.p_rows.length,
    });
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const t = tokenOk(String(input)); if (t) return t;
      const body = JSON.parse(String(init!.body));
      expect(body.dateRanges).toEqual([{ startDate: "2026-11-22", endDate: "2026-11-24" }]);
      return json({
        dimensionHeaders: [{ name: "date" }, { name: "landingPage" }, { name: "sessionDefaultChannelGroup" }],
        metricHeaders: [{ name: "sessions" }, { name: "engagedSessions" }, { name: "totalUsers" }, { name: "keyEvents" }],
        rowCount: 1, rows: [{ dimensionValues: [{ value: "20261124" }, { value: "/" }, { value: "Organic Search" }], metricValues: [{ value: "5" }, { value: "4" }, { value: "5" }, { value: "1" }] }],
      });
    }) as typeof fetch;
    const r = await ga4Sync(ctx(db, fetchImpl, { params: { max_ranges_per_run: 1, key_events: false } }));
    expect(r.status).toBe("succeeded");
    expect(calls.find((c) => c.fn === "ingest_ga4")?.args.p_rows).toEqual([
      { date: "2026-11-24", landing_path: "/", channel_group: "Organic Search", sessions: 5, engaged_sessions: 4, total_users: 5, key_events: 1 },
    ]);
  });

  const landingReply = () => json({
    dimensionHeaders: [{ name: "date" }, { name: "landingPage" }, { name: "sessionDefaultChannelGroup" }],
    metricHeaders: [{ name: "sessions" }, { name: "engagedSessions" }, { name: "totalUsers" }, { name: "keyEvents" }], rowCount: 0, rows: [],
  });

  it("imports conversion events by landing page and event page, and what starts (not set) sessions", async () => {
    const { db, calls } = fakeDb({ seo_settings: settings }, {
      google_data_range: { ga4_first: "2026-01-01", ga4_last: "2026-11-24" },
      ga4_events_range: { first: "2025-07-25", last: "2026-11-24" },   // history complete: only the refresh range
      ingest_ga4: 0, ingest_ga4_events: (a: { p_rows: unknown[] }) => a.p_rows.length, ingest_ga4_notset: (a: { p_rows: unknown[] }) => a.p_rows.length,
    });
    const bodies: Record<string, unknown>[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const t = tokenOk(String(input)); if (t) return t;
      const body = JSON.parse(String(init!.body));
      bodies.push(body);
      const dims = body.dimensions.map((d: { name: string }) => d.name);
      if (dims.includes("sessionDefaultChannelGroup")) return landingReply();
      if (dims.includes("pagePath")) return json({
        dimensionHeaders: dims.map((name: string) => ({ name })), metricHeaders: [{ name: "eventCount" }], rowCount: 2,
        rows: [
          { dimensionValues: [{ value: "20261124" }, { value: "whatsapp_click" }, { value: "/services/ac-cleaning/" }, { value: "/services/ac-cleaning" }, { value: "true" }], metricValues: [{ value: "3" }] },
          { dimensionValues: [{ value: "20261124" }, { value: "phone_click" }, { value: "(not set)" }, { value: "/ar/%D8%AE%D8%AF%D9%85%D8%A7%D8%AA" }, { value: "false" }], metricValues: [{ value: "1" }] },
        ],
      });
      return json({
        dimensionHeaders: [{ name: "date" }, { name: "eventName" }], metricHeaders: [{ name: "eventCount" }, { name: "sessions" }], rowCount: 1,
        rows: [{ dimensionValues: [{ value: "20261124" }, { value: "user_engagement" }], metricValues: [{ value: "9" }, { value: "7" }] }],
      });
    }) as typeof fetch;
    const r = await ga4Sync(ctx(db, fetchImpl, { params: { max_ranges_per_run: 1 } }));
    expect(r.status).toBe("succeeded");
    expect(r.counts).toMatchObject({ key_event_rows: 3, key_event_ranges_done: 1, key_event_ranges_remaining: 0 });
    expect(calls.find((c) => c.fn === "ingest_ga4_events")?.args.p_rows).toEqual([
      { date: "2026-11-24", event_name: "whatsapp_click", landing_path: "/services/ac-cleaning", page_path: "/services/ac-cleaning", is_key_event: true, events: 3 },
      { date: "2026-11-24", event_name: "phone_click", landing_path: "(not set)", page_path: "/ar/خدمات", is_key_event: false, events: 1 },
    ]);
    expect(calls.find((c) => c.fn === "ingest_ga4_notset")?.args.p_rows).toEqual([{ date: "2026-11-24", event_name: "user_engagement", events: 9, sessions: 7 }]);
    const events = bodies.find((b) => (b.dimensions as { name: string }[]).some((d) => d.name === "pagePath"))!;
    expect(events.dimensionFilter).toEqual({ filter: { fieldName: "eventName", inListFilter: { values: KEY_EVENT_NAMES } } });
    expect(events.dateRanges).toEqual([{ startDate: "2026-11-22", endDate: "2026-11-24" }]);
    const notSet = bodies.find((b) => (b.dimensions as { name: string }[]).length === 2)!;
    expect(notSet.dimensionFilter).toEqual({ filter: { fieldName: "landingPage", stringFilter: { matchType: "EXACT", value: "(not set)" } } });
  });

  it("keeps the landing-page import when the key-event report fails", async () => {
    const { db, calls } = fakeDb({ seo_settings: settings }, {
      google_data_range: { ga4_first: "2026-01-01", ga4_last: "2026-11-24" }, ga4_events_range: { first: null, last: null }, ingest_ga4: 0,
    });
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const t = tokenOk(String(input)); if (t) return t;
      const body = JSON.parse(String(init!.body));
      if (body.dimensionFilter) return json({ error: { code: 400, message: "Field isKeyEvent is not a valid dimension." } }, 400);
      return landingReply();
    }) as typeof fetch;
    const r = await ga4Sync(ctx(db, fetchImpl, { params: { max_ranges_per_run: 1 } }));
    expect(r.status).toBe("succeeded");
    expect(r.counts?.key_events_error).toMatch(/isKeyEvent/);
    expect(r.summary).toMatch(/key events failed/);
    expect(calls.some((c) => c.fn === "ingest_ga4_events")).toBe(false);
    expect(calls.some((c) => c.fn === "record_api_usage")).toBe(true);
  });

  it("maps event rows and (not set) rows", () => {
    expect(ga4EventRowsFor([{ date: "20261101", eventName: "form_submit", landingPage: "", pagePath: "/contact?x=1", isKeyEvent: "true", eventCount: "2" }]))
      .toEqual([{ date: "2026-11-01", event_name: "form_submit", landing_path: "(not set)", page_path: "/contact", is_key_event: true, events: 2 }]);
    expect(ga4NotSetRowsFor([{ date: "20261101", eventName: "session_start", eventCount: "4", sessions: "4" }]))
      .toEqual([{ date: "2026-11-01", event_name: "session_start", events: 4, sessions: 4 }]);
  });
});

describe("index_inspection job", () => {
  const sitemapXml = `<urlset><url><loc>${SITE}/</loc></url><url><loc>${SITE}/ar</loc></url></urlset>`;

  it("imports the sitemap and inspects the oldest-checked pages", async () => {
    const pages = [{ id: "p1", url: `${SITE}/` }, { id: "p2", url: `${SITE}/ar` }];
    const { db, calls } = fakeDb({ seo_settings: settings, seo_pages: pages }, { ingest_sitemap: { added: 2, removed: 0 } });
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `${SITE}/sitemap.xml`) return new Response(sitemapXml, { status: 200 });
      const t = tokenOk(url); if (t) return t;
      return json({ inspectionResult: { indexStatusResult: { verdict: "PASS", coverageState: "Submitted and indexed" } } });
    }) as typeof fetch;
    const r = await indexInspection(ctx(db, fetchImpl, { params: { pause_ms: 0 } }));
    expect(r.status).toBe("succeeded");
    expect(r.counts).toMatchObject({ sitemap_urls: 2, sitemap_added: 2, inspected: 2 });
    expect(calls.filter((c) => c.fn === "record_url_inspection").map((c) => c.args.p_page_id)).toEqual(["p1", "p2"]);
  });

  it("refuses a sitemap redirect or a sitemap on another host, and still inspects pages", async () => {
    const { db, calls } = fakeDb({ seo_settings: settings, seo_pages: [{ id: "p1", url: `${SITE}/` }] });
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `${SITE}/sitemap.xml`) return new Response(null, { status: 301, headers: { location: "https://evil.example/sitemap.xml" } });
      const t = tokenOk(url); if (t) return t;
      return json({ inspectionResult: { indexStatusResult: { verdict: "PASS" } } });
    }) as typeof fetch;
    const r = await indexInspection(ctx(db, fetchImpl, { params: { pause_ms: 0 } }));
    expect(r.status).toBe("partial");
    expect(r.errors).toEqual([{ step: "sitemap", message: `${SITE}/sitemap.xml returned HTTP 301` }]);
    expect(calls.some((c) => c.fn === "ingest_sitemap")).toBe(false);
    expect(r.counts).toMatchObject({ inspected: 1 });
  });

  it("stops inspecting after three consecutive failures", async () => {
    const pages = Array.from({ length: 6 }, (_, i) => ({ id: `p${i}`, url: `${SITE}/p${i}` }));
    const { db } = fakeDb({ seo_settings: settings, seo_pages: pages }, { ingest_sitemap: { added: 0, removed: 0 } });
    let inspections = 0;
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `${SITE}/sitemap.xml`) return new Response(sitemapXml, { status: 200 });
      const t = tokenOk(url); if (t) return t;
      inspections++;
      return json({ error: { message: "Permission denied" } }, 403);
    }) as typeof fetch;
    const r = await indexInspection(ctx(db, fetchImpl, { params: { pause_ms: 0 } }));
    expect(inspections).toBe(3);
    expect(r.status).toBe("partial");
    expect(r.errors!.at(-1)).toEqual({ step: "inspection", message: "Stopped after 3 consecutive failures" });
  });
});

describe("preliminary Search Console note", () => {
  it("labels ranges that reach Google's preliminary days only", async () => {
    const { preliminaryNote } = await import("@/lib/format");
    expect(preliminaryNote("2026-12-06", "2026-12-07")).toMatch(/preliminary/);
    expect(preliminaryNote("2026-12-06", "2026-12-06")).toMatch(/preliminary/);
    expect(preliminaryNote("2026-12-06", "2026-12-05")).toBeNull();
    expect(preliminaryNote(null, "2026-12-07")).toBeNull();
  });
});
