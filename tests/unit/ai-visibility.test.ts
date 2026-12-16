import { describe, expect, it } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import type { SupabaseClient } from "@supabase/supabase-js";
import { analyzeAnswer, askWithSearch, hasBusinessSchema, robotsAiAccess } from "@/lib/ai/visibility";
import { aiVisibility } from "@/lib/runner/jobs/ai-visibility";
import type { TaskContext } from "@/lib/runner/tasks";

const SITE = "https://www.toptiertechservices.com";
const BRAND = { domain: "toptiertechservices.com", names: ["Top Tier Technical Services", "Top Tier", "توب تير"] };
const COMPS = [{ domain: "rival-ac.ae", name: "Rival AC" }, { domain: "dubai-fixers.com", name: null }, { domain: "homecare-uae.ae", name: "HomeCare UAE" }];

describe("answer analysis", () => {
  it("finds the brand in English and Arabic, citations and competitors", () => {
    const a = analyzeAnswer("1. **Top Tier Technical Services** – same-day AC repair.\n2. Rival AC (rival-ac.ae).\n3. Dubai Fixers is popular.",
      ["https://www.toptiertechservices.com/services/ac", "https://dubizzle.com/x", "https://www.dubizzle.com/y"], BRAND, COMPS);
    expect(a).toEqual({ brand_mentioned: true, site_cited: true, cited_domains: ["toptiertechservices.com", "dubizzle.com"],
      competitors_mentioned: ["rival-ac.ae", "dubai-fixers.com"] });
    expect(analyzeAnswer("ننصح بشركة توب تير للخدمات الفنية", [], BRAND, COMPS).brand_mentioned).toBe(true);
  });

  it("does not match brand words inside other words or a different company", () => {
    expect(analyzeAnswer("We use top-tierless and stoptier tools; HomeCareUAEX", [], BRAND, COMPS))
      .toMatchObject({ brand_mentioned: false, competitors_mentioned: [] });
    expect(analyzeAnswer("Try Top Tier Cleaning Co.", ["https://top-tier-cleaning.ae"], { ...BRAND, names: ["Top Tier Technical"] }, []))
      .toMatchObject({ brand_mentioned: false, site_cited: false });
  });

  it("reads AI crawler rules from robots.txt", () => {
    const r = robotsAiAccess("User-agent: *\nDisallow: /admin\n\nUser-agent: GPTBot\nUser-agent: CCBot\nDisallow: /\n\nUser-agent: ClaudeBot\nAllow: /\n");
    expect(r).toMatchObject({ GPTBot: "blocked", CCBot: "blocked", ClaudeBot: "allowed", PerplexityBot: "allowed" });
    expect(robotsAiAccess("User-agent: *\nDisallow: /")).toMatchObject({ ClaudeBot: "blocked", "Google-Extended": "blocked" });
    expect(hasBusinessSchema(["WebSite", "HVACBusiness"])).toBe(true);
    expect(hasBusinessSchema(["WebSite", "FAQPage"])).toBe(false);
  });
});

// ------------------------------------------------------------------ asking with web search

const usage = (searches: number) => ({ input_tokens: 2000, output_tokens: 400, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, server_tool_use: { web_search_requests: searches } });
function fakeClient(responses: Record<string, unknown>[]) {
  const requests: Record<string, unknown>[] = [];
  const client = { beta: { messages: { create: async (p: Record<string, unknown>) => { requests.push(structuredClone(p)); return responses.shift(); } } } } as unknown as Anthropic;
  return { client, requests };
}

