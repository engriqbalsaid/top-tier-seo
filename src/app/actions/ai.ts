"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { AiConfigError, BudgetExceededError, claudeClient } from "@/lib/ai/claude";
import { createHash } from "node:crypto";
import { suggestFromCompetitors } from "@/lib/ai/competitor-suggestions";
import { writeDraft, writeFinalCopy, type DraftInput } from "@/lib/ai/drafts";
import { ISSUE_DRAFT_CHECKS, issueFixKind } from "@/lib/audit/issue-actions";
import { requireRole, requireUser } from "@/lib/auth";
import { periodRange } from "@/lib/periods";
import { pageContentScore } from "@/lib/seo/content-score";
import { isoDate } from "@/lib/seo/dates";
import { loadKeywordComparison, MAX_SUGGESTION_KEYWORDS } from "@/lib/seo/keyword-compare";
import { currentSiteId, publishingBlocked } from "@/lib/site";
import { createAdminClient } from "@/lib/supabase/admin";
import { loadSiteBrief } from "@/lib/ai/site-brief";
import type { ActionState } from "./types";

type EditorCtx = Exclude<Awaited<ReturnType<typeof requireRole>>, { error: string }>;

/**
 * Writes an English + Arabic draft for one page with Claude and saves it (takes about a minute). `extraChecks` adds
 * problems the draft must fix (e.g. a title the technical audit found too long). Returns the draft's ID or a message.
 */
async function writePageDraft(ctx: EditorCtx, pageId: string, extraChecks: string[] = [], extra: Pick<DraftInput, "competitors"> = {}): Promise<{ id: string; path: string } | { error: string }> {
  const blocked = await publishingBlocked("ai_drafts");
  if (blocked) return { error: blocked };
  const db = ctx.supabase;
  const [{ data: page }, { data: range }] = await Promise.all([
    db.from("seo_pages").select("id, url, path, locale, page_type, title, meta_description, h1, word_count, alternate_page_id")
      .eq("id", pageId).maybeSingle(),
    db.rpc("google_data_range"),
  ]);
  if (!page) return { error: "Page not found." };
  const last = (range as { gsc_last: string | null } | null)?.gsc_last;
  const r = last ? periodRange("3m", last) : { from: "2000-01-01", to: "2000-01-01" };
  const [{ data: content }, { data: queries }, score, { data: alt }] = await Promise.all([
    db.from("page_content").select("text, headings").eq("page_id", page.id).maybeSingle(),
    db.rpc("content_page_queries", { p_page_id: page.id, p_from: r.from, p_to: r.to }),
    pageContentScore(db, page.id, r.from, r.to),
    page.alternate_page_id ? db.from("seo_pages").select("path").eq("id", page.alternate_page_id).maybeSingle() : Promise.resolve({ data: null }),
  ]);
  if (!content?.text) return { error: "Run the technical audit first so the page's text is available." };
  const scored = score?.failed ?? [];
  const input: DraftInput = {
    page, alternatePath: alt?.path ?? null, headings: (content.headings ?? []) as DraftInput["headings"], text: content.text,
    queries: (queries ?? []) as DraftInput["queries"], failedChecks: [...new Set([...scored, ...extraChecks])], ...extra,
  };

  const admin = createAdminClient(await currentSiteId());
  try {
    const { draft, cost, model } = await writeDraft(claudeClient(), db, admin, input);
    const { data: saved, error } = await admin.from("content_drafts").insert({
      page_id: page.id, focus_query: draft.focus_query, rationale: draft.rationale, en: draft.en, ar: draft.ar,
      model, cost_usd: cost, created_by: ctx.user.id,
    }).select("id").single();
    if (error) throw new Error(error.message);
    await admin.from("activity_logs").insert({ actor_type: "ai", actor_id: ctx.user.id, actor_label: ctx.user.email, module: "content",
      action: "content_draft.created", entity_type: "content_draft", entity_id: saved.id,
      details: { page: page.path, cost_usd: Math.round(cost * 10000) / 10000, ...(extraChecks.length ? { fixes: extraChecks } : {}),
        ...(extra.competitors ? { outranked_for: extra.competitors.query } : {}) } });
    return { id: saved.id, path: page.path };
  } catch (e) {
    if (e instanceof AiConfigError) return { error: "The AI is not set up: ANTHROPIC_API_KEY is missing." };
    if (e instanceof BudgetExceededError) return { error: e.message };
    console.error("draft error", (e as Error).message);
    return { error: `The draft could not be written: ${(e as Error).message}` };
  }
}

