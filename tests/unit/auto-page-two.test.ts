import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { AUTOMATION_USER } from "@/lib/automation/constants";
import type { MetaChange } from "@/lib/changes/meta";
import { autoOptimize } from "@/lib/runner/jobs/auto-optimize";
import type { TaskContext } from "@/lib/runner/tasks";
import type { OpportunityRow } from "@/lib/seo/opportunities";

// Band B (page 2) searches the page text never mentions get a new section, added after the page's earlier sections.

const SITE = "https://www.toptiertechservices.com";
const EN = "/services/ac-maintenance-repair-dubai", AR = "/ar/صيانة-واصلاح-المكيفات/خدمات";
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json", "request-id": "r" } });
const KEY = Buffer.from(generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString()).toString("base64");
const GH_ENV = { ANTHROPIC_API_KEY: "sk-test", GITHUB_APP_ID: "1", GITHUB_APP_INSTALLATION_ID: "2", GITHUB_APP_PRIVATE_KEY_B64: KEY };

const pg = (id: string, locale: string, alt: string, path: string, title: string, desc: string, h1: string) =>
  ({ id, url: `${SITE}${encodeURI(path)}`, path, locale, page_type: "service", title, meta_description: desc, h1, word_count: 900, alternate_page_id: alt });
const PAGES: Record<string, ReturnType<typeof pg>> = {
  en1: pg("en1", "en", "ar1", EN, "AC Maintenance and Repair Dubai | Top Tier", "AC maintenance and repair in Dubai for villas and apartments, with certified technicians and clear prices.", "AC Maintenance and Repair in Dubai"),
  ar1: pg("ar1", "ar", "en1", AR, "صيانة وإصلاح المكيفات في دبي | توب تير", "صيانة وإصلاح المكيفات في دبي للفلل والشقق مع فنيين معتمدين وأسعار واضحة لكل خدمة.", "صيانة وإصلاح المكيفات في دبي"),
};
const opp = (o: Partial<OpportunityRow> = {}): OpportunityRow => ({
  query_id: "q1", query: "ac gas refill dubai", locale: "en", clicks: 1, impressions: 120, avg_position: 14,
  page_id: "en1", path: EN, url: `${SITE}${EN}`, page_type: "service", page_count: 1,
  in_title: true, in_h1: true, in_text: false, search_volume: null, difficulty: null, status: "new", status_note: null, status_updated_at: null, ...o,
});

const DRAFT = {
  focus_query: "ac gas refill dubai", rationale: "The page ranks on page 2 for AC gas refills but never explains them.",
  en: { title: "AC Gas Refill and Repair Dubai", meta_description: "AC gas refill, leak checks and repair in Dubai for villas and apartments, by certified technicians with clear prices.",
    h1: "AC Gas Refill and Repair in Dubai", intro: "i", sections: [{ heading: "AC Gas Refill in Dubai", summary: "When a refill is needed and what the visit includes." }], faqs: [] },
  ar: { title: "تعبئة غاز المكيف في دبي", meta_description: "تعبئة غاز المكيفات وفحص التسريب والإصلاح في دبي للفلل والشقق مع فنيين معتمدين وأسعار واضحة.",
    h1: "تعبئة غاز المكيف في دبي", intro: "i", sections: [{ heading: "تعبئة غاز المكيف في دبي", summary: "متى تحتاج إلى التعبئة وماذا تشمل الزيارة." }], faqs: [] },
};
const SECTION = {
  en: [{ heading: "AC Gas Refill in Dubai", paragraphs: ["Our technicians check the system for leaks before any AC gas refill, repair the leak first, then refill to the level the unit is designed for."] }],
  ar: [{ heading: "تعبئة غاز المكيف في دبي", paragraphs: ["يفحص فنيونا النظام بحثاً عن أي تسريب قبل تعبئة غاز المكيف، ويصلحون التسريب أولاً، ثم يعيدون التعبئة إلى المستوى المناسب للوحدة."] }],
};
const EARLIER = {
  en: { heading: "Villa AC Servicing", paragraphs: ["Villas often have several split units and a ducted system, so a service visit covers every indoor unit, the outdoor units and the drain lines."] },
  ar: { heading: "صيانة مكيفات الفلل", paragraphs: ["غالباً ما تحتوي الفلل على عدة وحدات سبليت ونظام مخفي، لذلك تشمل زيارة الصيانة كل الوحدات الداخلية والخارجية وخطوط التصريف."] },
};

