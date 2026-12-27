// Automation (Settings → Automation). Every night:
//  1. pages scoring below the threshold whose title, description or H1 is the problem get a new English + Arabic title
//     and description (and H1, when the main search is missing from it) from Claude (written from the page's own text and Search Console queries), checked like a person's;
//     Pages that should answer a tracked AI question but are not cited (AI search visibility) go first, and the
//     questions are given to Claude so the new text answers them;
//  2. the best new internal-link suggestions are bundled into one link change;
//  3. the most severe cannibalization (two or more pages sharing a search) is fixed like "Fix this" on the
//     Cannibalization page: the automation picks the main page (the search's target page in Keywords, else the page
//     Google already prefers), links the competing pages to it and gives them refocused titles (English + Arabic).
//     Searches with duplicate pages (they need a 301 and a merge) or a fix in the last month are left alone.
// With "Work through SEO opportunities" on (the default), the night's pages go first to the best open SEO opportunities,
// following each one's recommended actions: band A (page 1 without clicks) gets a title and description that win the
// click; band B (page 2) gets the search's words into the title and H1 when they are missing, and a new section that
// answers the search when the page text never mentions it (service and sub-service pages, English + Arabic). Band B
// and strong band C searches also get internal-link suggestions that use their words, which step 2 then bundles.
// Pages whose old URLs still need consolidating (duplicate-pattern clusters) are skipped, and while a consolidation
// change is open the automation works in draft mode.
// In "draft" mode the changes wait in the Approval center for an admin. In "auto" mode the automation approves them
// itself (the database allows that only for changes it wrote); the change_requests job then opens the pull request and
// merges it once every check on it has passed, and verifies the live pages.
import { AiConfigError, BudgetExceededError, claudeClient } from "@/lib/ai/claude";
import { writeDraft, writeFinalCopy, type Draft, type DraftInput } from "@/lib/ai/drafts";
import { priorityPages, promptStatuses } from "@/lib/ai/visibility-targets";
import { AUTOMATION_USER } from "@/lib/automation/constants";
import { buildLinkChanges, buildMetaChanges } from "@/lib/changes/build";
import { linkProblems } from "@/lib/changes/links";
import { BODY_PAGE_TYPES, SECTIONS_MAX, applyOverrides, metaProblems, overrideKey, parseOverrides, repeatedSentences, serializeOverrides, type MetaChange, type OverrideTable } from "@/lib/changes/meta";
import { supports, TOP_TIER_PROFILE, type PublishProfile } from "@/lib/changes/profiles";
import { BASE_BRANCH, websiteRepo } from "@/lib/github/app";
import { periodRange } from "@/lib/periods";
import { MAX_REFOCUS, anchorFits, findAnchor, hasQueryWords, type LinkTarget } from "@/lib/seo/cannibalization";
import { FIX_PAGE_COLS, GSC_SETTLE_DAYS, choosePrimary, draftCannibalizationFix, fixOnItsWay, pickCannibalization, type Candidate, type FixPage } from "@/lib/seo/cannibalization-fix";
import { duplicatePairs, loadDupPages } from "@/lib/seo/duplicates";
import { buildCtrCurve, buildOpportunities, type Opportunity, type OpportunityRow } from "@/lib/seo/opportunities";
import { pagesNeedingConsolidation } from "@/lib/seo/url-clusters";
import { loadClusters } from "@/lib/seo/url-clusters-data";
import { canPublish, publishProfile, runnerSite } from "../sites";
import type { TaskContext, TaskHandler } from "../tasks";

/** Checks a new title, description and H1 can fix (the others need body text changes, which stay with people). */
export const META_FIXABLE = new Set(["focus_not_in_title", "focus_not_in_meta", "focus_not_in_h1", "title_length", "meta_length", "low_ctr"]);
const RECENT_DAYS = 30;                 // never change the same page twice within a month
const OPEN = ["draft", "pending_approval", "approved", "pr_opened", "merged"];
const LINKS_PER_NIGHT = 10;

const OPP_MIN_IMPRESSIONS = 50;         // over 3 months: less is too little evidence to rewrite a band A title for
const OPP_MIN_IMPRESSIONS_B = 10;       // band B: every page-2 search the Opportunities page lists (10+ impressions)
const OPP_PARALLEL = 5;                 // SEO opportunity pages written at the same time
const OPP_STEP_MINUTES = 16;            // of the run's 25: the rest is for links and cannibalization
const OPP_LINK_TARGETS = 6;             // opportunities that get link suggestions per night
const OPP_LINKS_EACH = 3;               // link suggestions per opportunity
const LINK_SOURCE_TYPES = ["service", "sub_service", "service_area", "area", "blog", "home"];

export const CANNIBAL_PER_NIGHT = 3;          // searches fixed per night
const CANNIBAL_REFOCUS_PER_NIGHT = 3;         // competing pages given a new title per night (about a minute of AI each)
export const CANNIBAL_TITLE = "Auto cannibalization fix";

/** Whether a page can take a new section (page copy) on this website. */
export function canAddSection(profile: PublishProfile | null, pageType: string | null): boolean {
  return supports(profile ?? TOP_TIER_PROFILE, "page_copy") && (BODY_PAGE_TYPES as readonly string[]).includes(pageType ?? "");
}

/**
 * Opportunities a page change can help tonight: open (status "new"), a real service lead, one per page, best first.
 * Band A (page 1, no clicks) with enough impressions; band B (page 2) when the search's words are missing from the
 * title or H1, or from the text of a page that can take a new section.
 */
export function pickOpportunities(list: Opportunity[], exclude: ReadonlySet<string>, n: number, profile: PublishProfile | null = null): Opportunity[] {
  const seen = new Set<string>();
  const out: Opportunity[] = [];
  for (const o of [...list].sort((a, b) => b.priority - a.priority || b.impressions - a.impressions)) {
    if (out.length >= n) break;
    if (o.status !== "new" || !o.page_id || exclude.has(o.page_id) || seen.has(o.page_id)) continue;
    if (o.relevance === "low" || o.intent === "navigational") continue;
    if (o.impressions < (o.band === "B" ? OPP_MIN_IMPRESSIONS_B : OPP_MIN_IMPRESSIONS)) continue;
    if (!(o.band === "A" || (o.band === "B" && (o.in_title === false || o.in_h1 === false || (o.in_text === false && canAddSection(profile, o.page_type)))))) continue;
    seen.add(o.page_id);
    out.push(o);
  }
  return out;
}

