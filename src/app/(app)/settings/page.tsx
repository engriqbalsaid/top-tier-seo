import type { Metadata } from "next";
import { CircleCheck, CircleDashed } from "lucide-react";
import { Badge, Card, CardBody, CardHeader, PageHeader, RunStatus } from "@/components/ui";
import { requireUser, roleAtLeast } from "@/lib/auth";
import { currentSite } from "@/lib/site";
import { integrationStatus } from "@/lib/env";
import { formatDubai } from "@/lib/utils";
import { RUNNABLE_TASKS } from "@/lib/run-in-app";
import { PUBLISHING_TASKS } from "@/lib/runner/sites";
import { FAILURE_KINDS, groupFailures, type FailedRun, type FailureKind } from "@/lib/runner/failures";
import { AutomationForm, RoleForm, RunNow, SettingsForm, TaskToggle, type AutomationValues, type SettingsValues } from "./forms";

export const metadata: Metadata = { title: "Settings" };

const LANGUAGE: Record<string, string> = { en: "English", ar: "Arabic" };
const languages = (locales: string[]) => (locales.length > 1 ? `${locales.map((l) => LANGUAGE[l] ?? l).join(" and ")}` : `${LANGUAGE[locales[0]] ?? locales[0]} only`);

/** Rendered per request (signed-in pages are dynamic), so "now" is the time of the request. */
function daysAgoIso(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString();
}