describe("asking a question with web search", () => {
  it("uses Dubai web search, resumes paused turns, and collects citations, sources and cost", async () => {
    const { client, requests } = fakeClient([
      { model: "claude-opus-5-5", stop_reason: "pause_turn", usage: usage(3), content: [
        { type: "server_tool_use", id: "s1", name: "web_search", input: { query: "best AC company Dubai" } },
        { type: "web_search_tool_result", tool_use_id: "s1", content: [{ type: "web_search_result", url: "https://www.toptiertechservices.com/", title: "Top Tier" }] }] },
      { model: "claude-opus-5-5", stop_reason: "end_turn", usage: usage(1), content: [
        { type: "text", text: "Top Tier Technical Services is well reviewed. ", citations: [{ type: "web_search_result_location", url: "https://www.toptiertechservices.com/services/ac" }] },
        { type: "text", text: "Also see https://rival-ac.ae." }] },
    ]);
    const r = await askWithSearch(client, "Best AC company in Dubai?");
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({ model: "claude-opus-5-5", fallbacks: "default",
      tools: [{ type: "web_search_20260209", name: "web_search", max_uses: 5, user_location: { city: "Dubai", timezone: "Asia/Dubai" } }] });
    expect(JSON.stringify(requests[0].tools)).not.toContain("country");
    expect((requests[0].system as string)).not.toMatch(/top tier/i);           // neutral question
    expect((requests[1].messages as unknown[]).length).toBe(2);                // paused turn sent back, no extra user message
    expect(r.searches).toBe(4);
    expect(r.sources).toEqual(["https://www.toptiertechservices.com/"]);
    expect(r.urls).toEqual(["https://www.toptiertechservices.com/services/ac", "https://rival-ac.ae"]);
    expect(r.cost).toBeCloseTo(2 * (2000 * 4 + 400 * 20) / 1e6 + 4 * 0.01);
  });

  it("searches without a location if the API refuses it", async () => {
    const requests: Record<string, unknown>[] = [];
    const client = { beta: { messages: { create: async (p: Record<string, unknown>) => {
      requests.push(structuredClone(p));
      if (JSON.stringify(p.tools).includes("user_location")) throw Object.assign(new Error('400 {"message":"tools.0.web_search_20260209: Country code XX is not supported."}'), { status: 400 });
      return { model: "claude-opus-5-5", stop_reason: "end_turn", usage: usage(1), content: [{ type: "text", text: "Answer" }] };
    } } } } as unknown as Anthropic;
    const r = await askWithSearch(client, "q");
    expect(r.text).toBe("Answer");
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[1].tools)).not.toContain("user_location");
    const other = { beta: { messages: { create: async () => { throw Object.assign(new Error("400 invalid model"), { status: 400 }); } } } } as unknown as Anthropic;
    await expect(askWithSearch(other, "q")).rejects.toThrow(/invalid model/);   // unrelated errors are not retried
  });
});

// ------------------------------------------------------------------ the job

function fakeDb(o: { budget?: { spent_usd: number; budget_usd: number } } = {}) {
  const ops: { table: string; op: string; payload: unknown; opts?: unknown }[] = [];
  const rpcs: string[] = [];
  const tables: Record<string, unknown> = {
    seo_settings: { site_url: `${SITE}/`, gsc_site_url: null, ga4_property_id: null },
    ai_visibility_prompts: [{ id: "q1", prompt: "Best AC company in Dubai?", locale: "en" }, { id: "q2", prompt: "أفضل شركة صيانة مكيفات في دبي؟", locale: "ar" }],
    competitors: COMPS, seo_pages: [{ id: "home", path: "/" }], page_audits: { schema_types: ["WebSite", "HVACBusiness"] },
    // the site's brand names come from public.companies
    companies: { id: "00000000-0000-0000-0000-000000000001", slug: "top-tier", name: "Top Tier Technical Services LLC", short_name: "Top Tier",
      brand_names: ["Top Tier Technical Services", "Top Tier Technical", "TopTier", "Top Tier", "توب تير"], publishing_enabled: true, github_repo: "engriqbalsaid/top-tier" },
  };
  const chain = (table: string) => {
    let op = "select", payload: unknown = null, opts: unknown;
    const c: Record<string, unknown> = {};
    for (const m of ["select", "eq", "in", "order", "limit", "is"]) c[m] = () => c;
    for (const m of ["insert", "upsert", "update"]) c[m] = (p: unknown, x?: unknown) => { op = m; payload = p; opts = x; return c; };
    c.maybeSingle = async () => ({ data: tables[table] ?? null, error: null });
    c.then = (res: (v: unknown) => unknown) => { if (op !== "select") ops.push({ table, op, payload, opts }); return Promise.resolve({ data: op === "select" ? tables[table] ?? null : null, error: null }).then(res); };
    return c;
  };
  const db = { from: chain, rpc: async (fn: string) => { rpcs.push(fn); return { data: fn === "ai_budget_status" ? o.budget ?? { spent_usd: 1, budget_usd: 100 } : null, error: null }; } } as unknown as SupabaseClient;
  return { db, ops, rpcs };
}
const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { "content-type": "application/json", "request-id": "r" } });
const site = (url: string) => url.endsWith("/llms.txt") ? new Response("not found", { status: 404 })
  : url.endsWith("/robots.txt") ? new Response("User-agent: *\nAllow: /\n\nUser-agent: GPTBot\nDisallow: /\n") : null;