/** Writes an English + Arabic improvement draft for one page with Claude (takes about a minute). */
export async function generateDraft(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const pageId = z.uuid().safeParse(formData.get("page_id"));
  if (!pageId.success) return { ok: false, message: "Invalid page." };
  const r = await writePageDraft(ctx, pageId.data);
  if ("error" in r) return { ok: false, message: r.error };
  revalidatePath(`/content/${pageId.data}`);
  return { ok: true, message: "Draft written. Review it below." };
}

/**
 * Fix a technical-audit issue with AI: Claude writes a new English + Arabic version (the title and description for a
 * title / description issue; the page copy for thin, near-duplicate or Google-canonical pages), then the "new change"
 * form opens pre-filled with it. For a title / description issue only the language with the issue changes; the other
 * keeps its current text. Nothing is saved as a change until a person checks it and submits it for approval.
 */
export async function draftMetaFix(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const f = z.object({ page_id: z.uuid(), issue: z.string().refine((c) => Object.hasOwn(ISSUE_DRAFT_CHECKS, c)) }).safeParse(Object.fromEntries(formData));
  if (!f.success) return { ok: false, message: "Invalid request." };
  const { data: page } = await ctx.supabase.from("seo_pages").select("locale, alternate_page_id").eq("id", f.data.page_id).maybeSingle();
  if (!page) return { ok: false, message: "Page not found." };
  if (!page.alternate_page_id) return { ok: false, message: `This page has no linked ${page.locale === "en" ? "Arabic" : "English"} version, so it cannot be changed yet (English and Arabic change together).` };
  const r = await writePageDraft(ctx, f.data.page_id, [ISSUE_DRAFT_CHECKS[f.data.issue]]);
  if ("error" in r) return { ok: false, message: r.error };
  const onlyLang = issueFixKind(f.data.issue) === "meta" ? `&lang=${page.locale}` : "";
  redirect(`/approvals?new=${f.data.page_id}&draft=${r.id}${onlyLang}`);
}

type DraftSection = { heading: string; summary: string; paragraphs?: string[] };
type DraftLang = { sections?: DraftSection[] } & Record<string, unknown>;

/**
 * "Write final copy": Claude turns the draft's section briefs into finished English and Arabic paragraphs, using only
 * facts from the pages (unknown facts stay as [placeholders]). Saved on the draft; nothing changes on the website.
 */
