"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireRole } from "@/lib/auth";
import type { ActionState } from "./types";

const NewPrompt = z.object({
  prompt: z.string().trim().min(5, "At least 5 characters").max(500),
  locale: z.enum(["en", "ar"]),
  topic: z.string().trim().max(80).optional(),
});

export async function addVisibilityPrompt(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const p = NewPrompt.safeParse({ prompt: formData.get("prompt"), locale: formData.get("locale"), topic: formData.get("topic") || undefined });
  if (!p.success) return { ok: false, fieldErrors: { prompt: p.error.issues[0].message } };
  const { error } = await ctx.supabase.from("ai_visibility_prompts").insert({ prompt: p.data.prompt, locale: p.data.locale, topic: p.data.topic ?? null });
  if (error) return { ok: false, message: error.code === "23505" ? "This question is already tracked." : `Could not save: ${error.message}` };
  await ctx.supabase.rpc("log_activity", { p_module: "ai_search", p_action: "ai_prompt.added", p_entity_type: "ai_visibility_prompt", p_details: { prompt: p.data.prompt } });
  revalidatePath("/ai-search");
  return { ok: true, message: "Added. It is asked on the next run." };
}

export async function setVisibilityPromptActive(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const id = z.uuid().safeParse(formData.get("id"));
  if (!id.success) return { ok: false, message: "Invalid request." };
  const active = formData.get("active") === "true";
  const { error } = await ctx.supabase.from("ai_visibility_prompts").update({ active }).eq("id", id.data);
  if (error) return { ok: false, message: error.message };
  revalidatePath("/ai-search");
  return { ok: true };
}

export async function deleteVisibilityPrompt(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("admin");
  if (ctx.error) return { ok: false, message: ctx.error };
  const id = z.uuid().safeParse(formData.get("id"));
  if (!id.success) return { ok: false, message: "Invalid request." };
  const { error } = await ctx.supabase.from("ai_visibility_prompts").delete().eq("id", id.data);
  if (error) return { ok: false, message: error.message };
  await ctx.supabase.rpc("log_activity", { p_module: "ai_search", p_action: "ai_prompt.deleted", p_entity_type: "ai_visibility_prompt", p_entity_id: id.data, p_details: {} });
  revalidatePath("/ai-search");
  return { ok: true };
}

/** Sets the page that should answer a question (a path or full address), or "none". Empty: matched automatically again. */
export async function setVisibilityPromptTarget(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const id = z.uuid().safeParse(formData.get("id"));
  if (!id.success) return { ok: false, message: "Invalid request." };
  const raw = String(formData.get("target") ?? "").trim().slice(0, 500);
  // target_path: null, so a starter question's planned page no longer overrides the person's choice
  let update: { target_page_id: string | null; target_method: "manual" | null; target_path: null };
  let label = raw;
  if (!raw) update = { target_page_id: null, target_method: null, target_path: null };
  else if (raw.toLowerCase() === "none") update = { target_page_id: null, target_method: "manual", target_path: null };
  else {
    let path = raw;
    try { path = new URL(raw, "https://x.invalid").pathname; } catch { /* keep */ }
    try { path = decodeURI(path); } catch { /* keep */ }
    if (path.length > 1) path = path.replace(/\/+$/, "");
    const { data: q } = await ctx.supabase.from("ai_visibility_prompts").select("locale").eq("id", id.data).maybeSingle();
    const { data: page } = await ctx.supabase.from("seo_pages").select("id, path, locale").eq("path", path).is("removed_at", null).maybeSingle();
    if (!page) return { ok: false, fieldErrors: { target: `No page with the address ${path}` } };
    if (q && page.locale !== q.locale) return { ok: false, fieldErrors: { target: `Pick a page in the question's language (${q.locale === "ar" ? "Arabic" : "English"})` } };
    update = { target_page_id: page.id, target_method: "manual", target_path: null };
    label = page.path;
  }
  const { error } = await ctx.supabase.from("ai_visibility_prompts").update(update).eq("id", id.data);
  if (error) return { ok: false, message: error.message };
  await ctx.supabase.rpc("log_activity", { p_module: "ai_search", p_action: "ai_prompt.target_set", p_entity_type: "ai_visibility_prompt", p_entity_id: id.data,
    p_details: { target: label || "automatic" } });
  revalidatePath("/ai-search");
  return { ok: true, message: raw ? "Saved." : "Cleared: matched automatically on the next check." };
}