/** Why open SEO opportunities got no page change tonight: counted per reason, for the run's summary. */
export function opportunityWait(list: Opportunity[], exclude: ReadonlySet<string>, profile: PublishProfile | null = null) {
  const out = { open: 0, changed_recently: 0, words_already_in_title_h1: 0, too_few_impressions: 0, not_a_lead: 0, needs_links_or_content: 0 };
  for (const o of list) {
    if (o.status !== "new" || !o.page_id) continue;
    out.open++;
    if (o.band !== "A" && o.band !== "B") out.needs_links_or_content++;
    else if (exclude.has(o.page_id)) out.changed_recently++;
    else if (o.relevance === "low" || o.intent === "navigational") out.not_a_lead++;
    else if (o.impressions < (o.band === "B" ? OPP_MIN_IMPRESSIONS_B : OPP_MIN_IMPRESSIONS)) out.too_few_impressions++;
    else if (o.band === "B" && o.in_title !== false && o.in_h1 !== false && !(o.in_text === false && canAddSection(profile, o.page_type))) out.words_already_in_title_h1++;
  }
  return out;
}

/** The night's "no page changes" reason, in plain words (empty when pages were changed or nothing explains it). */
export function noChangeReason(c: { title_changes: number; pages_left: number; page_limit: number; opportunity_queue: number; content_candidates: number },
  wait: ReturnType<typeof opportunityWait> | null): string {
  if (c.title_changes > 0) return "";
  if (c.pages_left <= 0) return `; no page changes: tonight's limit of ${c.page_limit} page(s) was already used today`;
  if (c.opportunity_queue > 0 || c.content_candidates > 0) return "";
  const parts: string[] = [];
  if (wait?.changed_recently) parts.push(`${wait.changed_recently} on pages changed in the last ${RECENT_DAYS} days or with a change in progress`);
  if (wait?.words_already_in_title_h1) parts.push(`${wait.words_already_in_title_h1} already have their words in the title and H1 (they get internal links)`);
  if (wait?.too_few_impressions) parts.push(`${wait.too_few_impressions} with too few impressions`);
  if (wait?.not_a_lead) parts.push(`${wait.not_a_lead} low relevance or brand searches`);
  if (wait?.needs_links_or_content) parts.push(`${wait.needs_links_or_content} beyond page 2 (internal links and content, not a new title)`);
  return `; no page needed a new title tonight${parts.length ? ` (open SEO opportunities: ${parts.join(", ")})` : ""}`;
}

/**
 * Searches that need authority (internal links): every page-2 search that is a real lead (band B, high or medium
 * relevance) and strong page 3-5 searches (band C, high relevance), 2+ words, one per page, best first.
 */
export function pickLinkOpportunities(list: Opportunity[], n: number): Opportunity[] {
  const seen = new Set<string>();
  return [...list].sort((a, b) => b.priority - a.priority)
    // open, or in progress for another reason (a new title): each search gets its links once
    .filter((o) => (o.status === "new" || (o.status === "in_progress" && !/internal link/.test(o.status_note ?? ""))) && o.page_id
      && ((o.band === "B" && o.relevance !== "low" && o.impressions >= OPP_MIN_IMPRESSIONS_B)
        || (o.band === "C" && o.relevance === "high" && o.impressions >= OPP_MIN_IMPRESSIONS))
      && o.intent !== "navigational" && o.query.trim().split(/\s+/).length >= 2
      && !seen.has(o.page_id) && !!seen.add(o.page_id))
    .slice(0, n);
}

interface Score { page_id: string; path: string; locale: string; score: number; impressions: number; failed: string[] }

const dubaiDayStart = (now: Date) => {
  const d = new Date(now.getTime() + 4 * 3_600_000);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - 4 * 3_600_000).toISOString();
};

/** A new title does not fix these: a duplicate page is merged (301) or rewritten by a person, so automation leaves it alone. */
export const NOT_AUTO_FIXABLE = new Set(["duplicate_content"]);

/**
 * Pages worth fixing tonight: below the threshold, with search traffic and a title/description problem, and not a
 * duplicate of another page. Pages that should be cited for an AI question but are not come first; then the biggest
 * opportunity.
 */
export function pickPages(scores: Score[], threshold: number, exclude: Set<string>, aiPriority: ReadonlyMap<string, unknown> = new Map()): Score[] {
  const value = (s: Score) => Number(s.impressions) * (100 - s.score);
  return scores
    .filter((s) => s.score < threshold && Number(s.impressions) > 0 && s.failed.some((f) => META_FIXABLE.has(f))
      && !s.failed.some((f) => NOT_AUTO_FIXABLE.has(f)) && !exclude.has(s.page_id))
    .sort((a, b) => Number(aiPriority.has(b.page_id)) - Number(aiPriority.has(a.page_id)) || value(b) - value(a));
}

async function advance(ctx: TaskContext, id: string, mode: string, note: string) {
  const steps = mode === "auto" ? ["pending_approval", "approved"] : ["pending_approval"];
  for (const status of steps) {
    const { error } = await ctx.db.from("change_requests").update({
      status, status_note: status === "approved" ? "Approved automatically (Settings → Automation: fully automatic)" : note,
    }).eq("id", id);
    if (error) throw new Error(`Could not move the change to ${status}: ${error.message}`);
  }
}

const log = (ctx: TaskContext, action: string, id: string | null, details: Record<string, unknown>) =>
  ctx.db.from("activity_logs").insert({ actor_type: "system", actor_label: "Automation", module: "automation", action, entity_type: "change_request", entity_id: id, details });

