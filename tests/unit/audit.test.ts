import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { analyzePage, ISSUE_INFO, type FetchInfo } from "@/lib/audit/analyze";
import { fetchOwnPage } from "@/lib/audit/fetch-page";
import { buildSuggestions, contextAround } from "@/lib/audit/suggest";
import { parsePsi } from "@/lib/google/pagespeed";
import { technicalAudit } from "@/lib/runner/jobs/technical-audit";
import { pagespeed } from "@/lib/runner/jobs/pagespeed";
import type { TaskContext } from "@/lib/runner/tasks";

const SITE = "https://www.toptiertechservices.com";
const fetchInfo = (o: Partial<FetchInfo> = {}): FetchInfo => ({ status: 200, finalUrl: `${SITE}/services/ac`, redirectChain: [], responseMs: 300, bytes: 40_000, xRobotsTag: null, offsiteRedirect: null, ...o });
const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(" ");

const goodPage = `<!doctype html><html lang="en"><head>
<title>AC Maintenance Dubai | Top Tier Technical Services</title>
<meta name="description" content="Professional AC maintenance in Dubai: cleaning, gas top-up and repairs for villas and apartments. Same-day visits, call now.">
<link rel="canonical" href="${SITE}/services/ac">
<link rel="alternate" hreflang="en-AE" href="${SITE}/services/ac"><link rel="alternate" hreflang="ar-AE" href="${SITE}/ar/%D8%AE%D8%AF%D9%85%D8%A7%D8%AA">
<link rel="alternate" hreflang="x-default" href="${SITE}/services/ac">
<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"Service"},{"@type":"FAQPage"}]}</script>
</head><body><header><a href="/">Home</a></header><main><h1>AC Maintenance in Dubai</h1><h2>What is included</h2>
<p>${words(400)} ac maintenance plans</p><a href="/services/plumbing#top">plumbing services</a><a href="https://other.com/">x</a>
<a href="tel:+971">call</a><a href="/contact" rel="nofollow">Contact us</a><img src="a.jpg" alt="Technician"><img src="b.jpg" alt=""></main>
<footer><a href="/privacy">Privacy</a></footer></body></html>`;

