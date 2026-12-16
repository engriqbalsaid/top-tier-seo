"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireRole } from "@/lib/auth";
import { fieldErrors, roleChangeSchema, settingsSchema, taskToggleSchema } from "@/lib/schemas";
import type { ActionState } from "./types";
import { PUBLISHING_TASKS, TASK_FEATURE } from "@/lib/runner/sites";
import { currentSiteId, publishingBlocked } from "@/lib/site";

/** Same as start_run's p_stale_minutes default (core functions migration). */
const STALE_RUN_MINUTES = 35;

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
    .eq("company_id", await currentSiteId());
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
  if (parsed.data.enabled && PUBLISHING_TASKS.has(parsed.data.task_key)) {
    const blocked = await publishingBlocked(TASK_FEATURE[parsed.data.task_key]);
    if (blocked) return { ok: false, message: blocked };
  }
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

export async function runTaskNow(_: ActionState, formData: FormData): Promise<ActionState> {
  const { supabase, error } = await requireRole("admin");
  if (error) return { ok: false, message: error };
  const { RUNNABLE_TASKS, runTaskInBackground } = await import("@/lib/run-in-app");
  const task = String(formData.get("task_key") ?? "");
  if (!RUNNABLE_TASKS.includes(task)) return { ok: false, message: "This job is not available yet." };
  if (PUBLISHING_TASKS.has(task)) {
    const blocked = await publishingBlocked(TASK_FEATURE[task]);
    if (blocked) return { ok: false, message: blocked };
  }
  const { data: t } = await supabase.from("scheduled_tasks").select("module").eq("task_key", task).maybeSingle();
  // A run still marked "running" after STALE_RUN_MINUTES was cut off (e.g. the web process restarted) and will
  // never finish; start_run closes it as "timeout" when the next run starts, so it must not block "Run now".
  const staleBefore = new Date(Date.now() - STALE_RUN_MINUTES * 60_000).toISOString();
  const { data: running } = await supabase.from("research_runs").select("id")
    .eq("module", t?.module ?? "").eq("status", "running").gte("started_at", staleBefore).limit(1);
  if (running?.length) return { ok: false, message: "Already running. Refresh in a minute." };
  await supabase.rpc("log_activity", { p_module: "settings", p_action: "task.run_now", p_entity_type: "scheduled_task", p_details: { task_key: task } });
  runTaskInBackground(await currentSiteId(), task, "manual");
  revalidatePath("/settings");
  return { ok: true, message: "Started. Refresh this page in a minute to see the result." };
}

const automationSchema = z.object({
  automation_mode: z.enum(["off", "draft", "auto"]),
  automation_daily_pages: z.coerce.number().int().min(1, "At least 1").max(20, "At most 20"),
  automation_score_threshold: z.coerce.number().int().min(50, "At least 50").max(100, "At most 100"),
  automation_opportunities: z.preprocess((v) => v === "on" || v === "true", z.boolean()),
});

/** Admin: the automation switch (off / draft / fully automatic), nightly page limit and score threshold. */
export async function updateAutomation(_: ActionState, formData: FormData): Promise<ActionState> {
  const { supabase, user, error } = await requireRole("admin");
  if (error) return { ok: false, message: error };
  const parsed = automationSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { ok: false, message: "Please correct the highlighted fields.", fieldErrors: fieldErrors(parsed.error) };
  if (parsed.data.automation_mode !== "off") {
    const blocked = await publishingBlocked("automation");
    if (blocked) return { ok: false, message: blocked };
  }
  const { error: dbErr, count } = await supabase.from("seo_settings").update({ ...parsed.data, updated_by: user.id }, { count: "exact" }).eq("company_id", await currentSiteId());
  if (dbErr) return { ok: false, message: dbError(dbErr) };
  if (!count) return { ok: false, message: "You do not have permission to do that." };
  // the nightly job follows the switch
  await supabase.from("scheduled_tasks").update({ enabled: parsed.data.automation_mode !== "off" }).eq("task_key", "auto_optimize");
  await supabase.rpc("log_activity", { p_module: "automation", p_action: `automation.mode_${parsed.data.automation_mode}`, p_entity_type: "seo_settings",
    p_details: parsed.data });
  revalidatePath("/settings");
  return { ok: true, message: parsed.data.automation_mode === "auto" ? "Fully automatic mode is on." : parsed.data.automation_mode === "draft" ? "Draft mode is on." : "Automation is off." };
}
