import type { SupabaseClient } from "@supabase/supabase-js";
import type { LogFn } from "./log";

export interface TaskContext {
  db: SupabaseClient;
  runId: string;
  dryRun: boolean;
  signal: AbortSignal;   // aborted when the time limit is reached: stop, save the cursor, return "partial"
  cursor: Record<string, unknown>;
  log: LogFn;
}

export interface TaskResult {
  status: "succeeded" | "partial" | "failed" | "skipped";
  counts?: Record<string, unknown>;
  errors?: unknown[];
  summary?: string;
  costUsd?: number;
  cursor?: Record<string, unknown>;
}

export type TaskHandler = (ctx: TaskContext) => Promise<TaskResult>;

/**
 * Task implementations by task_key. Each later phase registers its jobs here (gsc_sync and ga4_sync
 * in phase 2, Moz and rankings in phase 3, …). A scheduled task without a handler is recorded as skipped.
 */
export const TASK_HANDLERS: Record<string, TaskHandler> = {};
