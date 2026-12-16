// Emails the report recipients when a scheduled job has failed several times in a row (Settings → failure alerts).
// At most one alert per job per day. Every decision is recorded in job_alerts, emailed or not, so Settings shows it.
// Runs in the runner after a run is recorded; it never changes the run's result. No server-only imports.
import type { SupabaseClient } from "@supabase/supabase-js";
import { emailConfigured, esc, recipients, sendEmail } from "./email";
import { runnerSite } from "./sites";
import { classifyFailure, FAILURE_KINDS, type FailureKind } from "./failures";
import type { LogFn } from "./log";

export const ALERT_COOLDOWN_HOURS = 24;
const FAILED = new Set(["failed", "timeout"]);

interface Run { id: string; mode: string | null; status: string; started_at: string; summary: string | null; errors: unknown }

/** How many of the newest finished runs (newest first) failed one after the other. */
export function failureStreak(runs: Pick<Run, "status">[]): number {
  let n = 0;
  for (const r of runs) { if (!FAILED.has(r.status)) break; n++; }
  return n;
}

export function alertEmailHtml(task: { key: string; description: string | null }, runs: Run[], kind: FailureKind, appUrl?: string): string {
  const info = FAILURE_KINDS[kind];
  const rows = runs.map((r) => {
    const c = classifyFailure(r);
    return `<li><b>${esc(new Date(r.started_at).toISOString().slice(0, 16).replace("T", " "))} UTC</b> · ${esc(r.status)} · ${esc(c.message)}</li>`;
  }).join("");
  const link = appUrl ? `<p><a href="${esc(appUrl.replace(/\/$/, ""))}/settings#failures">Open Settings → Job failures</a></p>` : "";
  return `<div style="font-family:system-ui,sans-serif;font-size:14px;color:#111">
<h2 style="font-size:18px">Scheduled job failing: ${esc(task.description ?? task.key)}</h2>
<p>The job <code>${esc(task.key)}</code> has failed ${runs.length} times in a row.</p>
<p><b>Likely reason: ${esc(info.label)}.</b> ${esc(info.fix)}</p>
<ul>${rows}</ul>${link}
<p style="color:#666;font-size:12px">Sent at most once a day per job. Turn these emails off in Settings → Site configuration.</p></div>`;
}

export interface AlertDeps { db: SupabaseClient; siteId: string; env: Record<string, string | undefined>; fetch: typeof fetch; log: LogFn; now?: () => Date }

/** Checks the job's recent runs after a failed run and sends (or records) an alert when the failure streak reaches the setting. */
export async function maybeAlert(d: AlertDeps, taskKey: string, runId: string): Promise<"sent" | "recorded" | "none"> {
  try {
    const { data: s, error: se } = await d.db.from("seo_settings").select("failure_alerts_enabled, failure_alert_after, report_recipients")
      .eq("company_id", d.siteId).maybeSingle();
    if (se || !s || s.failure_alerts_enabled === false) return "none";   // also: migration not applied yet
    const after = Math.min(Math.max(Number(s.failure_alert_after) || 3, 2), 10);
    const { data: runs, error: re } = await d.db.from("research_runs").select("id, mode, status, started_at, summary, errors")
      .eq("mode", taskKey).eq("dry_run", false).neq("status", "running").order("started_at", { ascending: false }).limit(after);
    if (re) return "none";
    const recent = (runs ?? []) as Run[];
    if (recent.length < after || failureStreak(recent) < after) return "none";

    const since = new Date((d.now ?? (() => new Date()))().getTime() - ALERT_COOLDOWN_HOURS * 3_600_000).toISOString();
    const { data: earlier } = await d.db.from("job_alerts").select("id").eq("task_key", taskKey).gte("sent_at", since).limit(1);
    if (earlier?.length) return "none";

    const kind = classifyFailure(recent[0]).kind;
    const to = recipients(s.report_recipients as string[] | null, d.env);
    const { data: task } = await d.db.from("scheduled_tasks").select("description").eq("task_key", taskKey).maybeSingle();
    let emailed = false, note: string | null = null;
    if (!emailConfigured(d.env)) note = "Not emailed: Resend is not configured (RESEND_API_KEY, NOTIFY_EMAIL_FROM).";
    else if (!to.length) note = "Not emailed: no report recipients in Settings.";
    else {
      try {
        const site = await runnerSite(d.db, d.siteId).catch(() => null);
        const name = site?.short_name ?? site?.name ?? null;
        await sendEmail(d.fetch, d.env, to, `SEO job failing${name ? ` (${name})` : ""}: ${task?.description ?? taskKey}`.slice(0, 180),
          alertEmailHtml({ key: taskKey, description: task?.description ?? null }, recent, kind, d.env.APP_URL));
        emailed = true;
      } catch (e) { note = `Not emailed: ${(e as Error).message}`.slice(0, 500); }
    }
    const { error: ie } = await d.db.from("job_alerts").insert({ task_key: taskKey, run_id: runId, failures: recent.length, reason: kind,
      emailed, recipients: emailed ? to.length : 0, note });
    if (ie) d.log("alert_not_recorded", { task: taskKey, message: ie.message });
    d.log("job_alert", { task: taskKey, failures: recent.length, reason: kind, emailed });
    return emailed ? "sent" : "recorded";
  } catch (e) {
    d.log("alert_failed", { task: taskKey, message: (e as Error).message });
    return "none";
  }
}
