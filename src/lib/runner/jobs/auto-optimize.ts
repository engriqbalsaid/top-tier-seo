// Automation (Settings → Automation). Every night:
//  1. pages scoring below the threshold whose title, description or H1 is the problem get a new English + Arabic title
//     and description (and H1, when the main search is missing from it) from Claude (written from the page's own text and Search Console queries), checked like a person's;
//     Pages that should answer a tracked AI question but are not cited (AI search visibility) go first, and the
//     questions are given to Claude so the new text answers them;
//  2. the best new internal-link suggestions are bundled into one link change.
// In "draft" mode the changes wait in the Approval center for an admin. In "auto" mode the automation approves them
// itself (the database allows that only for changes it wrote); the change_requests job then opens the pull request and
// merges it once every check on it has passed, and verifies the live pages.
import { AiConfigError, BudgetExceededError, claudeClient } from "@/lib/ai/claude";
import { writeDraft, type DraftInput } from "@/lib/ai/drafts";
import { priorityPages, promptStatuses } from "@/lib/ai/visibility-targets";
import { AUTOMATION_USER } from "@/lib/automation/constants";
import { buildLinkChanges, buildMetaChanges } from "@/lib/changes/build";
import { linkProblems } from "@/lib/changes/links";
import { metaProblems } from "@/lib/changes/meta";
import { COMPANY_ID } from "@/lib/constants";
import { periodRange } from "@/lib/periods";
import type { TaskContext, TaskHandler } from "../tasks";

/** Checks a new title, description and H1 can fix (the others need body text changes, which stay with people). */
export const META_FIXABLE = new Set(["focus_not_in_title", "focus_not_in_meta", "focus_not_in_h1", "title_length", "meta_length", "low_ctr"]);
const RECENT_DAYS = 30;                 // never change the same page twice within a month
const OPEN = ["draft", "pending_approval", "approved", "pr_opened", "merged"];
const LINKS_PER_NIGHT = 5;

interface Score { page_id: string; path: string; locale: string; score: number; impressions: number; failed: string[] }

const dubaiDayStart = (now: Date) => {
  const d = new Date(now.getTime() + 4 * 3_600_000);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - 4 * 3_600_000).toISOString();
};

/**
 * Pages worth fixing tonight: below the threshold, with search traffic and a title/description problem. Pages that
 * should be cited for an AI question but are not come first; then the biggest opportunity.
 */
export function pickPages(scores: Score[], threshold: number, exclude: Set<string>, aiPriority: ReadonlyMap<string, unknown> = new Map()): Score[] {
  const value = (s: Score) => Number(s.impressions) * (100 - s.score);
  return scores
    .filter((s) => s.score < threshold && Number(s.impressions) > 0 && s.failed.some((f) => META_FIXABLE.has(f)) && !exclude.has(s.page_id))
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

export const autoOptimize: TaskHandler = async (ctx) => {
  const { data: s } = await ctx.db.from("seo_settings").select("automation_mode, automation_daily_pages, automation_score_threshold")
    .eq("company_id", COMPANY_ID).maybeSingle();
  const mode = (s?.automation_mode as string | undefined) ?? "off";
  if (mode === "off") return { status: "skipped", summary: "Automation is off (Settings → Automation)" };
  const daily = Number(s?.automation_daily_pages ?? 5), threshold = Number(s?.automation_score_threshold ?? 85);
  const errors: { step: string; message: string }[] = [];
  const counts = { pages_checked: 0, title_changes: 0, ai_pages: 0, skipped: 0, links: 0, cost_usd: 0 };
  let aiPriority = new Map<string, string[]>();
  try { aiPriority = priorityPages(await promptStatuses(ctx.db)); } catch (e) { errors.push({ step: "ai_questions", message: (e as Error).message }); }

  // pages already handled today, and pages changed recently or with a change in progress
  const { data: today } = await ctx.db.from("change_requests").select("id").eq("created_by", AUTOMATION_USER).eq("kind", "meta").gte("created_at", dubaiDayStart(ctx.now()));
  let remaining = Math.max(0, daily - (today ?? []).length);
  const since = new Date(ctx.now().getTime() - RECENT_DAYS * 86_400_000).toISOString();
  const { data: recent } = await ctx.db.from("change_requests").select("page_id, changes, status, created_at").eq("kind", "meta").gte("created_at", since);
  const { data: open } = await ctx.db.from("change_requests").select("page_id, changes").eq("kind", "meta").in("status", OPEN);
  const exclude = new Set<string>();
  for (const r of [...(recent ?? []), ...(open ?? [])] as { page_id: string | null; changes: { page_id: string }[] }[]) {
    if (r.page_id) exclude.add(r.page_id);
    for (const c of r.changes ?? []) if (c.page_id) exclude.add(c.page_id);
  }

  let client: ReturnType<typeof claudeClient> | null = null;
  try { client = claudeClient(ctx.env, ctx.fetch); } catch (e) {
    if (!(e instanceof AiConfigError)) throw e;
    errors.push({ step: "claude", message: e.message });
  }

  // ---------------------------------------------------------------- 1. titles and descriptions
  const { data: range } = await ctx.db.rpc("google_data_range");
  const last = (range as { gsc_last: string | null } | null)?.gsc_last;
  if (client && last && remaining > 0) {
    const r = periodRange("3m", last);
    const { data: scores } = await ctx.db.rpc("content_scores", { p_from: r.from, p_to: r.to });
    const candidates = pickPages((scores ?? []) as Score[], threshold, exclude, aiPriority);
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

  // ---------------------------------------------------------------- 2. internal links
  const { data: openLinks } = await ctx.db.from("change_requests").select("id").eq("kind", "internal_link").eq("created_by", AUTOMATION_USER).in("status", OPEN);
  if (!(openLinks ?? []).length && !ctx.signal.aborted) {
    const { data: sugg } = await ctx.db.from("internal_link_suggestions").select("id, context").eq("status", "new").order("score", { ascending: false }).limit(25);
    const ids = ((sugg ?? []) as { id: string; context: string | null }[]).filter((x) => x.context?.trim()).slice(0, LINKS_PER_NIGHT).map((x) => x.id);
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

  counts.cost_usd = Math.round(counts.cost_usd * 10000) / 10000;
  const what = mode === "auto" ? "approved automatically; pull requests open and merge once the website's checks pass" : "waiting for approval";
  const summary = `${counts.title_changes} title/description change(s)${counts.ai_pages ? ` (${counts.ai_pages} for pages not cited by AI)` : ""} and ${counts.links} link(s) ${what}` +
    `${counts.skipped ? `; ${counts.skipped} page(s) skipped` : ""}${!last ? "; no Search Console data yet" : ""}`;
  const did = counts.title_changes + counts.links > 0;
  return { status: errors.length ? (did ? "partial" : "failed") : "succeeded", counts, errors: errors.slice(0, 10), summary, costUsd: counts.cost_usd };
};
