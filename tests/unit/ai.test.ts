import { describe, expect, it } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import type { SupabaseClient } from "@supabase/supabase-js";
import { BudgetExceededError, claudeClient, AiConfigError, costOf, totalTokens } from "@/lib/ai/claude";
import { MAX_TOOL_ROUNDS, runAssistantTurn, type AssistantEvent } from "@/lib/ai/assistant";
import { draftPrompt, writeDraft, type Draft, type DraftInput } from "@/lib/ai/drafts";
import { capResult, runTool, TOOL_DEFS } from "@/lib/ai/tools";
import { gatherReportData, reportDaily, reportEmailHtml, reportWeekly } from "@/lib/runner/jobs/reports";
import type { TaskContext } from "@/lib/runner/tasks";
import { TOP_SITE } from "./site-fixture";

// ------------------------------------------------------------------ fakes

interface Op { table: string; op: "insert" | "update" | "upsert" | "select"; payload?: unknown; opts?: unknown }

/** A chainable Supabase stand-in: reads resolve to `tables[name]`, writes are recorded in `ops`. */
function fakeDb(o: {
  tables?: Record<string, unknown>;
  rpc?: Record<string, unknown>;
  insertError?: Record<string, { code: string; message: string }>;
} = {}) {
  const ops: Op[] = [];
  const rpcCalls: { fn: string; args: unknown }[] = [];
  const chain = (table: string) => {
    let result: { data: unknown; error: unknown } = { data: o.tables?.[table] ?? null, error: null };
    const c: Record<string, unknown> = {};
    for (const m of ["select", "eq", "neq", "is", "in", "or", "gte", "lte", "order", "limit"]) c[m] = () => c;
    const write = (op: Op["op"]) => (payload: unknown, opts?: unknown) => {
      ops.push({ table, op, payload, opts });
      const err = op === "insert" ? o.insertError?.[table] : undefined;
      result = err ? { data: null, error: err } : { data: { id: `${table}-id` }, error: null };
      return c;
    };
    c.insert = write("insert");
    c.update = write("update");
    c.upsert = write("upsert");
    c.maybeSingle = async () => result;
    c.single = async () => result;
    c.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(result).then(res, rej);
    return c;
  };
  const db = {
    from: (t: string) => chain(t),
    rpc: async (fn: string, args: unknown) => {
      rpcCalls.push({ fn, args });
      const r = o.rpc?.[fn];
      return { data: typeof r === "function" ? r(args) : r ?? null, error: null };
    },
  } as unknown as SupabaseClient;
  return { db, ops, rpcCalls };
}

