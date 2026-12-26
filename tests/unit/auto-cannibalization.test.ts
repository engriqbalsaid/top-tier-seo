import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { AUTOMATION_USER } from "@/lib/automation/constants";
import { autoOptimize, CANNIBAL_TITLE } from "@/lib/runner/jobs/auto-optimize";
import type { TaskContext } from "@/lib/runner/tasks";
import { choosePrimary, fixOnItsWay, pickCannibalization, type Candidate } from "@/lib/seo/cannibalization-fix";

const cp = (page_id: string, clicks: number, share: number, position = 5) => ({ page_id, path: `/${page_id}`, impressions: 100, clicks, share, position });
const cand = (query_id: string, severity: number, pages = [cp("a", 5, 0.6), cp("b", 1, 0.4)], dismissed = false): Candidate =>
  ({ query_id, query: query_id, locale: "en", impressions: 500, clicks: 6, page_count: pages.length, top_share: 0.6, severity, dismissed, dismissal_note: null, pages });

describe("choosing the main page", () => {
  it("uses the search's target page when it competes", () => {
    expect(choosePrimary([cp("a", 9, 0.7), cp("b", 1, 0.3)], "b")?.page.page_id).toBe("b");
  });
  it("otherwise takes the page with the most clicks, then the biggest share, then the best position", () => {
    expect(choosePrimary([cp("a", 1, 0.7), cp("b", 4, 0.3)], "zzz")?.page.page_id).toBe("b");
    expect(choosePrimary([cp("a", 0, 0.3), cp("b", 0, 0.7)])?.page.page_id).toBe("b");
    expect(choosePrimary([cp("a", 0, 0.5, 9), cp("b", 0, 0.5, 3)])?.page.page_id).toBe("b");
    expect(choosePrimary([])).toBeNull();
  });
});

describe("choosing tonight's searches", () => {
  it("takes the most severe open searches, never dismissed, recently fixed, duplicate or consolidating ones", () => {
    const list = [cand("low", 20), cand("high", 80), cand("mid", 50), cand("gone", 90, undefined, true), cand("fixed", 85), cand("dup", 70),
      cand("cluster", 75, [cp("x", 1, 0.5), cp("old", 1, 0.5)])];
    expect(pickCannibalization(list, new Set(["fixed"]), new Set(["old"]), new Set(["dup"]), 3).map((c) => c.query_id)).toEqual(["high", "mid", "low"]);
  });
});

describe("fix on its way", () => {
  const crs = new Map([["p", { status: "pr_opened", verified_at: null }], ["v", { status: "verified", verified_at: "2026-11-30T00:00:00Z" }],
    ["old", { status: "verified", verified_at: "2026-09-01T00:00:00Z" }], ["r", { status: "rejected", verified_at: null }]]);
  const settle = Date.parse("2026-11-01T00:00:00Z");
  it("is true while every change is in progress or settling in Search Console", () => {
    expect(fixOnItsWay(["p", "v"], crs, settle)).toBe(true);
    expect(fixOnItsWay(["p", "r"], crs, settle)).toBe(false);
    expect(fixOnItsWay(["old"], crs, settle)).toBe(false);
    expect(fixOnItsWay([], crs, settle)).toBe(false);
  });
});

// ------------------------------------------------------------------ the nightly step with fakes

const SITE = "https://www.toptiertechservices.com";
const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { "content-type": "application/json", "request-id": "r" } });
const pg = (id: string, locale: string, alt: string, path: string, title: string, h1: string) =>
  ({ id, url: `${SITE}${encodeURI(path)}`, path, locale, page_type: path.startsWith("/blog") ? "blog" : "service", title, meta_description: "d", h1, word_count: 800, alternate_page_id: alt });
