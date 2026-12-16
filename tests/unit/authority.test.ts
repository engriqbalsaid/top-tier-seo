import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { bareDomain, keywordMetrics, keywordSuggestions, linkingDomains, linkPageOf, linkPages, MOZ_ENDPOINT, MozApiError, MozShapeError, pick, siteMetrics } from "@/lib/moz/client";
import { positionOf, serperSearch, serperTopResults } from "@/lib/serp/serper";
import { MIN_IDEA_SEARCHES, mozIdeaRows, mozWeekly } from "@/lib/runner/jobs/moz-weekly";
import { rankTracking } from "@/lib/runner/jobs/rank-tracking";
import type { TaskContext } from "@/lib/runner/tasks";

const SITE = "https://www.toptiertechservices.com/";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
type Rpc = { method: string; params: { data: Record<string, unknown> } };

/** Fake Moz endpoint: answers by JSON-RPC method and records every request. */
function fakeMoz(handlers: Record<string, (data: Record<string, unknown>) => unknown>) {
  const requests: { headers: Headers; body: Rpc }[] = [];
  const fetchImpl = (async (url: RequestInfo | URL, init?: RequestInit) => {
    expect(String(url)).toBe(MOZ_ENDPOINT);
    const body = JSON.parse(String(init!.body)) as Rpc;
    requests.push({ headers: new Headers(init!.headers), body });
    const h = handlers[body.method];
    if (!h) return json({ jsonrpc: "2.0", error: { code: -32601, message: "Method not found" } });
    const result = h(body.params.data) as { __error?: { code: number; message: string } };
    if (result?.__error) return json({ jsonrpc: "2.0", id: 1, error: result.__error });
    return json({ jsonrpc: "2.0", id: 1, result });
  }) as typeof fetch;
  return { fetchImpl, requests };
}

