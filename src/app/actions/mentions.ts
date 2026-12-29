"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireRole } from "@/lib/auth";
import type { ActionState } from "./types";

const idSchema = z.string().uuid();

/**
 * Brand mentions (Backlinks → Brand mentions): turn an unlinked mention into a link opportunity, or ignore / restore it.
 * The domain is added to backlink_opportunities only when it is not there yet: an existing opportunity (its status
 * and notes) is never changed. Nothing is sent to the other website.
 */
export async function mentionToOpportunity(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const id = idSchema.safeParse(formData.get("id"));
  if (!id.success) return { ok: false, message: "Invalid request." };
  const { data: m } = await ctx.supabase.from("brand_mentions").select("id, url, domain").eq("id", id.data).maybeSingle();
  if (!m) return { ok: false, message: "Mention not found." };
  const { error: oppErr } = await ctx.supabase.from("backlink_opportunities")
    .upsert({ domain: m.domain, notes: `Mentions us without a link: ${m.url}`.slice(0, 2000), updated_by: ctx.user.id },
      { onConflict: "company_id,domain", ignoreDuplicates: true });
  if (oppErr) return { ok: false, message: "Could not add the link opportunity." };
  const { error } = await ctx.supabase.from("brand_mentions").update({ status: "opportunity", updated_by: ctx.user.id }).eq("id", m.id);
  if (error) return { ok: false, message: "Could not update the mention." };
  await ctx.supabase.rpc("log_activity", { p_module: "backlinks", p_action: "mention.to_opportunity", p_entity_type: "brand_mention",
    p_entity_id: m.id, p_details: { domain: m.domain, url: m.url } });
  revalidatePath("/backlinks/mentions");
  revalidatePath("/backlinks");
  return { ok: true, message: `${m.domain} is in your link opportunities.` };
}

export async function setMentionStatus(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const id = idSchema.safeParse(formData.get("id"));
  const status = z.enum(["new", "ignored"]).safeParse(formData.get("status"));
  if (!id.success || !status.success) return { ok: false, message: "Invalid request." };
  const { data, error } = await ctx.supabase.from("brand_mentions").update({ status: status.data, updated_by: ctx.user.id })
    .eq("id", id.data).select("domain").maybeSingle();
  if (error || !data) return { ok: false, message: error ? "Could not update the mention." : "Mention not found." };
  await ctx.supabase.rpc("log_activity", { p_module: "backlinks", p_action: status.data === "ignored" ? "mention.ignored" : "mention.restored",
    p_entity_type: "brand_mention", p_entity_id: id.data, p_details: { domain: data.domain } });
  revalidatePath("/backlinks/mentions");
  return { ok: true };
}
