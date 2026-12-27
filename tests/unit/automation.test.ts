import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { AUTOMATION_USER } from "@/lib/automation/constants";
import { autoOptimize, noChangeReason, opportunityWait, pickLinkOpportunities, pickOpportunities, pickPages } from "@/lib/runner/jobs/auto-optimize";
import { buildCtrCurve, buildOpportunities, type OpportunityRow } from "@/lib/seo/opportunities";
import { changeRequests } from "@/lib/runner/jobs/change-requests";
import type { TaskContext } from "@/lib/runner/tasks";

const SITE = "https://www.toptiertechservices.com";
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json", "request-id": "r" } });

describe("choosing pages", () => {
  const s = (page_id: string, score: number, impressions: number, failed: string[]) => ({ page_id, path: `/${page_id}`, locale: "en", score, impressions, failed });
  it("takes pages below the threshold with traffic and a title/description problem, biggest opportunity first", () => {
    const picked = pickPages([
      s("a", 70, 100, ["focus_not_in_title"]),        // 100 × 30 = 3000
      s("b", 55, 400, ["meta_length", "thin_content"]), // 400 × 45 = 18000
      s("c", 90, 999, ["focus_not_in_title"]),        // above the threshold
      s("d", 40, 0, ["focus_not_in_title"]),          // no search traffic: no evidence to write from
      s("e", 50, 500, ["thin_content"]),              // body text problem only: not fixed automatically
      s("f", 60, 300, ["low_ctr"]),                   // changed recently (excluded)
    ], 85, new Set(["f"]));
    expect(picked.map((p) => p.page_id)).toEqual(["b", "a"]);
  });
});

// ------------------------------------------------------------------ the nightly job with fakes

interface Op { table: string; op: string; payload: unknown; filters: Record<string, unknown> }
function fakeDb(o: { mode: string; todayCount?: number; pages: Record<string, Record<string, unknown>>; scores: unknown[]; suggestions?: unknown[]; insertError?: string; opps?: unknown[]; oppsOff?: boolean; livePages?: unknown[]; contents?: unknown[] }) {
  const ops: Op[] = [];
  let crN = 0;
  const chain = (table: string) => {
    const f: Record<string, unknown> = {};
    let op = "select", payload: unknown = null, single = false;
    const c: Record<string, unknown> = {};
    for (const m of ["select", "order", "limit", "is", "neq", "not", "range"]) c[m] = () => c;
    c.eq = (k: string, v: unknown) => { f[k] = v; return c; };
    c.in = (k: string, v: unknown) => { f[k] = v; return c; };
    c.gte = (k: string, v: unknown) => { f[`${k}>=`] = v; return c; };
    c.update = (p: unknown) => { op = "update"; payload = p; return c; };
    c.insert = (p: unknown) => { op = "insert"; payload = p; return c; };
    c.upsert = (p: unknown) => { op = "upsert"; payload = p; return c; };
    const data = () => {
      if (op !== "select") {
        ops.push({ table, op, payload, filters: { ...f } });
        if (op === "insert" && table === "change_requests") {
          if (o.insertError) return { data: null, error: { code: o.insertError, message: "dup" } };
          return { data: { id: `cr${++crN}` }, error: null };
        }
        return { data: op === "insert" ? { id: `${table}-1` } : null, error: null };
      }
      if (table === "seo_settings") return { data: { automation_mode: o.mode, automation_daily_pages: 5, automation_score_threshold: 85, automation_opportunities: !o.oppsOff }, error: null };
      if (table === "change_requests") return { data: f["created_by"] === AUTOMATION_USER && f.kind === "meta" ? Array.from({ length: o.todayCount ?? 0 }, (_, i) => ({ id: `t${i}` })) : [], error: null };
      if (table === "seo_pages") return { data: f.id === undefined ? o.livePages ?? [] : o.pages[f.id as string] ?? null, error: null };
      if (table === "page_content" && f.page_id === undefined) return { data: o.contents ?? [], error: null };
      if (table === "page_content") return { data: { text: "We repair AC units in Dubai villas and apartments with same-day visits.", headings: [] }, error: null };
      if (table === "internal_link_suggestions") {
        const all = (o.suggestions ?? []) as { id: string }[];
        return { data: Array.isArray(f.id) ? all.filter((x) => (f.id as string[]).includes(x.id)) : all, error: null };
      }
      return { data: null, error: null };
    };
    c.maybeSingle = async () => { single = true; return data(); };
    c.single = async () => data();
    c.then = (res: (v: unknown) => unknown) => Promise.resolve(single ? { data: null, error: null } : data()).then(res);
    return c;
  };
  const rpc = async (fn: string) => {
    if (fn === "google_data_range") return { data: { gsc_last: "2026-12-01" }, error: null };
    if (fn === "content_scores") return { data: o.scores, error: null };
    if (fn === "growth_opportunities") return { data: o.opps ?? [], error: null };
    if (fn === "gsc_ctr_by_position") return { data: [], error: null };
    if (fn === "content_page_queries") return { data: [{ query: "ac repair dubai", clicks: 3, impressions: 400, avg_position: 8, in_title: false, in_h1: false, in_text: true }], error: null };
    if (fn === "ai_budget_status") return { data: { spent_usd: 1, budget_usd: 100 }, error: null };
    return { data: null, error: null };
  };
  return { db: { from: chain, rpc } as unknown as SupabaseClient, ops };
}