describe("Moz client", () => {
  it("sends JSON-RPC with the token header and reads site metrics", async () => {
    const { fetchImpl, requests } = fakeMoz({
      "data.site.metrics.fetch": () => ({ site_metrics: { domain_authority: 21, page_authority: 30, spam_score: 2, root_domains_to_root_domain: 57, external_pages_to_root_domain: 900 } }),
    });
    let rows = 0;
    const m = await siteMetrics({ token: "secret-token", fetchImpl, onRows: (n) => { rows += n; } }, "toptiertechservices.com");
    expect(m).toMatchObject({ domain_authority: 21, spam_score: 2, linking_root_domains: 57, external_links: 900 });
    expect(rows).toBe(1);
    expect(requests[0].headers.get("x-moz-token")).toBe("secret-token");
    // Moz rejects request IDs with anything but letters, digits and hyphens (error -32654)
    expect(String((requests[0].body as unknown as { id: string }).id)).toMatch(/^[A-Za-z0-9-]+$/);
    expect(requests[0].body).toMatchObject({ jsonrpc: "2.0", method: "data.site.metrics.fetch", params: { data: { site_query: { query: "toptiertechservices.com", scope: "domain" } } } });
  });

  it("explains an unexpected response shape by listing the fields Moz returned", async () => {
    const { fetchImpl } = fakeMoz({ "data.site.metrics.fetch": () => ({ something_else: { a: 1 } }) });
    await expect(siteMetrics({ token: "t", fetchImpl }, "x.com")).rejects.toThrow(MozShapeError);
    await expect(siteMetrics({ token: "t", fetchImpl }, "x.com")).rejects.toThrow(/something_else/);
  });

  it("surfaces Moz errors with their message and code", async () => {
    const fetchImpl = (async () => json({ jsonrpc: "2.0", error: { code: 401, message: "Invalid token" } })) as unknown as typeof fetch;
    await expect(siteMetrics({ token: "bad", fetchImpl }, "x.com")).rejects.toThrow(MozApiError);
    await expect(siteMetrics({ token: "bad", fetchImpl }, "x.com")).rejects.toThrow(/Invalid token \(code 401\)/);
  });

  it("pages through linking domains and says whether the list is complete", async () => {
    const all = Array.from({ length: 120 }, (_, i) => ({ root_domain: `site${i}.ae`, domain_authority: 100 - i, spam_score: 1 }));
    const { fetchImpl, requests } = fakeMoz({
      "data.site.linking-domain.list": (d) => {
        const off = d.offset as { limit: number; token?: string };
        const start = off.token ? Number(off.token) : 0;
        const page = all.slice(start, start + Number(off.limit));
        return { linking_domains: page, offset: { token: start + page.length < all.length ? String(start + page.length) : null } };
      },
    });
    const full = await linkingDomains({ token: "t", fetchImpl }, "toptiertechservices.com", 1000);
    expect(full.items.length).toBe(120);
    expect(full.complete).toBe(true);
    expect(requests.length).toBe(3);
    const capped = await linkingDomains({ token: "t", fetchImpl }, "toptiertechservices.com", 70);
    expect([capped.items.length, capped.complete]).toEqual([70, false]);
    expect(capped.items[0]).toEqual({ domain: "site0.ae", domain_authority: 100, spam_score: 1, links_count: null });
    // Moz API v3: sort under options, page size and cursor under offset
    expect(requests[0].body.params.data).toEqual({ site_query: { query: "toptiertechservices.com", scope: "domain" }, options: { sort: "source_domain_authority" }, offset: { limit: 50 } });
    expect(requests[1].body.params.data.offset).toEqual({ limit: 50, token: "50" });
  });

  it("still follows a top-level next_token", async () => {
    const { fetchImpl, requests } = fakeMoz({
      "data.site.linking-domain.list": (d) => (d.offset as { token?: string }).token
        ? { linking_domains: [{ root_domain: "b.ae" }] } : { linking_domains: [{ root_domain: "a.ae" }], next_token: "p2" },
    });
    const r = await linkingDomains({ token: "t", fetchImpl }, "x.com", 100, 1);
    expect([r.items.map((i) => i.domain), r.complete, requests.length]).toEqual([["a.ae", "b.ae"], true, 2]);
  });

  it("lists the pages linking to a site, one per linking site, with paging", async () => {
    const row = (i: number) => ({
      source_site_metrics: { page: `blog${i}.ae/best-ac-companies`, root_domain: `blog${i}.ae`, title: ` Best AC companies ${i} `, domain_authority: 50 - i, page_authority: 30, spam_score: 1 },
      target_site_metrics: { page: "rival.ae/ac-repair" }, anchor_text: "Rival AC", nofollow: i % 2 === 1,
      date_first_seen: "2026-01-05", date_last_seen: "2026-11-20T00:00:00Z", date_disappeared: "",
    });
    const { fetchImpl, requests } = fakeMoz({
      "data.site.link.list": (d) => {
        const off = d.offset as { limit: number; token?: string };
        const start = off.token ? Number(off.token) : 0;
        const page = Array.from({ length: Math.min(off.limit, 7 - start) }, (_, k) => row(start + k));
        return { links: page, offset: { token: start + page.length < 7 ? String(start + page.length) : "" } };
      },
    });
    let rows = 0;
    const pages = await linkPages({ token: "t", fetchImpl, onRows: (n) => { rows += n; } }, "rival.ae", 100, 3);
    expect(pages).toHaveLength(7);
    expect(requests).toHaveLength(3);
    expect(rows).toBe(7);
    expect(requests[0].body).toMatchObject({ method: "data.site.link.list", params: { data: {
      site_query: { query: "rival.ae", scope: "domain" },
      options: { scope: "domain", sort: "source_domain_authority", filters: ["external", "not_deleted"] }, offset: { limit: 3 } } } });
    expect(requests[2].body.params.data.offset).toEqual({ limit: 3, token: "6" });
    expect(pages[1]).toEqual({
      source_url: "https://blog1.ae/best-ac-companies", source_domain: "blog1.ae", source_title: "Best AC companies 1", target_url: "https://rival.ae/ac-repair",
      anchor_text: "Rival AC", nofollow: true, domain_authority: 49, page_authority: 30, spam_score: 1, first_seen: "2026-01-05", last_seen: "2026-11-20",
    });
    expect(await linkPages({ token: "t", fetchImpl }, "rival.ae", 2)).toHaveLength(2);
  });

  it("reads link rows with flat field names and drops rows without a page", () => {
    expect(linkPageOf({ source_url: "http://www.Dir.ae/listing/1", source_domain_authority: "22", anchor_text: "", nofollow: "true" })).toMatchObject({
      source_url: "http://www.Dir.ae/listing/1", source_domain: "dir.ae", domain_authority: 22, anchor_text: null, nofollow: true, target_url: null, first_seen: null });
    expect(linkPageOf({ source_site_metrics: { title: "no page" } })).toBeNull();
    expect(linkPageOf("x")).toBeNull();
    expect(linkPageOf({ source_site_metrics: { page: "a.ae/" + "x".repeat(3000) } })?.source_url).toHaveLength(2000);
  });

  it("fails loudly when link rows cannot be read", async () => {
    const { fetchImpl } = fakeMoz({ "data.site.link.list": () => ({ links: [{ weird: { x: 1 } }] }) });
    await expect(linkPages({ token: "t", fetchImpl }, "x.com", 10)).rejects.toThrow(/Moz link list: 1 rows but no source page found/);
    const empty = fakeMoz({ "data.site.link.list": () => ({ nothing: [] }) });
    await expect(linkPages({ token: "t", fetchImpl: empty.fetchImpl }, "x.com", 10)).rejects.toThrow(/Moz link list: no list in \{nothing\}/);
  });

  it("accepts the alternative field names Moz uses", async () => {
    const { fetchImpl } = fakeMoz({
      "data.site.linking-domain.list": () => ({ results: [{ domain: "https://www.Dir.ae/path", site_metrics: { domain_authority: "33" } }] }),
      "data.keyword.metrics.fetch": () => ({ keyword_metrics: { volume: 1300, difficulty: 41, organic_ctr: 0.7, priority: 60 } }),
    });
    expect((await linkingDomains({ token: "t", fetchImpl }, "x.com", 10)).items).toEqual([{ domain: "dir.ae", domain_authority: 33, spam_score: null, links_count: null }]);
    expect(await keywordMetrics({ token: "t", fetchImpl }, "ac repair dubai", "en-US")).toEqual({ volume: 1300, difficulty: 41, organic_ctr: 0.7, priority: 60 });
  });

  it("reads rows where the domain is nested one level down", async () => {
    const { fetchImpl } = fakeMoz({
      "data.site.linking-domain.list": () => ({ linking_domains: [{ source: { root_domain: "Dir.ae", domain_authority: 41, spam_score: 2 }, links: 3 }] }),
    });
    expect((await linkingDomains({ token: "t", fetchImpl }, "x.com", 10)).items).toEqual([{ domain: "dir.ae", domain_authority: 41, spam_score: 2, links_count: 3 }]);
  });

  it("fails loudly, naming the fields, when no row can be read", async () => {
    const { fetchImpl } = fakeMoz({ "data.site.linking-domain.list": () => ({ linking_domains: [{ weird: { x: 1 }, n: 5 }, { weird: { x: 2 }, n: 6 }] }) });
    await expect(linkingDomains({ token: "t", fetchImpl }, "x.com", 10)).rejects.toThrow(MozShapeError);
    await expect(linkingDomains({ token: "t", fetchImpl }, "x.com", 10)).rejects.toThrow(/2 rows but no domain field found; a row looks like \{weird, n\} with nested weird: \{x\}/);
  });

  it("normalises domains and numbers", () => {
    expect(bareDomain("https://www.TopTierTechServices.com/services?x=1")).toBe("toptiertechservices.com");
    expect(pick({ a: "12.5", b: 3 }, ["x", "a"])).toBe(12.5);
    expect(pick({ a: "" }, ["a"])).toBeNull();
    expect(pick(null, ["a"])).toBeNull();
  });
});

