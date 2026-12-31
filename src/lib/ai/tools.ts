// The assistant's tools. All reads go through the signed-in user's Supabase session, so Row Level Security
// applies; the only write (save_recommendation) creates a recommendation, never a website change.
import type { SiteBrief } from "./site-brief";
import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { BetaTool } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { z } from "zod";
import { channelValue, periodRange, type ChannelKey, type PeriodKey } from "@/lib/periods";
import { buildMetaChanges } from "@/lib/changes/build";
import { metaProblems, metaWarnings } from "@/lib/changes/meta";
import { pageContentScore } from "@/lib/seo/content-score";
import { isoDate } from "@/lib/seo/dates";

const PERIOD = { type: "string", enum: ["7d", "28d", "3m", "6m", "12m", "16m"], description: "Time period ending on the newest day with data" } as const;

export const TOOL_DEFS: BetaTool[] = [
  {
    name: "search_performance",
    description: "Google Search Console totals (clicks, impressions, CTR, position) against the previous period, top pages, top queries and devices.",
    input_schema: { type: "object", additionalProperties: false, required: ["period", "language"],
      properties: { period: PERIOD, language: { type: "string", enum: ["all", "en", "ar"] } } },
    strict: true,
  },
  {
    name: "analytics",
    description: "Google Analytics 4: sessions, users, engagement and key events (leads) against the previous period, channels and top landing pages.",
    input_schema: { type: "object", additionalProperties: false, required: ["period", "channel"],
      properties: { period: PERIOD, channel: { type: "string", enum: ["organic", "all"] } } },
    strict: true,
  },
  {
    name: "page_report",
    description: "Everything about one page: title, description, H1, content score and failed checks, the searches it appears for, open technical issues, internal links pointing to it and its English/Arabic counterpart. Give the URL path, e.g. /services/ac-maintenance-dubai.",
    input_schema: { type: "object", additionalProperties: false, required: ["path"], properties: { path: { type: "string" } } },
    strict: true,
  },
  {
    name: "content_opportunities",
    description: "Pages with the biggest content opportunity: impressions weighted by how much their content score can improve, with the checks each fails.",
    input_schema: { type: "object", additionalProperties: false, required: [], properties: {} },
    strict: true,
  },
  {
    name: "keywords",
    description: "Tracked and saved keywords: Dubai Google rank and 7-day change, Search Console clicks/position (last 28 days), Moz volume and difficulty, target page.",
    input_schema: { type: "object", additionalProperties: false, required: [], properties: {} },
    strict: true,
  },
  {
    name: "technical_issues",
    description: "Technical audit summary: issue counts by type, duplicate titles/descriptions, broken internal links, orphan pages, hreflang problems, Core Web Vitals.",
    input_schema: { type: "object", additionalProperties: false, required: [], properties: {} },
    strict: true,
  },
  {
    name: "cannibalization",
    description: "Search queries where two or more pages in the same language split Google's impressions.",
    input_schema: { type: "object", additionalProperties: false, required: [], properties: {} },
    strict: true,
  },
  {
    name: "backlinks_and_competitors",
    description: "Moz Domain Authority and linking domains, new and lost referring domains, competitors' authority and keyword head-to-head, and the link gap.",
    input_schema: { type: "object", additionalProperties: false, required: [], properties: {} },
    strict: true,
  },
  {
    name: "save_recommendation",
    description: "Save a concrete, actionable recommendation to the team's list (only when the user agrees or asks). It is a to-do for a person, not a change to the website.",
    input_schema: { type: "object", additionalProperties: false, required: ["title", "rationale", "module", "page_path", "impact", "effort"],
      properties: {
        title: { type: "string", description: "Short imperative, e.g. 'Add an FAQ section to the AC maintenance page'" },
        rationale: { type: "string", description: "Why, with the supporting numbers" },
        module: { type: "string", enum: ["content", "technical", "internal_links", "keywords", "backlinks", "cannibalization", "general"] },
        page_path: { type: "string", description: "The page's path, or an empty string if it is not about one page" },
        impact: { type: "integer", enum: [1, 2, 3, 4, 5], description: "Expected impact, 5 = highest" },
        effort: { type: "integer", enum: [1, 2, 3, 4, 5], description: "Effort, 5 = most work" },
      } },
    strict: true,
  },
  {
    name: "draft_change_request",
    description: "Draft a new SEO title and meta description for a page AND its other-language version (English and Arabic together), as a DRAFT change request in the Approval center. It does not change the website: a person must submit it, an admin must approve it, and someone must merge the resulting pull request. Only when the user asks for it. Titles 10-60 characters, best 54 or fewer and without the brand name (the site appends ' | Top Tier' when it fits, and Google cuts titles over 60 characters), descriptions 50-170. The Arabic must be natural Modern Standard Arabic for UAE searchers.",
    input_schema: { type: "object", additionalProperties: false, required: ["page_path", "en_title", "en_description", "ar_title", "ar_description", "reason"],
      properties: {
        page_path: { type: "string", description: "Path of the English or Arabic page, e.g. /services/ac-maintenance-repair-dubai" },
        en_title: { type: "string" }, en_description: { type: "string" },
        ar_title: { type: "string" }, ar_description: { type: "string" },
        reason: { type: "string", description: "Why, with the supporting numbers (shown to the approver)" },
      } },
    strict: true,
  },
];

