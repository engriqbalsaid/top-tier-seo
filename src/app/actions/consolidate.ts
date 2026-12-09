"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requireRole } from "@/lib/auth";
import { normalizePath } from "@/lib/seo/urls";
import { assignChanges, consolidateProblems, consolidationChanges, type ConsolidateChange } from "@/lib/seo/url-clusters";
import { loadClusters } from "@/lib/seo/url-clusters-data";
import type { ActionState } from "./types";

const ONE_OPEN = "change_requests_one_open_per_page";

async function saveDraft(ctx: Awaited<ReturnType<typeof requireRole>>, pageId: string, title: string, changes: ConsolidateChange[], reason: string): Promise<ActionState> {
  const problems = consolidateProblems(changes);
  if (problems.length) return { ok: false, message: problems.join(" ") };
  const { data, error } = await ctx.supabase.from("change_requests").insert({
    kind: "consolidate", title: title.slice(0, 200), reason: reason.slice(0, 4000), page_id: pageId, changes, source: "manual", created_by: ctx.user.id,
  }).select("id").single();
  if (error) {
    return { ok: false, message: error.message.includes(ONE_OPEN)
      ? "This page already has an open change in the Approval center. Finish or close it first." : `Could not save: ${error.message}` };
  }
  await ctx.supabase.rpc("log_activity", { p_module: "approvals", p_action: "change_request.created", p_entity_type: "change_request", p_entity_id: data.id,
    p_details: { kind: "consolidate", redirects: changes.filter((c) => c.type === "redirect").length, links: changes.filter((c) => c.type === "link").length } });
  revalidatePath("/technical");
  revalidatePath("/approvals");
  redirect(`/approvals?cr=${data.id}`);
}

/**
 * Turns a duplicate-pattern cluster into one draft consolidation change: one-hop 301s for its old URLs that redirect
 * through a chain or a temporary redirect, and link updates where the website still links to an old URL. Nothing is
 * sent anywhere yet: it still needs submitting, an admin's approval, and a person merging the pull request.
 */
export async function proposeConsolidation(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const id = z.uuid().safeParse(formData.get("cluster_id"));
  if (!id.success) return { ok: false, message: "Unknown cluster." };
  const { clusters } = await loadClusters(ctx.supabase);
  const cluster = clusters.find((c) => c.id === id.data);
  if (!cluster) return { ok: false, message: "This cluster no longer needs consolidating. Refresh the page." };
  const changes = consolidationChanges(cluster);
  if (!changes.length) return { ok: false, message: "Nothing to consolidate: every old URL already reaches its page in one 301 and nothing links to them." };
  return saveDraft(ctx, cluster.id, `Consolidate ${cluster.members.length} old URL(s) onto ${cluster.pages[0].path}`, changes,
    String(formData.get("reason") ?? "") || `Google still shows old URLs for ${cluster.pages.map((p) => p.path).join(" / ")}.`);
}

/** Gives an old URL with no destination (not redirected, or an error) a one-hop 301 to the page a person chose. */
export async function assignOldUrl(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const memberId = z.uuid().safeParse(formData.get("member_id"));
  const target = z.string().trim().min(1, "Enter the page to redirect to, e.g. /areas/jumeirah.").max(500).safeParse(formData.get("target"));
  if (!memberId.success) return { ok: false, message: "Unknown URL." };
  if (!target.success) return { ok: false, message: target.error.issues[0].message };
  const { unassigned } = await loadClusters(ctx.supabase);
  const member = unassigned.find((m) => m.id === memberId.data);
  if (!member) return { ok: false, message: "This URL no longer needs a destination. Refresh the page." };
  let path: string;
  try { path = normalizePath(target.data.startsWith("http") ? new URL(target.data).pathname : target.data); } catch { return { ok: false, message: "That is not a valid page address." }; }
  const { data: page } = await ctx.supabase.from("seo_pages").select("id, path, url, locale")
    .eq("path", path).eq("in_sitemap", true).is("removed_at", null).maybeSingle<{ id: string; path: string; url: string; locale: string }>();
  if (!page) return { ok: false, message: `${path} is not a page in the sitemap.` };
  if (page.locale !== member.locale) return { ok: false, message: `Redirect ${member.locale === "ar" ? "an Arabic" : "an English"} URL to a page in the same language.` };
  return saveDraft(ctx, page.id, `Redirect ${member.path} to ${page.path}`, assignChanges(member, page),
    String(formData.get("reason") ?? "") || `Google still shows ${member.path} (${member.impressions} impressions in 28 days), which ${member.problems[0] ?? "has no destination"}.`);
}