describe("Moz keyword suggestions", () => {
  it("reads suggestions in the shapes Moz may use, and counts rows", async () => {
    const { fetchImpl, requests } = fakeMoz({
      "data.keyword.suggestions.list": () => ({ suggestions: [{ keyword: "ac repair dubai marina", relevance: 0.9 }, { serp_query: { keyword: "ac service dubai" } }, "ac maintenance dubai", { other: 1 }] }),
    });
    let rows = 0;
    const s = await keywordSuggestions({ token: "t", fetchImpl, onRows: (n) => { rows += n; } }, "ac repair dubai", "en-US", 10);
    expect(s).toEqual([{ keyword: "ac repair dubai marina", relevance: 0.9 }, { keyword: "ac service dubai", relevance: null }, { keyword: "ac maintenance dubai", relevance: null }]);
    expect(rows).toBe(4);
    expect(requests[0].body.params.data).toMatchObject({ serp_query: { keyword: "ac repair dubai", locale: "en-US" }, page: { limit: 10 } });
  });

  it("says what Moz returned when the shape is unknown", async () => {
    const { fetchImpl } = fakeMoz({ "data.keyword.suggestions.list": () => ({ something: [] }) });
    await expect(keywordSuggestions({ token: "t", fetchImpl }, "x", "en-US", 5)).rejects.toThrow(MozShapeError);
  });

  it("keeps only new ideas with enough searches, once each, and never invents a volume", () => {
    const rows = mozIdeaRows([
      { keyword: "AC  Repair Marina", volume: 50, difficulty: 120 },
      { keyword: "ac repair marina", volume: 50, difficulty: 20 },
      { keyword: "tiny", volume: MIN_IDEA_SEARCHES - 1, difficulty: 1 },
      { keyword: "no data", volume: null, difficulty: null },
      { keyword: "ac repair dubai", volume: 900, difficulty: 30 },
    ], new Set(["ac repair dubai|en"]), "en", "en-US", "seed");
    expect(rows).toEqual([expect.objectContaining({ keyword: "ac repair marina", normalized: "ac repair marina", source: "moz", market: "en-US", avg_monthly_searches: 50, difficulty: 100 })]);
    expect(mozIdeaRows([{ keyword: "x y", volume: 20, difficulty: 5 }], new Set(), "en", "weird", "s")[0].market).toBeNull();
  });
});