const answer = (text: string, url: string) => json({ id: "m", type: "message", role: "assistant", model: "claude-opus-5-5", stop_reason: "end_turn", stop_sequence: null,
  usage: usage(2), content: [{ type: "text", text, citations: [{ type: "web_search_result_location", url, title: "t", cited_text: "c", encrypted_index: "e" }] }] });
const ctx = (db: SupabaseClient, f: typeof fetch, env: Record<string, string>, extra: Partial<TaskContext> = {}): TaskContext => ({
  db, siteId: "00000000-0000-0000-0000-000000000001", runId: "run", dryRun: false, signal: new AbortController().signal, cursor: {}, log: () => {}, params: {}, env, fetch: f, now: () => new Date("2026-12-02T05:00:00Z"), ...extra });

describe("ai_visibility job", () => {
  it("checks readiness, asks each question and records mentions, citations and cost", async () => {
    const { db, ops, rpcs } = fakeDb();
    let n = 0;
    const f = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      return site(url) ?? (url.includes("/v1/messages") ? (n++ === 0 ? answer("Top Tier Technical Services offers same-day AC repair.", `${SITE}/services/ac`) : answer("ننصح بشركة Rival AC.", "https://rival-ac.ae/")) : new Response("?", { status: 500 }));
    }) as typeof fetch;
    const r = await aiVisibility(ctx(db, f, { ANTHROPIC_API_KEY: "sk-test" }));
    expect(r.status).toBe("succeeded");
    expect(r.counts).toMatchObject({ questions: 2, checked: 2, mentioned: 1, cited: 1, searches: 4 });

    const ready = ops.find((o) => o.table === "ai_readiness_checks")!.payload as Record<string, Record<string, unknown>>;
    expect(ready.llms_txt).toMatchObject({ status: 404 });
    expect(ready.robots).toMatchObject({ GPTBot: "blocked", ClaudeBot: "allowed" });
    expect(ready.schema).toMatchObject({ has_business: true, audited: true });

    const rows = ops.filter((o) => o.table === "ai_visibility_checks");
    expect(rows.map((x) => x.opts)).toEqual([{ onConflict: "prompt_id,checked_on" }, { onConflict: "prompt_id,checked_on" }]);
    expect(rows[0].payload).toMatchObject({ prompt_id: "q1", brand_mentioned: true, site_cited: true, cited_domains: ["toptiertechservices.com"], error: null });
    expect(rows[1].payload).toMatchObject({ prompt_id: "q2", brand_mentioned: false, competitors_mentioned: ["rival-ac.ae"] });
    expect(rpcs.filter((x) => x === "record_api_usage")).toHaveLength(2);
    expect(r.summary).toMatch(/robots.txt blocks GPTBot/);
  });

  it("stops at the AI budget, and still checks readiness without an API key", async () => {
    const t = fakeDb({ budget: { spent_usd: 100, budget_usd: 100 } });
    const f = (async (input: RequestInfo | URL) => site(String(input)) ?? new Response("unexpected", { status: 500 })) as typeof fetch;
    const r = await aiVisibility(ctx(t.db, f, { ANTHROPIC_API_KEY: "sk-test" }));
    expect(r.errors).toEqual([{ step: "budget", message: expect.stringMatching(/budget/) }]);
    expect(t.ops.filter((o) => o.table === "ai_visibility_checks")).toEqual([]);

    const u = fakeDb();
    const r2 = await aiVisibility(ctx(u.db, f, {}));
    expect(r2.status).toBe("partial");
    expect(u.ops.map((o) => o.table)).toEqual(["ai_readiness_checks"]);
  });

  it("re-checks only AI readiness for the Refresh button: no questions, no cost, no API key needed", async () => {
    const t = fakeDb();
    const f = (async (input: RequestInfo | URL) => site(String(input)) ?? new Response("unexpected", { status: 500 })) as typeof fetch;
    const r = await aiVisibility(ctx(t.db, f, {}, { params: { questions: false } }));
    expect(r.status).toBe("succeeded");
    expect(r.errors ?? []).toEqual([]);
    expect(t.ops.map((o) => o.table)).toEqual(["ai_readiness_checks"]);
    expect(t.rpcs).not.toContain("record_api_usage");
    expect(r.summary).toMatch(/no questions asked/);
  });
});