export async function writeDraftFinalCopy(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const id = z.uuid().safeParse(formData.get("id"));
  if (!id.success) return { ok: false, message: "Invalid draft." };
  const db = ctx.supabase;
  const { data: d } = await db.from("content_drafts").select("id, page_id, status, en, ar").eq("id", id.data).maybeSingle();
  if (!d) return { ok: false, message: "Draft not found." };
  if (d.status === "discarded") return { ok: false, message: "This draft is discarded." };
  const en = d.en as DraftLang, ar = d.ar as DraftLang;
  if (!en.sections?.length || !ar.sections?.length) return { ok: false, message: "This draft has no sections to write." };
  const { data: page } = await db.from("seo_pages").select("id, path, locale, alternate_page_id").eq("id", d.page_id).maybeSingle();
  if (!page) return { ok: false, message: "Page not found." };
  const ids = [page.id, page.alternate_page_id].filter((x): x is string => !!x);
  const [{ data: pages }, { data: texts }] = await Promise.all([
    db.from("seo_pages").select("id, locale").in("id", ids),
    db.from("page_content").select("page_id, text").in("page_id", ids),
  ]);
  const textOf = (locale: string) => {
    const pid = (pages ?? []).find((p) => p.locale === locale)?.id;
    return (texts ?? []).find((t) => t.page_id === pid)?.text ?? "";
  };
  if (!textOf("en") && !textOf("ar")) return { ok: false, message: "Run the technical audit first so the page's text is available." };

  const admin = createAdminClient(await currentSiteId());
  try {
    const brief = (s: DraftSection[]) => s.map((x) => ({ heading: x.heading, summary: x.summary }));
    const { copy, cost, model } = await writeFinalCopy(claudeClient(), db, admin, {
      path: page.path, en: { sections: brief(en.sections) }, ar: { sections: brief(ar.sections) }, enText: textOf("en"), arText: textOf("ar"),
    });
    const merge = (l: DraftLang, c: typeof copy.en): DraftLang => ({
      ...l, sections: (l.sections ?? []).map((s, i) => ({ ...s, heading: c[i].heading.trim() || s.heading, paragraphs: c[i].paragraphs.map((p) => p.trim()).filter(Boolean) })),
    });
    const { error } = await db.from("content_drafts").update({ en: merge(en, copy.en), ar: merge(ar, copy.ar), updated_by: ctx.user.id }).eq("id", d.id);
    if (error) throw new Error(error.message);
    await admin.from("activity_logs").insert({ actor_type: "ai", actor_id: ctx.user.id, actor_label: ctx.user.email, module: "content",
      action: "content_draft.final_copy", entity_type: "content_draft", entity_id: d.id,
      details: { page: page.path, model, cost_usd: Math.round(cost * 10000) / 10000 } });
  } catch (e) {
    if (e instanceof AiConfigError) return { ok: false, message: "The AI is not set up: ANTHROPIC_API_KEY is missing." };
    if (e instanceof BudgetExceededError) return { ok: false, message: e.message };
    console.error("final copy error", (e as Error).message);
    return { ok: false, message: `The copy could not be written: ${(e as Error).message}` };
  }
  revalidatePath(`/content/${d.page_id}`);
  return { ok: true, message: "Final copy written. Check it, fill in any [placeholders], then propose the change." };
}

const statusSchema = z.object({ id: z.uuid(), status: z.string() });

export async function setDraftStatus(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const p = statusSchema.safeParse(Object.fromEntries(formData));
  if (!p.success || !["draft", "ready", "discarded"].includes(p.data.status)) return { ok: false, message: "Invalid request." };
  const { data, error } = await ctx.supabase.from("content_drafts").update({ status: p.data.status, updated_by: ctx.user.id }).eq("id", p.data.id).select("page_id");
  if (error || !data?.length) return { ok: false, message: "Could not update the draft." };
  await ctx.supabase.rpc("log_activity", { p_module: "content", p_action: `content_draft.${p.data.status}`, p_entity_type: "content_draft", p_entity_id: p.data.id, p_details: {} });
  revalidatePath(`/content/${data[0].page_id}`);
  return { ok: true };
}

export async function setRecommendationStatus(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const p = statusSchema.safeParse(Object.fromEntries(formData));
  if (!p.success || !["open", "accepted", "done", "dismissed"].includes(p.data.status)) return { ok: false, message: "Invalid request." };
  const { error, count } = await ctx.supabase.from("seo_recommendations").update({ status: p.data.status }, { count: "exact" }).eq("id", p.data.id);
  if (error || !count) return { ok: false, message: "Could not update the recommendation." };
  await ctx.supabase.rpc("log_activity", { p_module: "recommendations", p_action: `recommendation.${p.data.status}`, p_entity_type: "seo_recommendation", p_entity_id: p.data.id, p_details: {} });
  revalidatePath("/assistant");
  revalidatePath("/keywords/[id]", "page");
  revalidatePath("/");
  return { ok: true };
}

/** Archives (hides) a conversation. It is kept, so the record of what the AI was asked and answered stays auditable. */
export async function archiveConversation(formData: FormData) {
  const { supabase } = await requireUser();
  const id = z.uuid().safeParse(formData.get("id"));
  if (id.success) await supabase.from("ai_conversations").update({ archived: true }).eq("id", id.data); // RLS: owner only
  redirect("/assistant");
}

// ---------------------------------------------------------------- pages that outrank ours