describe("Serper", () => {
  it("returns organic results and SERP features for Dubai", async () => {
    let sent: Record<string, unknown> = {};
    const fetchImpl = (async (_: RequestInfo | URL, init?: RequestInit) => {
      sent = JSON.parse(String(init!.body));
      expect(new Headers(init!.headers).get("x-api-key")).toBe("k");
      return json({ organic: [{ position: 1, link: "https://rival.ae/" }, { position: 4, link: "https://www.toptiertechservices.com/services/ac" }], places: [{}], peopleAlsoAsk: [] });
    }) as typeof fetch;
    const page = await serperSearch({ apiKey: "k", fetchImpl }, "صيانة مكيفات", "ar");
    expect(sent).toMatchObject({ q: "صيانة مكيفات", gl: "ae", hl: "ar", num: 10 });
    expect(sent).not.toHaveProperty("page");
    expect(page.features).toEqual(["local_pack"]);
    expect(positionOf(page.organic, "toptiertechservices.com")?.position).toBe(4);
    expect(positionOf(page.organic, "www.rival.ae")?.position).toBe(1);
    expect(positionOf(page.organic, "val.ae")).toBeNull(); // suffix of another domain is not a match
  });

  it("reads several result pages with absolute positions", async () => {
    const pagesSent: unknown[] = [];
    const ten = (prefix: string) => Array.from({ length: 10 }, (_, i) => ({ position: i + 1, link: `https://${prefix}${i}.ae/` }));
    const fetchImpl = (async (_: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init!.body));
      pagesSent.push(body.page ?? 1);
      if ((body.page ?? 1) === 1) return json({ organic: ten("a"), answerBox: {} });
      if (body.page === 2) return json({ organic: [...ten("b").slice(0, 3), { position: 4, link: "https://www.toptiertechservices.com/x" }, ...ten("c").slice(4)] });
      // short last page, already numbered 21+
      return json({ organic: ten("d").slice(0, 3).map((r, i) => ({ ...r, position: 21 + i })).concat([{ position: 24, link: "https://rival.ae/" }]) });
    }) as typeof fetch;
    let requests = 0;
    const page = await serperTopResults({ apiKey: "k", fetchImpl }, "ac repair dubai", "en", 5, () => { requests++; });
    expect(pagesSent).toEqual([1, 2, 3]); // stops after the short page 3
    expect(requests).toBe(3);
    expect(page.features).toEqual(["answer_box"]);
    expect(page.organic).toHaveLength(24);
    expect(positionOf(page.organic, "toptiertechservices.com")?.position).toBe(14);
    expect(positionOf(page.organic, "rival.ae")?.position).toBe(24);
  });
});

// ------------------------------------------------------------------ jobs

interface Call { fn: string; args: Record<string, unknown> }
function fakeDb(tables: Record<string, unknown>, rpc: Record<string, unknown> = {}) {
  const calls: Call[] = [];
  const chain = (t: string) => {
    const result: { data: unknown; error: null } = { data: tables[t] ?? null, error: null };
    const c: Record<string, unknown> = {};
    for (const m of ["select", "is", "or", "order", "limit", "gte"]) c[m] = () => c;
    // eq filters array rows that have the column (rows without it pass), so one table can answer different queries
    c.eq = (k: string, v: unknown) => {
      if (Array.isArray(result.data)) result.data = (result.data as Record<string, unknown>[]).filter((r) => !(k in r) || r[k] === v);
      return c;
    };
    c.update = (p: Record<string, unknown>) => { c.in = (_k: string, ids: string[]) => { calls.push({ fn: `update:${t}`, args: { ...p, ids } }); return c; }; return c; };
    c.upsert = (rows: unknown, opts: unknown) => { calls.push({ fn: `upsert:${t}`, args: { rows, opts } }); return c; };
    c.insert = (row: unknown) => { calls.push({ fn: `insert:${t}`, args: { row } }); return c; };
    c.maybeSingle = async () => result;
    c.then = (res: (v: unknown) => unknown) => Promise.resolve(result).then(res);
    return c;
  };
  const db = {
    from: chain,
    rpc: async (fn: string, args: Record<string, unknown>) => { calls.push({ fn, args }); const r = rpc[fn]; return { data: typeof r === "function" ? r(args) : r ?? null, error: null }; },
  } as unknown as SupabaseClient;
  return { db, calls };
}
const ctx = (db: SupabaseClient, fetchImpl: typeof fetch, extra: Partial<TaskContext> = {}): TaskContext => ({
  db, siteId: "00000000-0000-0000-0000-000000000001", runId: "r", dryRun: false, signal: new AbortController().signal, cursor: {}, log: () => {}, params: {},
  env: { MOZ_API_TOKEN: "moz", SERPER_API_KEY: "serp" }, fetch: fetchImpl, now: () => new Date("2026-11-29T05:00:00Z"), ...extra,
});
const settings = { site_url: SITE, gsc_site_url: null, ga4_property_id: null };

