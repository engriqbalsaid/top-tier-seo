import type { SupabaseClient } from "@supabase/supabase-js";
import type { LogFn } from "./log";
import { ga4Sync } from "./jobs/ga4-sync";
import { gscSync } from "./jobs/gsc-sync";
import { indexInspection } from "./jobs/index-inspection";
import { mozWeekly } from "./jobs/moz-weekly";
import { aiVisibility } from "./jobs/ai-visibility";
import { autoOptimize } from "./jobs/auto-optimize";
import { brandMentions } from "./jobs/brand-mentions";
import { changeRequests } from "./jobs/change-requests";
import { competitorPages } from "./jobs/competitor-pages";
import { indexSubmit } from "./jobs/index-submit";
import { gbpSync } from "./jobs/gbp-sync";
import { napCheck } from "./jobs/nap-check";
import { pagespeed } from "./jobs/pagespeed";
import { rankTracking } from "./jobs/rank-tracking";
import { reportDaily, reportWeekly } from "./jobs/reports";
import { technicalAudit } from "./jobs/technical-audit";

export interface TaskContext {
  db: SupabaseClient;                           // limited to the site (see src/lib/site-scope.ts)
  siteId: string;                               // the site this run works on (public.companies.id)
  runId: string;
  dryRun: boolean;
  signal: AbortSignal;   // aborted when the time limit is reached: stop, save the cursor, return "partial"
  cursor: Record<string, unknown>;
  log: LogFn;
  params: Record<string, unknown>;              // scheduled_tasks.params
  env: Record<string, string | undefined>;      // process.env in production; injected in tests
  fetch: typeof fetch;                          // global fetch in production; injected in tests
  now: () => Date;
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
export const TASK_HANDLERS: Record<string, TaskHandler> = {
  gsc_sync: gscSync,
  ga4_sync: ga4Sync,
  index_inspection: indexInspection,
  index_submit: indexSubmit,
  brand_mentions: brandMentions,
  moz_weekly: mozWeekly,
  rank_tracking: rankTracking,
  technical_audit: technicalAudit,
  pagespeed,
  report_daily: reportDaily,
  report_weekly: reportWeekly,
  change_requests: changeRequests,
  ai_visibility: aiVisibility,
  auto_optimize: autoOptimize,
  gbp_sync: gbpSync,
  nap_check: napCheck,
  competitor_pages: competitorPages,
};
