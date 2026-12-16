import "server-only";
import { headers } from "next/headers";
import { after } from "next/server";
import { timingSafeEqual, createHash } from "node:crypto";
import { healthUrl, startKeepAlive } from "@/lib/keep-alive";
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
 * Starts a job for one website after the current response has been sent. The job takes the per-module lock, so a second
 * start while it is running is recorded as "locked" and does nothing. While it runs, the app requests its own
 * health page once a minute so the hosting does not stop the idle app mid-job (see keep-alive.ts).
 * Call it from a Server Function or Route Handler (the request headers give the app's address).
 */
export function runTaskInBackground(siteId: string, taskKey: string, trigger: "api" | "manual", params?: Record<string, unknown>) {
  runTaskForSitesInBackground([siteId], taskKey, trigger, params);
}

/** Like runTaskInBackground, for several websites one after the other (the cron endpoint without a site). */
export function runTaskForSitesInBackground(siteIds: string[], taskKey: string, trigger: "api" | "manual", params?: Record<string, unknown>) {
  after(async () => {
    let stop = () => {};
    try {
      const url = healthUrl(process.env.APP_URL, await headers().catch(() => null));
      if (url) stop = startKeepAlive(url, { onError: (message) => jsonLog("keep_alive_failed", { task: taskKey, message }) });
      else jsonLog("keep_alive_off", { task: taskKey, reason: "APP_URL is not set and the request address is unknown" });
    } catch { /* never block the job */ }
    try {
      for (const siteId of siteIds) {
        try {
          const outcome = await runTask(createAdminClient(siteId), {
            taskKey, dryRun: false, force: true, maxMinutes: Math.min(Number(process.env.RUNNER_MAX_MINUTES ?? 25) || 25, 28),
            host: "web-app", log: (event, data = {}) => jsonLog(event, { site: siteId, ...data }), trigger, params,
          });
          jsonLog("in_app_run_finished", { task: taskKey, site: siteId, status: outcome.status, summary: outcome.summary });
        } catch (e) {
          jsonLog("in_app_run_failed", { task: taskKey, site: siteId, message: (e as Error).message });
        }
      }
    } finally {
      stop();
    }
  });
}