describe("page analysis", () => {
  it("passes a well-built page and extracts its fields, links and text", () => {
    const r = analyzePage(goodPage, { url: `${SITE}/services/ac`, locale: "en", page_type: "service" }, fetchInfo(), SITE);
    expect(r.issues).toEqual([]);
    expect(r.audit).toMatchObject({ title: "AC Maintenance Dubai | Top Tier Technical Services", h1: ["AC Maintenance in Dubai"], html_lang: "en",
      indexable: true, schema_types: ["FAQPage", "Service"], images_total: 2, images_missing_alt: 0 });
    expect(r.audit.word_count).toBeGreaterThan(400);
    // internal links only, fragments removed, nofollow kept; header/footer links are still links
    expect(r.links.map((l) => [l.target_url, l.nofollow])).toEqual([
      [`${SITE}/`, false], [`${SITE}/services/plumbing`, false], [`${SITE}/contact`, true], [`${SITE}/privacy`, false]]);
    // visible text comes from <main>, without header/footer
    expect(r.content.text.startsWith("AC Maintenance in Dubai What is included")).toBe(true);
    expect(r.content.headings).toEqual([{ level: 2, text: "What is included" }]);
  });

  it("flags the common problems with the right severity", () => {
    const html = `<html><head><meta name="robots" content="noindex"><link rel="canonical" href="/other">
      <script type="application/ld+json">{bad json</script></head><body><h1>A</h1><h1>B</h1><p>short</p><img src="x.jpg"></body></html>`;
    const r = analyzePage(html, { url: `${SITE}/ar/x`, locale: "ar", page_type: "service" },
      fetchInfo({ finalUrl: `${SITE}/ar/x`, redirectChain: [`${SITE}/old`, `${SITE}/older`], responseMs: 2500 }), SITE);
    const codes = Object.fromEntries(r.issues.map((i) => [i.code, i.severity]));
    expect(codes).toEqual({
      redirected: "warning", redirect_chain: "warning", noindex: "critical", canonical_other: "warning", title_missing: "critical",
      meta_missing: "warning", h1_multiple: "info", hreflang_missing: "warning", lang_mismatch: "warning", thin_content: "warning",
      images_missing_alt: "info", schema_invalid: "warning", slow_response: "info",
    });
    expect(r.audit.indexable).toBe(false);
    for (const code of Object.keys(codes)) expect(ISSUE_INFO[code], code).toBeDefined();
  });

  it("asks for hreflang links only on a website published in more than one language", () => {
    const html = `<html lang="en"><head><title>AC repair in Dubai by certified technicians</title></head><body><h1>AC repair</h1></body></html>`;
    const page = { url: `${SITE}/services/ac`, locale: "en" as const, page_type: "service" };
    const codes = (bilingual?: boolean) => analyzePage(html, page, fetchInfo(), SITE, bilingual === undefined ? undefined : { bilingual }).issues.map((i) => i.code);
    expect(codes()).toContain("hreflang_missing");
    expect(codes(true)).toContain("hreflang_missing");
    expect(codes(false)).not.toContain("hreflang_missing");
    expect(codes(false)).not.toContain("hreflang_xdefault_missing");
  });

  it("flags website link markup that visitors can see", () => {
    const html = `<html lang="en"><head><title>False Ceiling Design and Installation | Top Tier</title></head><body><main><h1>False ceilings</h1>
      <p>We leave the surface smooth, so our [[painting team|/services/painting]] or yours can paint it.</p></main></body></html>`;
    const r = analyzePage(html, { url: `${SITE}/services/ac`, locale: "en", page_type: "service" }, fetchInfo(), SITE);
    expect(r.issues.find((i) => i.code === "raw_link_markup")).toMatchObject({ severity: "warning", details: { count: 1, sample: "[[painting team|/services/painting]]" } });
    expect(ISSUE_INFO.raw_link_markup).toBeDefined();
    // markup inside scripts (page data) is not visible and not flagged
    const ok = html.replace("<p>We leave", "<script>window.x=\"[[a|/b]]\"</script><p>We leave").replace("[[painting team|/services/painting]]", "painting team");
    expect(analyzePage(ok, { url: `${SITE}/services/ac`, locale: "en", page_type: "service" }, fetchInfo(), SITE).issues.some((i) => i.code === "raw_link_markup")).toBe(false);
  });

  it("reads noindex from the X-Robots-Tag header and accepts a correct Arabic page", () => {
    const ar = `<html lang="ar" dir="rtl"><head><title>صيانة المكيفات في دبي | توب تير للخدمات الفنية</title>
      <meta name="description" content="${"خدمة صيانة مكيفات احترافية في دبي ".repeat(4)}"><link rel="canonical" href="${SITE}/ar/x">
      <link rel="alternate" hreflang="en-AE" href="${SITE}/services/ac"><link rel="alternate" hreflang="x-default" href="${SITE}/services/ac">
      <script type="application/ld+json">{"@type":"Service"}</script></head><body><h1>صيانة المكيفات</h1><p>${"كلمة ".repeat(300)}</p></body></html>`;
    const ok = analyzePage(ar, { url: `${SITE}/ar/x`, locale: "ar", page_type: "service" }, fetchInfo({ finalUrl: `${SITE}/ar/x` }), SITE);
    expect(ok.issues).toEqual([]);
    const blocked = analyzePage(ar, { url: `${SITE}/ar/x`, locale: "ar", page_type: "service" }, fetchInfo({ finalUrl: `${SITE}/ar/x`, xRobotsTag: "noindex, nofollow" }), SITE);
    expect(blocked.issues.map((i) => i.code)).toEqual(["noindex"]);
  });
});

