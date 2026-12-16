import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { classifyIndexState, validIndexNowKey } from "@/lib/seo/index-submit";
import { indexNowKeyVar, indexSubmit } from "@/lib/runner/jobs/index-submit";
import type { TaskContext } from "@/lib/runner/tasks";

const SITE = "https://www.toptiertechservices.com";
const KEY = "a85bbfcf40344e9995002bbdec5aec9b";

describe("classifying unindexed pages", () => {
  it("submits pages a crawl can help", () => {
    for (const c of ["Discovered - currently not indexed", "Crawled - currently not indexed", "URL is unknown to Google", null]) {
      expect(classifyIndexState(c, "NEUTRAL").action, String(c)).toBe("submit");
    }
  });

  it("asks for a fix when the page itself is the problem", () => {
    const cases: [string, RegExp][] = [
      ["Excluded by 'noindex' tag", /noindex/], ["Blocked by robots.txt", /robots/], ["Page with redirect", /redirect/i],
      ["Not found (404)", /404/], ["Soft 404", /Soft 404/], ["Server error (5xx)", /Server/],
      ["Duplicate, Google chose different canonical than user", /canonical/], ["Alternate page with proper canonical tag", /canonical/],
      ["Blocked due to access forbidden (403)", /Access/],
    ];
    for (const [c, re] of cases) {
      const a = classifyIndexState(c, "NEUTRAL");
      expect(a.action, c).toBe("fix");
      expect(a.reason, c).toMatch(re);
    }
  });

  it("validates IndexNow keys", () => {
    expect(validIndexNowKey(KEY)).toBe(true);
    expect(validIndexNowKey("short")).toBe(false);
    expect(validIndexNowKey("has spaces in it")).toBe(false);
    expect(validIndexNowKey(undefined)).toBe(false);
  });
});

// ------------------------------------------------------------------ job with fakes

