"use server";

import { currentSite } from "@/lib/site";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireRole } from "@/lib/auth";
import {
  addKeywordsSchema, citationAddSchema, citationNapSchema, citationUpdateSchema, competitorSchema, dismissSchema, domainReviewSchema, fieldErrors, growthStatusSchema, keywordIdeaSchema, opportunitySchema, suggestionStatusSchema, trackQuerySchema, updateKeywordSchema,
} from "@/lib/schemas";
import { PERIODS, periodRange, type PeriodKey } from "@/lib/periods";
import { DUP_REASONS, duplicatePairs, loadDupPages, type DupPage } from "@/lib/seo/duplicates";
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
  // the name is optional and absent when a site is added from the "above you in Google" list
  const parsed = competitorSchema.safeParse({ domain: formData.get("domain"), name: formData.get("name") ?? null });
  if (!parsed.success) return { ok: false, message: "Please correct the form.", fieldErrors: fieldErrors(parsed.error) };
  if (parsed.data.domain === (await currentSite())?.domain) return { ok: false, message: "That is your own site.", fieldErrors: { domain: "That is your own site." } };
  const { data, error } = await ctx.supabase.from("competitors").insert({ ...parsed.data, created_by: ctx.user.id }).select("id").single();
  if (error) return { ok: false, message: dbError(error) };
  // Adding a domain by hand overrides an earlier "ignore"; its positions are filled in from stored Google results.
  await ctx.supabase.from("competitor_ignored_domains").delete().eq("domain", parsed.data.domain);
  await ctx.supabase.rpc("backfill_competitor_positions", { p_competitor_id: data.id, p_days: 28 });
  await log(ctx, "competitors", "competitor.added", "competitor", data.id, parsed.data);
  revalidatePath("/competitors");
  return { ok: true, message: `Added ${parsed.data.domain}. Moz data appears after the next weekly run.` };
}

/** Rules a domain out as a competitor: it is never added automatically, and a listed competitor is paused (nothing is deleted). */
export async function ignoreCompetitorDomain(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const parsed = competitorSchema.pick({ domain: true }).safeParse({ domain: formData.get("domain") });
  if (!parsed.success) return { ok: false, message: "That is not a valid domain." };
  const { domain } = parsed.data;
  const { error } = await ctx.supabase.from("competitor_ignored_domains")
    .upsert({ domain, created_by: ctx.user.id }, { onConflict: "company_id,domain", ignoreDuplicates: true });
  if (error) return { ok: false, message: dbError(error) };
  const { error: e2 } = await ctx.supabase.from("competitors").update({ active: false }).eq("domain", domain);
  if (e2) return { ok: false, message: dbError(e2) };
  await log(ctx, "competitors", "competitor.ignored", "competitor_domain", null, { domain });
  revalidatePath("/competitors");
  return { ok: true, message: `${domain} will not be added as a competitor.` };
}

export async function unignoreCompetitorDomain(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const parsed = competitorSchema.pick({ domain: true }).safeParse({ domain: formData.get("domain") });
  if (!parsed.success) return { ok: false, message: "That is not a valid domain." };
  const { error } = await ctx.supabase.from("competitor_ignored_domains").delete().eq("domain", parsed.data.domain);
  if (error) return { ok: false, message: dbError(error) };
  await log(ctx, "competitors", "competitor.unignored", "competitor_domain", null, { domain: parsed.data.domain });
  revalidatePath("/competitors");
  return { ok: true, message: `${parsed.data.domain} can be found again.` };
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
  revalidatePath("/backlinks/competitor-links");
  return { ok: true, message: "Saved." };
}

/** Keep or disavow a backlink domain (overrides the automatic rules), or clear the decision. */
export async function setDomainReview(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const parsed = domainReviewSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { ok: false, message: "Invalid request." };
  const { domain, decision, note } = parsed.data;
  const { error } = decision === "clear"
    ? await ctx.supabase.from("backlink_domain_reviews").delete().eq("domain", domain)
    : await ctx.supabase.from("backlink_domain_reviews").upsert({ domain, decision, note, updated_by: ctx.user.id }, { onConflict: "company_id,domain" });
  if (error) return { ok: false, message: dbError(error) };
  await log(ctx, "backlinks", `domain.${decision === "clear" ? "review_cleared" : decision}`, "backlink_domain", null, { domain, note });
  revalidatePath("/backlinks");
  return { ok: true, message: decision === "clear" ? "Decision cleared." : decision === "keep" ? "Marked keep." : "Added to the disavow list." };
}

