"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireRole } from "@/lib/auth";
import {
  addKeywordsSchema, competitorSchema, dismissSchema, fieldErrors, growthStatusSchema, keywordIdeaSchema, opportunitySchema, suggestionStatusSchema, trackQuerySchema, updateKeywordSchema,
} from "@/lib/schemas";
import { assignTargetPages } from "@/lib/seo/target-pages";
import type { ActionState } from "./types";

type Ctx = Awaited<ReturnType<typeof requireRole>>;

function dbError(e: { code?: string; message: string }): string {
  if (e.code === "42501" || /row-level security|permission/i.test(e.message)) return "You do not have permission to do that.";
  if (e.code === "23505") return "That already exists.";
  if (e.code === "23514" || e.code === "22P02") return "A value is not allowed.";
  return "The change could not be saved. Please try again.";
}

async function log(ctx: Ctx, module: string, action: string, entityType: string, entityId: string | null, details: Record<string, unknown>) {
  await ctx.supabase.rpc("log_activity", { p_module: module, p_action: action, p_entity_type: entityType, p_entity_id: entityId, p_details: details });
}

// ------------------------------------------------------------------ keywords
export async function addKeywords(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const parsed = addKeywordsSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { ok: false, message: "Please correct the form.", fieldErrors: fieldErrors(parsed.error) };
  const { keywords, locale, tracked, cluster } = parsed.data;
  // `normalized` is derived by a database trigger; duplicates (same keyword and language) are skipped.
  const rows = keywords.map((keyword) => ({ keyword, normalized: keyword.toLowerCase(), locale, tracked, cluster, source: "manual", created_by: ctx.user.id }));
  const { data, error } = await ctx.supabase.from("seo_keywords")
    .upsert(rows, { onConflict: "company_id,normalized,locale", ignoreDuplicates: true }).select("id");
  if (error) return { ok: false, message: dbError(error) };
  await log(ctx, "keywords", "keywords.added", "keyword", null, { count: data?.length ?? 0, locale, tracked });
  revalidatePath("/keywords");
  const skipped = keywords.length - (data?.length ?? 0);
  return { ok: true, message: `Added ${data?.length ?? 0} keyword(s)${skipped ? `; ${skipped} already in the list` : ""}.` };
}

export async function updateKeyword(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const parsed = updateKeywordSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { ok: false, message: "Please correct the form.", fieldErrors: fieldErrors(parsed.error) };
  const { id, ...changes } = parsed.data;
  const { error, count } = await ctx.supabase.from("seo_keywords").update(changes, { count: "exact" }).eq("id", id);
  if (error || !count) return { ok: false, message: error ? dbError(error) : "Keyword not found." };
  await log(ctx, "keywords", "keyword.updated", "keyword", id, changes);
  revalidatePath("/keywords");
  revalidatePath(`/keywords/${id}`);
  return { ok: true, message: "Saved." };
}

export async function deleteKeyword(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("admin");
  if (ctx.error) return { ok: false, message: ctx.error };
  const id = String(formData.get("id") ?? "");
  const { data, error } = await ctx.supabase.from("seo_keywords").delete().eq("id", id).select("keyword");
  if (error || !data?.length) return { ok: false, message: error ? dbError(error) : "Keyword not found." };
  await log(ctx, "keywords", "keyword.deleted", "keyword", id, { keyword: data[0].keyword });
  revalidatePath("/keywords");
  redirect("/keywords");
}

export async function trackQuery(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const parsed = trackQuerySchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { ok: false, message: "Invalid query." };
  const { error } = await ctx.supabase.from("seo_keywords").upsert(
    { keyword: parsed.data.query, normalized: parsed.data.query.toLowerCase(), locale: parsed.data.locale, tracked: true, source: "gsc", created_by: ctx.user.id },
    { onConflict: "company_id,normalized,locale" },
  );
  if (error) return { ok: false, message: dbError(error) };
  await log(ctx, "keywords", "keyword.tracked_from_gsc", "keyword", null, { query: parsed.data.query });
  revalidatePath("/keywords");
  return { ok: true, message: "Tracked." };
}

// --------------------------------------------------------------- competitors
export async function addCompetitor(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const parsed = competitorSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { ok: false, message: "Please correct the form.", fieldErrors: fieldErrors(parsed.error) };
  if (parsed.data.domain === "toptiertechservices.com") return { ok: false, message: "That is your own site.", fieldErrors: { domain: "That is your own site." } };
  const { data, error } = await ctx.supabase.from("competitors").insert({ ...parsed.data, created_by: ctx.user.id }).select("id").single();
  if (error) return { ok: false, message: dbError(error) };
  await log(ctx, "competitors", "competitor.added", "competitor", data.id, parsed.data);
  revalidatePath("/competitors");
  return { ok: true, message: `Added ${parsed.data.domain}. Moz data appears after the next weekly run.` };
}

export async function setCompetitorActive(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const id = String(formData.get("id") ?? "");
  const active = formData.get("active") === "true";
  const { error, count } = await ctx.supabase.from("competitors").update({ active }, { count: "exact" }).eq("id", id);
  if (error || !count) return { ok: false, message: error ? dbError(error) : "Competitor not found." };
  await log(ctx, "competitors", active ? "competitor.activated" : "competitor.paused", "competitor", id, {});
  revalidatePath("/competitors");
  return { ok: true };
}

