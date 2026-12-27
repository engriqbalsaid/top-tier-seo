"use server";

import { revalidatePath } from "next/cache";
import { requireRole } from "@/lib/auth";
import { currentSiteId } from "@/lib/site";
import type { ActionState } from "./types";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Page check → "Update the dashboard now": re-audits this one page in the background (the technical audit job,
 * limited to the page), so Content optimisation, SEO opportunities and the other lists use the live page within a
 * minute instead of after the weekend audit. Reads the website only; nothing on it is changed.
 */
export async function recheckPage(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const id = String(formData.get("page_id") ?? "");
  if (!UUID.test(id)) return { ok: false, message: "Unknown page." };
  const db = ctx.supabase;
  // through the session, so only a page of the current website is found
  const { data: page } = await db.from("seo_pages").select("id, path").eq("id", id).maybeSingle();
  if (!page) return { ok: false, message: "This page is not in the dashboard for the current website." };
  const { data: running } = await db.from("research_runs").select("id").eq("status", "running").eq("mode", "technical_audit")
    .gte("started_at", new Date(Date.now() - 35 * 60_000).toISOString()).limit(1);
  if (running?.length) return { ok: false, message: "An audit is already running; this page is re-checked when it reaches it, or try again in a few minutes." };
  const { runTaskInBackground } = await import("@/lib/run-in-app");
  runTaskInBackground(await currentSiteId(), "technical_audit", "manual", { page_ids: [id], max_pages: 1 });
  await db.rpc("log_activity", { p_module: "optimisation", p_action: "optimisation.page_recheck", p_entity_type: "page", p_entity_id: id,
    p_details: { path: page.path } });
  revalidatePath("/content");
  revalidatePath(`/content/${id}`);
  return { ok: true, message: "Updating the dashboard: Content optimisation shows this page's new score in about a minute." };
}
