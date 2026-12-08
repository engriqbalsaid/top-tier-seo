import type { SupabaseClient } from "@supabase/supabase-js";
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
}

/** Runs one scheduled task: checks it is enabled, takes the per-module lock, enforces the time limit, records the result. */
export async function runTask(db: SupabaseClient, o: Options): Promise<RunOutcome> {
  const handlers = o.handlers ?? TASK_HANDLERS;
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

  const { data: runId, error: startErr } = await db.rpc("start_run", {
    p_module: task.module, p_mode: task.task_key, p_trigger: o.trigger ?? "cron", p_dry_run: o.dryRun, p_host: o.host ?? null,
  });
  if (startErr) throw new Error(`start_run failed: ${startErr.message}`);
  if (!runId) {
    o.log("task_locked", { task: o.taskKey, module: task.module });
    return { status: "locked", runId: null, summary: "Another run of this module is still active" };
  }
  o.log("run_started", { task: o.taskKey, module: task.module, run_id: runId, dry_run: o.dryRun });

  const handler = handlers[task.task_key];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), o.maxMinutes * 60_000);
  let result: TaskResult;
  try {
    result = handler
      ? await handler({
          db, runId: runId as string, dryRun: o.dryRun, signal: controller.signal, cursor: {}, log: o.log,
          params: { ...((task.params as Record<string, unknown>) ?? {}), ...(o.params ?? {}) }, env: o.env ?? process.env,
          fetch: o.fetchImpl ?? fetch, now: o.now ?? (() => new Date()),
        })
      : { status: "skipped", summary: "Not implemented yet in this phase" };
    if (controller.signal.aborted && result.status === "succeeded") result = { ...result, status: "partial", summary: `${result.summary ?? ""} (time limit reached)`.trim() };
  } catch (e) {
    result = { status: "failed", errors: [{ message: (e as Error).message }], summary: "Run failed" };
  } finally {
    clearTimeout(timer);
  }

  const { error: finishErr } = await db.rpc("finish_run", {
    p_id: runId, p_status: result.status, p_counts: result.counts ?? {}, p_errors: result.errors ?? [],
    p_summary: result.summary ?? null, p_cost_usd: result.costUsd ?? 0, p_cursor: result.cursor ?? null,
  });
  if (finishErr) throw new Error(`finish_run failed: ${finishErr.message}`);
  o.log("run_finished", { task: o.taskKey, run_id: runId, status: result.status, summary: result.summary, counts: result.counts });
  return { status: result.status, runId: runId as string, summary: result.summary ?? "" };
}
