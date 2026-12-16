import type { SupabaseClient } from "@supabase/supabase-js";
import { COMPANY_ID } from "../constants";
import { maybeAlert } from "./alerts";
import { classifyFailure } from "./failures";
import { canPublish, PUBLISHING_TASKS, runnerSite, TASK_FEATURE } from "./sites";
import type { LogFn } from "./log";
import { TASK_HANDLERS, type TaskHandler, type TaskResult } from "./tasks";

export interface RunOutcome {
  status: TaskResult["status"] | "timeout" | "locked" | "disabled" | "unknown_task";
  runId: string | null;
  summary: string;
}

interface Options {
  taskKey: string;
  dryRun: boolean;
  force: boolean;
  maxMinutes: number;
  host?: string;
  log: LogFn;
  handlers?: Record<string, TaskHandler>;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  /** How the run was started: the Hostinger cron runner, the cron web endpoint, or "Run now" in Settings. */
  trigger?: "cron" | "api" | "manual";
  /** Parameters for this run only, over the task's stored params (e.g. a Refresh button's pages to re-check first). */
  params?: Record<string, unknown>;
  /** Waits between retries (tests pass a fake). */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/**
 * Jobs that are safe to run again straight away when a provider or the network had a temporary problem: they only
 * read data or redo the same work. Jobs that spend AI money, open pull requests or send email are not retried here;
 * they run again at their next scheduled time.
 */
export const RETRYABLE_TASKS = new Set(["gsc_sync", "ga4_sync", "index_inspection", "index_submit", "moz_weekly", "rank_tracking", "technical_audit", "pagespeed", "gbp_sync", "nap_check"]);
/** Waits before retry 1, 2, 3: 30 s, 2 min, 8 min (only while the run's time limit allows). */
export const RETRY_DELAYS_MS = [30_000, 120_000, 480_000];
const DEFAULT_RETRIES = 2;

const wait = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  const t = setTimeout(resolve, ms);
  signal.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
});