const page = (id: string, locale: string, alt: string | null, path: string) => ({ id, url: `${SITE}${encodeURI(path)}`, path, locale, page_type: "service",
  title: locale === "en" ? "AC" : "مكيفات", meta_description: "", h1: "AC", word_count: 600, alternate_page_id: alt });
const PAGES = { en1: page("en1", "en", "ar1", "/services/ac-maintenance-repair-dubai"), ar1: page("ar1", "ar", "en1", "/ar/صيانة-واصلاح-المكيفات/خدمات"),
  solo: page("solo", "en", null, "/blog/only-english") };
const DRAFT = {
  focus_query: "ac repair dubai", rationale: "The page shows for 'ac repair dubai' at position 8 without the phrase in its title.",
  en: { title: "AC Repair Dubai | Same-Day Visits", meta_description: "AC repair and maintenance in Dubai for villas and apartments: certified technicians, same-day visits and clear prices.",
    h1: "AC Repair in Dubai", intro: "i", sections: [], faqs: [] },
  ar: { title: "إصلاح المكيفات في دبي | زيارة في نفس اليوم", meta_description: "إصلاح وصيانة المكيفات في دبي للفلل والشقق مع فنيين معتمدين وزيارات في نفس اليوم وأسعار واضحة.",
    h1: "إصلاح المكيفات في دبي", intro: "i", sections: [], faqs: [] },
};
const claude = (draft = DRAFT) => (async () => json({ id: "m", type: "message", role: "assistant", model: "claude-opus-5-5", stop_reason: "end_turn", stop_sequence: null,
  usage: { input_tokens: 2000, output_tokens: 600 }, content: [{ type: "text", text: JSON.stringify(draft) }] })) as unknown as typeof fetch;
const ctx = (db: SupabaseClient, f: typeof fetch, env: Record<string, string> = { ANTHROPIC_API_KEY: "sk-test" }, now = new Date("2026-12-03T20:00:00Z")): TaskContext =>
  ({ db, siteId: "00000000-0000-0000-0000-000000000001", runId: "r", dryRun: false, signal: new AbortController().signal, cursor: {}, log: () => {}, params: {}, env, fetch: f, now: () => now });
const SCORES = [
  { page_id: "en1", path: "/services/ac-maintenance-repair-dubai", locale: "en", score: 60, impressions: 241, failed: ["focus_not_in_title", "focus_not_in_meta"] },
  { page_id: "solo", path: "/blog/only-english", locale: "en", score: 50, impressions: 900, failed: ["focus_not_in_title"] },
];