export async function updateCitation(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const parsed = citationUpdateSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { ok: false, message: "Please correct the form.", fieldErrors: fieldErrors(parsed.error) };
  const { id, ...changes } = parsed.data;
  const { error, count } = await ctx.supabase.from("citation_sources").update({ ...changes, updated_by: ctx.user.id }, { count: "exact" }).eq("id", id);
  if (error || !count) return { ok: false, message: error ? dbError(error) : "Citation not found." };
  await log(ctx, "backlinks", "citation.updated", "citation_source", id, changes);
  revalidatePath("/backlinks");
  return { ok: true, message: "Saved." };
}

/** The name, address and phone exactly as a directory shows them (Local SEO → NAP consistency). */
export async function updateCitationNap(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const parsed = citationNapSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { ok: false, message: "Please correct the form.", fieldErrors: fieldErrors(parsed.error) };
  const { id, ...listed } = parsed.data;
  const changes = { listed_name: listed.listed_name ?? null, listed_address: listed.listed_address ?? null, listed_phone: listed.listed_phone ?? null };
  const { error, count } = await ctx.supabase.from("citation_sources").update({ ...changes, updated_by: ctx.user.id }, { count: "exact" }).eq("id", id);
  if (error || !count) return { ok: false, message: error ? dbError(error) : "Citation not found." };
  await log(ctx, "local_seo", "citation.nap_updated", "citation_source", id, changes);
  revalidatePath("/local-seo");
  return { ok: true, message: "Saved." };
}

export async function addCitation(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const parsed = citationAddSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { ok: false, message: "Please correct the form.", fieldErrors: fieldErrors(parsed.error) };
  const { data, error } = await ctx.supabase.from("citation_sources").insert({ ...parsed.data, updated_by: ctx.user.id }).select("id").maybeSingle();
  if (error) return { ok: false, message: dbError(error) };
  await log(ctx, "backlinks", "citation.added", "citation_source", data?.id ?? null, parsed.data);
  revalidatePath("/backlinks");
  return { ok: true, message: "Added." };
}

// ----------------------------------------------------------- cannibalization
export async function dismissCannibalization(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const parsed = dismissSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { ok: false, message: "Invalid request." };
  const undo = formData.get("undo") === "true";
  if (!undo) {
    // pages that are duplicates of each other are not "intended": they should be merged into one page with a 301
    const blocked = await duplicateCompetitors(ctx.supabase, parsed.data.query_id, String(formData.get("period") ?? "28d"));
    if (blocked) return { ok: false, message: blocked };
  }
  const { error } = undo
    ? await ctx.supabase.from("cannibalization_dismissals").delete().eq("query_id", parsed.data.query_id)
    : await ctx.supabase.from("cannibalization_dismissals").insert({ ...parsed.data, dismissed_by: ctx.user.id });
  if (error) return { ok: false, message: dbError(error) };
  await log(ctx, "cannibalization", undo ? "cannibalization.reopened" : "cannibalization.dismissed", "gsc_query", parsed.data.query_id, { note: parsed.data.note });
  revalidatePath("/cannibalization");
  return { ok: true };
}

/**
 * Null when the pages competing for the query (in the period the person was looking at) are genuinely different pages;
 * otherwise why dismissing is not allowed.
 */
async function duplicateCompetitors(db: NonNullable<Ctx["supabase"]>, queryId: string, period: string): Promise<string | null> {
  const key = (PERIODS.some((p) => p.key === period) && period !== "7d" ? period : "28d") as PeriodKey;
  const { data: range } = await db.rpc("google_data_range");
  const last = (range as { gsc_last: string | null } | null)?.gsc_last;
  if (!last) return null;
  const { from, to } = periodRange(key, last);
  const { data, error } = await db.rpc("cannibalization_candidates", { p_from: from, p_to: to, p_min_impressions: 50, p_min_share: 0.1 });
  if (error) return `Could not check the competing pages: ${error.message}`;
  const row = ((data ?? []) as { query_id: string; pages: { page_id: string }[] }[]).find((r) => r.query_id === queryId);
  if (!row) return null;
  let pages: DupPage[];
  try { pages = await loadDupPages(db, row.pages.map((p) => p.page_id)); } catch (e) { return `Could not check the competing pages: ${(e as Error).message}`; }
  const pairs = duplicatePairs(pages);
  if (!pairs.length) return null;
  const reasons = [...new Set(pairs.flatMap((p) => p.reasons))].map((r) => DUP_REASONS[r]);
  return `These pages are duplicates of each other (${reasons.join("; ")}), so this cannot be dismissed as intended. Merge them into one page with a 301 redirect instead.`;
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
