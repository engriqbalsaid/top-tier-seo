"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { AiConfigError, BudgetExceededError, claudeClient } from "@/lib/ai/claude";
import { writeDraft, type DraftInput } from "@/lib/ai/drafts";
import { requireRole, requireUser } from "@/lib/auth";
import { periodRange } from "@/lib/periods";
import { createAdminClient } from "@/lib/supabase/admin";
import type { ActionState } from "./types";

/** Writes an English + Arabic improvement draft for one page with Claude (takes about a minute). */
export async function generateDraft(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const pageId = z.uuid().safeParse(formData.get("page_id"));
  if (!pageId.success) return { ok: false, message: "Invalid page." };
  const db = ctx.supabase;
  const { data: page } = await db.from("seo_pages").select("id, url, path, locale, page_type, title, meta_description, h1, word_count, alternate_page_id")
    .eq("id", pageId.data).maybeSingle();
  if (!page) return { ok: false, message: "Page not found." };
  const { data: range } = await db.rpc("google_data_range");
  const last = (range as { gsc_last: string | null } | null)?.gsc_last;
  const r = last ? periodRange("3m", last) : { from: "2000-01-01", to: "2000-01-01" };
  const [{ data: content }, { data: queries }, { data: scores }, { data: alt }] = await Promise.all([
    db.from("page_content").select("text, headings").eq("page_id", page.id).maybeSingle(),
    db.rpc("content_page_queries", { p_page_id: page.id, p_from: r.from, p_to: r.to }),
    db.rpc("content_scores", { p_from: r.from, p_to: r.to }),
    page.alternate_page_id ? db.from("seo_pages").select("path").eq("id", page.alternate_page_id).maybeSingle() : Promise.resolve({ data: null }),
  ]);
  if (!content?.text) return { ok: false, message: "Run the technical audit first so the page's text is available." };
  const input: DraftInput = {
    page, alternatePath: alt?.path ?? null, headings: (content.headings ?? []) as DraftInput["headings"], text: content.text,
    queries: (queries ?? []) as DraftInput["queries"],
    failedChecks: ((scores ?? []) as { page_id: string; failed: string[] }[]).find((s) => s.page_id === page.id)?.failed ?? [],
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
      action: "content_draft.created", entity_type: "content_draft", entity_id: saved.id, details: { page: page.path, cost_usd: Math.round(cost * 10000) / 10000 } });
  } catch (e) {
    if (e instanceof AiConfigError) return { ok: false, message: "The AI is not set up: ANTHROPIC_API_KEY is missing." };
    if (e instanceof BudgetExceededError) return { ok: false, message: e.message };
    console.error("draft error", (e as Error).message);
    return { ok: false, message: `The draft could not be written: ${(e as Error).message}` };
  }
  revalidatePath(`/content/${page.id}`);
  return { ok: true, message: "Draft written. Review it below." };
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