// ----------------------------------------------------------------- backlinks
export async function setOpportunity(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const parsed = opportunitySchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { ok: false, message: "Invalid request." };
  const { error } = await ctx.supabase.from("backlink_opportunities")
    .upsert({ ...parsed.data, updated_by: ctx.user.id }, { onConflict: "company_id,domain" });
  if (error) return { ok: false, message: dbError(error) };
  await log(ctx, "backlinks", "opportunity.updated", "backlink_opportunity", null, parsed.data);
  revalidatePath("/backlinks");
  return { ok: true, message: "Saved." };
}

// ----------------------------------------------------------- cannibalization
export async function dismissCannibalization(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const parsed = dismissSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { ok: false, message: "Invalid request." };
  const undo = formData.get("undo") === "true";
  const { error } = undo
    ? await ctx.supabase.from("cannibalization_dismissals").delete().eq("query_id", parsed.data.query_id)
    : await ctx.supabase.from("cannibalization_dismissals").insert({ ...parsed.data, dismissed_by: ctx.user.id });
  if (error) return { ok: false, message: dbError(error) };
  await log(ctx, "cannibalization", undo ? "cannibalization.reopened" : "cannibalization.dismissed", "gsc_query", parsed.data.query_id, { note: parsed.data.note });
  revalidatePath("/cannibalization");
  return { ok: true };
}

// ------------------------------------------------------------ internal links
export async function setSuggestionStatus(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const parsed = suggestionStatusSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { ok: false, message: "Invalid request." };
  const { error, count } = await ctx.supabase.from("internal_link_suggestions")
    .update({ status: parsed.data.status, updated_by: ctx.user.id }, { count: "exact" }).eq("id", parsed.data.id);
  if (error || !count) return { ok: false, message: error ? dbError(error) : "Suggestion not found." };
  await log(ctx, "internal_links", `link_suggestion.${parsed.data.status}`, "internal_link_suggestion", parsed.data.id, {});
  revalidatePath("/internal-links");
  return { ok: true };
}

/** Sets target pages for keywords that have none, from Search Console, rank tracking and page text. */
export async function autoAssignTargetPages(): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  try {
    const r = await assignTargetPages(ctx.supabase);
    await log(ctx, "keywords", "keyword.targets_assigned", "seo_keyword", null, { assigned: r.assigned, ...r.by, unmatched: r.unmatched.length });
    revalidatePath("/keywords");
    const how = [r.by.search_console && `${r.by.search_console} from Search Console`, r.by.rank_tracking && `${r.by.rank_tracking} from rank tracking`,
      r.by.text_match && `${r.by.text_match} by page text`].filter(Boolean).join(", ");
    return { ok: true, message: r.assigned
      ? `Set ${r.assigned} of ${r.checked} target page(s)${how ? ` (${how})` : ""}.${r.unmatched.length ? ` ${r.unmatched.length} have no clear page: they are highlighted in the table (filter "No target page"); set them by hand or create a page for them.` : ""}`
      : `No clear page found for the ${r.checked} keyword(s) without one. They are highlighted in the table (filter "No target page"): set them by hand, or they may need a new page.` };
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
}

// ------------------------------------------------------------ growth opportunities
export async function setGrowthStatus(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const parsed = growthStatusSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { ok: false, message: "Invalid request." };
  const { query_id, status, note } = parsed.data;
  const { error } = await ctx.supabase.from("seo_opportunity_status")
    .upsert({ query_id, status, note: note ?? null, updated_by: ctx.user.id }, { onConflict: "company_id,query_id" });
  if (error) return { ok: false, message: dbError(error) };
  await log(ctx, "opportunities", `opportunity.${status}`, "gsc_query", query_id, { note: note ?? null });
  revalidatePath("/opportunities");
  return { ok: true, message: "Saved." };
}

// ------------------------------------------------------------ keyword ideas
/** Tracks a keyword idea (adds it to the keyword library with the figures it came with) or dismisses it. */
export async function setKeywordIdea(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const parsed = keywordIdeaSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { ok: false, message: "Invalid request." };
  const { id, action } = parsed.data;
  const { data: idea } = await ctx.supabase.from("keyword_ideas")
    .select("id, keyword, normalized, locale, source, market, avg_monthly_searches, difficulty, competition, competition_index, low_bid, high_bid, currency").eq("id", id).maybeSingle();
  if (!idea) return { ok: false, message: "Idea not found." };
  if (action === "track") {
    const now = new Date().toISOString();
    const figures = idea.source === "moz"
      ? { source: "moz", search_volume: idea.avg_monthly_searches, difficulty: idea.difficulty, metrics_source: `moz${idea.market ? `:${idea.market}` : ""}` }
      : { source: "google_ads", search_volume: idea.avg_monthly_searches, ads_competition: idea.competition, ads_competition_index: idea.competition_index,
          ads_low_bid: idea.low_bid, ads_high_bid: idea.high_bid, ads_currency: idea.currency, metrics_source: "google_ads:AE", ads_updated_at: now };
    const { error } = await ctx.supabase.from("seo_keywords").upsert({
      keyword: idea.keyword, normalized: idea.normalized, locale: idea.locale, tracked: true, created_by: ctx.user.id,
      ...figures, metrics_updated_at: now,
    }, { onConflict: "company_id,normalized,locale" });
    if (error) return { ok: false, message: dbError(error) };
  }
  const status = action === "track" ? "tracked" : action === "dismiss" ? "dismissed" : "new";
  const { error: e2 } = await ctx.supabase.from("keyword_ideas").update({ status, updated_by: ctx.user.id }).eq("id", id);
  if (e2) return { ok: false, message: dbError(e2) };
  await log(ctx, "keywords", `keyword_idea.${action}`, "keyword_idea", id, { keyword: idea.keyword });
  revalidatePath("/keywords");
  return { ok: true, message: action === "track" ? "Tracked." : "Saved." };
}
