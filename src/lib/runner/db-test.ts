import type { SupabaseClient } from "@supabase/supabase-js";

const TABLES = ["companies", "profiles", "seo_settings", "seo_pages", "seo_keywords", "competitors",
  "activity_logs", "research_runs", "scheduled_tasks", "api_usage"] as const;

export interface Check { name: string; ok: boolean; detail?: string }

/** Read-only connectivity and schema check. Writes nothing. */
export async function dbTest(db: SupabaseClient): Promise<Check[]> {
  const checks: Check[] = [];
  for (const t of TABLES) {
    const { count, error } = await db.from(t).select("*", { count: "exact", head: true });
    checks.push({ name: `table ${t}`, ok: !error, detail: error ? error.message : `${count ?? 0} rows` });
  }
  const { data: tasks } = await db.from("scheduled_tasks").select("task_key, enabled");
  checks.push({ name: "scheduled tasks seeded", ok: (tasks?.length ?? 0) >= 9, detail: `${tasks?.length ?? 0} tasks, ${tasks?.filter((t) => t.enabled).length ?? 0} enabled` });
  const { data: admins, error: adminErr } = await db.from("profiles").select("id").eq("role", "admin");
  checks.push({ name: "admin user exists", ok: !adminErr && (admins?.length ?? 0) > 0, detail: adminErr?.message ?? `${admins?.length ?? 0} admin(s)` });
  const { error: ovErr } = await db.rpc("dashboard_overview");
  checks.push({ name: "function dashboard_overview", ok: !ovErr, detail: ovErr?.message });
  return checks;
}