/** Pages in clusters that need consolidating, and whether a consolidation change is open (it puts automation in draft mode). */
export async function clusterGuard(ctx: TaskContext): Promise<{ pages: Set<string>; open: boolean }> {
  const [{ clusters }, { data: openCons, error }] = await Promise.all([
    loadClusters(ctx.db),
    ctx.db.from("change_requests").select("id").eq("kind", "consolidate").in("status", OPEN).limit(1),
  ]);
  if (error) throw new Error(error.message);
  return { pages: pagesNeedingConsolidation(clusters), open: (openCons ?? []).length > 0 };
}

export const autoOptimize: TaskHandler = async (ctx) => {
  const { data: s } = await ctx.db.from("seo_settings").select("automation_mode, automation_daily_pages, automation_score_threshold, automation_opportunities")
    .eq("company_id", ctx.siteId).maybeSingle();
  const setting = (s?.automation_mode as string | undefined) ?? "off";
  if (setting === "off") return { status: "skipped", summary: "Automation is off (Settings → Automation)" };
  let mode = setting;
  const daily = Number(s?.automation_daily_pages ?? 5), threshold = Number(s?.automation_score_threshold ?? 85);
  const errors: { step: string; message: string }[] = [];
  const counts = { pages_checked: 0, title_changes: 0, ai_pages: 0, opportunity_titles: 0, opportunity_link_suggestions: 0, skipped: 0, links: 0, links_not_fitting: 0, cost_usd: 0, cluster_pages_skipped: 0, duplicate_pages_skipped: 0,
    opportunity_sections: 0, cannibalization_searches: 0, cannibalization_changes: 0, page_limit: daily, pages_left: 0, opportunity_queue: 0, content_candidates: 0 };
  let wait: ReturnType<typeof opportunityWait> | null = null;
  const opportunitiesOn = s?.automation_opportunities !== false;
  let aiPriority = new Map<string, string[]>();
  try { aiPriority = priorityPages(await promptStatuses(ctx.db)); } catch (e) { errors.push({ step: "ai_questions", message: (e as Error).message }); }

  // pages already handled today, and pages changed recently or with a change in progress
  const { data: today } = await ctx.db.from("change_requests").select("id").eq("created_by", AUTOMATION_USER).eq("kind", "meta").gte("created_at", dubaiDayStart(ctx.now()));
  let remaining = Math.max(0, daily - (today ?? []).length);
  counts.pages_left = remaining;
  const since = new Date(ctx.now().getTime() - RECENT_DAYS * 86_400_000).toISOString();
  const { data: recent } = await ctx.db.from("change_requests").select("page_id, changes, status, created_at").eq("kind", "meta").gte("created_at", since);
  const { data: open } = await ctx.db.from("change_requests").select("page_id, changes").eq("kind", "meta").in("status", OPEN);
  const exclude = new Set<string>();
  for (const r of [...(recent ?? []), ...(open ?? [])] as { page_id: string | null; changes: { page_id: string }[] }[]) {
    if (r.page_id) exclude.add(r.page_id);
    for (const c of r.changes ?? []) if (c.page_id) exclude.add(c.page_id);
  }

  // Duplicate-pattern clusters: pages whose old URLs still need consolidating are left alone (their impressions are
  // still moving between URLs), and while a consolidation is open the night's changes wait for a person.
  let consolidating = false;
  let clusterPages = new Set<string>();
  try {
    const guard = await clusterGuard(ctx);
    clusterPages = guard.pages;
    for (const id of guard.pages) exclude.add(id);
    counts.cluster_pages_skipped = guard.pages.size;
    consolidating = guard.open;
    if (consolidating && mode === "auto") mode = "draft";
  } catch (e) { errors.push({ step: "clusters", message: (e as Error).message }); }

  let site: Awaited<ReturnType<typeof runnerSite>> = null;
  try { site = await runnerSite(ctx.db, ctx.siteId); } catch (e) { errors.push({ step: "site", message: (e as Error).message }); }
  const profile = publishProfile(site);
  // The website's seo-overrides.json, read once when a new section is written (a page's earlier sections must stay).
  let overrides: Promise<OverrideTable | null> | null = null;
  const getOverrides = () => (overrides ??= (async () => {
    try {
      const p = profile ?? TOP_TIER_PROFILE;
      const f = await (await websiteRepo(ctx.env, ctx.fetch, ctx.signal, p)).readFile(p.overridesFile, BASE_BRANCH);
      return f ? parseOverrides(f.text) : {};
    } catch (e) {
      errors.push({ step: "overrides", message: `New sections skipped: cannot read the website's overrides file (${(e as Error).message})` });
      return null;
    }
  })());

  let client: ReturnType<typeof claudeClient> | null = null;
  let clientProblem: string | undefined;
  try { client = claudeClient(ctx.env, ctx.fetch); } catch (e) {
    if (!(e instanceof AiConfigError)) throw e;
    clientProblem = e.message;
    errors.push({ step: "claude", message: e.message });
  }

  const { data: range } = await ctx.db.rpc("google_data_range");
  const last = (range as { gsc_last: string | null } | null)?.gsc_last;

  // ---------------------------------------------------------------- 0. SEO opportunities
  let opportunities: Opportunity[] = [];
  if (opportunitiesOn && last) {
    try {
      const r = periodRange("3m", last);
      const [{ data: rows, error: oppErr }, { data: ctr, error: ctrErr }] = await Promise.all([
        ctx.db.rpc("growth_opportunities", { p_from: r.from, p_to: r.to, p_min_impressions: OPP_MIN_IMPRESSIONS }),
        ctx.db.rpc("gsc_ctr_by_position", { p_from: r.from, p_to: r.to }),
      ]);
      if (oppErr) throw new Error(`Could not load SEO opportunities: ${oppErr.message}`);
      if (ctrErr) errors.push({ step: "opportunities", message: `Click curve unavailable, the generic one is used: ${ctrErr.message}` });
      const days = Math.round((Date.parse(r.to) - Date.parse(r.from)) / 86_400_000) + 1;
      opportunities = buildOpportunities((Array.isArray(rows) ? rows : []) as OpportunityRow[],
        buildCtrCurve((Array.isArray(ctr) ? ctr : []) as { pos: number; clicks: number; impressions: number }[]), days);
    } catch (e) { errors.push({ step: "opportunities", message: (e as Error).message }); }
  }
  // notes add up: a search can get a new title and its internal links (on the same night or later)
  const notes = new Map<string, string>();
  const setOpportunity = (o: Opportunity, note: string) => {
    const before = notes.get(o.query_id) ?? (o.status === "in_progress" ? o.status_note ?? "" : "");
    const full = before ? `${before}; ${note}` : note;
    notes.set(o.query_id, full);
    return ctx.db.from("seo_opportunity_status")
      .upsert({ query_id: o.query_id, status: "in_progress", note: full.slice(0, 500), updated_by: null }, { onConflict: "company_id,query_id" });
  };

  if (client && last && remaining > 0 && opportunities.length) {
    const r = periodRange("3m", last);
    // SEO opportunities come first and may use the whole night: they are searches Google already shows the site for
    let budget = remaining, stop = false;
    const queue = pickOpportunities(opportunities, exclude, budget * 2, profile);
    counts.opportunity_queue = queue.length;
    if (!queue.length) wait = opportunityWait(opportunities, exclude, profile);
    const stopAt = Date.now() + OPP_STEP_MINUTES * 60_000;   // leave the rest of the run for links and cannibalization
    // One opportunity: true when Claude worked on it (it counts against tonight's pages), false when it was skipped first.
    const one = async (o: Opportunity): Promise<boolean> => {
      counts.pages_checked++;
      const { data: page } = await ctx.db.from("seo_pages").select("id, url, path, locale, page_type, title, meta_description, h1, word_count, alternate_page_id")
        .eq("id", o.page_id!).maybeSingle();
      if (!page?.alternate_page_id || exclude.has(page.alternate_page_id)) { counts.skipped++; return false; }
      exclude.add(page.alternate_page_id);   // claimed: no other worker takes this page's other language tonight
      const [{ data: content }, { data: queries }, { data: alt }, { data: altContent }] = await Promise.all([
        ctx.db.from("page_content").select("text, headings").eq("page_id", page.id).maybeSingle(),
        ctx.db.rpc("content_page_queries", { p_page_id: page.id, p_from: r.from, p_to: r.to }),
        ctx.db.from("seo_pages").select("path, page_type").eq("id", page.alternate_page_id).maybeSingle(),
        ctx.db.from("page_content").select("text").eq("page_id", page.alternate_page_id).maybeSingle(),
      ]);
      if (!content?.text) { counts.skipped++; exclude.delete(page.alternate_page_id); return false; }
      const band = o.band as "A" | "B";
      const fixTitle = band === "A" || o.in_title === false || o.in_h1 === false;
      const wantSection = band === "B" && o.in_text === false && canAddSection(profile, page.page_type);
      const input: DraftInput = { page, alternatePath: alt?.path ?? null, headings: (content.headings ?? []) as DraftInput["headings"], text: content.text,
        queries: (queries ?? []) as DraftInput["queries"], failedChecks: [],
        opportunity: { query: o.query, band, position: Number(o.avg_position), impressions: o.impressions, clicks: o.clicks, ...(wantSection ? { addSection: true } : {}) } };
      try {
        const { draft, cost, model } = await writeDraft(client, ctx.db, ctx.db, input);
        counts.cost_usd += cost;
        const own = page.locale === "ar" ? draft.ar : draft.en;
        const titleOk = hasQueryWords(own.title, o.query);
        if (fixTitle && !titleOk && !wantSection) {   // the point of the change is the search: never file a title without it
          counts.skipped++;
          await log(ctx, "automation.skipped", null, { page: page.path, query: o.query, problems: ["the new title does not use the search's words"] });
          return true;
        }
        const useTitle = fixTitle && titleOk;
        const { data: savedDraft } = await ctx.db.from("content_drafts").insert({ page_id: page.id, focus_query: draft.focus_query, rationale: draft.rationale,
          en: draft.en, ar: draft.ar, model, cost_usd: cost, created_by: null }).select("id").maybeSingle();
        const withH1 = useTitle && band === "B" && o.in_h1 === false;
        const written = {
          en: useTitle ? { title: draft.en.title, description: draft.en.meta_description, ...(withH1 ? { h1: draft.en.h1 } : {}) } : { title: "", description: "" },
          ar: useTitle ? { title: draft.ar.title, description: draft.ar.meta_description, ...(withH1 ? { h1: draft.ar.h1 } : {}) } : { title: "", description: "" },
        };
        let built = await buildMetaChanges(ctx.db, page.id, written, profile ?? undefined);
        if ("error" in built) { counts.skipped++; errors.push({ step: page.path, message: built.error }); return true; }
        // band B, page text silent on the search: one new section (English + Arabic) after the page's own sections
        let sectionNote: string | null = null;
        if (wantSection) {
          const added = await newSection(ctx, client, getOverrides, built.changes, draft, o.query, page.locale, content.text, altContent?.text ?? "");
          counts.cost_usd += added.cost;
          if ("changes" in added) { built = { ...built, changes: added.changes }; sectionNote = added.heading; }
          else await log(ctx, "automation.section_skipped", null, { page: page.path, query: o.query, reason: added.skipped });
        }
        if (!useTitle && !sectionNote) { counts.skipped++; return true; }
        const problems = metaProblems(built.changes, profile ?? undefined);
        if (problems.length) { counts.skipped++; await log(ctx, "automation.skipped", null, { page: page.path, query: o.query, problems }); return true; }
        const evidence = `Search Console (last 3 months): "${o.query}" — ${o.impressions} impressions, ${o.clicks} clicks, average position ${o.avg_position}` +
          ` (band ${band}: ${band === "A" ? "page 1 without clicks" : "page 2"}). Estimate, not a measurement: about ${Math.round(o.estClicks28d)} more clicks per 28 days at position ${o.targetPosition}.`;
        const what = [useTitle && (withH1 ? "title, description and H1" : "title and description"), sectionNote && "a new section"].filter(Boolean).join(" and ");
        const { data: cr, error } = await ctx.db.from("change_requests").insert({
          kind: "meta", title: `Auto: ${what} for ${built.enPath} (search: "${o.query}")`,
          source: "ai", created_by: AUTOMATION_USER,
          reason: `${draft.rationale}\n\nWritten automatically for an SEO opportunity. ${evidence}${sectionNote ? `\nThe page text did not mention the search, so a section answering it was added: "${sectionNote}".` : ""}`.slice(0, 4000),
          page_id: built.mainPageId, changes: built.changes, content_draft_id: savedDraft?.id ?? null,
        }).select("id").single();
        if (error) { counts.skipped++; if (error.code !== "23505") errors.push({ step: page.path, message: error.message }); return true; }
        await advance(ctx, cr.id, mode, `Written automatically for the search "${o.query}" (band ${band})`);
        exclude.add(page.id); exclude.add(page.alternate_page_id);
        await setOpportunity(o, `Automation: ${what} (change ${cr.id})`);
        counts.title_changes++; counts.opportunity_titles++;
        if (sectionNote) counts.opportunity_sections++;
        await log(ctx, "automation.opportunity_title", cr.id, { page: built.enPath, query: o.query, band, mode, title: useTitle, section: sectionNote, cost_usd: Math.round(cost * 10000) / 10000 });
      } catch (e) {
        if (e instanceof BudgetExceededError) { if (!stop) errors.push({ step: "budget", message: e.message }); stop = true; return true; }
        if (ctx.signal.aborted) return true;
        counts.skipped++;
        errors.push({ step: page.path, message: (e as Error).message });
      }
      return true;
    };
    // OPP_PARALLEL pages at a time, so a night of up to 50 pages fits in the run's time limit
    const worker = async () => {
      while (!stop && queue.length && budget > 0 && !ctx.signal.aborted && Date.now() < stopAt) {
        const o = queue.shift()!;
        if (exclude.has(o.page_id!)) continue;
        exclude.add(o.page_id!);                    // claimed before any await: no two workers take the same page
        budget--; remaining--;
        const used = await one(o);
        if (!used) { budget++; remaining++; exclude.delete(o.page_id!); }
      }
    };
    await Promise.all(Array.from({ length: OPP_PARALLEL }, worker));
    if (queue.length && budget > 0 && Date.now() >= stopAt) errors.push({ step: "opportunities", message: `Stopped after ${OPP_STEP_MINUTES} minutes to leave time for links and cannibalization; the rest are picked up next night` });
  }

  // ---------------------------------------------------------------- 1. titles and descriptions
  if (client && last && remaining > 0) {
    const r = periodRange("3m", last);
    const { data: scores, error: scoreErr } = await ctx.db.rpc("content_scores", { p_from: r.from, p_to: r.to });
    if (scoreErr) errors.push({ step: "content_scores", message: `Pages below the score threshold were not checked: ${scoreErr.message}` });
    const scored = (scores ?? []) as Score[];
    counts.duplicate_pages_skipped = scored.filter((s) => s.score < threshold && s.failed.some((f) => NOT_AUTO_FIXABLE.has(f))).length;
    const candidates = pickPages(scored, threshold, exclude, aiPriority);
    counts.content_candidates = candidates.length;
    for (const cand of candidates) {
      if (remaining <= 0 || ctx.signal.aborted) break;
      counts.pages_checked++;
      const { data: page } = await ctx.db.from("seo_pages").select("id, url, path, locale, page_type, title, meta_description, h1, word_count, alternate_page_id")
        .eq("id", cand.page_id).maybeSingle();
      if (!page?.alternate_page_id || exclude.has(page.alternate_page_id)) { counts.skipped++; continue; }   // English and Arabic change together
      const [{ data: content }, { data: queries }, { data: alt }] = await Promise.all([
        ctx.db.from("page_content").select("text, headings").eq("page_id", page.id).maybeSingle(),
        ctx.db.rpc("content_page_queries", { p_page_id: page.id, p_from: r.from, p_to: r.to }),
        ctx.db.from("seo_pages").select("path").eq("id", page.alternate_page_id).maybeSingle(),
      ]);
      if (!content?.text) { counts.skipped++; continue; }
      const input: DraftInput = { page, alternatePath: alt?.path ?? null, headings: (content.headings ?? []) as DraftInput["headings"], text: content.text,
        queries: (queries ?? []) as DraftInput["queries"], failedChecks: cand.failed,
        aiQuestions: [...new Set([...(aiPriority.get(page.id) ?? []), ...(aiPriority.get(page.alternate_page_id) ?? [])])] };
      remaining--;   // a page counts against tonight's limit once Claude has worked on it
      try {
        const { draft, cost, model } = await writeDraft(client, ctx.db, ctx.db, input);
        counts.cost_usd += cost;
        const { data: savedDraft } = await ctx.db.from("content_drafts").insert({ page_id: page.id, focus_query: draft.focus_query, rationale: draft.rationale,
          en: draft.en, ar: draft.ar, model, cost_usd: cost, created_by: null }).select("id").maybeSingle();
        // the visible H1 changes only when the main search is missing from it (the website applies it from seo-overrides.json)
        const withH1 = cand.failed.includes("focus_not_in_h1");
        const built = await buildMetaChanges(ctx.db, page.id, {
          en: { title: draft.en.title, description: draft.en.meta_description, ...(withH1 ? { h1: draft.en.h1 } : {}) },
          ar: { title: draft.ar.title, description: draft.ar.meta_description, ...(withH1 ? { h1: draft.ar.h1 } : {}) } });
        if ("error" in built) { counts.skipped++; errors.push({ step: cand.path, message: built.error }); continue; }
        const problems = metaProblems(built.changes);
        if (problems.length) { counts.skipped++; await log(ctx, "automation.skipped", null, { page: cand.path, problems }); continue; }
        const { data: cr, error } = await ctx.db.from("change_requests").insert({
          kind: "meta", title: `Auto: title, description${withH1 ? " and H1" : ""} for ${built.enPath}`.replace(", description for", " and description for"), source: "ai", created_by: AUTOMATION_USER,
          reason: (`${draft.rationale}\n\nWritten automatically: content score ${cand.score} (below ${threshold}); ${cand.failed.filter((f) => META_FIXABLE.has(f)).join(", ")}.` +
            (input.aiQuestions?.length ? `\nAI answers do not cite this page yet for: ${input.aiQuestions.join(" · ")}` : "")).slice(0, 4000),
          page_id: built.mainPageId, changes: built.changes, content_draft_id: savedDraft?.id ?? null,
        }).select("id").single();
        if (error) { counts.skipped++; if (error.code !== "23505") errors.push({ step: cand.path, message: error.message }); continue; }
        await advance(ctx, cr.id, mode, `Written automatically for a content score of ${cand.score}`);
        counts.title_changes++;
        if (input.aiQuestions?.length) counts.ai_pages++;
        await log(ctx, "automation.title_change", cr.id, { page: built.enPath, score: cand.score, mode, cost_usd: Math.round(cost * 10000) / 10000,
          ...(input.aiQuestions?.length ? { ai_questions: input.aiQuestions } : {}) });
      } catch (e) {
        if (e instanceof BudgetExceededError) { errors.push({ step: "budget", message: e.message }); break; }
        if (ctx.signal.aborted) break;
        counts.skipped++;
        errors.push({ step: cand.path, message: (e as Error).message });
      }
    }
  }

  // ---------------------------------------------------------------- 1b. link suggestions for opportunities
  const linkTargets = pickLinkOpportunities(opportunities, OPP_LINK_TARGETS);
  if (linkTargets.length && !ctx.signal.aborted) {
    try {
      const { data: livePages } = await ctx.db.from("seo_pages").select("id, path, locale, page_type, alternate_page_id, title, h1")
        .eq("in_sitemap", true).is("removed_at", null).in("page_type", LINK_SOURCE_TYPES);
      const live = (Array.isArray(livePages) ? livePages : []) as { id: string; path: string; locale: string; page_type: string; alternate_page_id: string | null; title?: string | null; h1?: string | null }[];
      const texts = new Map<string, string>();
      for (let from = 0; live.length; from += 500) {
        const { data } = await ctx.db.from("page_content").select("page_id, text").order("page_id").range(from, from + 499);
        const rows = (Array.isArray(data) ? data : []) as { page_id: string; text: string }[];
        for (const t of rows) texts.set(t.page_id, t.text);
        if (rows.length < 500) break;
      }
      const targetIds = linkTargets.map((o) => o.page_id!);
      // what each target page is about (its address, title and H1), so a link's words fit the page it points to
      const about = new Map<string, LinkTarget>(live.map((p) => [p.id, p]));
      const missing = targetIds.filter((id) => !about.has(id));
      if (missing.length) {
        const { data } = await ctx.db.from("seo_pages").select("id, path, title, h1").in("id", missing);
        for (const t of (Array.isArray(data) ? data : []) as (LinkTarget & { id: string })[]) about.set(t.id, t);
      }
      const [{ data: links }, { data: sugg }] = await Promise.all([
        ctx.db.from("page_links").select("source_page_id, target_page_id").in("target_page_id", targetIds),
        ctx.db.from("internal_link_suggestions").select("source_page_id, target_page_id").in("target_page_id", targetIds),
      ]);
      const taken = new Set([...(Array.isArray(links) ? links : []), ...(Array.isArray(sugg) ? sugg : [])]
        .map((l: { source_page_id: string; target_page_id: string }) => `${l.source_page_id}>${l.target_page_id}`));
      const typeRank = (t: string) => LINK_SOURCE_TYPES.indexOf(t);
      for (const o of linkTargets) {
        const target = live.find((p) => p.id === o.page_id);
        const sources = live.filter((p) => p.locale === o.locale && p.id !== o.page_id && p.id !== target?.alternate_page_id && !taken.has(`${p.id}>${o.page_id}`))
          .sort((a, b) => typeRank(a.page_type) - typeRank(b.page_type) || a.path.localeCompare(b.path));
        const aboutTarget = about.get(o.page_id!) ?? (o.path ? { path: o.path } : null);
        if (!aboutTarget) continue;   // without its address, a link's fit can't be checked
        let added = 0;
        for (const p of sources) {
          if (added >= OPP_LINKS_EACH) break;
          const found = findAnchor(texts.get(p.id) ?? "", o.query, aboutTarget);
          if (!found) continue;
          const { error } = await ctx.db.from("internal_link_suggestions").insert({ source_page_id: p.id, target_page_id: o.page_id, anchor_text: found.anchor,
            context: found.context, score: 100, status: "new",
            reason: `SEO opportunity: "${o.query}" is at position ${o.avg_position} (${o.impressions} impressions in 3 months); a link with these words helps the page climb.` });
          if (error) { if (error.code !== "23505") errors.push({ step: "opportunity_links", message: error.message }); continue; }
          added++; counts.opportunity_link_suggestions++;
        }
        if (added) await setOpportunity(o, `Automation: ${added} internal link suggestion(s) to this page`);
      }
    } catch (e) { errors.push({ step: "opportunity_links", message: (e as Error).message }); }
  }

  // ---------------------------------------------------------------- 2. internal links
  // (cannibalization fixes have their own link changes and do not hold this up)
  const { data: openLinks } = await ctx.db.from("change_requests").select("id").eq("kind", "internal_link").eq("created_by", AUTOMATION_USER).in("status", OPEN)
    .not("title", "like", `${CANNIBAL_TITLE}%`);
  if (!(openLinks ?? []).length && !ctx.signal.aborted) {
    const { data: sugg } = await ctx.db.from("internal_link_suggestions")
      .select("id, context, anchor_text, target:seo_pages!internal_link_suggestions_target_page_id_fkey(path, title, h1)")
      .eq("status", "new").order("score", { ascending: false }).limit(60);
    type Sugg = { id: string; context: string | null; anchor_text?: string; target?: LinkTarget | null };
    const usable = ((Array.isArray(sugg) ? sugg : []) as unknown as Sugg[]).filter((x) => x.context?.trim());
    // a suggestion whose words don't fit the page it points to waits for a person (add or dismiss it on Internal links)
    const fits = usable.filter((x) => !x.target || anchorFits(x.anchor_text ?? "", x.target));
    counts.links_not_fitting = usable.length - fits.length;
    const ids = fits.slice(0, LINKS_PER_NIGHT).map((x) => x.id);
    if (ids.length) {
      const built = await buildLinkChanges(ctx.db, ids);
      if ("error" in built) errors.push({ step: "links", message: built.error });
      else if (!linkProblems(built.changes).length) {
        const pages = new Set(built.changes.map((c) => c.source_path)).size;
        const { data: cr, error } = await ctx.db.from("change_requests").insert({
          kind: "internal_link", title: `Auto: internal links (${built.changes.length} on ${pages} page(s))`, source: "ai", created_by: AUTOMATION_USER,
          reason: "The highest-scoring new internal-link suggestions, added automatically.", page_id: null, changes: built.changes,
        }).select("id").single();
        if (error) errors.push({ step: "links", message: error.message });
        else {
          await ctx.db.from("internal_link_suggestions").update({ status: "planned" }).in("id", ids);
          await advance(ctx, cr.id, mode, "Written automatically from the best new link suggestions");
          counts.links = built.changes.length;
          await log(ctx, "automation.links_change", cr.id, { links: built.changes.length, mode });
        }
      }
    }
  }

  // ---------------------------------------------------------------- 3. cannibalization
  if (last && !ctx.signal.aborted) {
    try {
      if (canPublish(site, "cannibalization")) {
        await fixCannibalizationTonight(ctx, { mode, last, client, clientProblem, exclude, clusterPages, counts, errors });
      }
    } catch (e) { errors.push({ step: "cannibalization", message: (e as Error).message }); }
  }

  counts.cost_usd = Math.round(counts.cost_usd * 10000) / 10000;
  const what = mode === "auto" ? "approved automatically; pull requests open and merge once the website's checks pass"
    : consolidating && setting === "auto" ? "waiting for approval (draft mode while a URL consolidation is open)" : "waiting for approval";
  const summary = `${counts.title_changes} page change(s)${counts.opportunity_titles ? ` (${counts.opportunity_titles} for SEO opportunities${counts.opportunity_sections ? `, ${counts.opportunity_sections} with a new section` : ""})` : ""}${counts.ai_pages ? ` (${counts.ai_pages} for pages not cited by AI)` : ""}, ${counts.links} link(s)` +
    (counts.links_not_fitting ? ` (${counts.links_not_fitting} link suggestion(s) left for a person: their words don't fit the page they point to)` : "") +
    ` and ${counts.cannibalization_changes} cannibalization change(s) for ${counts.cannibalization_searches} search(es) ${what}` +
    `${counts.skipped ? `; ${counts.skipped} page(s) skipped` : ""}${!last ? "; no Search Console data yet" : ""}` +
    (client && last && opportunitiesOn ? noChangeReason(counts, wait ?? (opportunities.length && !counts.opportunity_queue ? opportunityWait(opportunities, exclude, profile) : null)) : "");
  if (wait) Object.assign(counts, { opportunities_waiting: wait });
  const did = counts.title_changes + counts.links + counts.cannibalization_changes > 0;
  return { status: errors.length ? (did ? "partial" : "failed") : "succeeded", counts, errors: errors.slice(0, 10), summary, costUsd: counts.cost_usd };
};

