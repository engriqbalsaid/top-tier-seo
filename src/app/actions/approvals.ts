"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { AiConfigError, BudgetExceededError, claudeClient } from "@/lib/ai/claude";
import { translateCopy } from "@/lib/ai/translate-copy";
import { requireRole } from "@/lib/auth";
import { buildLinkChanges, buildMetaChanges } from "@/lib/changes/build";
import { linkProblems } from "@/lib/changes/links";
import { missingCopy, withTranslation } from "@/lib/changes/fill";
import { readChangeForm } from "@/lib/changes/form";
import { hasBody, metaProblems, type MetaChange, type MetaText } from "@/lib/changes/meta";
import { changeProblems } from "@/lib/changes/problems";
import { createAdminClient } from "@/lib/supabase/admin";
import type { ActionState } from "./types";
import { currentPublishProfile, currentSiteId, publishingBlocked } from "@/lib/site";

const Fields = z.object({
  page_id: z.uuid(),
  en_title: z.string().max(200), en_description: z.string().max(400),
  ar_title: z.string().max(200), ar_description: z.string().max(400),
  reason: z.string().max(4000).default(""),
  content_draft_id: z.uuid().optional().or(z.literal("")),
});

function read(formData: FormData) {
  return Fields.safeParse({
    page_id: formData.get("page_id"), en_title: formData.get("en_title") ?? "", en_description: formData.get("en_description") ?? "",
    ar_title: formData.get("ar_title") ?? "", ar_description: formData.get("ar_description") ?? "",
    reason: formData.get("reason") ?? "", content_draft_id: formData.get("content_draft_id") ?? "",
  });
}

/** A change request's name in the list, from what it changes. */
function changeTitle(changes: MetaChange[], path: string): string {
  const body = changes.some((c) => hasBody(c.proposed)), h1 = changes.some((c) => c.proposed.h1 !== undefined);
  return `${body ? "Page copy" : h1 ? "Title, description and H1" : "Title and description"}: ${path}`;
}

type EditorCtx = Exclude<Awaited<ReturnType<typeof requireRole>>, { error: string }>;
type Written = { en: MetaText; ar: MetaText };

/**
 * Page copy written in one language and left empty in the other is translated with Claude, because the website changes
 * page copy on the English and the Arabic page together. The result is saved in the draft for a person to check before
 * submitting it for approval; each translation is in AI usage and the activity log.
 */
async function translateMissing(ctx: EditorCtx, pageId: string, form: Written): Promise<{ form: Written; translated: string[] } | { error: string }> {
  const missing = missingCopy(form);
  if (!missing.length) return { form, translated: [] };
  const { data: page } = await ctx.supabase.from("seo_pages").select("path").eq("id", pageId).maybeSingle();
  const admin = createAdminClient(await currentSiteId());
  const translated: string[] = [];
  try {
    for (const m of missing) {
      const { copy, cost, model } = await translateCopy(claudeClient(), ctx.supabase, admin, page?.path ?? "", m);
      form = withTranslation(form, m, copy);
      const into = m.to === "ar" ? "Arabic" : "English";
      translated.push(into);
      await admin.from("activity_logs").insert({ actor_type: "ai", actor_id: ctx.user.id, actor_label: ctx.user.email, module: "approvals",
        action: "change_request.translated", entity_type: "seo_page", entity_id: pageId,
        details: { page: page?.path ?? null, into, intro: !!m.intro, sections: m.sections.length, faqs: m.faqs.length, model, cost_usd: Math.round(cost * 10000) / 10000 } });
    }
  } catch (e) {
    const into = missing[translated.length]?.to === "en" ? "English" : "Arabic";
    if (e instanceof AiConfigError) return { error: `Write the ${into} page copy too: it cannot be translated automatically because ANTHROPIC_API_KEY is missing.` };
    if (e instanceof BudgetExceededError) return { error: `Write the ${into} page copy too, or raise the AI budget: ${e.message}` };
    console.error("change translation error", (e as Error).message);
    return { error: `The ${into} page copy could not be translated (${(e as Error).message}). Write it yourself or try again.` };
  }
  return { form, translated };
}

/** Explains that empty fields kept the page's current text, when a check fails on one of them. */
const keptNote = (kept: string[]) => kept.length ? ` (Empty fields keep what the page shows now: ${kept.join(", ")}.)` : "";

