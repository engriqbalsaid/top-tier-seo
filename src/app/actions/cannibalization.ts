"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { AiConfigError, claudeClient } from "@/lib/ai/claude";
import { requireRole } from "@/lib/auth";
import { FIX_PAGE_COLS, draftCannibalizationFix, type FixPage } from "@/lib/seo/cannibalization-fix";
import { currentSiteId, publishingBlocked } from "@/lib/site";
import { createAdminClient } from "@/lib/supabase/admin";
import type { ActionState } from "./types";

const fixSchema = z.object({
  query_id: z.uuid(),
  primary_page_id: z.uuid(),
  others: z.array(z.uuid()).min(1).max(10),
  links: z.boolean(),
  refocus: z.boolean(),
});

/**
 * Drafts a fix for one cannibalized query, with the main page a person chose (see draftCannibalizationFix; the nightly
 * automation runs the same steps). Nothing reaches the website without the approval workflow.
 */
export async function fixCannibalization(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const blocked = await publishingBlocked("cannibalization");
  if (blocked) return { ok: false, message: blocked };
  const parsed = fixSchema.safeParse({
    query_id: formData.get("query_id"), primary_page_id: formData.get("primary_page_id"),
    others: [...new Set(formData.getAll("others").map(String))].filter((id) => id !== formData.get("primary_page_id")),
    links: formData.get("links") === "on", refocus: formData.get("refocus") === "on",
  });
  if (!parsed.success) return { ok: false, message: "Pick the page that should rank." };
  const { query_id, primary_page_id, others, links, refocus } = parsed.data;
  if (!links && !refocus) return { ok: false, message: "Tick at least one fix." };
  const db = ctx.supabase;

  const { data: q } = await db.from("gsc_queries").select("id, query, locale").eq("id", query_id).maybeSingle();
  if (!q) return { ok: false, message: "Query not found." };
  const { data: pageRows } = await db.from("seo_pages").select(FIX_PAGE_COLS).in("id", [primary_page_id, ...others]).is("removed_at", null);
  const pages = new Map(((pageRows ?? []) as FixPage[]).map((p) => [p.id, p]));
  const primary = pages.get(primary_page_id);
  if (!primary) return { ok: false, message: "The chosen page was not found." };
  const competing = others.map((id) => pages.get(id)).filter((p): p is FixPage => !!p && p.locale === primary.locale);
  if (!competing.length) return { ok: false, message: "No competing pages to fix." };

  let client: ReturnType<typeof claudeClient> | null = null;
  let clientProblem: string | undefined;
  if (refocus) {
    try { client = claudeClient(); } catch (e) {
      clientProblem = e instanceof AiConfigError ? "ANTHROPIC_API_KEY is missing." : "AI unavailable.";
    }
  }
  const { crIds, notes } = await draftCannibalizationFix(db, createAdminClient(await currentSiteId()), {
    query: q, primary, competing, links, refocus, client, clientProblem,
    author: { changeRequestsBy: ctx.user.id, profileId: ctx.user.id, titleStart: "Cannibalization", linkSource: "manual" },
  });

  await db.rpc("log_activity", { p_module: "cannibalization", p_action: "cannibalization.fix_drafted", p_entity_type: "gsc_query", p_entity_id: query_id,
    p_details: { query: q.query, primary: primary.path, change_requests: crIds } });
  revalidatePath("/cannibalization");
  revalidatePath("/approvals");
  return {
    ok: crIds.length > 0,
    message: crIds.length
      ? `${crIds.length} change request(s) drafted. Review and submit them in the Approval center. ${notes.join(" ")}`
      : `No change request was drafted. ${notes.join(" ")}`,
  };
}
