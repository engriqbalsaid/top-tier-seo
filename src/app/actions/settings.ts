"use server";

import { revalidatePath } from "next/cache";
import { requireRole } from "@/lib/auth";
import { fieldErrors, roleChangeSchema, settingsSchema, taskToggleSchema } from "@/lib/schemas";
import { COMPANY_ID } from "@/lib/constants";
import type { ActionState } from "./types";

function dbError(e: { code?: string; message: string }): string {
  if (e.code === "42501" || /row-level security|permission/i.test(e.message)) return "You do not have permission to do that.";
  if (e.code === "P0001") return e.message;
  if (e.code === "23514") return "A value is not allowed.";
  return "The change could not be saved. Please try again.";
}

export async function updateSettings(_: ActionState, formData: FormData): Promise<ActionState> {
  const { supabase, user, error } = await requireRole("admin");
  if (error) return { ok: false, message: error };
  const parsed = settingsSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { ok: false, message: "Please correct the highlighted fields.", fieldErrors: fieldErrors(parsed.error) };

  // The database logs every changed field automatically (trg_seo_settings_log).
  const { error: dbErr, count } = await supabase
    .from("seo_settings")
    .update({ ...parsed.data, updated_by: user.id }, { count: "exact" })
    .eq("company_id", COMPANY_ID);
  if (dbErr) return { ok: false, message: dbError(dbErr) };
  if (!count) return { ok: false, message: "You do not have permission to do that." };
  revalidatePath("/settings");
  revalidatePath("/");
  return { ok: true, message: "Settings saved." };
}

export async function setUserRole(_: ActionState, formData: FormData): Promise<ActionState> {
  const { supabase, error } = await requireRole("admin");
  if (error) return { ok: false, message: error };
  const parsed = roleChangeSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { ok: false, message: "Invalid request." };
  const { error: dbErr } = await supabase.rpc("set_user_role", { p_user: parsed.data.user_id, p_role: parsed.data.role });
  if (dbErr) return { ok: false, message: dbError(dbErr) };
  revalidatePath("/settings");
  return { ok: true, message: "Role updated." };
}

export async function toggleScheduledTask(_: ActionState, formData: FormData): Promise<ActionState> {
  const { supabase, error } = await requireRole("admin");
  if (error) return { ok: false, message: error };
  const parsed = taskToggleSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { ok: false, message: "Invalid request." };
  const { error: dbErr, count } = await supabase
    .from("scheduled_tasks")
    .update({ enabled: parsed.data.enabled }, { count: "exact" })
    .eq("task_key", parsed.data.task_key);
  if (dbErr || !count) return { ok: false, message: dbErr ? dbError(dbErr) : "Task not found." };
  await supabase.rpc("log_activity", {
    p_module: "settings", p_action: parsed.data.enabled ? "task.enabled" : "task.disabled",
    p_entity_type: "scheduled_task", p_details: { task_key: parsed.data.task_key },
  });
  revalidatePath("/settings");
  return { ok: true, message: parsed.data.enabled ? "Enabled." : "Disabled." };
}