describe("auto_optimize job", () => {
  it("does nothing when automation is off", async () => {
    const { db, ops } = fakeDb({ mode: "off", pages: PAGES, scores: SCORES });
    expect((await autoOptimize(ctx(db, claude()))).status).toBe("skipped");
    expect(ops).toEqual([]);
  });

  it("in auto mode writes an EN + AR title change, files it as the automation and approves it; skips pages without an Arabic version", async () => {
    const { db, ops } = fakeDb({ mode: "auto", pages: PAGES, scores: SCORES });
    const r = await autoOptimize(ctx(db, claude()));
    expect(r.counts).toMatchObject({ title_changes: 1, skipped: 1 });
    const cr = ops.find((o) => o.table === "change_requests" && o.op === "insert")!.payload as Record<string, unknown>;
    expect(cr).toMatchObject({ kind: "meta", created_by: AUTOMATION_USER, source: "ai", page_id: "en1", title: "Auto: title and description for /services/ac-maintenance-repair-dubai" });
    expect((cr.changes as { locale: string; proposed: { title: string } }[]).map((c) => [c.locale, c.proposed.title]))
      .toEqual([["en", DRAFT.en.title], ["ar", DRAFT.ar.title]]);
    const steps = ops.filter((o) => o.table === "change_requests" && o.op === "update").map((o) => (o.payload as { status: string }).status);
    expect(steps).toEqual(["pending_approval", "approved"]);
    expect(ops.some((o) => o.table === "activity_logs" && (o.payload as { action: string }).action === "automation.title_change")).toBe(true);
  });

  it("also rewrites the H1 when the main search is missing from it", async () => {
    const { db, ops } = fakeDb({ mode: "auto", pages: PAGES, scores: [{ ...SCORES[0], failed: ["focus_not_in_title", "focus_not_in_h1"] }] });
    await autoOptimize(ctx(db, claude()));
    const cr = ops.find((o) => o.table === "change_requests" && o.op === "insert")!.payload as { title: string; changes: { locale: string; proposed: { h1?: string } }[] };
    expect(cr.title).toBe("Auto: title, description and H1 for /services/ac-maintenance-repair-dubai");
    expect(cr.changes.map((c) => c.proposed.h1)).toEqual([DRAFT.en.h1, DRAFT.ar.h1]);
  });

  it("in draft mode stops at 'waiting for approval'", async () => {
    const { db, ops } = fakeDb({ mode: "draft", pages: PAGES, scores: SCORES.slice(0, 1) });
    await autoOptimize(ctx(db, claude()));
    expect(ops.filter((o) => o.table === "change_requests" && o.op === "update").map((o) => (o.payload as { status: string }).status)).toEqual(["pending_approval"]);
  });

  it("files nothing when the AI text fails the checks (e.g. Arabic written in English)", async () => {
    const bad = { ...DRAFT, ar: { ...DRAFT.ar, title: "AC repair in Dubai", meta_description: "AC repair and maintenance in Dubai for villas and apartments, written in English by mistake here." } };
    const { db, ops } = fakeDb({ mode: "auto", pages: PAGES, scores: SCORES.slice(0, 1) });
    const r = await autoOptimize(ctx(db, claude(bad)));
    expect(r.counts).toMatchObject({ title_changes: 0, skipped: 1 });
    expect(ops.some((o) => o.table === "change_requests" && o.op === "insert")).toBe(false);
  });

  it("respects tonight's limit", async () => {
    const { db, ops } = fakeDb({ mode: "auto", pages: PAGES, scores: SCORES, todayCount: 5 });
    await autoOptimize(ctx(db, claude()));
    expect(ops.some((o) => o.table === "change_requests" && o.op === "insert" && (o.payload as { kind: string }).kind === "meta")).toBe(false);
  });
});

// ------------------------------------------------------------------ auto-merge

const KEY = Buffer.from(generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString()).toString("base64");
const GH_ENV = { GITHUB_APP_ID: "1", GITHUB_APP_INSTALLATION_ID: "2", GITHUB_APP_PRIVATE_KEY_B64: KEY };
const GH = "https://api.github.com/repos/engriqbalsaid/top-tier";