function setup(o: { mode?: string; overrides?: Record<string, unknown> | null; section?: typeof SECTION; opps?: OpportunityRow[]; noGitHub?: boolean;
  daily?: number; pages?: Record<string, ReturnType<typeof pg>> } = {}) {
  const pages = { ...PAGES, ...o.pages };
  const ops: { table: string; op: string; payload: unknown }[] = [];
  let crN = 0;
  const chain = (table: string) => {
    const f: Record<string, unknown> = {};
    let op = "select", payload: unknown = null;
    const c: Record<string, unknown> = {};
    for (const m of ["select", "order", "limit", "is", "neq", "not", "range", "gte"]) c[m] = () => c;
    c.eq = (k: string, v: unknown) => { f[k] = v; return c; };
    c.in = (k: string, v: unknown) => { f[k] = v; return c; };
    c.update = (p: unknown) => { op = "update"; payload = p; return c; };
    c.insert = (p: unknown) => { op = "insert"; payload = p; return c; };
    c.upsert = (p: unknown) => { op = "upsert"; payload = p; return c; };
    const data = (single: boolean) => {
      if (op !== "select") {
        ops.push({ table, op, payload });
        return { data: table === "change_requests" && op === "insert" ? { id: `cr${++crN}` } : op === "insert" ? { id: `${table}-1` } : null, error: null };
      }
      if (table === "seo_settings") return { data: { automation_mode: o.mode ?? "auto", automation_daily_pages: o.daily ?? 5, automation_score_threshold: 85, automation_opportunities: true }, error: null };
      if (table === "companies") return { data: { id: "s", slug: "top-tier", name: "Top Tier", publishing_enabled: true, github_repo: "engriqbalsaid/top-tier" }, error: null };
      if (table === "seo_pages" && typeof f.id === "string") return { data: pages[f.id] ?? null, error: null };
      if (table === "page_content" && typeof f.page_id === "string") return { data: { text: f.page_id.startsWith("en") ? "We service and repair split and ducted AC units in Dubai villas." : "نصلح المكيفات في دبي.", headings: [] }, error: null };
      return { data: single ? null : [], error: null };
    };
    c.maybeSingle = async () => data(true);
    c.single = async () => data(true);
    c.then = (res: (v: unknown) => unknown) => Promise.resolve(data(false)).then(res);
    return c;
  };
  const rpc = async (fn: string) => {
    if (fn === "google_data_range") return { data: { gsc_last: "2026-12-01" }, error: null };
    if (fn === "growth_opportunities") return { data: o.opps ?? [opp()], error: null };
    if (fn === "content_page_queries") return { data: [], error: null };
    if (fn === "ai_budget_status") return { data: { spent_usd: 1, budget_usd: 100 }, error: null };
    if (fn === "url_cluster_pages") return { data: { members: [], targets: [] }, error: null };
    return { data: [], error: null };
  };
  const table = o.overrides === undefined ? { [EN]: { title: PAGES.en1.title, description: PAGES.en1.meta_description, sections: [EARLIER.en] },
    [AR]: { title: PAGES.ar1.title, description: PAGES.ar1.meta_description, sections: [EARLIER.ar] } } : o.overrides;
  const calls: string[] = [];
  const f = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    calls.push(url);
    if (url.includes("anthropic")) {
      const finalCopy = String(init.body ?? "").includes("Write the finished copy");
      return json({ id: "m", type: "message", role: "assistant", model: "claude-opus-5-5", stop_reason: "end_turn", stop_sequence: null,
        usage: { input_tokens: 2000, output_tokens: 600 }, content: [{ type: "text", text: JSON.stringify(finalCopy ? o.section ?? SECTION : DRAFT) }] });
    }
    if (url.endsWith("/access_tokens")) return json({ token: "t" });
    if (url.includes("/contents/src/i18n/seo-overrides.json")) {
      return table === null ? json({ message: "Not Found" }, 404) : json({ content: Buffer.from(JSON.stringify(table)).toString("base64"), encoding: "base64", sha: "s", size: 10 });
    }
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;
  const ctx: TaskContext = { db: { from: chain, rpc } as unknown as SupabaseClient, siteId: "s", runId: "r", dryRun: false, signal: new AbortController().signal,
    cursor: {}, log: () => {}, params: {}, env: o.noGitHub ? { ANTHROPIC_API_KEY: "sk-test" } : GH_ENV, fetch: f, now: () => new Date("2026-12-03T20:00:00Z") };
  return { ctx, ops, calls };
}
const metaCrs = (ops: { table: string; op: string; payload: unknown }[]) =>
  ops.filter((x) => x.table === "change_requests" && x.op === "insert").map((x) => x.payload as { title: string; reason: string; created_by: string; changes: MetaChange[] });