const PeriodSchema = z.enum(["7d", "28d", "3m", "6m", "12m", "16m"]);
const INPUTS = {
  search_performance: z.object({ period: PeriodSchema, language: z.enum(["all", "en", "ar"]) }),
  analytics: z.object({ period: PeriodSchema, channel: z.enum(["organic", "all"]) }),
  page_report: z.object({ path: z.string().min(1).max(500) }),
  content_opportunities: z.object({}),
  keywords: z.object({}),
  technical_issues: z.object({}),
  cannibalization: z.object({}),
  backlinks_and_competitors: z.object({}),
  save_recommendation: z.object({
    title: z.string().min(3).max(200), rationale: z.string().max(4000),
    module: z.enum(["content", "technical", "internal_links", "keywords", "backlinks", "cannibalization", "general"]),
    page_path: z.string().max(500), impact: z.number().int().min(1).max(5), effort: z.number().int().min(1).max(5),
  }),
  draft_change_request: z.object({
    page_path: z.string().min(1).max(500), en_title: z.string().max(200), en_description: z.string().max(400),
    ar_title: z.string().max(200), ar_description: z.string().max(400), reason: z.string().max(4000),
  }),
} as const;
export type ToolName = keyof typeof INPUTS;

export interface ToolContext {
  db: SupabaseClient;            // the user's session (RLS)
  admin: SupabaseClient;         // service role: only for saving AI recommendations
  userId: string;
  site: SiteBrief;               // the website the conversation is about
}

const MAX_RESULT = 14_000;
/** Tool results are capped so one large result cannot flood the conversation. */
export function capResult(value: unknown): string {
  const s = JSON.stringify(value);
  return s.length <= MAX_RESULT ? s : `${s.slice(0, MAX_RESULT)}… [truncated: ${s.length - MAX_RESULT} more characters]`;
}

async function range(db: SupabaseClient, kind: "gsc" | "ga4", period: PeriodKey) {
  const { data } = await db.rpc("google_data_range");
  const last = (data as Record<string, string | null> | null)?.[`${kind}_last`] ?? null;
  return last ? periodRange(period, last) : null;
}

const NO_DATA = (what: string, job: string) => ({ no_data: `${what} has not been imported yet. Run the ${job} job (Settings → Scheduled jobs).` });
const trim = <T>(rows: T[] | null | undefined, n: number) => (rows ?? []).slice(0, n);

export async function runTool(name: string, rawInput: unknown, ctx: ToolContext): Promise<{ content: string; isError: boolean }> {
  const schema = INPUTS[name as ToolName];
  if (!schema) return { content: `Unknown tool ${name}`, isError: true };
  const parsed = schema.safeParse(rawInput);
  if (!parsed.success) return { content: `Invalid input: ${parsed.error.issues.map((i) => i.message).join("; ")}`, isError: true };
  try {
    return { content: capResult(await TOOLS[name as ToolName](parsed.data as never, ctx)), isError: false };
  } catch (e) {
    return { content: `Tool failed: ${(e as Error).message}`, isError: true };
  }
}