function crDb(mode: string, createdBy = AUTOMATION_USER) {
  const ops: { table: string; payload: unknown }[] = [];
  const cr = { id: "c1", kind: "meta", status: "pr_opened", title: "Auto: title", reason: "", changes: [], pr_number: 170, branch: "seo/cr-c1", merged_at: null,
    approved_by: null, last_check: null, created_by: createdBy };
  const chain = (table: string) => {
    let op = "select", payload: unknown = null;
    const c: Record<string, unknown> = {};
    for (const m of ["select", "in", "order", "limit", "eq"]) c[m] = () => c;
    c.update = (p: unknown) => { op = "update"; payload = p; return c; };
    c.insert = (p: unknown) => { op = "insert"; payload = p; return c; };
    c.upsert = (p: unknown) => { op = "upsert"; payload = p; return c; };
    const data = table === "change_requests" ? [cr] : table === "seo_settings" ? { site_url: `${SITE}/`, gsc_site_url: null, ga4_property_id: null, automation_mode: mode } : null;
    c.maybeSingle = async () => ({ data, error: null });
    c.then = (res: (v: unknown) => unknown) => { if (op !== "select") ops.push({ table, payload }); return Promise.resolve({ data: op === "select" ? data : null, error: null }).then(res); };
    return c;
  };
  return { db: { from: chain, rpc: async () => ({ data: null, error: null }) } as unknown as SupabaseClient, ops };
}
function gh(runs: { name: string; status: string; conclusion: string | null }[] | "forbidden", o: { age?: number; mergeable?: boolean | null } = {}) {
  const calls: { method: string; url: string; body?: unknown }[] = [];
  const now = new Date("2026-12-03T21:00:00Z");
  const f = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input), method = init.method ?? "GET";
    calls.push({ method, url, body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (url.endsWith("/access_tokens")) return json({ token: "t" });
    if (url === `${GH}/pulls/170` && method === "GET") return json({ number: 170, html_url: "x", state: "open", merged: false, merged_at: null, mergeable: o.mergeable === undefined ? true : o.mergeable,
      created_at: new Date(now.getTime() - (o.age ?? 30) * 60_000).toISOString(), head: { ref: "seo/cr-c1", sha: "abc123" } });
    if (url.startsWith(`${GH}/commits/abc123/check-runs`)) return runs === "forbidden" ? json({ message: "Resource not accessible by integration" }, 403) : json({ check_runs: runs });
    if (url === `${GH}/pulls/170/merge` && method === "PUT") return json({ merged: true });
    throw new Error(`unexpected ${method} ${url}`);
  }) as typeof fetch;
  return { f, calls, now };
}
const runCtx = (db: SupabaseClient, f: typeof fetch, now: Date): TaskContext => ({ db, siteId: "00000000-0000-0000-0000-000000000001", runId: "r", dryRun: false, signal: new AbortController().signal, cursor: {}, log: () => {},
  params: {}, env: GH_ENV, fetch: f, now: () => now });
const OK = [{ name: "check", status: "completed", conclusion: "success" }, { name: "arabic", status: "completed", conclusion: "success" }];