const PAGES: Record<string, ReturnType<typeof pg>> = {
  main: pg("main", "en", "main_ar", "/services/painting-dubai", "Villa & Apartment Painting Dubai", "Villa and Apartment Painting in Dubai"),
  main_ar: pg("main_ar", "ar", "main", "/ar/خدمات/دهانات-دبي", "خدمات الدهانات في دبي", "خدمات الدهانات"),
  blog: pg("blog", "en", "blog_ar", "/blog/villa-painting-tips", "Villa Painting Tips for Dubai", "Villa Painting Tips"),
  blog_ar: pg("blog_ar", "ar", "blog", "/ar/blog/نصائح-دهان-الفلل", "نصائح دهان الفلل في دبي", "نصائح دهان الفلل"),
};
const CAND: Candidate = { query_id: "q1", query: "villa painting dubai", locale: "en", impressions: 900, clicks: 12, page_count: 2, top_share: 0.62,
  severity: 70, dismissed: false, dismissal_note: null,
  pages: [{ ...cp("main", 10, 0.62, 6), path: "/services/painting-dubai" }, { ...cp("blog", 2, 0.38, 9), path: "/blog/villa-painting-tips" }] };
const DRAFT = {
  focus_query: "paint colours dubai homes", rationale: "The blog post competed with the painting service for 'villa painting dubai'.",
  en: { title: "Choosing Paint Colours for Dubai Homes", meta_description: "How to choose paint colours and finishes for Dubai homes: heat, humidity and light, with tips on sheen, primer and samples.",
    h1: "Choosing Paint Colours for Your Home", intro: "i", sections: [], faqs: [] },
  ar: { title: "اختيار ألوان الطلاء لمنازل دبي", meta_description: "كيف تختار ألوان الطلاء والتشطيبات لمنازل دبي مع الحرارة والرطوبة والإضاءة، ونصائح حول اللمعان والأساس والعينات.",
    h1: "اختيار ألوان الطلاء لمنزلك", intro: "i", sections: [], faqs: [] },
};
const claude = (async () => json({ id: "m", type: "message", role: "assistant", model: "claude-opus-5-5", stop_reason: "end_turn", stop_sequence: null,
  usage: { input_tokens: 2000, output_tokens: 600 }, content: [{ type: "text", text: JSON.stringify(DRAFT) }] })) as unknown as typeof fetch;