describe("fetching our own pages", () => {
  const res = (status: number, headers: Record<string, string> = {}, body = "<html></html>") => new Response(body, { status, headers: { "content-type": "text/html", ...headers } });

  it("follows same-site redirects and records the chain", async () => {
    const r = await fetchOwnPage(`${SITE}/a`, "www.toptiertechservices.com", {
      signal: new AbortController().signal,
      fetchImpl: (async (u: URL) => (u.pathname === "/a" ? res(301, { location: "/b" }) : u.pathname === "/b" ? res(302, { location: `${SITE}/c` }) : res(200))) as unknown as typeof fetch,
    });
    expect(r.info).toMatchObject({ status: 200, finalUrl: `${SITE}/c`, redirectChain: [`${SITE}/a`, `${SITE}/b`] });
    expect(r.html).toBe("<html></html>");
  });

  it("never follows a redirect to another host", async () => {
    let calls = 0;
    const r = await fetchOwnPage(`${SITE}/a`, "www.toptiertechservices.com", {
      signal: new AbortController().signal,
      fetchImpl: (async () => { calls++; return res(301, { location: "http://169.254.169.254/latest/meta-data" }); }) as unknown as typeof fetch,
    });
    expect(r.info.offsiteRedirect).toBe("http://169.254.169.254/latest/meta-data");
    expect(calls).toBe(1);
  });

  it("does not return the body of error or non-HTML responses", async () => {
    const opts = (r: Response) => ({ signal: new AbortController().signal, fetchImpl: (async () => r) as unknown as typeof fetch });
    expect((await fetchOwnPage(`${SITE}/x`, "www.toptiertechservices.com", opts(res(404)))).html).toBeNull();
    expect((await fetchOwnPage(`${SITE}/x.pdf`, "www.toptiertechservices.com", opts(new Response("%PDF", { status: 200, headers: { "content-type": "application/pdf" } })))).html).toBeNull();
  });
});

describe("PageSpeed", () => {
  it("prefers real-user field data for the page and keeps the lab test separately", () => {
    expect(parsePsi({
      loadingExperience: { overall_category: "FAST", metrics: { LARGEST_CONTENTFUL_PAINT_MS: { percentile: 2300 }, CUMULATIVE_LAYOUT_SHIFT_SCORE: { percentile: 5 }, INTERACTION_TO_NEXT_PAINT: { percentile: 180 } } },
      lighthouseResult: { categories: { performance: { score: 0.87 } }, audits: { "largest-contentful-paint": { numericValue: 3100 }, "total-blocking-time": { numericValue: 240.4 } } },
    })).toMatchObject({ performance_score: 87, lcp_ms: 2300, cls: 0.05, inp_ms: 180, source: "field",
      lab: { lcp_ms: 3100, cls: null, tbt_ms: 240 }, field: { scope: "url", lcp_ms: 2300, cls: 0.05, inp_ms: 180, category: "FAST" } });
  });

  it("labels site-wide real-user data as origin and uses the lab test for the page", () => {
    const lab = { categories: { performance: { score: 0.5 } }, audits: { "largest-contentful-paint": { numericValue: 4100.6 }, "cumulative-layout-shift": { numericValue: 0.12 } } };
    // Google fell back to the whole site inside loadingExperience
    const fallback = parsePsi({ loadingExperience: { origin_fallback: true, metrics: { LARGEST_CONTENTFUL_PAINT_MS: { percentile: 9999 } } }, lighthouseResult: lab });
    expect(fallback).toMatchObject({ performance_score: 50, lcp_ms: 4101, cls: 0.12, inp_ms: null, source: "lab", field: { scope: "origin", lcp_ms: 9999 } });
    // no data for the page, but originLoadingExperience is there
    const origin = parsePsi({ originLoadingExperience: { metrics: { LARGEST_CONTENTFUL_PAINT_MS: { percentile: 2600 } } }, lighthouseResult: lab });
    expect(origin).toMatchObject({ source: "lab", lcp_ms: 4101, field: { scope: "origin", lcp_ms: 2600 } });
    // nothing from real users at all
    expect(parsePsi({ lighthouseResult: lab })).toMatchObject({ source: "lab", field: null, lab: { lcp_ms: 4101, cls: 0.12 } });
  });
});