interface CannibalState {
  mode: string; last: string; client: ReturnType<typeof claudeClient> | null; clientProblem?: string;
  exclude: Set<string>; clusterPages: ReadonlySet<string>;
  counts: { cannibalization_searches: number; cannibalization_changes: number; cost_usd: number };
  errors: { step: string; message: string }[];
}

/**
 * Step 3: fixes tonight's most severe cannibalized searches with the same steps as "Fix this" on the Cannibalization
 * page, choosing the main page itself. A search is left alone while a fix for it is on its way or settling in Search
 * Console, for a month after any fix (a person's included), when its pages are duplicates (301 + merge, done by hand)
 * or when one of them waits for a URL consolidation.
 */
async function fixCannibalizationTonight(ctx: TaskContext, st: CannibalState) {
  const r = periodRange("28d", st.last);
  const { data, error } = await ctx.db.rpc("cannibalization_candidates", { p_from: r.from, p_to: r.to, p_min_impressions: 50, p_min_share: 0.1 });
  if (error) throw new Error(error.message);
  const all = (Array.isArray(data) ? data : []) as Candidate[];
  const open = all.filter((c) => !c.dismissed);
  if (!open.length) return;

  // earlier fixes: on their way, settling, or less than a month old
  const { data: fixRows } = await ctx.db.from("cannibalization_fixes").select("query_id, change_request_ids, created_at")
    .in("query_id", open.map((c) => c.query_id)).order("created_at", { ascending: false });
  const latest = new Map<string, { change_request_ids: string[]; created_at: string }>();
  for (const x of (Array.isArray(fixRows) ? fixRows : []) as { query_id: string; change_request_ids: string[]; created_at: string }[]) if (!latest.has(x.query_id)) latest.set(x.query_id, x);
  const crIds = [...latest.values()].flatMap((x) => x.change_request_ids ?? []);
  const crs = new Map<string, { status: string; verified_at: string | null }>();
  for (let i = 0; i < crIds.length; i += 200) {
    const { data: c } = await ctx.db.from("change_requests").select("id, status, verified_at").in("id", crIds.slice(i, i + 200));
    for (const x of (Array.isArray(c) ? c : []) as { id: string; status: string; verified_at: string | null }[]) crs.set(x.id, x);
  }
  const settleFrom = Date.parse(`${st.last}T00:00:00Z`) - GSC_SETTLE_DAYS * 86_400_000;
  const monthAgo = ctx.now().getTime() - RECENT_DAYS * 86_400_000;
  const skip = new Set<string>();
  for (const [qid, f] of latest) if (Date.parse(f.created_at) > monthAgo || fixOnItsWay(f.change_request_ids, crs, settleFrom)) skip.add(qid);

  // duplicate pages among the most severe searches: those need a 301 and a merge, not a link
  const top = pickCannibalization(open, skip, st.clusterPages, new Set(), CANNIBAL_PER_NIGHT * 4);
  const dupPages = await loadDupPages(ctx.db, top.flatMap((c) => c.pages.map((p) => p.page_id)));
  const dupById = new Map(dupPages.map((p) => [p.id, p]));
  const duplicateQueries = new Set(top.filter((c) => duplicatePairs(c.pages.map((p) => dupById.get(p.page_id)).filter((p) => !!p)).length > 0).map((c) => c.query_id));
  const picked = pickCannibalization(top, skip, st.clusterPages, duplicateQueries, CANNIBAL_PER_NIGHT);
  if (!picked.length) return;

  const { data: kwRows } = await ctx.db.from("seo_keywords").select("normalized, locale, target_page_id")
    .in("normalized", picked.map((c) => c.query.toLowerCase())).not("target_page_id", "is", null);
  const targets = new Map(((Array.isArray(kwRows) ? kwRows : []) as { normalized: string; locale: string; target_page_id: string }[])
    .map((k) => [`${k.normalized}|${k.locale}`, k.target_page_id]));

  let refocusLeft = CANNIBAL_REFOCUS_PER_NIGHT;
  for (const c of picked) {
    if (ctx.signal.aborted) break;
    const { data: rows } = await ctx.db.from("seo_pages").select(FIX_PAGE_COLS).in("id", c.pages.map((p) => p.page_id)).is("removed_at", null);
    const pages = new Map(((Array.isArray(rows) ? rows : []) as FixPage[]).map((p) => [p.id, p]));
    const choice = choosePrimary(c.pages.filter((p) => pages.has(p.page_id)), targets.get(`${c.query.toLowerCase()}|${c.locale}`));
    const primary = choice ? pages.get(choice.page.page_id) : undefined;
    if (!choice || !primary) continue;
    const competing = c.pages.map((p) => pages.get(p.page_id)).filter((p): p is FixPage => !!p && p.id !== primary.id && p.locale === primary.locale);
    if (!competing.length) continue;
    const res = await draftCannibalizationFix(ctx.db, ctx.db, {
      query: { id: c.query_id, query: c.query, locale: c.locale }, primary, competing, links: true, refocus: refocusLeft > 0,
      client: st.client, clientProblem: st.clientProblem, noRefocus: st.exclude, maxRefocus: Math.min(MAX_REFOCUS, refocusLeft),
      firstNote: `Fixed automatically by the nightly automation: ${primary.path} was chosen as the main page because ${choice.why}.`,
      author: { changeRequestsBy: AUTOMATION_USER, profileId: null, titleStart: CANNIBAL_TITLE, linkSource: "ai" },
    });
    st.counts.cost_usd += res.costUsd;
    refocusLeft -= res.metaCrIds.length;
    for (const id of res.refocused) st.exclude.add(id);
    for (const id of res.crIds) await advance(ctx, id, st.mode, `Written automatically to fix cannibalization for "${c.query}"`);
    st.counts.cannibalization_searches++;
    st.counts.cannibalization_changes += res.crIds.length;
    await log(ctx, "automation.cannibalization_fix", res.crIds[0] ?? null, { query: c.query, main_page: primary.path, why: choice.why,
      change_requests: res.crIds, mode: st.mode, notes: res.notes, cost_usd: Math.round(res.costUsd * 10000) / 10000 });
    if (res.budgetExceeded) { st.errors.push({ step: "budget", message: "The monthly AI budget is used up." }); break; }
  }
}