describe("auto-merge", () => {
  it("merges the automation's pull request at the checked commit once every check passed", async () => {
    const { db, ops } = crDb("auto"); const g = gh(OK);
    const r = await changeRequests(runCtx(db, g.f, g.now));
    expect(r.counts).toMatchObject({ merged: 1 });
    expect(g.calls.find((c) => c.method === "PUT")!.body).toMatchObject({ sha: "abc123", merge_method: "merge" });
    expect(ops.find((o) => o.table === "change_requests")!.payload).toMatchObject({ status: "merged", status_note: expect.stringMatching(/2 check\(s\) passed/) });
  });

  it("waits while checks run, while the pull request is new, or while GitHub has not worked out conflicts", async () => {
    for (const [runs, o] of [[[{ name: "check", status: "in_progress", conclusion: null }], {}], [OK, { age: 3 }], [OK, { mergeable: null }], [[], {}]] as const) {
      const { db } = crDb("auto"); const g = gh(runs as never, o);
      const r = await changeRequests(runCtx(db, g.f, g.now));
      expect(r.counts).toMatchObject({ waiting: 1, merged: 0 });
      expect(g.calls.some((c) => c.method === "PUT")).toBe(false);
    }
  });

  it("never merges after a failed check, and says why (conflicts are rebuilt: rebuild-conflicts.test.ts)", async () => {
    const t = crDb("auto"); const g = gh([OK[0], { name: "arabic", status: "completed", conclusion: "failure" }]);
    await changeRequests(runCtx(t.db, g.f, g.now));
    expect(g.calls.some((c) => c.method === "PUT")).toBe(false);
    expect(t.ops.find((o) => o.table === "change_requests")!.payload).toMatchObject({ status: "failed", error: expect.stringMatching(/checks failed.*arabic/) });
  });

  it("does not merge people's changes, or anything outside fully automatic mode", async () => {
    for (const [mode, by] of [["draft", AUTOMATION_USER], ["auto", "someone-else"]]) {
      const { db } = crDb(mode, by); const g = gh(OK);
      await changeRequests(runCtx(db, g.f, g.now));
      expect(g.calls.some((c) => c.url.includes("check-runs") || c.method === "PUT")).toBe(false);
    }
  });

  it("explains the missing Checks permission", async () => {
    const { db } = crDb("auto"); const g = gh("forbidden");
    const r = await changeRequests(runCtx(db, g.f, g.now));
    expect(JSON.stringify(r.errors)).toMatch(/Checks: Read-only/);
  });
});

// ------------------------------------------------------------------ SEO opportunities
const opp = (o: Partial<OpportunityRow>): OpportunityRow => ({
  query_id: "q1", query: "ac repair dubai", locale: "en", clicks: 0, impressions: 400, avg_position: 6,
  page_id: "en1", path: "/services/ac-maintenance-repair-dubai", url: `${SITE}/services/ac-maintenance-repair-dubai`, page_type: "service", page_count: 1,
  in_title: false, in_h1: false, in_text: true, search_volume: null, difficulty: null, status: "new", status_note: null, status_updated_at: null, ...o,
});
const scored = (rows: OpportunityRow[]) => buildOpportunities(rows, buildCtrCurve([]), 91);