describe("internal-link suggestions", () => {
  const pages = [
    { id: "t", locale: "en", text: "AC maintenance in Dubai", impressions: 900 },
    { id: "s1", locale: "en", text: "Our blog explains why regular ac maintenance dubai residents book saves money.", impressions: 50 },
    { id: "s2", locale: "en", text: "Tips: AC Maintenance Dubai checklist for villas.", impressions: 300 },
    { id: "s3", locale: "ar", text: "ac maintenance dubai", impressions: 999 },   // other language
    { id: "s4", locale: "en", text: "ac maintenance dubai again", impressions: 10 }, // already links to the target
  ];
  it("suggests same-language pages that mention the phrase and do not link yet, best first", () => {
    const rows = buildSuggestions(pages, [{ page_id: "t", phrase: "ac maintenance dubai", reason: "target keyword", weight: 4 }], new Set(["s4>t"]));
    expect(rows.map((r) => r.source_page_id)).toEqual(["s2", "s1"]);
    expect(rows[0]).toMatchObject({ target_page_id: "t", anchor_text: "ac maintenance dubai", context: "Tips: AC Maintenance Dubai checklist for villas." });
  });
  it("ignores one-word phrases and shows context around the match", () => {
    expect(buildSuggestions(pages, [{ page_id: "t", phrase: "maintenance", reason: "", weight: 1 }], new Set())).toEqual([]);
    expect(contextAround(`${"x".repeat(200)} the phrase here ${"y".repeat(200)}`, "phrase", 10)).toBe("…xxxxx the phrase here yyyy…"); // 10 characters either side
    // whole words only: "room painting" is not suggested inside "Showroom Painting"
    expect(contextAround("Retail Shop and Showroom Painting Services", "room painting")).toBeNull();
    expect(contextAround("Retail showroom painting, and room painting for homes.", "room painting")).toMatch(/and room painting for homes/);
  });
});

// ------------------------------------------------------------------ jobs

function fakeDb(tables: Record<string, unknown>, rpc: Record<string, unknown> = {}) {
  const calls: { fn: string; args: Record<string, unknown> }[] = [];
  const chain = (t: string) => {
    const result = { data: tables[t] ?? null, error: null };
    const c: Record<string, unknown> = {};
    for (const m of ["select", "eq", "is", "not", "or", "order", "limit"]) c[m] = () => c;
    c.maybeSingle = async () => result;
    c.then = (res: (v: unknown) => unknown) => Promise.resolve(result).then(res);
    return c;
  };
  const db = { from: chain, rpc: async (fn: string, args: Record<string, unknown>) => {
    calls.push({ fn, args }); const r = rpc[fn]; return { data: typeof r === "function" ? r(args) : r ?? null, error: null }; } } as unknown as SupabaseClient;
  return { db, calls };
}
const ctx = (db: SupabaseClient, fetchImpl: typeof fetch, extra: Partial<TaskContext> = {}): TaskContext => ({
  db, siteId: "00000000-0000-0000-0000-000000000001", runId: "r", dryRun: false, signal: new AbortController().signal, cursor: {}, log: () => {}, params: {}, env: {},
  fetch: fetchImpl, now: () => new Date("2026-11-29T05:00:00Z"), ...extra,
});

