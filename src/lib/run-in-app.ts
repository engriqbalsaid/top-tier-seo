import "server-only";
import { after } from "next/server";
import { timingSafeEqual, createHash } from "node:crypto";
import { createAdminClient } from "@/lib/supabase/admin";
import { jsonLog } from "@/lib/runner/log";
import { runTask } from "@/lib/runner/run";
import { TASK_HANDLERS } from "@/lib/runner/tasks";

// Runs scheduled jobs inside the web app (which already has the API keys in its environment), so a
// separate cron env file is optional. Used by "Run now" in Settings and by POST /api/cron/run.

export const RUNNABLE_TASKS = Object.keys(TASK_HANDLERS);

/** Constant-time comparison of a presented secret with CRON_SECRET (which must be at least 32 characters). */
export function cronAuthorized(authorization: string | null, secret: string | undefined): boolean {
  if (!secret || secret.length < 32 || !authorization?.toLowerCase().startsWith("bearer ")) return false;
  const digest = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(digest(authorization.slice(7).trim()), digest(secret));
}

/**
 * Starts a job after the current response has been sent. The job takes the per-module lock, so a second
 * start while it is running is recorded as "locked" and does nothing.
 */
export function runTaskInBackground(taskKey: string, trigger: "api" | "manual", params?: Record<string, unknown>) {
  after(async () => {
    try {
      const outcome = await runTask(createAdminClient(), {
        taskKey, dryRun: false, force: true, maxMinutes: Math.min(Number(process.env.RUNNER_MAX_MINUTES ?? 25) || 25, 28),
        host: "web-app", log: jsonLog, trigger, params,
      });
      jsonLog("in_app_run_finished", { task: taskKey, status: outcome.status, summary: outcome.summary });
    } catch (e) {
      jsonLog("in_app_run_failed", { task: taskKey, message: (e as Error).message });
    }
  });
}