const TOOLS: { [K in ToolName]: (input: z.infer<(typeof INPUTS)[K]>, ctx: ToolContext) => Promise<unknown> } = {
  async search_performance({ period, language }, { db }) {
    const r = await range(db, "gsc", period);
    if (!r) return NO_DATA("Search Console data", "gsc_sync");
    const locale = language === "all" ? null : language;
    const args = { p_from: r.from, p_to: r.to, p_locale: locale };
    const [s, pages, queries, devices] = await Promise.all([
      db.rpc("gsc_summary", args), db.rpc("gsc_top_pages", { ...args, p_limit: 15 }),
      db.rpc("gsc_top_queries", { ...args, p_limit: 15 }), db.rpc("gsc_devices", { p_from: r.from, p_to: r.to }),
    ]);
    return { period: r, summary: s.data, top_pages: pages.data, top_queries: queries.data, devices: devices.data };
  },
  async analytics({ period, channel }, { db }) {
    const r = await range(db, "ga4", period);
    if (!r) return NO_DATA("Google Analytics data", "ga4_sync");
    const ch = channelValue(channel as ChannelKey);
    const [s, chans, landing] = await Promise.all([
      db.rpc("ga4_summary", { p_from: r.from, p_to: r.to, p_channel: ch }), db.rpc("ga4_channels", { p_from: r.from, p_to: r.to }),
      db.rpc("ga4_top_landing", { p_from: r.from, p_to: r.to, p_channel: ch, p_limit: 10 }),
    ]);
    return { period: r, channel: ch ?? "all channels", summary: s.data, channels: chans.data, top_landing_pages: landing.data };
  },
  async page_report({ path }, { db }) {
    const clean = path.replace(/^https?:\/\/[^/]+/, "").split(/[?#]/)[0] || "/";
    const { data: page } = await db.from("seo_pages")
      .select("id, url, path, locale, page_type, title, meta_description, h1, word_count, http_status, indexable, index_verdict, index_coverage_state, alternate_page_id, performance_score, lcp_ms, cls, inp_ms")
      .eq("path", decodeURI(clean)).maybeSingle();
    if (!page) {
      const { data: like } = await db.from("seo_pages").select("path").ilike("path", `%${clean.replace(/[%_]/g, "")}%`).limit(8);
      return { not_found: clean, similar_paths: (like ?? []).map((p) => p.path) };
    }
    const r = (await range(db, "gsc", "3m")) ?? { from: "2000-01-01", to: "2000-01-01" };
    const [score, queries, issues, inbound, alt] = await Promise.all([
      pageContentScore(db, page.id, r.from, r.to),
      db.rpc("content_page_queries", { p_page_id: page.id, p_from: r.from, p_to: r.to }),
      db.from("audit_issues").select("issue_code, severity, details").eq("page_id", page.id).is("resolved_at", null),
      db.from("page_links").select("source_page_id", { count: "exact", head: true }).eq("target_page_id", page.id),
      page.alternate_page_id ? db.from("seo_pages").select("path").eq("id", page.alternate_page_id).maybeSingle() : Promise.resolve({ data: null }),
    ]);
    return { page, content_score: score, queries_last_3_months: trim(queries.data, 25), open_issues: issues.data,
      internal_links_in: inbound.count, other_language_version: alt.data?.path ?? null };
  },
  async content_opportunities(_, { db }) {
    const r = await range(db, "gsc", "3m");
    if (!r) return NO_DATA("Search Console data", "gsc_sync");
    const { data } = await db.rpc("content_scores", { p_from: r.from, p_to: r.to });
    const rows = ((data ?? []) as { impressions: number; score: number }[])
      .sort((a, b) => b.impressions * (100 - b.score) - a.impressions * (100 - a.score));
    return rows.length ? { period: r, pages: rows.slice(0, 20) } : NO_DATA("The technical audit (page content)", "technical_audit");
  },
  async keywords(_, { db }) {
    const r = (await range(db, "gsc", "28d")) ?? { from: isoDate(new Date()), to: isoDate(new Date()) };
    const { data } = await db.rpc("keyword_overview", { p_from: r.from, p_to: r.to });
    return { period: r, keywords: trim(data as unknown[], 60) };
  },
  async technical_issues(_, { db }) {
    const [o, s] = await Promise.all([db.rpc("technical_overview"), db.rpc("site_issues")]);
    const site = (s.data ?? {}) as Record<string, unknown[]>;
    return { overview: o.data, site: Object.fromEntries(Object.entries(site).map(([k, v]) => [k, { count: v?.length ?? 0, first: trim(v, 10) }])) };
  },
  async cannibalization(_, { db }) {
    const r = await range(db, "gsc", "3m");
    if (!r) return NO_DATA("Search Console data", "gsc_sync");
    const { data } = await db.rpc("cannibalization_candidates", { p_from: r.from, p_to: r.to, p_min_impressions: 50, p_min_share: 0.1 });
    return { period: r, queries: trim(data as unknown[], 15) };
  },
  async backlinks_and_competitors(_, { db, site }) {
    const [b, c, g, q] = await Promise.all([
      db.rpc("backlink_overview", { p_domain: site.domain }), db.rpc("competitor_overview"),
      db.rpc("link_gap", { p_min_competitors: 2, p_limit: 15 }), db.rpc("moz_quota_status"),
    ]);
    return { our_site: b.data, competitors: c.data, link_gap: g.data, moz_quota: q.data };
  },
  async save_recommendation(input, { db, admin, userId }) {
    let pageId: string | null = null;
    if (input.page_path.trim()) {
      const { data } = await db.from("seo_pages").select("id").eq("path", decodeURI(input.page_path.trim())).maybeSingle();
      pageId = data?.id ?? null;
    }
    const dedupe = "ai:" + createHash("sha1").update(`${input.title.trim().toLowerCase()}|${pageId ?? ""}`).digest("hex").slice(0, 20);
    const { data, error } = await admin.from("seo_recommendations").insert({
      source: "ai", module: input.module, title: input.title.trim(), rationale: input.rationale.trim(), page_id: pageId,
      impact: input.impact, effort: input.effort, dedupe_key: dedupe, created_by: userId,
    }).select("id").maybeSingle();
    if (error?.code === "23505") return { saved: false, reason: "An identical recommendation is already saved." };
    if (error) throw new Error(error.message);
    await admin.from("activity_logs").insert({ actor_type: "ai", actor_id: userId, module: "assistant", action: "recommendation.saved",
      entity_type: "seo_recommendation", entity_id: data?.id ?? null, details: { title: input.title } });
    return { saved: true, id: data?.id, note: "Saved to the recommendations list on the dashboard." };
  },
  async draft_change_request(input, { db, userId }) {
    // Uses the signed-in user's session, so only editors and admins can create change requests.
    const { data: page } = await db.from("seo_pages").select("id").eq("path", decodeURI(input.page_path.trim())).is("removed_at", null).maybeSingle();
    if (!page) return { saved: false, reason: `No page with path ${input.page_path}` };
    const built = await buildMetaChanges(db, page.id, {
      en: { title: input.en_title, description: input.en_description }, ar: { title: input.ar_title, description: input.ar_description } });
    if ("error" in built) return { saved: false, reason: built.error };
    const problems = metaProblems(built.changes);
    if (problems.length) return { saved: false, reason: "Fix these and try again", problems };
    const { data, error } = await db.from("change_requests").insert({
      title: `Title and description: ${built.enPath}`, reason: input.reason.trim(), page_id: built.mainPageId, changes: built.changes,
      source: "ai", created_by: userId,
    }).select("id").maybeSingle();
    if (error?.code === "23505") return { saved: false, reason: "This page already has an open change request in the Approval center." };
    if (error?.code === "42501" || /row-level security/.test(error?.message ?? "")) return { saved: false, reason: "Only editors and admins can create change requests." };
    if (error) throw new Error(error.message);
    return { saved: true, id: data?.id, status: "draft", warnings: metaWarnings(built.changes),
      note: `Saved as a draft in the Approval center (/approvals?cr=${data?.id}). A person must submit it and an admin must approve it; nothing on the website has changed.` };
  },
};