const BUDGET_OK = { ai_budget_status: { spent_usd: 1, budget_usd: 100 } };
const usage = { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

type Msg = { model: string; stop_reason: string; usage: typeof usage; content: Record<string, unknown>[] };
const msg = (content: Record<string, unknown>[], stop_reason = "end_turn"): Msg => ({ model: "claude-opus-5-5", stop_reason, usage, content });

/** A fake Anthropic client whose stream() replays the given messages in order and records each request. */
function fakeClient(messages: Msg[]) {
  const requests: Record<string, unknown>[] = [];
  const client = {
    beta: {
      messages: {
        stream: (params: Record<string, unknown>) => {
          requests.push(structuredClone(params));
          const m = messages.shift();
          if (!m) throw new Error("no more fake messages");
          const handlers: ((d: string) => void)[] = [];
          return {
            on: (evt: string, cb: (d: string) => void) => { if (evt === "text") handlers.push(cb); },
            finalMessage: async () => {
              for (const b of m.content) if (b.type === "text") handlers.forEach((h) => h(b.text as string));
              return m;
            },
          };
        },
      },
    },
  } as unknown as Anthropic;
  return { client, requests };
}

// ------------------------------------------------------------------ pricing

describe("Claude pricing", () => {
  it("prices input, output, cache reads and cache writes", () => {
    // 1M in ($4) + 1M out ($20) + 1M cache read ($0.20) + 1M cache write ($5)
    expect(costOf("claude-opus-5-5", { input_tokens: 1e6, output_tokens: 1e6, cache_read_input_tokens: 1e6, cache_creation_input_tokens: 1e6 })).toBeCloseTo(29.2);
    expect(costOf("unknown-model", { input_tokens: 1e6 })).toBeCloseTo(4); // unknown models use the default price
    expect(totalTokens({ input_tokens: 5, output_tokens: 3, cache_read_input_tokens: null })).toBe(8);
  });

  it("needs an API key", () => {
    expect(() => claudeClient({})).toThrow(AiConfigError);
  });
});

// ------------------------------------------------------------------ tools

describe("assistant tools", () => {
  it("are strict and closed", () => {
    for (const t of TOOL_DEFS) {
      expect(t.strict, t.name).toBe(true);
      expect((t.input_schema as unknown as { additionalProperties: boolean }).additionalProperties, t.name).toBe(false);
    }
  });

  it("rejects unknown tools and invalid input without touching the database", async () => {
    const { db, rpcCalls } = fakeDb();
    const ctx = { db, admin: db, userId: "u1", site: TOP_SITE };
    expect(await runTool("drop_tables", {}, ctx)).toMatchObject({ isError: true });
    expect(await runTool("search_performance", { period: "99d", language: "en" }, ctx)).toMatchObject({ isError: true });
    expect(rpcCalls).toEqual([]);
  });

  it("explains when no data has been imported", async () => {
    const { db } = fakeDb({ rpc: { google_data_range: { gsc_last: null, ga4_last: null } } });
    const r = await runTool("search_performance", { period: "28d", language: "all" }, { db, admin: db, userId: "u1", site: TOP_SITE });
    expect(r.isError).toBe(false);
    expect(JSON.parse(r.content).no_data).toMatch(/gsc_sync/);
  });

  it("caps large results", () => {
    expect(capResult({ a: 1 })).toBe('{"a":1}');
    const big = capResult("x".repeat(20_000));
    expect(big.length).toBeLessThan(14_100);
    expect(big).toMatch(/truncated: \d+ more characters/);
  });

  it("saves a recommendation via the admin client, logs it, and reports duplicates", async () => {
    const session = fakeDb({ tables: { seo_pages: { id: "page-1" } } });
    const admin = fakeDb();
    const input = { title: "Add FAQs", rationale: "Queries ask about prices", module: "content", page_path: "/services/ac", impact: 4, effort: 2 };
    const r = await runTool("save_recommendation", input, { db: session.db, admin: admin.db, userId: "u1", site: TOP_SITE });
    expect(JSON.parse(r.content)).toMatchObject({ saved: true });
    const rec = admin.ops.find((o) => o.table === "seo_recommendations")!.payload as Record<string, unknown>;
    expect(rec).toMatchObject({ source: "ai", page_id: "page-1", impact: 4, created_by: "u1" });
    expect(rec.dedupe_key).toMatch(/^ai:[0-9a-f]{20}$/);
    expect(admin.ops.find((o) => o.table === "activity_logs")!.payload).toMatchObject({ actor_type: "ai", action: "recommendation.saved" });
    expect(session.ops.filter((o) => o.op !== "select")).toEqual([]); // the session client only reads

    const dup = fakeDb({ insertError: { seo_recommendations: { code: "23505", message: "duplicate" } } });
    const r2 = await runTool("save_recommendation", { ...input, page_path: "" }, { db: session.db, admin: dup.db, userId: "u1", site: TOP_SITE });
    expect(JSON.parse(r2.content)).toMatchObject({ saved: false });
  });
});

// ------------------------------------------------------------------ assistant loop

describe("assistant turn", () => {
  const setup = (messages: Msg[], rpc: Record<string, unknown> = BUDGET_OK) => {
    const session = fakeDb({ rpc: { ...rpc, google_data_range: { gsc_last: null, ga4_last: null } } });
    const admin = fakeDb({ tables: { ai_messages: [{ role: "user", content: "earlier" }, { role: "assistant", content: [{ type: "text", text: "hi" }] }] } });
    const { client, requests } = fakeClient(messages);
    const events: AssistantEvent[] = [];
    const run = () => runAssistantTurn({ client, db: session.db, admin: admin.db, userId: "u1", site: TOP_SITE, conversationId: "c1", userText: "How is search doing?", emit: (e) => events.push(e) });
    return { session, admin, requests, events, run };
  };

  it("runs tools, sends results back, streams the answer and stores every message", async () => {
    const t = setup([
      msg([{ type: "text", text: "Let me check. " }, { type: "tool_use", id: "tu1", name: "search_performance", input: { period: "28d", language: "all" } }], "tool_use"),
      msg([{ type: "text", text: "Search is not imported yet." }]),
    ]);
    const { cost } = await t.run();

    expect(t.requests).toHaveLength(2);
    const first = t.requests[0];
    expect(first).toMatchObject({ model: "claude-opus-5-5", betas: ["server-side-fallback-2026-07-01"], fallbacks: "default", cache_control: { type: "ephemeral" } });
    expect((first.messages as unknown[]).length).toBe(3); // history + the new question
    const second = t.requests[1].messages as { role: string; content: { type: string; tool_use_id?: string; is_error?: boolean }[] }[];
    expect(second.at(-1)!.content[0]).toMatchObject({ type: "tool_result", tool_use_id: "tu1" });
    expect(second.at(-1)!.content[0].is_error).toBeUndefined();

    expect(t.events.filter((e) => e.type === "text").map((e) => (e as { delta: string }).delta).join("")).toBe("Let me check. Search is not imported yet.");
    expect(t.events).toContainEqual({ type: "tool", name: "search_performance", status: "running" });
    expect(t.events).toContainEqual({ type: "tool", name: "search_performance", status: "done" });
    expect(t.events.at(-1)).toMatchObject({ type: "done" });

    const stored = t.admin.ops.filter((o) => o.table === "ai_messages").map((o) => (o.payload as { role: string }).role);
    expect(stored).toEqual(["user", "assistant", "user", "assistant"]); // question, tool call, tool result, answer
    expect(t.admin.rpcCalls.filter((c) => c.fn === "record_api_usage")).toHaveLength(2);
    expect(cost).toBeCloseTo(2 * costOf("claude-opus-5-5", usage));
  });

  it("stops before calling Claude when the budget is used up", async () => {
    const t = setup([], { ai_budget_status: { spent_usd: 100, budget_usd: 100 } });
    await expect(t.run()).rejects.toThrow(BudgetExceededError);
    expect(t.requests).toHaveLength(0);
  });

  it("tells the user when a request is declined", async () => {
    const t = setup([msg([], "refusal")]);
    await t.run();
    expect(t.events.some((e) => e.type === "text" && e.delta.includes("declined"))).toBe(true);
  });

  it("removes tools on the last round so the loop always ends", async () => {
    const loop = Array.from({ length: MAX_TOOL_ROUNDS }, (_, i) =>
      msg([{ type: "tool_use", id: `tu${i}`, name: "keywords", input: {} }], "tool_use"));
    const t = setup([...loop, msg([{ type: "text", text: "Done." }])]);
    await t.run();
    expect(t.requests).toHaveLength(MAX_TOOL_ROUNDS + 1);
    expect(t.requests.at(-1)!.tools).toEqual([]);
    expect(t.requests[0].tools).toHaveLength(TOOL_DEFS.length);
  });
});

// ------------------------------------------------------------------ drafts

const draftInput: DraftInput = {
  page: { url: "https://www.toptiertechservices.com/services/ac", path: "/services/ac", locale: "en", page_type: "service", title: "AC", meta_description: null, h1: "AC", word_count: 300 },
  alternatePath: "/ar/خدمات/مكيفات",
  headings: [{ level: 2, text: "Prices" }, { level: 3, text: "Villas" }],
  text: "Body text ".repeat(2000),
  queries: [{ query: "ac repair dubai", clicks: 3, impressions: 400, avg_position: 8.2, in_title: false, in_h1: false, in_text: true }],
  failedChecks: ["meta_missing"],
};
const lang = { title: "AC Repair Dubai", meta_description: "d", h1: "h", intro: "i", sections: [], faqs: [] };
const draft: Draft = { focus_query: "ac repair dubai", rationale: "r", en: lang, ar: { ...lang, title: "صيانة المكيفات" } };

describe("content drafts", () => {
  it("builds a prompt with the page facts and bounded page text", () => {
    const p = draftPrompt(draftInput);
    expect(p).toContain("Current meta description: (none)");
    expect(p).toContain("ac repair dubai | 3 | 400 | 8.2 | no | no | yes");
    expect(p).toContain("Other-language version: /ar/خدمات/مكيفات");
    expect(p).toContain("  H3: Villas");
    const text = p.slice(p.indexOf("<page_text>"), p.indexOf("</page_text>"));
    expect(text.length).toBeLessThanOrEqual(8000 + 20);
  });

  const parseClient = (response: Record<string, unknown>) => {
    const calls: Record<string, unknown>[] = [];
    const client = { beta: { messages: { parse: async (p: Record<string, unknown>) => { calls.push(p); return response; } } } } as unknown as Anthropic;
    return { client, calls };
  };

  it("returns the structured draft and records the cost", async () => {
    const { client, calls } = parseClient({ model: "claude-opus-5-5", usage, stop_reason: "end_turn", parsed_output: draft });
    const session = fakeDb({ rpc: BUDGET_OK });
    const admin = fakeDb();
    const r = await writeDraft(client, session.db, admin.db, draftInput);
    expect(r.draft.ar.title).toBe("صيانة المكيفات");
    expect(calls[0]).toMatchObject({ fallbacks: "default", output_config: { effort: "high" } });
    expect(admin.rpcCalls[0]).toMatchObject({ fn: "record_api_usage", args: { p_provider: "anthropic", p_operation: "content_draft" } });
  });

  it("fails clearly on refusal or truncated output, still recording usage", async () => {
    for (const [stop, re] of [["refusal", /declined/], ["max_tokens", /incomplete/]] as const) {
      const { client } = parseClient({ model: "claude-opus-5-5", usage, stop_reason: stop, parsed_output: null });
      const admin = fakeDb();
      await expect(writeDraft(client, fakeDb({ rpc: BUDGET_OK }).db, admin.db, draftInput)).rejects.toThrow(re);
      expect(admin.rpcCalls).toHaveLength(1);
    }
  });
});

// ------------------------------------------------------------------ reports

type ReportData = Awaited<ReturnType<typeof gatherReportData>> & { search_console: { period: unknown; biggest_gains: unknown; biggest_losses: unknown } };

const summary = { headline: "Clicks up 12% <b>", highlights: ["AC page +40 clicks"], concerns: [], actions: ["Add FAQs to /services/ac"] };

function reportCtx(db: SupabaseClient, fetchImpl: typeof fetch, env: Record<string, string>, extra: Partial<TaskContext> = {}): TaskContext {
  return { db, siteId: "00000000-0000-0000-0000-000000000001", runId: "run", dryRun: false, signal: new AbortController().signal, cursor: {}, log: () => {}, params: {},
    env, fetch: fetchImpl, now: () => new Date("2026-11-25T17:00:00Z"), ...extra };
}

function reportDb(settings: Record<string, unknown>) {
  return fakeDb({
    tables: { seo_settings: { company_id: "00000000-0000-0000-0000-000000000001", site_url: "https://www.toptiertechservices.com/", locales: ["en", "ar"], ...settings },
      companies: [{ name: "Top Tier Technical Services LLC", domain: "toptiertechservices.com", publishing_enabled: true }], audit_issues: [{ issue_code: "title_missing", severity: "critical" }], referring_domains: [], research_runs: [], seo_recommendations: [] },
    rpc: {
      ...BUDGET_OK,
      google_data_range: { gsc_last: "2026-11-23", ga4_last: "2026-11-24" },
      gsc_summary: { clicks: 120, impressions: 4000, position: 9.1, prev: { clicks: 107, impressions: 3900 } },
      gsc_top_pages: [{ path: "/services/ac", clicks: 50, prev_clicks: 10 }, { path: "/blog/x", clicks: 2, prev_clicks: 9 }],
      keyword_overview: [{ keyword: "ac repair dubai", rank: 5, rank_prev: 11 }, { keyword: "stable", rank: 3, rank_prev: 4 }],
    },
  });
}

function fakeFetch(handler: (url: string, init: RequestInit) => Response | null) {
  const calls: { url: string; body: unknown }[] = [];
  const f = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, body: init.body ? JSON.parse(String(init.body)) : null });
    const r = handler(url, init);
    if (!r) throw new Error(`unexpected fetch ${url}`);
    return r;
  }) as typeof fetch;
  return { f, calls };
}
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json", "request-id": "req_1" } });
const claudeReply = () => json({ id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5", stop_reason: "end_turn", stop_sequence: null, usage,
  content: [{ type: "text", text: JSON.stringify(summary) }] });

