import type { Metadata } from "next";
import { CircleCheck, CircleDashed } from "lucide-react";
import { Badge, Card, CardBody, CardHeader, PageHeader, RunStatus } from "@/components/ui";
import { requireUser, roleAtLeast } from "@/lib/auth";
import { integrationStatus } from "@/lib/env";
import { formatDubai } from "@/lib/utils";
import { RUNNABLE_TASKS } from "@/lib/run-in-app";
import { AdsConnectionTest, AutomationForm, RoleForm, RunNow, SettingsForm, TaskToggle, type AutomationValues, type SettingsValues } from "./forms";

export const metadata: Metadata = { title: "Settings" };

export default async function SettingsPage() {
  const { supabase, user, profile } = await requireUser();
  const isAdmin = roleAtLeast(profile?.role, "admin");

  const [{ data: settings }, { data: tasks }, { data: runs }, { data: users }] = await Promise.all([
    supabase.from("seo_settings").select("gsc_site_url, ga4_property_id, target_location, ai_monthly_budget_usd, moz_monthly_row_limit, report_recipients, daily_report_enabled, weekly_report_enabled, automation_mode, automation_daily_pages, automation_score_threshold, automation_opportunities").maybeSingle(),
    supabase.from("scheduled_tasks").select("task_key, description, schedule, enabled, last_run_at, last_status").order("schedule"),
    supabase.from("research_runs").select("mode, status, started_at, summary, errors").not("mode", "is", null)
      .order("started_at", { ascending: false }).limit(100),
    supabase.from("profiles").select("id, email, full_name, role, created_at").order("created_at"),
  ]);
  // newest run per job (a run's mode is its task key), including runs still in progress
  const lastRun = new Map<string, { status: string; started_at: string; summary: string | null; errors: unknown[] }>();
  for (const r of runs ?? []) if (r.mode && !lastRun.has(r.mode)) lastRun.set(r.mode, r);
  const integrations = integrationStatus((tasks ?? []).filter((t) => t.last_status === "succeeded").map((t) => t.task_key));

  return (
    <>
      <PageHeader title="Settings" description="Site configuration, integrations, scheduled jobs, users and roles." />
      <div className="space-y-6">
        <Card>
          <CardHeader title="Site configuration" description="https://www.toptiertechservices.com/ · English and Arabic · Asia/Dubai" />
          <CardBody>
            {settings ? (
              <SettingsForm
                canEdit={isAdmin}
                values={{ ...(settings as SettingsValues), ai_monthly_budget_usd: Number(settings.ai_monthly_budget_usd) }}
              />
            ) : <p className="text-sm text-error">Settings could not be loaded. Have the database migrations been applied?</p>}
          </CardBody>
        </Card>

        {settings && "automation_mode" in settings && (
          <Card id="automation">
            <CardHeader title="Automation" description="Fix pages and add internal links on the website automatically, every night." />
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
                  {i.key === "google_ads" && isAdmin && <AdsConnectionTest />}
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