/** Our ranking page for a keyword (from the latest daily check), as a page in the inventory. */
async function rankingPageId(ctx: EditorCtx, keywordId: string): Promise<string | null> {
  const { data } = await ctx.supabase.from("keyword_rank_history").select("page_id").eq("keyword_id", keywordId).eq("device", "desktop")
    .not("page_id", "is", null).order("checked_on", { ascending: false }).limit(1).maybeSingle();
  return (data as { page_id: string } | null)?.page_id ?? null;
}

/**
 * "Get suggestions": Claude compares our ranking page with the pages above it for one keyword (what the weekly
 * competitor_pages job measured) and lists specific changes. Saved as recommendations; earlier suggestions for the
 * keyword that nobody acted on are replaced (marked dismissed). Nothing changes on the website.
 */
export async function getCompetitorSuggestions(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const id = z.uuid().safeParse(formData.get("keyword_id"));
  if (!id.success) return { ok: false, message: "Invalid keyword." };
  const r = await suggestForKeyword(ctx, id.data);
  if (r.ok) { revalidatePath(`/keywords/${id.data}`); revalidatePath("/competitors/outranked"); }
  return r;
}

/**
 * "Get suggestions" for the keywords ticked on the Outranked keywords page (up to MAX_SUGGESTION_KEYWORDS, compared
 * at the same time). Same as the button on each keyword's page; nothing changes on the website.
 */
export async function getCompetitorSuggestionsForMany(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const ids = [...new Set(formData.getAll("keyword_id").map(String))];
  if (!ids.length) return { ok: false, message: "Tick at least one keyword." };
  if (ids.some((x) => !z.uuid().safeParse(x).success)) return { ok: false, message: "Invalid keyword." };
  if (ids.length > MAX_SUGGESTION_KEYWORDS) return { ok: false, message: `Tick up to ${MAX_SUGGESTION_KEYWORDS} keywords at a time (each one is a separate AI comparison).` };
  const { data: kws } = await ctx.supabase.from("seo_keywords").select("id, keyword").in("id", ids);
  const name = new Map(((kws ?? []) as { id: string; keyword: string }[]).map((k) => [k.id, k.keyword]));
  const results = await Promise.all(ids.map((id) => suggestForKeyword(ctx, id)));
  const done = ids.filter((_, i) => results[i].ok);
  for (const id of done) revalidatePath(`/keywords/${id}`);
  revalidatePath("/competitors/outranked");
  const failed = ids.flatMap((id, i) => (results[i].ok ? [] : [`"${name.get(id) ?? id}": ${results[i].message}`]));
  if (!failed.length) return { ok: true, message: `Suggestions written for ${done.length} keyword${done.length === 1 ? "" : "s"}. Review them below.` };
  return { ok: done.length > 0, message: [done.length ? `Suggestions written for ${done.length} keyword${done.length === 1 ? "" : "s"}.` : "", `Not written for ${failed.join("; ")}`].filter(Boolean).join(" ") };
}

