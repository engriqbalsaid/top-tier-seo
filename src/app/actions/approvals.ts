"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requireRole } from "@/lib/auth";
import { buildLinkChanges, buildMetaChanges } from "@/lib/changes/build";
import { linkProblems } from "@/lib/changes/links";
import { metaProblems, type MetaChange } from "@/lib/changes/meta";
import { changeProblems } from "@/lib/changes/problems";
import type { ActionState } from "./types";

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

/** Creates a draft change request (titles and descriptions, EN + AR). Nothing is sent anywhere yet. */
export async function createChangeRequest(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const f = read(formData);
  if (!f.success) return { ok: false, message: "Please fill in all fields." };
  const built = await buildMetaChanges(ctx.supabase, f.data.page_id, {
    en: { title: f.data.en_title, description: f.data.en_description }, ar: { title: f.data.ar_title, description: f.data.ar_description } });
  if ("error" in built) return { ok: false, message: built.error };
  const problems = metaProblems(built.changes);
  if (problems.length) return { ok: false, message: problems.join(" ") };

  const draftId = f.data.content_draft_id || null;
  const { data, error } = await ctx.supabase.from("change_requests").insert({
    title: `Title and description: ${built.enPath}`, reason: f.data.reason, page_id: built.mainPageId, changes: built.changes,
    source: draftId ? "content_draft" : "manual", content_draft_id: draftId, created_by: ctx.user.id,
  }).select("id").single();
  if (error) {
    return { ok: false, message: error.code === "23505" ? "This page already has an open change request. Finish or close it first." : `Could not save: ${error.message}` };
  }
  await ctx.supabase.rpc("log_activity", { p_module: "approvals", p_action: "change_request.created", p_entity_type: "change_request", p_entity_id: data.id, p_details: { page: built.enPath } });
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
  // the form edits title and description; an H1 already in the draft (written by the automation) is kept
  const { data: existing } = await ctx.supabase.from("change_requests").select("changes").eq("id", id.data).maybeSingle();
  const h1 = (locale: string) => ((existing?.changes ?? []) as MetaChange[]).find((c) => c.locale === locale)?.proposed.h1;
  const keep = (locale: string) => (h1(locale) !== undefined ? { h1: h1(locale) } : {});
  const built = await buildMetaChanges(ctx.supabase, f.data.page_id, {
    en: { title: f.data.en_title, description: f.data.en_description, ...keep("en") },
    ar: { title: f.data.ar_title, description: f.data.ar_description, ...keep("ar") } });
  if ("error" in built) return { ok: false, message: built.error };
  const problems = metaProblems(built.changes);
  if (problems.length) return { ok: false, message: problems.join(" ") };
  const { data, error } = await ctx.supabase.from("change_requests").update({ changes: built.changes, reason: f.data.reason })
    .eq("id", id.data).eq("status", "draft").select("id");
  if (error || !data?.length) return { ok: false, message: error?.message ?? "Only a draft can be edited." };
  revalidatePath("/approvals");
  return { ok: true, message: "Saved." };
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
    const problems = cr ? changeProblems(cr.kind, cr.changes) : ["Not found."];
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
    runTaskInBackground("change_requests", "manual");
  }
  revalidatePath("/approvals");
  return { ok: true, message: s.data.status === "approved" ? "Approved. The pull request is being opened; refresh in a minute." : "Updated." };
}

/** Admin: check open pull requests and live pages now. */
export async function checkChangeRequestsNow(): Promise<ActionState> {
  const ctx = await requireRole("admin");
  if (ctx.error) return { ok: false, message: ctx.error };
  const { runTaskInBackground } = await import("@/lib/run-in-app");
  runTaskInBackground("change_requests", "manual");
  return { ok: true, message: "Checking. Refresh in a minute." };
}

/**
 * Turns selected internal-link suggestions (1-10) into one draft change request. Nothing is sent anywhere yet:
 * it still needs submitting, an admin's approval, and a person merging the pull request.
 */
export async function proposeLinkChange(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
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