describe("report jobs", () => {
  const env = { ANTHROPIC_API_KEY: "sk-test", RESEND_API_KEY: "re_test", NOTIFY_EMAIL_FROM: "SEO <seo@example.com>", APP_URL: "https://seo.example.com" };

  it("writes the daily report with Claude, saves it and emails the recipients", async () => {
    const { db, ops, rpcCalls } = reportDb({ report_recipients: ["owner@example.com"], daily_report_enabled: true, weekly_report_enabled: true });
    const { f, calls } = fakeFetch((url) => url.includes("/v1/messages") ? claudeReply() : url === "https://api.resend.com/emails" ? json({ id: "e1" }) : null);
    const r = await reportDaily(reportCtx(db, f, env));
    expect(r.status).toBe("succeeded");

    const saved = ops.find((o) => o.table === "seo_reports" && o.op === "upsert")!;
    expect(saved.opts).toEqual({ onConflict: "company_id,period_type,period_start" });
    const row = saved.payload as { period_type: string; period_start: string; data: ReportData; summary: unknown };
    expect(row).toMatchObject({ period_type: "daily", period_start: "2026-11-25", summary });
    // figures: the single-day GSC window, the movers and the rank change ≥ 3
    expect(row.data.search_console.period).toEqual({ from: "2026-11-23", to: "2026-11-23" });
    expect(row.data.search_console.biggest_gains).toEqual([{ path: "/services/ac", clicks: 50, change: 40 }]);
    expect(row.data.search_console.biggest_losses).toEqual([{ path: "/blog/x", clicks: 2, change: -7 }]);
    expect(row.data.ranking_changes_7d).toEqual([{ keyword: "ac repair dubai", from: 11, to: 5 }]);
    expect(row.data.new_technical_issues).toEqual({ "critical:title_missing": 1 });

    const claude = calls.find((c) => c.url.includes("/v1/messages"))!.body as Record<string, unknown>;
    expect(claude).toMatchObject({ model: "claude-opus-5-5", fallbacks: "default" });
    const email = calls.find((c) => c.url.includes("resend"))!.body as { to: string[]; html: string; subject: string };
    expect(email.to).toEqual(["owner@example.com"]);
    expect(email.html).toContain("Clicks up 12% &lt;b&gt;");
    expect(email.html).toContain("https://seo.example.com/reports");
    expect(ops.find((o) => o.table === "seo_reports" && o.op === "update")!.payload).toMatchObject({ delivery: { emailed: true } });
    expect(rpcCalls.some((c) => c.fn === "record_api_usage")).toBe(true);
  });

  it("covers seven days for the weekly report", async () => {
    const { db, ops } = reportDb({ report_recipients: [], weekly_report_enabled: false });
    const { f } = fakeFetch((url) => url.includes("/v1/messages") ? claudeReply() : null);
    await reportWeekly(reportCtx(db, f, env));
    const row = ops.find((o) => o.op === "upsert")!.payload as { period_start: string; period_end: string; data: ReportData };
    expect([row.period_start, row.period_end]).toEqual(["2026-11-19", "2026-11-25"]);
    expect(row.data.search_console.period).toEqual({ from: "2026-11-17", to: "2026-11-23" });
    expect(ops.find((o) => o.op === "update")!.payload).toMatchObject({ delivery: { emailed: false, reason: "disabled in Settings" } });
  });

  it("still saves the figures without an API key", async () => {
    const { db, ops } = reportDb({ report_recipients: ["owner@example.com"], daily_report_enabled: true });
    const { f, calls } = fakeFetch((url) => url.includes("resend") ? json({ id: "e1" }) : null);
    const r = await reportDaily(reportCtx(db, f, { RESEND_API_KEY: "re", NOTIFY_EMAIL_FROM: "a@b.c" }));
    expect(r.status).toBe("partial");
    expect((ops.find((o) => o.op === "upsert")!.payload as { summary: { headline: string } }).summary.headline).toMatch(/AI summary unavailable: ANTHROPIC_API_KEY/);
    expect(calls.some((c) => c.url.includes("anthropic"))).toBe(false);
  });

  it("records an email failure on the report instead of failing the job", async () => {
    const { db, ops } = reportDb({ report_recipients: ["owner@example.com"], daily_report_enabled: true });
    const { f } = fakeFetch((url) => url.includes("/v1/messages") ? claudeReply() : url.includes("resend") ? json({ message: "bad from" }, 422) : null);
    const r = await reportDaily(reportCtx(db, f, env));
    expect(r.status).toBe("succeeded");
    expect(ops.find((o) => o.op === "update")!.payload).toMatchObject({ delivery: { emailed: false, error: expect.stringContaining("Resend 422") } });
  });

  it("dry runs write nothing", async () => {
    const { db, ops, rpcCalls } = reportDb({});
    const { f } = fakeFetch((url) => url.includes("/v1/messages") ? claudeReply() : null);
    const r = await reportDaily(reportCtx(db, f, env, { dryRun: true }));
    expect(r.summary).toMatch(/^Dry run/);
    expect(ops.filter((o) => o.op !== "select")).toEqual([]);
    expect(rpcCalls.some((c) => c.fn === "record_api_usage")).toBe(false);
  });

  it("escapes the email HTML", () => {
    const html = reportEmailHtml("weekly", { start: "2026-11-19", end: "2026-11-25" }, { headline: "<script>", highlights: ['"x"'], concerns: [], actions: [] });
    expect(html).not.toContain("<script>");
    expect(html).toContain("&quot;x&quot;");
    expect(html).toContain("2026-11-19 – 2026-11-25");
    expect(html).not.toContain("Concerns");
  });
});