interface Op { table: string; op: string; payload?: unknown }
function fakeDb(tables: Record<string, unknown>) {
  const ops: Op[] = [];
  const rpcCalls: { fn: string; args: unknown }[] = [];
  const chain = (table: string) => {
    let result: { data: unknown; error: unknown } = { data: tables[table] ?? null, error: null };
    const c: Record<string, unknown> = {};
    for (const m of ["select", "eq", "neq", "is", "not", "gte", "order", "limit"]) c[m] = () => c;
    c.insert = (payload: unknown) => { ops.push({ table, op: "insert", payload }); result = { data: null, error: null }; return c; };
    c.maybeSingle = async () => ({ data: Array.isArray(result.data) ? result.data[0] ?? null : result.data, error: null });
    c.then = (res: (v: unknown) => unknown) => Promise.resolve(result).then(res);
    return c;
  };
  const db = { from: chain, rpc: async (fn: string, args: unknown) => { rpcCalls.push({ fn, args }); return { data: null, error: null }; } } as unknown as SupabaseClient;
  return { db, ops, rpcCalls };
}

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const ENV = {
  GOOGLE_SERVICE_ACCOUNT_JSON_B64: Buffer.from(JSON.stringify({ client_email: "sa@p.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }) })).toString("base64"),
  INDEXNOW_KEY: KEY,
};

const pages = [
  { id: "p1", url: `${SITE}/services/ac-maintenance-dubai`, index_verdict: "NEUTRAL", index_coverage_state: "Discovered - currently not indexed" },
  { id: "p2", url: `${SITE}/ar/%D8%AE%D8%AF%D9%85%D8%A7%D8%AA`, index_verdict: "NEUTRAL", index_coverage_state: "Crawled - currently not indexed" },
  { id: "p3", url: `${SITE}/old-page`, index_verdict: "NEUTRAL", index_coverage_state: "Page with redirect" },
  { id: "p4", url: `${SITE}/blog/x`, index_verdict: "NEUTRAL", index_coverage_state: "URL is unknown to Google" },
];
const tables = (extra: Record<string, unknown> = {}) => ({
  seo_settings: { site_url: `${SITE}/`, gsc_site_url: "sc-domain:toptiertechservices.com", ga4_property_id: null },
  seo_pages: pages, index_submissions: [{ page_id: "p4" }], sitemap_snapshots: [{ sitemap_urls: [`${SITE}/sitemap.xml`] }], ...extra,
});

function fakeFetch(handler: (url: string, init: RequestInit) => Response | null) {
  const calls: { url: string; method: string; body: unknown; auth: string | null }[] = [];
  const f = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const body = init.body ? (String(init.body).startsWith("{") ? JSON.parse(String(init.body)) : String(init.body)) : null;
    calls.push({ url, method: init.method ?? "GET", body, auth: new Headers(init.headers).get("authorization") });
    const r = handler(url, init);
    if (!r) throw new Error(`unexpected fetch ${url}`);
    return r;
  }) as typeof fetch;
  return { f, calls };
}
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
const google = (sitemapStatus = 204) => (url: string): Response | null => {
  if (url.startsWith("https://oauth2.googleapis.com/token")) return json({ access_token: "tok", expires_in: 3600 });
  if (url.includes("/sitemaps/")) return sitemapStatus === 204 ? new Response(null, { status: 204 }) : json({ error: { message: "User does not have sufficient permission" } }, sitemapStatus);
  return null;
};

function ctx(db: SupabaseClient, f: typeof fetch, extra: Partial<TaskContext> = {}): TaskContext {
  return { db, siteId: "00000000-0000-0000-0000-000000000001", runId: "run-1", dryRun: false, signal: new AbortController().signal, cursor: {}, log: () => {}, params: {}, env: ENV, fetch: f,
    now: () => new Date("2026-11-30T04:00:00Z"), ...extra };
}

describe("index_submit job", () => {
  it("resubmits the sitemap with the write scope and sends only submittable, not recently sent pages to IndexNow", async () => {
    const { db, ops } = fakeDb(tables());
    const { f, calls } = fakeFetch((url) => google()(url)
      ?? (url === `${SITE}/${KEY}.txt` ? new Response(KEY + "\n") : url === "https://api.indexnow.org/indexnow" ? new Response("", { status: 202 }) : null));
    const r = await indexSubmit(ctx(db, f));
    expect(r.status).toBe("succeeded");
    expect(r.counts).toMatchObject({ not_indexed: 4, needs_fix: 1, to_submit: 2, skipped_recently_sent: 1, indexnow_sent: 2 });

    const token = calls.find((c) => c.url.startsWith("https://oauth2"))!;
    const assertion = new URLSearchParams(String(token.body)).get("assertion")!;
    expect(JSON.parse(Buffer.from(assertion.split(".")[1], "base64url").toString()).scope).toBe("https://www.googleapis.com/auth/webmasters");
    const sm = calls.find((c) => c.url.includes("/sitemaps/"))!;
    expect(sm.method).toBe("PUT");
    expect(sm.url).toBe(`https://searchconsole.googleapis.com/webmasters/v3/sites/sc-domain%3Atoptiertechservices.com/sitemaps/${encodeURIComponent(`${SITE}/sitemap.xml`)}`);
    expect(calls.some((c) => c.url.includes("indexing.googleapis.com"))).toBe(false); // never the Indexing API

    const inow = calls.find((c) => c.url.includes("indexnow"))!;
    expect(inow.body).toEqual({ host: "www.toptiertechservices.com", key: KEY, keyLocation: `${SITE}/${KEY}.txt`, urlList: [pages[0].url, pages[1].url] });

    const rows = ops.find((o) => o.table === "index_submissions")!.payload as { page_id: string | null; channel: string; status: string; run_id: string }[];
    expect(rows.map((x) => [x.page_id, x.channel, x.status])).toEqual([[null, "google_sitemap", "sent"], ["p1", "indexnow", "sent"], ["p2", "indexnow", "sent"]]);
    expect(rows.every((x) => x.run_id === "run-1")).toBe(true);
    expect(ops.find((o) => o.table === "activity_logs")!.payload).toMatchObject({ actor_type: "system", action: "indexing.submitted" });
  });

  it("does not use IndexNow when the key file on the website does not match", async () => {
    const { db, ops } = fakeDb(tables());
    const { f, calls } = fakeFetch((url) => google()(url) ?? (url.endsWith(".txt") ? new Response("other-key") : null));
    const r = await indexSubmit(ctx(db, f));
    expect(r.status).toBe("partial");
    expect((r.errors?.[0] as { message: string }).message).toMatch(/key file .* does not contain INDEXNOW_KEY/);
    expect(calls.some((c) => c.url.includes("api.indexnow.org"))).toBe(false);
    expect((ops[0].payload as unknown[]).length).toBe(1); // only the sitemap row
  });

  it("explains a Search Console permission error and records the failure", async () => {
    const { db, ops } = fakeDb(tables());
    const { f } = fakeFetch((url) => google(403)(url) ?? (url.endsWith(".txt") ? new Response(KEY) : url.includes("indexnow") ? new Response("", { status: 200 }) : null));
    const r = await indexSubmit(ctx(db, f));
    expect(r.status).toBe("partial");
    expect((r.errors?.[0] as { message: string }).message).toMatch(/Full \(or Owner\) permission/);
    const rows = ops[0].payload as { channel: string; status: string; http_status: number }[];
    expect(rows[0]).toMatchObject({ channel: "google_sitemap", status: "failed", http_status: 403 });
    expect(r.counts).toMatchObject({ indexnow_sent: 2 });
  });

  it("records rejected IndexNow batches as failed", async () => {
    const { db, ops } = fakeDb(tables({ index_submissions: [] }));
    const { f } = fakeFetch((url) => google()(url) ?? (url.endsWith(".txt") ? new Response(KEY) : url.includes("indexnow") ? new Response("", { status: 422 }) : null));
    const r = await indexSubmit(ctx(db, f));
    expect((r.errors?.[0] as { message: string }).message).toMatch(/do not belong to the host/);
    const rows = (ops[0].payload as { channel: string; status: string }[]).filter((x) => x.channel === "indexnow");
    expect(rows).toHaveLength(3);
    expect(rows.every((x) => x.status === "failed")).toBe(true);
  });

  it("dry runs submit nothing and write nothing", async () => {
    const { db, ops } = fakeDb(tables());
    const { f, calls } = fakeFetch((url) => (url.endsWith(".txt") ? new Response(KEY) : null));
    const r = await indexSubmit(ctx(db, f, { dryRun: true }));
    expect(r.summary).toMatch(/^Dry run: would resubmit .* send 2 page/);
    expect(calls.map((c) => c.url)).toEqual([`${SITE}/${KEY}.txt`]);
    expect(ops).toEqual([]);
  });

  it("uses each website's own IndexNow key", async () => {
    expect(indexNowKeyVar("top-tier")).toBe("INDEXNOW_KEY");
    expect(indexNowKeyVar(null)).toBe("INDEXNOW_KEY");
    expect(indexNowKeyVar("rapid-plumbers-dubai")).toBe("INDEXNOW_KEY_RAPID_PLUMBERS_DUBAI");
    expect(indexNowKeyVar("ac-experts-dubai")).toBe("INDEXNOW_KEY_AC_EXPERTS_DUBAI");

    const RAPID = "https://rapidplumbersdubai.com", RKEY = "b6bc550bd86049f68a08d7cedfd9a438";
    const rapidTables = tables({
      companies: { id: "00000000-0000-0000-0000-000000000002", slug: "rapid-plumbers-dubai" },
      seo_settings: { site_url: `${RAPID}/`, gsc_site_url: "sc-domain:rapidplumbersdubai.com", ga4_property_id: null },
      seo_pages: [{ id: "r1", url: `${RAPID}/services/leak-detection`, index_verdict: "NEUTRAL", index_coverage_state: "Discovered - currently not indexed" }],
      index_submissions: [], sitemap_snapshots: [],
    });
    const handler = (url: string) => google()(url)
      ?? (url === `${RAPID}/${RKEY}.txt` ? new Response(RKEY) : url === "https://api.indexnow.org/indexnow" ? new Response("", { status: 200 }) : null);

    // only Top Tier's key is set: the job says which variable is missing and never sends Top Tier's key for this site
    const missing = fakeFetch(handler);
    const r1 = await indexSubmit(ctx(fakeDb(rapidTables).db, missing.f, { siteId: "00000000-0000-0000-0000-000000000002" }));
    expect(r1.errors).toEqual(expect.arrayContaining([{ step: "indexnow", message: "INDEXNOW_KEY_RAPID_PLUMBERS_DUBAI is not set (8-128 letters, digits or dashes)" }]));
    expect(missing.calls.some((c) => c.url.includes("indexnow") || c.url.endsWith(".txt"))).toBe(false);

    const sent = fakeFetch(handler);
    await indexSubmit(ctx(fakeDb(rapidTables).db, sent.f, { siteId: "00000000-0000-0000-0000-000000000002", env: { ...ENV, INDEXNOW_KEY_RAPID_PLUMBERS_DUBAI: RKEY } }));
    expect(sent.calls.find((c) => c.url.includes("indexnow"))!.body).toEqual({ host: "rapidplumbersdubai.com", key: RKEY, keyLocation: `${RAPID}/${RKEY}.txt`, urlList: [`${RAPID}/services/leak-detection`] });
  });
});