type SectionResult = { changes: MetaChange[]; heading: string; cost: number } | { skipped: string; cost: number };

/**
 * One new section (English + Arabic) that answers a page-2 search the page text never mentions: Claude's brief from the
 * draft is written as finished copy from the page's own text, then added after the sections earlier changes put on the
 * page. Skipped (with the reason) when the copy leaves out the search, the page already has the most sections the
 * website takes, or a sentence repeats another page's.
 */
async function newSection(ctx: TaskContext, client: ReturnType<typeof claudeClient>, getOverrides: () => Promise<OverrideTable | null>,
  changes: MetaChange[], draft: Draft, query: string, locale: string, ownText: string, altText: string): Promise<SectionResult> {
  const [bEn, bAr] = [draft.en.sections[0], draft.ar.sections[0]];
  if (!bEn || !bAr) return { skipped: "the draft has no section", cost: 0 };
  const table = await getOverrides();
  if (!table) return { skipped: "the website's overrides file could not be read", cost: 0 };
  const en = changes.find((c) => c.locale === "en"), ar = changes.find((c) => c.locale === "ar");
  if (!en || !ar) return { skipped: "English and Arabic pages are needed", cost: 0 };
  const have = { en: table[overrideKey(en.path)]?.sections ?? [], ar: table[overrideKey(ar.path)]?.sections ?? [] };
  if (have.en.length !== have.ar.length) return { skipped: "the English and Arabic pages have a different number of added sections", cost: 0 };
  if (have.en.length >= SECTIONS_MAX) return { skipped: `the page already has ${SECTIONS_MAX} added sections`, cost: 0 };
  const { copy, cost } = await writeFinalCopy(client, ctx.db, ctx.db, { path: en.path, en: { sections: [bEn] }, ar: { sections: [bAr] },
    enText: locale === "en" ? ownText : altText, arText: locale === "ar" ? ownText : altText });
  const [sEn, sAr] = [copy.en[0], copy.ar[0]];
  const own = locale === "ar" ? sAr : sEn;
  if (!hasQueryWords(`${own.heading} ${own.paragraphs.join(" ")}`, query)) return { skipped: "the section does not use the search's words", cost };
  const out = changes.map((c) => {
    const added = c.locale === "en" ? sEn : sAr, earlier = c.locale === "en" ? have.en : have.ar;
    return { ...c, current: { ...c.current, sections: earlier }, proposed: { ...c.proposed, sections: [...earlier, { heading: added.heading, paragraphs: added.paragraphs }] } };
  });
  const after = parseOverrides(applyOverrides(serializeOverrides(table), out, "check"));
  const repeated = repeatedSentences(after, out.map((c) => c.path));
  if (repeated.length) return { skipped: `a sentence repeats another page (${repeated[0]})`, cost };
  return { changes: out, heading: own.heading, cost };
}