describe("technical_audit job", () => {
  it("audits each page, records issues and refreshes link suggestions", async () => {
    const { db, calls } = fakeDb({
      seo_settings: { site_url: `${SITE}/`, gsc_site_url: null, ga4_property_id: null },
      seo_pages: [{ id: "p1", url: `${SITE}/services/ac`, locale: "en", page_type: "service" }, { id: "p2", url: `${SITE}/gone`, locale: "en", page_type: "static" }],
      page_content: [], page_links: [], seo_keywords: [],
    }, { record_page_audit: { opened: 1, resolved: 0 }, page_search_totals: [], replace_link_suggestions: 0,
      record_findings: { opened: 0, resolved: 0 }, old_url_candidates: [{ page_id: "o1", url: `${SITE}/old-ac`, impressions: 30, clicks: 2 }],
      record_old_url_checks: { opened: 1, resolved: 0, resolved_stale: 0 } });
    const fetchImpl = (async (u: URL) => u.pathname === "/gone"
      ? new Response("", { status: 404, headers: { "content-type": "text/html" } })
      : u.pathname === "/old-ac" ? new Response(null, { status: 301, headers: { location: "/services/ac" } })
      : new Response(goodPage, { status: 200, headers: { "content-type": "text/html" } })) as unknown as typeof fetch;
    const r = await technicalAudit(ctx(db, fetchImpl));
    expect(r.status).toBe("succeeded");
    const audits = calls.filter((c) => c.fn === "record_page_audit");
    expect(audits.find((c) => c.args.p_page_id === "p1")?.args).toMatchObject({ p_issues: [], p_audit: { http_status: 200 } });
    expect(audits.find((c) => c.args.p_page_id === "p2")?.args).toMatchObject({ p_issues: [{ code: "http_error", severity: "critical" }], p_links: null, p_content: null });
    expect(calls.some((c) => c.fn === "replace_link_suggestions")).toBe(true);
    // link suggestions read only impressions and top searches, not the full (slow) content scores
    expect(calls.find((c) => c.fn === "page_search_totals")?.args).toEqual({ p_from: "2026-08-30", p_to: "2026-11-27" });
    expect(calls.some((c) => c.fn === "content_scores")).toBe(false);
    expect(r.counts).toMatchObject({ audited: 2, unreachable: 1, near_duplicates: 0, old_urls_checked: 1 });
    // the old URL is followed to its sitemap page: a correct single 301 is info, with the impressions it still gets
    expect(calls.find((c) => c.fn === "record_old_url_checks")?.args).toEqual({ p_days: 28, p_rows: [{ page_id: "o1", final_url: `${SITE}/services/ac`,
      issues: [{ code: "old_url_impressions", severity: "info", details: { impressions: 30, clicks: 2, to: `${SITE}/services/ac` } }] }] });
    expect(calls.find((c) => c.fn === "record_findings")?.args).toMatchObject({ p_codes: ["near_duplicate"], p_issues: [] });
  });

  it("checks only old URLs on request: imports the sitemap first, then links each old URL to its live page", async () => {
    const AR_NEW = "/ar/خدمات/جديد";
    const { db, calls } = fakeDb({
      seo_settings: { site_url: `${SITE}/`, gsc_site_url: null, ga4_property_id: null },
      seo_pages: [{ id: "p1", url: `${SITE}/services/home-rewiring-dubai` }, { id: "p2", url: `${SITE}${AR_NEW}` }],
    }, { ingest_sitemap: { added: 1, removed: 0 }, record_old_url_checks: { opened: 0, resolved: 2, resolved_stale: 0 },
      old_url_candidates: [{ page_id: "o1", url: `${SITE}/services/electrical-dubai/home-rewiring`, impressions: 1569, clicks: 4 },
        { page_id: "o2", url: `${SITE}${encodeURI("/ar/خدمات/قديم")}`, impressions: 407, clicks: 1 }] });
    const sitemap = `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${SITE}/services/home-rewiring-dubai</loc></url></urlset>`;
    const fetchImpl = (async (u: URL) => u.pathname === "/sitemap.xml" ? new Response(sitemap, { status: 200 })
      : u.pathname === "/services/electrical-dubai/home-rewiring" ? new Response(null, { status: 301, headers: { location: `${SITE}/services/home-rewiring-dubai` } })
      : decodeURI(u.pathname) === "/ar/خدمات/قديم" ? new Response(null, { status: 301, headers: { location: encodeURI(AR_NEW) } })
      : new Response(goodPage, { status: 200, headers: { "content-type": "text/html" } })) as unknown as typeof fetch;
    const r = await technicalAudit(ctx(db, fetchImpl, { params: { only: "old_urls" } }));
    expect(r).toMatchObject({ status: "succeeded", counts: { sitemap_urls: 1, old_urls_checked: 2 } });
    expect(calls.map((c) => c.fn)).toEqual(["ingest_sitemap", "old_url_candidates", "record_old_url_checks"]);   // no crawl
    expect(calls.find((c) => c.fn === "old_url_candidates")?.args).toEqual({ p_days: 28, p_limit: 2000 });
    const rows = calls.find((c) => c.fn === "record_old_url_checks")!.args.p_rows as { page_id: string; final_url: string; issues: { severity: string }[] }[];
    // the final URL as the inventory stores it (the Arabic redirect arrives percent-encoded), and both are a clean 301 to a live page
    expect(rows.map((x) => [x.page_id, x.final_url, x.issues[0].severity])).toEqual(expect.arrayContaining([
      ["o1", `${SITE}/services/home-rewiring-dubai`, "info"], ["o2", `${SITE}${AR_NEW}`, "info"]]));
  });

  it("asks for the sitemap first when there are no pages", async () => {
    const { db } = fakeDb({ seo_settings: { site_url: `${SITE}/` }, seo_pages: [] });
    expect((await technicalAudit(ctx(db, fetch))).summary).toMatch(/index_inspection/);
  });
});