describe("choosing opportunities", () => {
  it("takes open band A searches and band B searches missing from the title or H1, one per page, never brand, low-value or thin ones", () => {
    const picked = pickOpportunities(scored([
      opp({ query_id: "a", page_id: "p1" }),                                                 // A
      opp({ query_id: "a2", page_id: "p1", query: "ac repair company dubai", impressions: 90 }),            // same page: one per page
      opp({ query_id: "b", page_id: "p2", avg_position: 14, clicks: 2, in_title: false }),  // B, words missing
      opp({ query_id: "b2", page_id: "p3", avg_position: 14, clicks: 2, in_title: true, in_h1: true }),   // B, words present: needs links instead
      opp({ query_id: "c", page_id: "p4", avg_position: 30 }),                              // C: content, not a title
      opp({ query_id: "j", page_id: "p5", query: "ac technician jobs dubai" }),             // low relevance
      opp({ query_id: "n", page_id: "p6", query: "top tier technical services" }),          // brand
      opp({ query_id: "t", page_id: "p7", impressions: 20 }),                               // too little evidence
      opp({ query_id: "d", page_id: "p8", status: "dismissed" }),                           // a person dismissed it
      opp({ query_id: "x", page_id: "p9" }),                                                // page changed recently
    ]), new Set(["p9"]), 10);
    expect(picked.map((o) => o.query_id).sort()).toEqual(["a", "b"]);
    expect(pickOpportunities(scored([opp({ query_id: "a", page_id: "p1" }), opp({ query_id: "b", page_id: "p2" })]), new Set(), 1)).toHaveLength(1);
  });

  it("takes every page-2 search a page change can help: words missing from the title, H1 or (service pages) the text", () => {
    const b = (x: Partial<OpportunityRow>) => opp({ avg_position: 14, clicks: 1, in_title: true, in_h1: true, in_text: true, impressions: 15, ...x });
    const picked = pickOpportunities(scored([
      b({ query_id: "h1", page_id: "p1", in_h1: false }),                         // H1 missing the words (15 impressions is enough for band B)
      b({ query_id: "txt", page_id: "p2", in_text: false }),                      // service page that never mentions the search: a new section
      b({ query_id: "blog", page_id: "p3", in_text: false, page_type: "blog" }),  // blog posts take no new sections: links only
      b({ query_id: "ok", page_id: "p4" }),                                       // already in title, H1 and text: links only
      b({ query_id: "thin", page_id: "p5", in_h1: false, impressions: 5 }),       // below the Opportunities page's 10 impressions
    ]), new Set(), 10);
    expect(picked.map((o) => o.query_id).sort()).toEqual(["h1", "txt"]);
  });

  it("says why a night changed no pages", () => {
    const list = scored([
      opp({ query_id: "x", page_id: "p9" }),                                                            // page changed recently
      opp({ query_id: "ok", page_id: "p4", avg_position: 14, clicks: 1, in_title: true, in_h1: true }),  // words already there
      opp({ query_id: "t", page_id: "p7", impressions: 20 }),                                           // too few impressions
      opp({ query_id: "c", page_id: "p2", avg_position: 30 }),                                          // page 3+
      opp({ query_id: "d", page_id: "p8", status: "dismissed" }),                                       // not open: not counted
    ]);
    const wait = opportunityWait(list, new Set(["p9"]));
    expect(wait).toEqual({ open: 4, changed_recently: 1, words_already_in_title_h1: 1, too_few_impressions: 1, not_a_lead: 0, needs_links_or_content: 1 });
    const c = { title_changes: 0, pages_left: 50, page_limit: 50, opportunity_queue: 0, content_candidates: 0 };
    expect(noChangeReason(c, wait)).toBe("; no page needed a new title tonight (open SEO opportunities: 1 on pages changed in the last 30 days or with a change in progress, "
      + "1 already have their words in the title and H1 (they get internal links), 1 with too few impressions, 1 beyond page 2 (internal links and content, not a new title))");
    expect(noChangeReason({ ...c, pages_left: 0 }, wait)).toBe("; no page changes: tonight's limit of 50 page(s) was already used today");
    expect(noChangeReason({ ...c, title_changes: 2 }, wait)).toBe("");
    expect(noChangeReason({ ...c, opportunity_queue: 3 }, wait)).toBe("");
  });

  it("gives links to every page-2 lead and strong page 3-5 searches, once each", () => {
    const picked = pickLinkOpportunities(scored([
      opp({ query_id: "b", page_id: "p1", avg_position: 14, clicks: 1, in_title: true, in_h1: true }),
      opp({ query_id: "c", page_id: "p2", avg_position: 30, clicks: 0 }),
      opp({ query_id: "a", page_id: "p3" }),                                                     // band A: a title, not links
      opp({ query_id: "w", page_id: "p4", avg_position: 14, query: "plumber" }),                // one word: no safe anchor
      opp({ query_id: "m", page_id: "p5", avg_position: 14, page_type: "blog", query: "how to fix ac" }),   // page 2, medium relevance: links
      opp({ query_id: "cm", page_id: "p6", avg_position: 30, page_type: "blog", query: "how to fix ac" }),  // page 3-5 needs high relevance
      opp({ query_id: "t", page_id: "p7", avg_position: 14, status: "in_progress", status_note: "Automation: title and description (change x)" }),  // new title, no links yet
      opp({ query_id: "l", page_id: "p8", avg_position: 14, status: "in_progress", status_note: "Automation: 3 internal link suggestion(s) to this page" }),  // has its links
      opp({ query_id: "j", page_id: "p9", avg_position: 14, query: "ac technician jobs dubai" }),   // low relevance
    ]), 10);
    expect(picked.map((o) => o.query_id).sort()).toEqual(["b", "c", "m", "t"]);
  });
});