describe("auto_optimize: page-2 searches the page never mentions", () => {
  it("adds one section answering the search (EN + AR), after the page's earlier sections, without touching the title", async () => {
    const { ctx, ops } = setup();
    const r = await autoOptimize(ctx);
    const [cr] = metaCrs(ops);
    expect(cr.title).toBe(`Auto: a new section for ${EN} (search: "ac gas refill dubai")`);
    expect(cr.created_by).toBe(AUTOMATION_USER);
    expect(cr.reason).toContain('a section answering it was added: "AC Gas Refill in Dubai"');
    const en = cr.changes.find((c) => c.locale === "en")!, ar = cr.changes.find((c) => c.locale === "ar")!;
    expect(en.proposed.title).toBe(PAGES.en1.title);          // the title already uses the search's words: kept
    expect(en.proposed.h1).toBeUndefined();
    expect(en.proposed.sections!.map((s) => s.heading)).toEqual(["Villa AC Servicing", "AC Gas Refill in Dubai"]);
    expect(ar.proposed.sections!.map((s) => s.heading)).toEqual(["صيانة مكيفات الفلل", "تعبئة غاز المكيف في دبي"]);
    expect(en.current.sections).toEqual([EARLIER.en]);
    expect(r.counts).toMatchObject({ opportunity_titles: 1, opportunity_sections: 1 });
    expect(ops.find((x) => x.table === "seo_opportunity_status")?.payload).toMatchObject({ status: "in_progress", note: expect.stringContaining("a new section") });
  });

  it("writes the title and H1 and the section together when both are missing", async () => {
    const { ctx, ops } = setup({ opps: [opp({ in_title: false, in_h1: false })] });
    await autoOptimize(ctx);
    const [cr] = metaCrs(ops);
    expect(cr.title).toBe(`Auto: title, description and H1 and a new section for ${EN} (search: "ac gas refill dubai")`);
    expect(cr.changes.find((c) => c.locale === "en")!.proposed).toMatchObject({ title: DRAFT.en.title, h1: DRAFT.en.h1 });
  });

  it("files nothing when the section leaves out the search, or the overrides file cannot be read", async () => {
    const off = setup({ section: { en: [{ heading: "Our Team", paragraphs: ["Our technicians are trained on every major brand of split and ducted unit found in Dubai homes."] }], ar: SECTION.ar } });
    const r = await autoOptimize(off.ctx);
    expect(metaCrs(off.ops)).toEqual([]);
    expect(r.counts).toMatchObject({ skipped: 1, opportunity_sections: 0 });
    const noRepo = setup({ noGitHub: true });
    const r2 = await autoOptimize(noRepo.ctx);
    expect(metaCrs(noRepo.ops)).toEqual([]);
    expect(JSON.stringify(r2.errors)).toMatch(/cannot read the website's overrides file/);
  });

  it("skips the section when the page already has the most sections the website takes, or a sentence repeats another page", async () => {
    const four = Array.from({ length: 4 }, (_, i) => ({ heading: `H${i}`, paragraphs: [`${"x".repeat(90)} ${i}`] }));
    const full = setup({ overrides: { [EN]: { title: "t", description: "d", sections: four }, [AR]: { title: "t", description: "d", sections: four } } });
    await autoOptimize(full.ctx);
    expect(metaCrs(full.ops)).toEqual([]);
    expect(full.calls.filter((u) => u.includes("anthropic"))).toHaveLength(1);   // no final copy was written for a full page
    const dup = setup({ overrides: { "/services/other": { title: "t", description: "d", sections: [{ heading: "x", paragraphs: SECTION.en[0].paragraphs }] } } });
    await autoOptimize(dup.ctx);
    expect(metaCrs(dup.ops)).toEqual([]);
  });

  it("in draft mode leaves the change waiting for approval", async () => {
    const { ctx, ops } = setup({ mode: "draft" });
    await autoOptimize(ctx);
    expect(ops.filter((x) => x.table === "change_requests" && x.op === "update").map((x) => (x.payload as { status: string }).status)).toEqual(["pending_approval"]);
  });

  it("works on several pages at once, but never more than tonight's pages, and never both languages of one page", async () => {
    const more: Record<string, ReturnType<typeof pg>> = {};
    for (let n = 2; n <= 9; n++) {
      more[`en${n}`] = { ...PAGES.en1, id: `en${n}`, alternate_page_id: `ar${n}`, path: `${EN}-${n}`, url: `${SITE}${EN}-${n}` };
      more[`ar${n}`] = { ...PAGES.ar1, id: `ar${n}`, alternate_page_id: `en${n}`, path: `${AR}-${n}`, url: `${SITE}${encodeURI(`${AR}-${n}`)}` };
    }
    const opps = [opp({ query_id: "q-ar1", page_id: "ar1", locale: "ar", impressions: 900 }), opp({ impressions: 800 }),   // the same page in both languages
      ...Array.from({ length: 8 }, (_, i) => opp({ query_id: `q${i + 2}`, page_id: `en${i + 2}`, path: `${EN}-${i + 2}`, impressions: 100 - i }))];
    const { ctx, ops } = setup({ daily: 4, pages: more, opps, overrides: {} });
    const r = await autoOptimize(ctx);
    const crs = metaCrs(ops);
    expect(crs).toHaveLength(4);
    const pairs = crs.map((c) => c.changes.find((x) => x.locale === "en")!.path);
    expect(new Set(pairs).size).toBe(4);
    expect(pairs.filter((x) => x === EN).length).toBeLessThanOrEqual(1);   // ar1 and en1 are one page: at most one change
    expect(r.counts).toMatchObject({ opportunity_titles: 4 });
  });
});