/** Creates a draft change request (title, description and the ticked H1 / page copy, EN + AR). Nothing is sent anywhere yet. */
export async function createChangeRequest(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const blocked = await publishingBlocked();
  if (blocked) return { ok: false, message: blocked };
  const f = read(formData);
  if (!f.success) return { ok: false, message: "Please fill in all fields." };
  const profile = await currentPublishProfile();
  if (!profile) return { ok: false, message: (await publishingBlocked()) ?? "Publishing is not set up for this website." };
  const written = readChangeForm(formData);
  if ("error" in written) return { ok: false, message: written.error };
  // page copy left empty in one language is translated on the bilingual site only (others take no page copy)
  const filled = profile.bilingual ? await translateMissing(ctx, f.data.page_id, written) : { form: written, translated: [] as string[] };
  if ("error" in filled) return { ok: false, message: filled.error };
  const built = await buildMetaChanges(ctx.supabase, f.data.page_id, filled.form, profile);
  if ("error" in built) return { ok: false, message: built.error };
  const problems = metaProblems(built.changes, profile);
  if (problems.length) return { ok: false, message: problems.join(" ") + keptNote(built.kept) };

  const draftId = f.data.content_draft_id || null;
  const { data, error } = await ctx.supabase.from("change_requests").insert({
    title: changeTitle(built.changes, built.enPath), reason: f.data.reason, page_id: built.mainPageId, changes: built.changes,
    source: draftId ? "content_draft" : "manual", content_draft_id: draftId, created_by: ctx.user.id,
  }).select("id").single();
  if (error) {
    return { ok: false, message: error.code === "23505" ? "This page already has an open change request. Finish or close it first." : `Could not save: ${error.message}` };
  }
  await ctx.supabase.rpc("log_activity", { p_module: "approvals", p_action: "change_request.created", p_entity_type: "change_request", p_entity_id: data.id,
    p_details: { page: built.enPath, ...(built.changes.some((c) => hasBody(c.proposed)) ? { page_copy: true } : {}),
      ...(built.kept.length ? { kept: built.kept } : {}), ...(filled.translated.length ? { translated_into: filled.translated } : {}) } });
  revalidatePath("/approvals");
  redirect(`/approvals?cr=${data.id}`);
}

/** Edits a draft change request. */
export async function updateChangeRequest(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const id = z.uuid().safeParse(formData.get("id"));
  const f = read(formData);
  if (!id.success || !f.success) return { ok: false, message: "Please fill in all fields." };
  // the form carries every part (an H1 written by the automation is shown ticked, so it is kept unless unticked)
  const profile = await currentPublishProfile();
  if (!profile) return { ok: false, message: (await publishingBlocked()) ?? "Publishing is not set up for this website." };
  const written = readChangeForm(formData);
  if ("error" in written) return { ok: false, message: written.error };
  // page copy left empty in one language is translated on the bilingual site only (others take no page copy)
  const filled = profile.bilingual ? await translateMissing(ctx, f.data.page_id, written) : { form: written, translated: [] as string[] };
  if ("error" in filled) return { ok: false, message: filled.error };
  const built = await buildMetaChanges(ctx.supabase, f.data.page_id, filled.form, profile);
  if ("error" in built) return { ok: false, message: built.error };
  const problems = metaProblems(built.changes, profile);
  if (problems.length) return { ok: false, message: problems.join(" ") + keptNote(built.kept) };
  const { data, error } = await ctx.supabase.from("change_requests").update({ changes: built.changes, reason: f.data.reason, title: changeTitle(built.changes, built.enPath) })
    .eq("id", id.data).eq("status", "draft").select("id");
  if (error || !data?.length) return { ok: false, message: error?.message ?? "Only a draft can be edited." };
  revalidatePath("/approvals");
  return { ok: true, message: filled.translated.length
    ? `Saved. The ${filled.translated.join(" and ")} page copy was translated automatically: check it before submitting.` : "Saved." };
}

const STEP = z.object({
  id: z.uuid(),
  status: z.enum(["pending_approval", "draft", "closed", "approved", "rejected"]),
  note: z.string().max(2000).default(""),
});