interface Op { table: string; op: string; payload: unknown; filters: Record<string, unknown> }
function fakeDb(o: { mode: string; candidates?: Candidate[]; fixes?: unknown[]; companies?: unknown; recentMeta?: unknown[]; nearDuplicate?: boolean }) {
  const ops: Op[] = [];
  let crN = 0;
  const chain = (table: string) => {
    const f: Record<string, unknown> = {};
    let op = "select", payload: unknown = null, sel = "";
    const c: Record<string, unknown> = {};
    for (const m of ["order", "limit", "is", "neq", "not", "range", "gte"]) c[m] = () => c;
    c.select = (s: string) => { sel = s ?? ""; return c; };
    c.eq = (k: string, v: unknown) => { f[k] = v; return c; };
    c.in = (k: string, v: unknown) => { f[k] = v; return c; };
    c.update = (p: unknown) => { op = "update"; payload = p; return c; };
    c.insert = (p: unknown) => { op = "insert"; payload = p; return c; };
    c.upsert = (p: unknown) => { op = "upsert"; payload = p; return c; };
    const data = (single: boolean) => {
      if (op !== "select") {
        ops.push({ table, op, payload, filters: { ...f } });
        if (op === "insert" && table === "change_requests") return { data: { id: `cr${++crN}` }, error: null };
        if (op === "upsert" && table === "internal_link_suggestions") return { data: { id: "s1" }, error: null };
        return { data: op === "insert" ? { id: `${table}-1` } : null, error: null };
      }
      if (table === "seo_settings") return { data: { automation_mode: o.mode, automation_daily_pages: 5, automation_score_threshold: 85, automation_opportunities: false }, error: null };
      if (table === "companies") return { data: o.companies === undefined ? { id: "s", slug: "top-tier", name: "Top Tier", publishing_enabled: true, github_repo: "engriqbalsaid/top-tier" } : o.companies, error: null };
      if (table === "change_requests") return { data: f.kind === "meta" && !f.created_by ? o.recentMeta ?? [] : [], error: null };
      if (table === "cannibalization_fixes") return { data: o.fixes ?? [], error: null };
      if (table === "audit_issues") return { data: o.nearDuplicate ? [{ page_id: "blog", issue_code: "near_duplicate", details: { similar_to: "/services/painting-dubai" } }] : [], error: null };
      if (table === "seo_pages") {
        if (Array.isArray(f.id)) return { data: (f.id as string[]).map((id) => PAGES[id]).filter(Boolean).map((p) => ({ ...p, in_sitemap: true, redirect_target_id: null })), error: null };
        return { data: PAGES[f.id as string] ?? null, error: null };
      }
      if (table === "page_content" && Array.isArray(f.page_id)) return { data: [{ page_id: "blog", text: "Our villa painting tips cover primer, sheen and colour choice for Dubai homes." }], error: null };
      if (table === "page_content") return { data: { text: "Villa painting tips for Dubai homes.", headings: [] }, error: null };
      if (table === "internal_link_suggestions" && sel.includes("anchor_text")) {
        return { data: [{ id: "s1", anchor_text: "villa painting", context: "Our villa painting tips…", status: "new",
          source: { id: "blog", path: PAGES.blog.path, url: PAGES.blog.url, locale: "en" },
          target: { id: "main", path: PAGES.main.path, url: PAGES.main.url, locale: "en", alternate_page_id: "main_ar" } }], error: null };
      }
      if (table === "seo_keywords" && single) return { data: null, error: null };
      return { data: single ? null : [], error: null };
    };
    c.maybeSingle = async () => data(true);
    c.single = async () => data(true);
    c.then = (res: (v: unknown) => unknown) => Promise.resolve(data(false)).then(res);
    return c;
  };
  const rpc = async (fn: string) => {
    if (fn === "google_data_range") return { data: { gsc_last: "2026-12-01" }, error: null };
    if (fn === "cannibalization_candidates") return { data: o.candidates ?? [CAND], error: null };
    if (fn === "content_page_queries") return { data: [], error: null };
    if (fn === "url_cluster_pages") return { data: { members: [], targets: [] }, error: null };
    if (fn === "ai_budget_status") return { data: { spent_usd: 1, budget_usd: 100 }, error: null };
    return { data: [], error: null };
  };
  return { db: { from: chain, rpc } as unknown as SupabaseClient, ops };
}
const ctx = (db: SupabaseClient, f: typeof fetch = claude, env: Record<string, string> = { ANTHROPIC_API_KEY: "sk-test" }): TaskContext =>
  ({ db, siteId: "s", runId: "r", dryRun: false, signal: new AbortController().signal, cursor: {}, log: () => {}, params: {}, env, fetch: f, now: () => new Date("2026-12-03T20:00:00Z") });
const crInserts = (ops: Op[]) => ops.filter((x) => x.table === "change_requests" && x.op === "insert").map((x) => x.payload as Record<string, unknown>);
const statuses = (ops: Op[]) => ops.filter((x) => x.table === "change_requests" && x.op === "update").map((x) => (x.payload as { status: string }).status);

