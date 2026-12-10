"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { AiConfigError, BudgetExceededError, claudeClient } from "@/lib/ai/claude";
import { writeDraft, writeFinalCopy, type DraftInput } from "@/lib/ai/drafts";
import { META_ISSUE_CHECKS } from "@/lib/audit/analyze";
import { requireRole, requireUser } from "@/lib/auth";
import { periodRange } from "@/lib/periods";
import { createAdminClient } from "@/lib/supabase/admin";
import type { ActionState } from "./types";

type EditorCtx = Exclude<Awaited<ReturnType<typeof requireRole>>, { error: string }>;

/**
 * Writes an English + Arabic draft for one page with Claude and saves it (takes about a minute). `extraChecks` adds
 * problems the draft must fix (e.g. a title the technical audit found too long). Returns the draft's ID or a message.
 */
async function writePageDraft(ctx: EditorCtx, pageId: string, extraChecks: string[] = []): Promise<{ id: string; path: string } | { error: string }> {
  const db = ctx.supabase;
  const { data: page } = await db.from("seo_pages").select("id, url, path, locale, page_type, title, meta_description, h1, word_count, alternate_page_id")
    .eq("id", pageId).maybeSingle();
  if (!page) return { error: "Page not found." };
  const { data: range } = await db.rpc("google_data_range");
  const last = (range as { gsc_last: string | null } | null)?.gsc_last;
  const r = last ? periodRange("3m", last) : { from: "2000-01-01", to: "2000-01-01" };
  const [{ data: content }, { data: queries }, { data: scores }, { data: alt }] = await Promise.all([
    db.from("page_content").select("text, headings").eq("page_id", page.id).maybeSingle(),
    db.rpc("content_page_queries", { p_page_id: page.id, p_from: r.from, p_to: r.to }),
    db.rpc("content_scores", { p_from: r.from, p_to: r.to }),
    page.alternate_page_id ? db.from("seo_pages").select("path").eq("id", page.alternate_page_id).maybeSingle() : Promise.resolve({ data: null }),
  ]);
  if (!content?.text) return { error: "Run the technical audit first so the page's text is available." };
  const scored = ((scores ?? []) as { page_id: string; failed: string[] }[]).find((s) => s.page_id === page.id)?.failed ?? [];
  const input: DraftInput = {
    page, alternatePath: alt?.path ?? null, headings: (content.headings ?? []) as DraftInput["headings"], text: content.text,
    queries: (queries ?? []) as DraftInput["queries"], failedChecks: [...new Set([...scored, ...extraChecks])],
  };

  const admin = createAdminClient();
  try {
    const { draft, cost, model } = await writeDraft(claudeClient(), db, admin, input);
    const { data: saved, error } = await admin.from("content_drafts").insert({
      page_id: page.id, focus_query: draft.focus_query, rationale: draft.rationale, en: draft.en, ar: draft.ar,
      model, cost_usd: cost, created_by: ctx.user.id,
    }).select("id").single();
    if (error) throw new Error(error.message);
    await admin.from("activity_logs").insert({ actor_type: "ai", actor_id: ctx.user.id, actor_label: ctx.user.email, module: "content",
      action: "content_draft.created", entity_type: "content_draft", entity_id: saved.id,
      details: { page: page.path, cost_usd: Math.round(cost * 10000) / 10000, ...(extraChecks.length ? { fixes: extraChecks } : {}) } });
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
 * Fix a technical-audit title / description issue with AI: Claude writes a new English + Arabic title and description,
 * then the "new change" form opens pre-filled with it (only the language with the issue changes; the other keeps
 * its current text). Nothing is saved as a change until a person checks it and submits it for approval.
 */
export async function draftMetaFix(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const f = z.object({ page_id: z.uuid(), issue: z.string().refine((c) => Object.hasOwn(META_ISSUE_CHECKS, c)) }).safeParse(Object.fromEntries(formData));
  if (!f.success) return { ok: false, message: "Invalid request." };
  const { data: page } = await ctx.supabase.from("seo_pages").select("locale, alternate_page_id").eq("id", f.data.page_id).maybeSingle();
  if (!page) return { ok: false, message: "Page not found." };
  if (!page.alternate_page_id) return { ok: false, message: `This page has no linked ${page.locale === "en" ? "Arabic" : "English"} version, so it cannot be changed yet (English and Arabic change together).` };
  const r = await writePageDraft(ctx, f.data.page_id, [META_ISSUE_CHECKS[f.data.issue]]);
  if ("error" in r) return { ok: false, message: r.error };
  redirect(`/approvals?new=${f.data.page_id}&draft=${r.id}&lang=${page.locale}`);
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

  const admin = createAdminClient();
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