/** Moves a change request one step. The database decides who may take which step (admins approve). */
export async function setChangeRequestStatus(_: ActionState, formData: FormData): Promise<ActionState> {
  const s = STEP.safeParse({ id: formData.get("id"), status: formData.get("status"), note: formData.get("note") ?? "" });
  if (!s.success) return { ok: false, message: "Invalid request." };
  const ctx = await requireRole(s.data.status === "approved" || s.data.status === "rejected" ? "admin" : "editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  if (s.data.status === "rejected" && !s.data.note.trim()) return { ok: false, message: "Say why it is rejected." };

  if (s.data.status === "pending_approval" || s.data.status === "approved") {
    const { data: cr } = await ctx.supabase.from("change_requests").select("kind, changes").eq("id", s.data.id).maybeSingle();
    const profile = await currentPublishProfile();
    if (!profile) return { ok: false, message: (await publishingBlocked()) ?? "Publishing is not set up for this website." };
    const problems = cr ? changeProblems(cr.kind, cr.changes, profile) : ["Not found."];
    if (problems.length) return { ok: false, message: problems.join(" ") };
  }
  const { data, error } = await ctx.supabase.from("change_requests")
    .update({ status: s.data.status, status_note: s.data.note.trim() || null }).eq("id", s.data.id).select("id");
  if (error) return { ok: false, message: error.message.replace(/^not allowed: /, "Not allowed: ") };
  if (!data?.length) return { ok: false, message: "Not found." };
  if (s.data.status === "closed" || s.data.status === "rejected") {
    // a link change that will not go ahead gives its suggestions back; the next audit keeps only placeable ones
    const { data: cr } = await ctx.supabase.from("change_requests").select("kind, changes").eq("id", s.data.id).maybeSingle();
    const ids = cr?.kind === "internal_link" ? ((cr.changes ?? []) as { suggestion_id?: string }[]).map((c) => c.suggestion_id).filter((x): x is string => !!x) : [];
    if (ids.length) await ctx.supabase.from("internal_link_suggestions").update({ status: "new" }).in("id", ids).eq("status", "planned");
  }
  await ctx.supabase.rpc("log_activity", { p_module: "approvals", p_action: `change_request.${s.data.status}`, p_entity_type: "change_request", p_entity_id: s.data.id,
    p_details: s.data.note ? { note: s.data.note } : {} });

  if (s.data.status === "approved") {
    // Open the pull request straight away (the change_requests job also retries every 15 minutes when enabled).
    const { runTaskInBackground } = await import("@/lib/run-in-app");
    runTaskInBackground(await currentSiteId(), "change_requests", "manual");
  }
  revalidatePath("/approvals");
  return { ok: true, message: s.data.status === "approved" ? "Approved. The pull request is being opened; refresh in a minute." : "Updated." };
}

/** Admin: check open pull requests and live pages now. */
export async function checkChangeRequestsNow(): Promise<ActionState> {
  const ctx = await requireRole("admin");
  if (ctx.error) return { ok: false, message: ctx.error };
  const { runTaskInBackground } = await import("@/lib/run-in-app");
  runTaskInBackground(await currentSiteId(), "change_requests", "manual");
  return { ok: true, message: "Checking. Refresh in a minute." };
}

/**
 * Turns selected internal-link suggestions (1-10) into one draft change request. Nothing is sent anywhere yet:
 * it still needs submitting, an admin's approval, and a person merging the pull request.
 */
export async function proposeLinkChange(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const blocked = await publishingBlocked("internal_link");
  if (blocked) return { ok: false, message: blocked };
  const ids = z.array(z.uuid()).min(1, "Tick at least one suggestion.").max(10, "Tick at most 10 suggestions per change.")
    .safeParse([...new Set(formData.getAll("ids").map(String))]);
  if (!ids.success) return { ok: false, message: ids.error.issues[0].message };
  const built = await buildLinkChanges(ctx.supabase, ids.data);
  if ("error" in built) return { ok: false, message: built.error };
  const problems = linkProblems(built.changes);
  if (problems.length) return { ok: false, message: problems.join(" ") };
  const pages = new Set(built.changes.map((c) => c.source_path)).size;
  const { data, error } = await ctx.supabase.from("change_requests").insert({
    kind: "internal_link", title: `Internal links: ${built.changes.length} link(s) on ${pages} page(s)`,
    reason: String(formData.get("reason") ?? "").slice(0, 4000), page_id: null, changes: built.changes, source: "manual", created_by: ctx.user.id,
  }).select("id").single();
  if (error) return { ok: false, message: `Could not save: ${error.message}` };
  await ctx.supabase.from("internal_link_suggestions").update({ status: "planned" }).in("id", ids.data);
  await ctx.supabase.rpc("log_activity", { p_module: "approvals", p_action: "change_request.created", p_entity_type: "change_request", p_entity_id: data.id,
    p_details: { kind: "internal_link", links: built.changes.length } });
  revalidatePath("/internal-links");
  revalidatePath("/approvals");
  redirect(`/approvals?cr=${data.id}`);
}