describe("auto_optimize with SEO opportunities", () => {
  it("writes the title for the search first, records the evidence and marks the opportunity in progress", async () => {
    const { db, ops } = fakeDb({ mode: "draft", pages: PAGES, scores: SCORES, opps: [opp({})] });
    const r = await autoOptimize(ctx(db, claude()));
    expect(r.counts).toMatchObject({ opportunity_titles: 1, title_changes: 1 });
    const inserts = ops.filter((o) => o.table === "change_requests" && o.op === "insert").map((o) => o.payload as { title: string; reason: string; page_id: string });
    expect(inserts).toHaveLength(1);   // the same page is not changed again by the content-score step
    expect(inserts[0].title).toBe('Auto: title and description for /services/ac-maintenance-repair-dubai (search: "ac repair dubai")');
    expect(inserts[0].reason).toContain("400 impressions, 0 clicks, average position 6");
    expect(inserts[0].reason).toContain("Estimate, not a measurement");
    const status = ops.find((o) => o.table === "seo_opportunity_status")!;
    expect(status).toMatchObject({ op: "upsert", payload: { query_id: "q1", status: "in_progress" } });
    expect(ops.some((o) => o.table === "activity_logs" && (o.payload as { action: string }).action === "automation.opportunity_title")).toBe(true);
  });

  it("files nothing for an opportunity when the new title leaves out the search", async () => {
    const { db, ops } = fakeDb({ mode: "draft", pages: PAGES, scores: [], opps: [opp({ query: "villa ac servicing jumeirah" })] });
    const r = await autoOptimize(ctx(db, claude()));
    expect(r.counts).toMatchObject({ opportunity_titles: 0, skipped: 1 });
    expect(ops.some((o) => o.table === "change_requests" && o.op === "insert")).toBe(false);
    expect(ops.some((o) => o.table === "seo_opportunity_status")).toBe(false);
  });

  it("suggests links to a strong page-2 search from pages that already use its words (service pages first; other languages and pages without the words skipped)", async () => {
    const live = [
      { id: "en1", path: "/services/ac-maintenance-repair-dubai", locale: "en", page_type: "service", alternate_page_id: "ar1" },
      { id: "s1", path: "/areas/jumeirah", locale: "en", page_type: "service_area", alternate_page_id: null },
      { id: "s2", path: "/blog/summer", locale: "en", page_type: "blog", alternate_page_id: null },
      { id: "s3", path: "/services/plumbing", locale: "en", page_type: "service", alternate_page_id: null },
      { id: "ar2", path: "/ar/x", locale: "ar", page_type: "service", alternate_page_id: null },
    ];
    const contents = [
      { page_id: "s1", text: "Jumeirah villas need fast AC repair in Dubai summers, so we keep vans nearby." },
      { page_id: "s2", text: "When the unit stops, book AC repair before the weekend." },
      { page_id: "s3", text: "Leaking pipes and blocked drains." },
      { page_id: "ar2", text: "ac repair dubai" },
    ];
    const { db, ops } = fakeDb({ mode: "draft", pages: PAGES, scores: [], livePages: live, contents,
      opps: [opp({ avg_position: 14, clicks: 1, in_title: true, in_h1: true })] });
    const r = await autoOptimize(ctx(db, claude()));
    expect(r.counts).toMatchObject({ opportunity_link_suggestions: 2 });
    const added = ops.filter((o) => o.table === "internal_link_suggestions" && o.op === "insert").map((o) => o.payload as { source_page_id: string; anchor_text: string; target_page_id: string });
    expect(added.map((a) => [a.source_page_id, a.anchor_text, a.target_page_id])).toEqual([["s1", "AC repair", "en1"], ["s2", "AC repair", "en1"]]);
    expect(ops.find((o) => o.table === "seo_opportunity_status")).toMatchObject({ payload: { status: "in_progress" } });
  });

  it("never suggests a link whose words don't fit the page it points to (the #492 cases)", async () => {
    const target = { id: "barari", path: "/areas/ac-duct-cleaning-services-al-barari", locale: "en", page_type: "service_area", alternate_page_id: null,
      title: "AC Duct Cleaning in Al Barari | Top Tier", h1: "AC Duct Cleaning in Al Barari" };
    const live = [target,
      { id: "s1", path: "/services/ac-maintenance-repair-dubai", locale: "en", page_type: "service", alternate_page_id: null },
      { id: "s2", path: "/areas/al-barari", locale: "en", page_type: "area", alternate_page_id: null }];
    const contents = [
      { page_id: "s1", text: "It focuses only on AC repair, AC duct cleaning, gas refills and installation across Dubai." },
      { page_id: "s2", text: "Book our AC duct cleaning Al Barari team before the summer." },
    ];
    const barariOpp = (query: string) => opp({ query, page_id: "barari", path: target.path, page_type: "service_area", avg_position: 14, clicks: 1, in_title: true, in_h1: true });
    const added = async (query: string) => {
      const { db, ops } = fakeDb({ mode: "draft", pages: PAGES, scores: [], livePages: live, contents, opps: [barariOpp(query)] });
      await autoOptimize(ctx(db, claude()));
      return ops.filter((o) => o.table === "internal_link_suggestions" && o.op === "insert")
        .map((o) => [(o.payload as { source_page_id: string }).source_page_id, (o.payload as { anchor_text: string }).anchor_text]);
    };
    // "AC duct cleaning" without the area is not this area page's link; the area page's own wording is
    expect(await added("ac duct cleaning al barari")).toEqual([["s2", "AC duct cleaning Al Barari"]]);
    // "AC repair" is not what a duct cleaning page is about, so the search gets no link at all
    expect(await added("ac repair al barari")).toEqual([]);
  });

  it("adds only the link suggestions that fit their target page and leaves the rest for a person", async () => {
    const src = { id: "src", path: "/services/ceiling-leak-tracing-dubai", url: `${SITE}/services/ceiling-leak-tracing-dubai`, locale: "en" };
    const sugg = (id: string, anchor: string, target: Record<string, unknown>) => ({ id, anchor_text: anchor, status: "new", context: `… ${anchor} …`,
      source: src, target: { id: `t-${id}`, url: `${SITE}${target.path}`, locale: "en", alternate_page_id: null, ...target } });
    const suggestions = [
      sugg("bad1", "AC repair", { path: "/areas/ac-duct-cleaning-services-al-barari", title: "AC Duct Cleaning in Al Barari", h1: null }),
      sugg("bad2", "in Al Barari", { path: "/areas/swimming-pool-maintenance-services-al-barsha", title: "Pool Maintenance in Al Barsha", h1: null }),
      sugg("ok", "gypsum ceiling repair", { path: "/services/gypsum-false-ceiling", title: "Gypsum Ceiling Repair & False Ceilings in Dubai", h1: null }),
    ];
    const { db, ops } = fakeDb({ mode: "draft", pages: PAGES, scores: [], suggestions });
    const r = await autoOptimize(ctx(db, claude()));
    expect(r.counts).toMatchObject({ links: 1, links_not_fitting: 2 });
    const cr = ops.find((o) => o.table === "change_requests" && o.op === "insert")!.payload as { changes: { anchor: string }[] };
    expect(cr.changes.map((c) => c.anchor)).toEqual(["gypsum ceiling repair"]);
    expect(ops.find((o) => o.table === "internal_link_suggestions" && o.op === "update")).toMatchObject({ payload: { status: "planned" }, filters: { id: ["ok"] } });
    expect(r.summary).toContain("2 link suggestion(s) left for a person");
  });

  it("leaves opportunities alone when that part is switched off", async () => {
    const { db, ops } = fakeDb({ mode: "draft", pages: PAGES, scores: [], opps: [opp({})], oppsOff: true });
    const r = await autoOptimize(ctx(db, claude()));
    expect(r.counts).toMatchObject({ opportunity_titles: 0 });
    expect(ops.some((o) => o.table === "change_requests" && o.op === "insert")).toBe(false);
  });
});