describe("pagespeed job", () => {
  const psi = (u: string) => new Response(JSON.stringify(u.endsWith("/a") ? {
    loadingExperience: { metrics: { LARGEST_CONTENTFUL_PAINT_MS: { percentile: 2000 } } }, lighthouseResult: { categories: { performance: { score: 0.9 } }, audits: {} },
  } : { originLoadingExperience: { metrics: { LARGEST_CONTENTFUL_PAINT_MS: { percentile: 2600 } } }, lighthouseResult: { categories: { performance: { score: 0.7 } }, audits: {} } }), { status: 200 });

  it("tests the top pages by impressions, never-tested and oldest first, and records each result", async () => {
    const targets = [
      { page_id: "h", url: `${SITE}/`, impressions: 900, tested_at: "2026-11-20T00:00:00Z" },
      { page_id: "a", url: `${SITE}/a`, impressions: 500, tested_at: null },
      { page_id: "b", url: `${SITE}/b`, impressions: 100, tested_at: "2026-11-10T00:00:00Z" },
    ];
    const { db, calls } = fakeDb({}, { google_data_range: { gsc_last: "2026-11-26" }, pagespeed_targets: targets });
    const urls: string[] = [];
    const fetchImpl = (async (u: string) => { const page = new URL(u).searchParams.get("url")!; urls.push(page); return psi(page); }) as unknown as typeof fetch;
    const r = await pagespeed(ctx(db, fetchImpl, { params: { concurrency: 1 } }));
    expect(calls.find((c) => c.fn === "pagespeed_targets")?.args).toEqual({ p_from: "2026-10-30", p_to: "2026-11-26", p_limit: 50 });
    expect(urls).toEqual([`${SITE}/a`, `${SITE}/b`, `${SITE}/`]);
    const recorded = calls.filter((c) => c.fn === "record_pagespeed");
    expect(recorded.map((c) => c.args.p_page_id)).toEqual(["a", "b", "h"]);
    expect(recorded[0].args.p_result).toMatchObject({ impressions: 500, source: "field", field: { scope: "url" } });
    expect(recorded[1].args.p_result).toMatchObject({ impressions: 100, source: "lab", field: { scope: "origin" } });
    expect(r).toMatchObject({ status: "succeeded", counts: { pages: 3, tested: 3, page_field_data: 1, site_field_data_only: 2, lab_only: 0, failed: 0, not_reached: 0 } });
    expect(r.summary).toMatch(/no PAGESPEED_API_KEY/);
  });

  it("runs several tests at once with a key and stops early when every test fails", async () => {
    const targets = Array.from({ length: 10 }, (_, i) => ({ page_id: `p${i}`, url: `${SITE}/p${i}`, impressions: 10 - i, tested_at: null }));
    const { db } = fakeDb({}, { google_data_range: { gsc_last: "2026-11-26" }, pagespeed_targets: targets });
    let running = 0, peak = 0;
    const ok = (async (u: string) => { running++; peak = Math.max(peak, running); await new Promise((res) => setTimeout(res, 5)); running--;
      return psi(new URL(u).searchParams.get("url")!); }) as unknown as typeof fetch;
    const r = await pagespeed(ctx(db, ok, { env: { PAGESPEED_API_KEY: "k" } }));
    expect(peak).toBe(4);
    expect(r.counts).toMatchObject({ tested: 10, failed: 0 });

    const bad = (async () => new Response(JSON.stringify({ error: { message: "API key not valid" } }), { status: 400 })) as unknown as typeof fetch;
    const f = await pagespeed(ctx(db, bad, { env: { PAGESPEED_API_KEY: "k" }, params: { concurrency: 1 } }));
    expect(f.status).toBe("failed");
    expect(f.counts).toMatchObject({ tested: 0, failed: 3, not_reached: 7 });
  });

  it("skips when there are no pages", async () => {
    const { db } = fakeDb({}, { google_data_range: { gsc_last: "2026-11-26" }, pagespeed_targets: [] });
    expect((await pagespeed(ctx(db, fetch))).status).toBe("skipped");
  });
});