/** Compares one keyword's pages with Claude and saves the suggestions (see getCompetitorSuggestions). */
async function suggestForKeyword(ctx: EditorCtx, keywordId: string): Promise<{ ok: boolean; message: string }> {
  const id = { data: keywordId };
  const c = await loadKeywordComparison(ctx.supabase, id.data, isoDate(new Date()));
  if (!c) return { ok: false, message: "Your site is not in the latest stored Google results for this keyword, or no site ranks above it." };
  const above = c.above.filter((a) => a.measured);
  if (!c.ours.measured || !above.length) {
    return { ok: false, message: "The pages have not been measured yet. Run the competitor_pages job (Settings → Scheduled jobs) and try again." };
  }
  const admin = createAdminClient(await currentSiteId());
  try {
    const { result, cost, model } = await suggestFromCompetitors(claudeClient(), ctx.supabase, admin, {
      keyword: c.keyword, locale: c.locale, ours: c.ours, above, gaps: c.gaps.map((g) => g.text),
    }, await loadSiteBrief(ctx.supabase));
    const pageId = await rankingPageId(ctx, id.data);
    const { data: old } = await admin.from("seo_recommendations").update({ status: "dismissed" })
      .eq("keyword_id", id.data).eq("module", "competitors").eq("source", "ai").eq("status", "open").select("id");
    const recs = result.suggestions.map((x) => ({
      source: "ai", module: "competitors", title: x.title.slice(0, 200), rationale: `[${x.kind}] ${x.rationale}`.slice(0, 4000),
      page_id: pageId, keyword_id: id.data, impact: x.impact, effort: x.effort, created_by: ctx.user.id,
      dedupe_key: `competitors:${id.data}:${createHash("sha1").update(x.title.toLowerCase().trim()).digest("hex").slice(0, 16)}`,
    }));
    const { error: e1 } = await admin.from("seo_recommendations").upsert(recs, { onConflict: "company_id,dedupe_key" });
    if (e1) throw new Error(e1.message);
    // the same suggestion again: one just replaced above opens again; an accepted or done one keeps its status
    const replaced = (old ?? []).map((o) => o.id as string);
    if (replaced.length) {
      await admin.from("seo_recommendations").update({ status: "open" }).in("id", replaced).in("dedupe_key", recs.map((x) => x.dedupe_key));
    }
    const { error: e2 } = await admin.from("competitor_analyses").upsert({
      keyword_id: id.data, page_id: pageId, checked_on: c.checked_on, summary: result.summary.slice(0, 2000),
      missing_topics: result.missing_topics.slice(0, 10).map((t) => t.slice(0, 200)), gaps: c.gaps.map((g) => g.text),
      compared_urls: [c.ours.url, ...above.map((a) => a.url)], model, cost_usd: cost, created_by: ctx.user.id, created_at: new Date().toISOString(),
    }, { onConflict: "keyword_id" });
    if (e2) throw new Error(e2.message);
    await admin.from("activity_logs").insert({ actor_type: "ai", actor_id: ctx.user.id, actor_label: ctx.user.email, module: "competitors",
      action: "competitor.suggestions", entity_type: "keyword", entity_id: id.data,
      details: { keyword: c.keyword, compared: above.length, suggestions: recs.length, replaced: old?.length ?? 0, cost_usd: Math.round(cost * 10000) / 10000 } });
  } catch (e) {
    if (e instanceof AiConfigError) return { ok: false, message: "The AI is not set up: ANTHROPIC_API_KEY is missing." };
    if (e instanceof BudgetExceededError) return { ok: false, message: e.message };
    console.error("competitor suggestions error", (e as Error).message);
    return { ok: false, message: `The suggestions could not be written: ${(e as Error).message}` };
  }
  return { ok: true, message: "Suggestions written. Review them below." };
}

/**
 * "Write content draft": an English + Arabic draft for our ranking page that uses the comparison (measured gaps, missing
 * topics and the suggestions not dismissed). It opens on the page's Content page; publishing still needs approval.
 */
export async function draftFromCompetitors(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const id = z.uuid().safeParse(formData.get("keyword_id"));
  if (!id.success) return { ok: false, message: "Invalid keyword." };
  const [c, pageId] = await Promise.all([loadKeywordComparison(ctx.supabase, id.data, isoDate(new Date())), rankingPageId(ctx, id.data)]);
  if (!c) return { ok: false, message: "Your site is not in the latest stored Google results for this keyword." };
  if (!pageId) return { ok: false, message: "The ranking page is not in the page inventory; run the sitemap import first." };
  const [{ data: analysis }, { data: recs }] = await Promise.all([
    ctx.supabase.from("competitor_analyses").select("missing_topics").eq("keyword_id", id.data).maybeSingle(),
    ctx.supabase.from("seo_recommendations").select("title").eq("keyword_id", id.data).eq("module", "competitors").in("status", ["open", "accepted"])
      .order("impact", { ascending: false }).limit(10),
  ]);
  const r = await writePageDraft(ctx, pageId, [], { competitors: {
    query: c.keyword, position: c.ours.position, above: c.above.map((a) => ({ position: a.position, domain: a.domain })),
    gaps: c.gaps.map((g) => g.text), topics: (analysis as { missing_topics: string[] } | null)?.missing_topics ?? [],
    suggestions: ((recs ?? []) as { title: string }[]).map((x) => x.title),
  } });
  if ("error" in r) return { ok: false, message: r.error };
  redirect(`/content/${pageId}`);
}