/** Runs one scheduled task: checks it is enabled, takes the per-module lock, enforces the time limit, records the result. */
export async function runTask(db: SupabaseClient, o: Options): Promise<RunOutcome> {
  const handlers = o.handlers ?? TASK_HANDLERS;
  // production clients are limited to one site (createSiteServiceClient); plain clients (tests) count as Top Tier
  const siteId = (db as { siteId?: string }).siteId ?? COMPANY_ID;
  const { data: task, error } = await db
    .from("scheduled_tasks").select("task_key, module, enabled, params").eq("task_key", o.taskKey).maybeSingle();
  if (error) throw new Error(`Could not read scheduled_tasks: ${error.message}`);
  if (!task) {
    o.log("task_unknown", { task: o.taskKey });
    return { status: "unknown_task", runId: null, summary: `No scheduled task "${o.taskKey}"` };
  }
  if (!task.enabled && !o.force && !o.dryRun) {
    o.log("task_disabled", { task: o.taskKey });
    return { status: "disabled", runId: null, summary: "Task is disabled in Settings" };
  }
  // jobs that change the live website run only where publishing is set up (the GitHub App reaches one repository)
  if (PUBLISHING_TASKS.has(task.task_key)) {
    const site = await runnerSite(db, siteId);
    if (!canPublish(site, TASK_FEATURE[task.task_key])) {
      o.log("task_not_for_site", { task: o.taskKey, site: siteId });
      return { status: "disabled", runId: null, summary: canPublish(site)
        ? "This job is not available for this website" : "Publishing changes is not set up for this website yet" };
    }
  }

  const { data: runId, error: startErr } = await db.rpc("start_run", {
    p_module: task.module, p_mode: task.task_key, p_trigger: o.trigger ?? "cron", p_dry_run: o.dryRun, p_host: o.host ?? null,
  });
  if (startErr) throw new Error(`start_run failed: ${startErr.message}`);
  if (!runId) {
    o.log("task_locked", { task: o.taskKey, module: task.module });
    return { status: "locked", runId: null, summary: "Another run of this module is still active" };
  }
  o.log("run_started", { task: o.taskKey, module: task.module, run_id: runId, dry_run: o.dryRun });
  // a run that was killed (timeout) never finishes itself: start_run has just closed it, so check the streak now too
  if (!o.dryRun) await maybeAlert({ db, siteId, env: o.env ?? process.env, fetch: o.fetchImpl ?? fetch, log: o.log, now: o.now }, task.task_key, runId as string);

  const handler = handlers[task.task_key];
  const controller = new AbortController();
  const deadline = Date.now() + o.maxMinutes * 60_000;
  const timer = setTimeout(() => controller.abort(), o.maxMinutes * 60_000);
  const params = { ...((task.params as Record<string, unknown>) ?? {}), ...(o.params ?? {}) };
  const maxRetries = RETRYABLE_TASKS.has(task.task_key) && !o.dryRun ? Math.min(Math.max(Number(params.max_retries ?? DEFAULT_RETRIES) || 0, 0), 3) : 0;
  const attempt = async (): Promise<TaskResult> => {
    try {
      const r: TaskResult = handler
        ? await handler({
            db, siteId, runId: runId as string, dryRun: o.dryRun, signal: controller.signal, cursor: {}, log: o.log,
            params, env: o.env ?? process.env, fetch: o.fetchImpl ?? fetch, now: o.now ?? (() => new Date()),
          })
        : { status: "skipped", summary: "Not implemented yet in this phase" };
      return controller.signal.aborted && r.status === "succeeded" ? { ...r, status: "partial", summary: `${r.summary ?? ""} (time limit reached)`.trim() } : r;
    } catch (e) {
      return { status: "failed", errors: [{ message: (e as Error).message }], summary: "Run failed" };
    }
  };
  let result: TaskResult;
  const earlier: unknown[] = [];
  let attempts = 1;
  try {
    result = await attempt();
    // retry temporary provider/network failures with growing waits, within the run's time limit
    while (result.status === "failed" && attempts <= maxRetries && !controller.signal.aborted) {
      const c = classifyFailure({ mode: task.task_key, status: result.status, summary: result.summary, errors: result.errors });
      const delay = RETRY_DELAYS_MS[attempts - 1];
      if (!c.transient || Date.now() + delay + 60_000 > deadline) break;
      o.log("run_retry", { task: o.taskKey, run_id: runId, attempt: attempts + 1, wait_ms: delay, reason: c.kind });
      earlier.push(...(result.errors ?? []).map((e) => (e && typeof e === "object" ? { ...(e as object), attempt: attempts } : { message: String(e), attempt: attempts })));
      await (o.sleep ?? wait)(delay, controller.signal);
      if (controller.signal.aborted) break;
      attempts++;
      result = await attempt();
    }
    if (attempts > 1) {
      result = { ...result, counts: { ...(result.counts ?? {}), attempts },
        errors: [...earlier, ...(result.errors ?? [])],
        summary: `${result.summary ?? ""} (${result.status === "failed" ? "failed" : "worked"} after ${attempts} attempts)`.trim() };
    }
  } finally {
    clearTimeout(timer);
  }

  const { error: finishErr } = await db.rpc("finish_run", {
    p_id: runId, p_status: result.status, p_counts: result.counts ?? {}, p_errors: result.errors ?? [],
    p_summary: result.summary ?? null, p_cost_usd: result.costUsd ?? 0, p_cursor: result.cursor ?? null,
  });
  if (finishErr) throw new Error(`finish_run failed: ${finishErr.message}`);
  o.log("run_finished", { task: o.taskKey, run_id: runId, status: result.status, summary: result.summary, counts: result.counts });
  if (!o.dryRun && result.status === "failed") {
    await maybeAlert({ db, siteId, env: o.env ?? process.env, fetch: o.fetchImpl ?? fetch, log: o.log, now: o.now }, task.task_key, runId as string);
  }
  return { status: result.status, runId: runId as string, summary: result.summary ?? "" };
}