describe("moz_weekly job", () => {
  const moz = () => fakeMoz({
    "data.site.metrics.fetch": (d) => ({ site_metrics: { domain_authority: (d.site_query as { query: string }).query === "toptiertechservices.com" ? 20 : 30, root_domains_to_root_domain: 40 } }),
    "data.site.linking-domain.list": () => ({ linking_domains: [{ root_domain: "dir.ae", domain_authority: 30 }] }),
    "data.keyword.metrics.fetch": () => ({ keyword_metrics: { volume: 500, difficulty: 35 } }),
    "data.site.link.list": () => ({ links: [{ source_site_metrics: { page: "https://dir.ae/ac", root_domain: "dir.ae", domain_authority: 30 } }] }),
  });

  it("skips without a token", async () => {
    const { db } = fakeDb({});
    expect((await mozWeekly(ctx(db, fetch, { env: {} }))).status).toBe("skipped");
  });

  it("measures our site and competitors, links and keywords, and records Moz rows used", async () => {
    const { db, calls } = fakeDb(
      { seo_settings: settings, competitors: [{ id: "c1", domain: "rival.ae" }], seo_keywords: [{ id: "k1", keyword: "ac repair dubai", locale: "en" }] },
      { moz_quota_status: { used: 0, limit: 10000 }, ingest_referring_domains: { new: 1, lost: 0 } },
    );
    const r = await mozWeekly(ctx(db, moz().fetchImpl));
    expect(r.status).toBe("succeeded");
    expect(calls.find((c) => c.fn === "ingest_domain_metrics")?.args.p_rows).toMatchObject([
      { domain: "toptiertechservices.com", domain_authority: 20, snapshot_date: "2026-11-29" }, { domain: "rival.ae", domain_authority: 30 }]);
    expect(calls.find((c) => c.fn === "ingest_referring_domains")?.args).toMatchObject({ p_complete: true, p_snapshot: "2026-11-29" });
    expect(calls.find((c) => c.fn === "ingest_competitor_linking_domains")?.args).toMatchObject({ p_competitor_id: "c1" });
    expect(calls.find((c) => c.fn === "ingest_keyword_metrics")?.args.p_rows).toEqual([{ keyword_id: "k1", search_volume: 500, difficulty: 35, locale: "en-US" }]);
    expect(calls.find((c) => c.fn === "ingest_competitor_link_pages")?.args).toMatchObject({ p_competitor_id: "c1", p_snapshot: "2026-11-29",
      p_rows: [expect.objectContaining({ source_url: "https://dir.ae/ac", source_domain: "dir.ae", domain_authority: 30 })] });
    expect(r.counts).toMatchObject({ competitor_link_pages: 1, "competitor_link_pages_rival.ae": 1 });
    expect(r.summary).toMatch(/1 competitor link page/);
    expect(calls.find((c) => c.fn === "record_api_usage")?.args).toMatchObject({ p_provider: "moz", p_units: 6 });
  });

  it("fetches keyword volumes from Moz even for keywords Google Ads measured earlier", async () => {
    const { db, calls } = fakeDb(
      { seo_settings: settings, competitors: [], seo_keywords: [{ id: "k1", keyword: "ac repair dubai", locale: "en", metrics_source: "google_ads:AE" }] },
      { moz_quota_status: { used: 0, limit: 10000 }, ingest_referring_domains: { new: 0, lost: 0 } },
    );
    await mozWeekly(ctx(db, moz().fetchImpl, { params: { max_ideas: 0 } }));
    expect(calls.find((c) => c.fn === "ingest_keyword_metrics")?.args.p_rows).toEqual([expect.objectContaining({ keyword_id: "k1", search_volume: 500 })]);
  });

  it("saves Moz keyword ideas for tracked keywords, skipping ones already known", async () => {
    const m = fakeMoz({
      "data.site.metrics.fetch": () => ({ site_metrics: { domain_authority: 20 } }),
      "data.site.linking-domain.list": () => ({ linking_domains: [] }),
      "data.keyword.suggestions.list": () => ({ suggestions: [{ keyword: "ac repair dubai" }, { keyword: "ac repair jumeirah" }, { keyword: "old idea" }] }),
      "data.keyword.metrics.fetch": () => ({ keyword_metrics: { volume: 70, difficulty: 25 } }),
    });
    const { db, calls } = fakeDb({ seo_settings: settings, competitors: [],
      seo_keywords: [{ id: "k1", keyword: "ac repair dubai", normalized: "ac repair dubai", locale: "en", tracked: true }],
      keyword_ideas: [{ normalized: "old idea", locale: "en" }] },
    { moz_quota_status: { used: 0, limit: 10000 }, ingest_referring_domains: { new: 0, lost: 0 } });
    const r = await mozWeekly(ctx(db, m.fetchImpl));
    const up = calls.find((c) => c.fn === "upsert:keyword_ideas");
    expect(up?.args.rows).toEqual([expect.objectContaining({ normalized: "ac repair jumeirah", locale: "en", source: "moz", avg_monthly_searches: 70, difficulty: 25 })]);
    expect(up?.args.opts).toEqual({ onConflict: "company_id,normalized,locale" });
    expect(r.counts?.ideas_saved).toBe(1);
    expect(r.summary).toMatch(/1 keyword idea/);
  });

  it("stops before exceeding the monthly quota", async () => {
    const { db, calls } = fakeDb({ seo_settings: settings, competitors: [] }, { moz_quota_status: { used: 9999, limit: 10000 } });
    const r = await mozWeekly(ctx(db, moz().fetchImpl));
    expect(calls.some((c) => c.fn === "ingest_referring_domains")).toBe(false);
    expect(r.errors).toContainEqual({ step: "linking_domains",
      message: "skipped: no Moz rows left (monthly Moz quota in Settings is 10000 rows and 10000 are used this month)" });
    expect(r.status).toBe("partial");
  });

  it("with a small quota, cuts lists short instead of skipping them, and shares what is left between competitors", async () => {
    const many = (n: number, p: string) => Array.from({ length: n }, (_, i) => ({ root_domain: `${p}${i}.ae` }));
    const asked: number[] = [];
    const m = fakeMoz({
      "data.site.metrics.fetch": () => ({ site_metrics: { domain_authority: 4 } }),
      "data.site.linking-domain.list": (d) => { const n = Number((d.offset as { limit: number }).limit); asked.push(n); return { linking_domains: many(n, "x") }; },
    });
    const comps = [{ id: "c1", domain: "a.ae" }, { id: "c2", domain: "b.ae" }];
    const { db, calls } = fakeDb({ seo_settings: settings, competitors: comps, seo_keywords: [] },
      { moz_quota_status: { used: 0, limit: 30 }, ingest_referring_domains: { new: 0, lost: 0 } });
    const r = await mozWeekly(ctx(db, m.fetchImpl, { params: { max_linking_domains: 10, max_ideas: 0, max_keywords: 0, max_competitor_link_pages: 0 } }));
    // 3 rows for DA, 10 for our links, the remaining 17 split 8 / 9 between the two competitors
    expect(asked).toEqual([10, 8, 9]);
    expect(calls.filter((c) => c.fn === "ingest_competitor_linking_domains")).toHaveLength(2);
    expect(r.errors).toEqual([]);
    expect(r.counts?.moz_rows_used).toBe(30);
  });

  it("skips keywords Moz has no data for, keeps the others and marks them checked", async () => {
    const m = fakeMoz({
      "data.site.metrics.fetch": () => ({ site_metrics: { domain_authority: 20 } }),
      "data.site.linking-domain.list": () => ({ linking_domains: [] }),
      "data.keyword.metrics.fetch": (d) => (d as { serp_query: { keyword: string } }).serp_query.keyword.endsWith("zz")
        ? { __error: { code: -32655, message: "No keyword metrics found for the provided query." } } : { keyword_metrics: { volume: 500, difficulty: 35 } },
    });
    const { db, calls } = fakeDb({ seo_settings: settings, competitors: [], seo_keywords: [
      { id: "k1", keyword: "ac repair zz", locale: "en" }, { id: "k2", keyword: "ac repair dubai", locale: "en" }, { id: "k3", keyword: "صيانة مكيفات دبي", locale: "ar" }] },
      { moz_quota_status: { used: 0, limit: null }, ingest_referring_domains: { new: 0, lost: 0 } });
    const r = await mozWeekly(ctx(db, m.fetchImpl));
    expect(r.status).toBe("succeeded");
    expect(calls.find((c) => c.fn === "ingest_keyword_metrics")?.args.p_rows).toEqual([{ keyword_id: "k2", search_volume: 500, difficulty: 35, locale: "en-US" }]);
    expect(calls.find((c) => c.fn === "update:seo_keywords")?.args).toMatchObject({ ids: ["k1"], metrics_source: "moz:en-US:no-data" });
    expect(r.summary).toMatch(/1 keywords \(1 without Moz data\)/);
    // Arabic keywords are not sent to an English market at all
    expect(m.requests.filter((q) => q.body.method === "data.keyword.metrics.fetch").map((q) => (q.body.params.data as { serp_query: { keyword: string } }).serp_query.keyword))
      .toEqual(["ac repair zz", "ac repair dubai"]);
  });

  it("shares the competitor link page budget, skips in a dry run and can be turned off", async () => {
    const asked: number[] = [];
    const m = fakeMoz({
      "data.site.metrics.fetch": () => ({ site_metrics: { domain_authority: 4 } }),
      "data.site.linking-domain.list": () => ({ linking_domains: [] }),
      "data.site.link.list": (d) => { const n = Number((d.offset as { limit: number }).limit); asked.push(n);
        return { links: Array.from({ length: n }, (_, i) => ({ source_site_metrics: { page: `https://s${i}.ae/p` } })) }; },
    });
    const comps = [{ id: "c1", domain: "a.ae" }, { id: "c2", domain: "b.ae" }];
    const run = (params: Record<string, unknown>, extra: Partial<TaskContext> = {}, limit = 25) => {
      const f = fakeDb({ seo_settings: settings, competitors: comps, seo_keywords: [] },
        { moz_quota_status: { used: 0, limit }, ingest_referring_domains: { new: 0, lost: 0 } });
      return { f, r: mozWeekly(ctx(f.db, m.fetchImpl, { params: { max_ideas: 0, max_keywords: 0, ...params }, ...extra })) };
    };
    // 25 rows: 3 for DA, 1 each for the three (empty) linking-domain lists, 19 left shared 9 / 10
    const a = run({});
    expect((await a.r).errors).toEqual([]);
    expect(asked).toEqual([9, 10]);
    expect(a.f.calls.filter((c) => c.fn === "ingest_competitor_link_pages").map((c) => c.args.p_competitor_id)).toEqual(["c1", "c2"]);
    asked.length = 0;
    const dry = run({ max_competitor_link_pages: 5 }, { dryRun: true }, 10_000);
    expect((await dry.r).counts).toMatchObject({ competitor_link_pages: 10 });
    expect(asked).toEqual([5, 5]);
    expect(dry.f.calls.some((c) => c.fn === "ingest_competitor_link_pages")).toBe(false);
    asked.length = 0;
    const off = run({ max_competitor_link_pages: 0 });
    expect((await off.r).counts?.competitor_link_pages).toBeUndefined();
    expect(asked).toEqual([]);
  });

  it("keeps going when one step fails, and reports the shape problem", async () => {
    const broken = fakeMoz({
      "data.site.metrics.fetch": () => ({ site_metrics: { domain_authority: 20 } }),
      "data.site.linking-domain.list": () => ({ unexpected: true }),
    });
    const { db } = fakeDb({ seo_settings: settings, competitors: [], seo_keywords: [] }, { moz_quota_status: { used: 0, limit: null } });
    const r = await mozWeekly(ctx(db, broken.fetchImpl));
    expect(r.status).toBe("partial");
    expect(r.errors).toContainEqual({ step: "linking_domains", message: "Moz linking domains: no list in {unexpected}" });
    expect(r.counts).toMatchObject({ domains_measured: 1 });
  });
});