describe("auto_optimize: cannibalization", () => {
  it("in auto mode links the competing page to the main page, refocuses its title (EN + AR) and approves both as the automation", async () => {
    const { db, ops } = fakeDb({ mode: "auto" });
    const res = await autoOptimize(ctx(db));
    const crs = crInserts(ops);
    expect(crs.map((c) => c.kind)).toEqual(["internal_link", "meta"]);
    expect(crs.every((c) => c.created_by === AUTOMATION_USER && String(c.title).startsWith(CANNIBAL_TITLE))).toBe(true);
    expect(crs[0].title).toContain("/services/painting-dubai");
    const meta = (crs[1].changes as { locale: string; proposed: { title: string } }[]);
    expect(meta.map((m) => m.locale)).toEqual(["en", "ar"]);
    expect(meta[0].proposed.title).toBe(DRAFT.en.title);
    expect(statuses(ops)).toEqual(["pending_approval", "approved", "pending_approval", "approved"]);
    // the main page becomes the target page, and the fix is recorded with why that page was chosen
    expect(ops.find((x) => x.table === "seo_keywords" && x.op === "insert")?.payload).toMatchObject({ target_page_id: "main", created_by: null });
    const fix = ops.find((x) => x.table === "cannibalization_fixes")?.payload as { primary_page_id: string; change_request_ids: string[]; notes: string[] };
    expect(fix.primary_page_id).toBe("main");
    expect(fix.change_request_ids).toEqual(["cr1", "cr2"]);
    expect(fix.notes[0]).toContain("most clicks");
    expect(res.counts).toMatchObject({ cannibalization_searches: 1, cannibalization_changes: 2 });
    expect(res.summary).toContain("2 cannibalization change(s) for 1 search(es)");
  });

  it("in draft mode leaves the changes waiting for approval", async () => {
    const { db, ops } = fakeDb({ mode: "draft" });
    await autoOptimize(ctx(db));
    expect(statuses(ops)).toEqual(["pending_approval", "pending_approval"]);
  });

  it("still adds the link without AI, and does not rewrite a title changed in the last month", async () => {
    const noKey = fakeDb({ mode: "auto" });
    await autoOptimize(ctx(noKey.db, claude, {}));
    expect(crInserts(noKey.ops).map((c) => c.kind)).toEqual(["internal_link"]);
    const recent = fakeDb({ mode: "auto", recentMeta: [{ page_id: "blog", changes: [], status: "verified", created_at: "2026-11-20T00:00:00Z" }] });
    await autoOptimize(ctx(recent.db));
    expect(crInserts(recent.ops).map((c) => c.kind)).toEqual(["internal_link"]);
  });

  it("adds no link when the main page is not about the anchor's words (a general painting page for \"villa painting\")", async () => {
    const main = PAGES.main;
    PAGES.main = pg("main", "en", "main_ar", "/services/painting-dubai", "Painting Services Dubai", "Painting Services in Dubai");
    try {
      const { db, ops } = fakeDb({ mode: "auto" });
      await autoOptimize(ctx(db));
      expect(crInserts(ops).map((c) => c.kind)).toEqual(["meta"]);
      expect(ops.some((x) => x.table === "internal_link_suggestions" && x.op === "upsert")).toBe(false);
    } finally { PAGES.main = main; }
  });

  it("leaves a search alone after a fix in the last month, when its pages are duplicates, or on sites that cannot publish it", async () => {
    const fixed = fakeDb({ mode: "auto", fixes: [{ query_id: "q1", change_request_ids: [], created_at: "2026-11-25T00:00:00Z" }] });
    await autoOptimize(ctx(fixed.db));
    expect(crInserts(fixed.ops)).toEqual([]);
    const dup = fakeDb({ mode: "auto", nearDuplicate: true });
    await autoOptimize(ctx(dup.db));
    expect(crInserts(dup.ops)).toEqual([]);
    const other = fakeDb({ mode: "auto", companies: { id: "s", slug: "rapid", name: "Rapid", publishing_enabled: true, github_repo: "engriqbalsaid/rapid-plumbers-dubai" } });
    await autoOptimize(ctx(other.db));
    expect(crInserts(other.ops)).toEqual([]);
  });

  it("does nothing when automation is off", async () => {
    const { db, ops } = fakeDb({ mode: "off" });
    expect((await autoOptimize(ctx(db))).status).toBe("skipped");
    expect(crInserts(ops)).toEqual([]);
  });
});