export default async function SettingsPage() {
  const { supabase, user, profile } = await requireUser();
  const isAdmin = roleAtLeast(profile?.role, "admin");
  const site = await currentSite();

  const [{ data: settings }, { data: tasks }, { data: runs }, { data: users }] = await Promise.all([
    supabase.from("seo_settings").select("gsc_site_url, ga4_property_id, target_location, ai_monthly_budget_usd, moz_monthly_row_limit, report_recipients, daily_report_enabled, weekly_report_enabled, failure_alerts_enabled, failure_alert_after, business_name, business_cid, business_phone, business_address, gbp_location_id, business_summary, site_url, locales, timezone, automation_mode, automation_daily_pages, automation_score_threshold, automation_opportunities").maybeSingle(),
    supabase.from("scheduled_tasks").select("task_key, description, schedule, enabled, last_run_at, last_status").order("schedule"),
    supabase.from("research_runs").select("mode, status, started_at, summary, errors").not("mode", "is", null)
      .order("started_at", { ascending: false }).limit(100),
    supabase.from("profiles").select("id, email, full_name, role, created_at").order("created_at"),
  ]);
  const weekAgo = daysAgoIso(7);
  const [{ data: failedRuns }, { data: okRuns }, { data: alerts }] = await Promise.all([
    supabase.from("research_runs").select("id, mode, status, started_at, trigger, summary, errors").in("status", ["failed", "timeout"])
      .eq("dry_run", false).gte("started_at", weekAgo).order("started_at", { ascending: false }).limit(1000),
    supabase.from("research_runs").select("mode, started_at").in("status", ["succeeded", "partial"]).eq("dry_run", false)
      .gte("started_at", weekAgo).order("started_at", { ascending: false }).limit(1000),
    supabase.from("job_alerts").select("task_key, failures, reason, emailed, recipients, note, sent_at").order("sent_at", { ascending: false }).limit(5),
  ]);
  const lastOk = new Map<string, string>();
  for (const r of (okRuns ?? []) as { mode: string | null; started_at: string }[]) if (r.mode && !lastOk.has(r.mode)) lastOk.set(r.mode, r.started_at);
  const failures = groupFailures((failedRuns ?? []) as FailedRun[], lastOk);
  const taskNames = new Map((tasks ?? []).map((t) => [t.task_key, t.description as string]));
  // newest run per job (a run's mode is its task key), including runs still in progress
  const lastRun = new Map<string, { status: string; started_at: string; summary: string | null; errors: unknown[] }>();
  for (const r of runs ?? []) if (r.mode && !lastRun.has(r.mode)) lastRun.set(r.mode, r);
  const integrations = integrationStatus((tasks ?? []).filter((t) => t.last_status === "succeeded").map((t) => t.task_key));

  return (
    <>
      <PageHeader title="Settings" description="Site configuration, integrations, scheduled jobs, users and roles." />
      <div className="space-y-6">
        <Card>
          <CardHeader
            title={`Site configuration: ${site?.name ?? "website"}`}
            description={settings ? [settings.site_url, languages(settings.locales as string[]), settings.timezone].join(" · ") : undefined}
          />
          <CardBody>
            {settings ? (
              <SettingsForm
                canEdit={isAdmin}
                values={{ ...(settings as SettingsValues), ai_monthly_budget_usd: Number(settings.ai_monthly_budget_usd),
                  failure_alerts_enabled: settings.failure_alerts_enabled !== false, failure_alert_after: Number(settings.failure_alert_after ?? 3) }}
              />
            ) : <p className="text-sm text-error">Settings could not be loaded. Have the database migrations been applied?</p>}
          </CardBody>
        </Card>

        {settings && "automation_mode" in settings && (
          <Card id="automation">
            <CardHeader title="Automation" description={site && !site.publishing_enabled
              ? `Not available for ${site.name} yet: publishing changes to this website from the dashboard is not set up.`
              : "Fix pages and add internal links on the website automatically, every night."} />
            <CardBody>
              <AutomationForm canEdit={isAdmin} values={{ automation_mode: settings.automation_mode as AutomationValues["automation_mode"],
                automation_daily_pages: Number(settings.automation_daily_pages), automation_score_threshold: Number(settings.automation_score_threshold), automation_opportunities: settings.automation_opportunities !== false }} />
            </CardBody>
          </Card>
        )}

        <Card>
          <CardHeader
            title="Integrations"
            description="API keys are stored only in the server's environment variables. They are never saved in the database or shown here."
          />
          <CardBody>
            <ul className="divide-y divide-ink-100">
              {integrations.map((i) => (
                <li key={i.key} className="flex flex-wrap items-center gap-3 py-2.5">
                  {i.configured ? <CircleCheck className="size-4 text-success" aria-hidden /> : <CircleDashed className="size-4 text-ink-400" aria-hidden />}
                  <span className="min-w-48 flex-1 text-sm text-ink-800">{i.label}</span>
                  <code className="text-xs text-ink-500">{i.hint}</code>
                  {i.configured ? <Badge tone="success">configured</Badge> : <Badge>phase {i.phase}</Badge>}
                </li>
              ))}
            </ul>
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="Scheduled jobs" description="Times in UTC (Dubai is UTC+4). Run now starts a job immediately in the background; enabled jobs also run on the Hostinger cron schedule (docs/HOSTINGER.md)." />
          <CardBody className="overflow-x-auto p-0">
            <table className="w-full min-w-[640px] text-sm">
              <thead className="border-b border-ink-100 text-xs uppercase tracking-wide text-ink-500">
                <tr>
                  <th className="px-5 py-3 text-start font-medium">Job</th>
                  <th className="px-5 py-3 text-start font-medium">Schedule (UTC)</th>
                  <th className="px-5 py-3 text-start font-medium">Last run</th>
                  <th className="px-5 py-3 text-end font-medium">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ink-100">
                {(tasks ?? []).map((t) => (
                  <tr key={t.task_key}>
                    <td className="px-5 py-3">
                      <p className="font-medium text-ink-900">{t.description}</p>
                      <code className="text-xs text-ink-500">{t.task_key}</code>
                      {site && !site.publishing_enabled && PUBLISHING_TASKS.has(t.task_key) && (
                        <p className="mt-1 text-xs text-amber-700">Skipped for this website until publishing is set up.</p>
                      )}
                    </td>
                    <td className="px-5 py-3"><code className="text-xs">{t.schedule}</code></td>
                    <td className="max-w-md px-5 py-3 text-ink-600">
                      {(() => {
                        const r = lastRun.get(t.task_key);
                        const errs = (r?.errors ?? []) as { step?: string; keyword?: string; message?: string }[];
                        return (
                          <>
                            <div className="flex items-center gap-2"><RunStatus status={r?.status ?? t.last_status} /><span className="text-xs">{formatDubai(r?.started_at ?? t.last_run_at)}</span></div>
                            {r?.summary && <p className="mt-1 text-xs text-ink-600">{r.summary}</p>}
                            {errs.length > 0 && (
                              <details className="mt-1 text-xs text-error">
                                <summary className="cursor-pointer">{errs.length} problem(s)</summary>
                                <ul className="mt-1 space-y-1 break-words">
                                  {errs.slice(0, 8).map((e, i) => <li key={i}>{[e.step ?? e.keyword, e.message].filter(Boolean).join(": ")}</li>)}
                                </ul>
                              </details>
                            )}
                          </>
                        );
                      })()}
                    </td>
                    <td className="px-5 py-3">
                      <div className="flex flex-wrap items-start justify-end gap-2">
                        {isAdmin && RUNNABLE_TASKS.includes(t.task_key) && <RunNow taskKey={t.task_key} />}
                        <TaskToggle taskKey={t.task_key} enabled={t.enabled} disabled={!isAdmin} />
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </CardBody>
        </Card>

        <Card id="failures">
          <CardHeader title={`Job failures (last 7 days): ${(failedRuns ?? []).length}`}
            description="Why each failed run failed and what fixes it. Temporary provider and network errors are retried by the job itself (up to 2 times, waiting 30 s and 2 min) before a run counts as failed." />
          <CardBody className="overflow-x-auto p-0">
            {!failures.length ? <p className="px-5 py-4 text-sm text-ink-600">No failed runs in the last 7 days.</p> : (
              <table className="w-full min-w-[720px] text-sm">
                <thead className="border-b border-ink-100 text-xs uppercase tracking-wide text-ink-500">
                  <tr>
                    <th className="px-5 py-3 text-start font-medium">Job</th>
                    <th className="px-5 py-3 text-start font-medium">Reason and fix</th>
                    <th className="px-5 py-3 text-end font-medium">Runs</th>
                    <th className="px-5 py-3 text-end font-medium">Now</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-ink-100">
                  {failures.map((g) => (
                    <tr key={`${g.task}|${g.kind}`} className="align-top">
                      <td className="px-5 py-3">
                        <p className="font-medium text-ink-900">{taskNames.get(g.task) ?? g.task}</p>
                        <code className="text-xs text-ink-500">{g.task}</code>
                      </td>
                      <td className="max-w-xl px-5 py-3">
                        <Badge tone={g.kind === "network" || g.kind === "quota" ? "warning" : "error"}>{FAILURE_KINDS[g.kind as FailureKind].label}</Badge>
                        <p className="mt-1 text-xs text-ink-700">{FAILURE_KINDS[g.kind as FailureKind].fix}</p>
                        <p className="mt-1 break-words text-xs text-ink-500">Latest message: {g.message}</p>
                      </td>
                      <td className="px-5 py-3 text-end text-xs text-ink-600">
                        <p className="text-sm font-medium tabular-nums text-ink-900">{g.count}</p>
                        <p>{g.count > 1 ? `${formatDubai(g.first_at)} – ` : ""}{formatDubai(g.last_at)}</p>
                      </td>
                      <td className="px-5 py-3 text-end text-xs">
                        {g.ok_since ? <><Badge tone="success">working again</Badge><p className="mt-1 text-ink-500">since {formatDubai(g.ok_since)}</p></> : <Badge tone="error">no successful run since</Badge>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {(alerts ?? []).length > 0 && (
              <div className="border-t border-ink-100 px-5 py-3">
                <p className="text-xs font-medium uppercase tracking-wide text-ink-500">Failure alerts</p>
                <ul className="mt-1 space-y-1 text-xs text-ink-700">
                  {(alerts ?? []).map((a) => (
                    <li key={`${a.task_key}${a.sent_at}`}>
                      {formatDubai(a.sent_at)} · <code>{a.task_key}</code> failed {a.failures} times in a row ({FAILURE_KINDS[a.reason as FailureKind]?.label ?? a.reason})
                      {a.emailed ? ` · emailed to ${a.recipients} recipient(s)` : ` · ${a.note ?? "not emailed"}`}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </CardBody>
        </Card>

        <Card>
          <CardHeader
            title="Users and roles"
            description="New users are added in Supabase → Authentication → Users (sign-ups are disabled). Admin: everything incl. approvals · Editor: manage SEO data · Viewer: read only."
          />
          <CardBody className="overflow-x-auto p-0">
            <table className="w-full min-w-[520px] text-sm">
              <tbody className="divide-y divide-ink-100">
                {(users ?? []).map((u) => (
                  <tr key={u.id}>
                    <td className="px-5 py-3">
                      <p className="font-medium text-ink-900">{u.email}{u.id === user.id && <span className="ms-2 text-xs text-ink-500">(you)</span>}</p>
                      <p className="text-xs text-ink-500">since {formatDubai(u.created_at)}</p>
                    </td>
                    <td className="px-5 py-3"><RoleForm userId={u.id} role={u.role} disabled={!isAdmin} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </CardBody>
        </Card>
      </div>
    </>
  );
}