describe("rank_tracking job", () => {
  it("records our position, competitor positions and features for each tracked keyword", async () => {
    const { db, calls } = fakeDb({ seo_settings: settings, seo_keywords: [{ id: "k1", keyword: "ac repair dubai", locale: "en" }], competitors: [{ id: "c1", domain: "rival.ae" }] });
    const fetchImpl = (async () => json({ organic: [{ position: 2, link: "https://rival.ae/ac", title: " Rival AC ", snippet: "Fast AC repair" },
      { position: 5, link: "https://www.toptiertechservices.com/services/ac-maintenance-dubai", title: "AC Maintenance Dubai" }, { position: 6, link: "not a url" }], answerBox: { a: 1 } })) as unknown as typeof fetch;
    const r = await rankTracking(ctx(db, fetchImpl, { params: { pause_ms: 0 } }));
    expect(r.status).toBe("succeeded");
    expect(calls.find((c) => c.fn === "ingest_rankings")?.args.p_rows).toEqual([{
      keyword_id: "k1", checked_on: "2026-11-29", device: "desktop", position: 5,
      ranking_url: "https://www.toptiertechservices.com/services/ac-maintenance-dubai", serp_features: ["answer_box"],
      local_pack_shown: false, local_pack_position: null, local_pack_top: [],
      competitors: [{ competitor_id: "c1", position: 2, url: "https://rival.ae/ac" }],
      results: [
        { position: 2, url: "https://rival.ae/ac", domain: "rival.ae", title: "Rival AC", snippet: "Fast AC repair", own: false },
        { position: 5, url: "https://www.toptiertechservices.com/services/ac-maintenance-dubai", domain: "toptiertechservices.com", title: "AC Maintenance Dubai", snippet: null, own: true },
      ],
    }]);
    expect(calls.find((c) => c.fn === "auto_add_competitors")?.args).toEqual({ p_max: 10, p_min_keywords: 3, p_days: 28 });
    expect(r.counts).toMatchObject({ competitors_added: 0 });
  });

  it("adds competitors found above us, fills in their positions and logs each one", async () => {
    const { db, calls } = fakeDb({ seo_settings: settings, seo_keywords: [{ id: "k1", keyword: "ac repair dubai", locale: "en" }], competitors: [] },
      { auto_add_competitors: [{ id: "c9", domain: "coolfix.ae", keywords_above: 4 }] });
    const fetchImpl = (async () => json({ organic: [{ position: 1, link: "https://coolfix.ae/" }] })) as unknown as typeof fetch;
    const r = await rankTracking(ctx(db, fetchImpl, { params: { pause_ms: 0, max_auto_competitors: 5 } }));
    expect(calls.find((c) => c.fn === "auto_add_competitors")?.args).toMatchObject({ p_max: 5 });
    expect(calls.find((c) => c.fn === "backfill_competitor_positions")?.args).toEqual({ p_competitor_id: "c9", p_days: 28 });
    expect(calls.find((c) => c.fn === "insert:activity_logs")?.args.row).toMatchObject({ action: "competitor.auto_added", entity_id: "c9", details: { domain: "coolfix.ae", keywords_above: 4 } });
    expect(r.counts).toMatchObject({ competitors_added: 1 });
    expect(r.summary).toMatch(/added 1 competitor\(s\) found above you: coolfix\.ae/);
    // switched off with max_auto_competitors 0
    const off = fakeDb({ seo_settings: settings, seo_keywords: [{ id: "k1", keyword: "ac repair dubai", locale: "en" }], competitors: [] });
    await rankTracking(ctx(off.db, fetchImpl, { params: { pause_ms: 0, max_auto_competitors: 0 } }));
    expect(off.calls.some((c) => c.fn === "auto_add_competitors")).toBe(false);
  });

  it("records the Dubai map pack and finds the business by name, website or CID", async () => {
    const places = [
      { position: 1, title: "Cool Air AC Services", cid: "111" },
      { position: 2, title: "Top Tier Technical Services LLC", cid: "222" },
      { position: 3, title: "Rival Maintenance", website: "https://rival.ae/" },
    ];
    const kws = [{ id: "k1", keyword: "ac repair dubai", locale: "en" }];
    const fetchImpl = (async () => json({ organic: [], places })) as unknown as typeof fetch;
    const run = async (biz: Record<string, unknown>) => {
      const { db, calls } = fakeDb({ seo_settings: { ...settings, ...biz }, seo_keywords: kws, competitors: [] });
      const r = await rankTracking(ctx(db, fetchImpl, { params: { pause_ms: 0 } }));
      return { r, row: (calls.find((c) => c.fn === "ingest_rankings")?.args.p_rows as Record<string, unknown>[])[0] };
    };
    const byName = await run({ business_name: "Top Tier Technical Services" });
    expect(byName.row).toMatchObject({ local_pack_shown: true, local_pack_position: 2,
      local_pack_top: ["Cool Air AC Services", "Top Tier Technical Services LLC", "Rival Maintenance"] });
    expect(byName.r.counts).toMatchObject({ map_pack_shown: 1, in_map_pack: 1, in_map_pack_top3: 1 });
    expect(byName.r.summary).toMatch(/map pack shown for 1, you are in the top 3 for 1/);
    expect((await run({ business_name: null, business_cid: "111" })).row.local_pack_position).toBe(1);
    // nothing to recognise the listing by: recorded as not in the pack, and the summary says how to fix it
    const none = await run({ business_name: null, business_cid: null });
    expect(none.row).toMatchObject({ local_pack_shown: true, local_pack_position: null });
    expect(none.r.summary).toMatch(/set the Business Profile name in Settings/);
  });

  it("skips without a Serper key or without tracked keywords", async () => {
    const { db } = fakeDb({ seo_settings: settings, seo_keywords: [] });
    expect((await rankTracking(ctx(db, fetch, { env: {} }))).summary).toMatch(/SERPER_API_KEY/);
    expect((await rankTracking(ctx(db, fetch))).summary).toMatch(/No tracked keywords/);
  });

  it("stops early on repeated errors (bad key or quota) and fails the run", async () => {
    const kws = Array.from({ length: 10 }, (_, i) => ({ id: `k${i}`, keyword: `kw ${i}`, locale: "en" }));
    const { db } = fakeDb({ seo_settings: settings, seo_keywords: kws, competitors: [] });
    let n = 0;
    const fetchImpl = (async () => { n++; return json({ message: "Unauthorized." }, 403); }) as unknown as typeof fetch;
    const r = await rankTracking(ctx(db, fetchImpl, { params: { pause_ms: 0 } }));
    expect(n).toBe(5);
    expect(r.status).toBe("failed");
  });
});
