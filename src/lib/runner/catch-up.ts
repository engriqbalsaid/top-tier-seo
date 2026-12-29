/**
 * Catching up a missed daily job. Hostinger's cron calls each job at its time; when a call never arrives (the app was
 * restarting, the host was busy), that day's run is simply missing. The every-15-minutes call (change_requests) checks
 * for missed daily runs and starts them once.
 *
 * Runner-safe: no server-only imports.
 */

/** Daily jobs that keep the dashboard's data or the nightly fixes current. Reports and email are not caught up. */
export const CATCH_UP_TASKS = ["gsc_sync", "ga4_sync", "gbp_sync", "rank_tracking", "auto_optimize", "brand_mentions"] as const;
const GRACE_MINUTES = 30;   // the job's own run may still be going (up to 28 minutes)
const WINDOW_HOURS = 18;    // later than this, the next scheduled run is closer: wait for it

/** The latest time a daily schedule ("M H * * *", UTC) fell due at or before `now`; null for other schedules. */
export function lastDailyDue(schedule: string, now: Date): Date | null {
  const m = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/.exec(schedule.trim());
  if (!m) return null;
  const minute = Number(m[1]), hour = Number(m[2]);
  if (minute > 59 || hour > 23) return null;
  const due = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hour, minute));
  if (due > now) due.setUTCDate(due.getUTCDate() - 1);
  return due;
}

export interface ScheduledRow { task_key: string; enabled: boolean; schedule: string; last_run_at: string | null }

/** Enabled daily jobs whose run for their latest due time has not happened yet (checked again against research_runs). */
export function missedDailyRuns(rows: ScheduledRow[], now: Date): { task_key: string; due: Date }[] {
  const out: { task_key: string; due: Date }[] = [];
  for (const r of rows) {
    if (!r.enabled || !r.last_run_at || !(CATCH_UP_TASKS as readonly string[]).includes(r.task_key)) continue;
    const due = lastDailyDue(r.schedule, now);
    if (!due) continue;
    const late = now.getTime() - due.getTime();
    if (late < GRACE_MINUTES * 60_000 || late > WINDOW_HOURS * 3_600_000) continue;
    if (Date.parse(r.last_run_at) >= due.getTime()) continue;
    out.push({ task_key: r.task_key, due });
  }
  // Search Console first: the nightly fixes use its data
  return out.sort((a, b) => CATCH_UP_TASKS.indexOf(a.task_key as never) - CATCH_UP_TASKS.indexOf(b.task_key as never));
}
