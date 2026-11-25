import Link from "next/link";
import { CircleCheck, CircleDashed } from "lucide-react";
import { Badge, Card, CardBody, CardHeader, EmptyState, PageHeader, RunStatus, Stat } from "@/components/ui";
import { requireUser } from "@/lib/auth";
import { integrationStatus } from "@/lib/env";
import { CURRENT_PHASE, MODULES, hrefFor } from "@/lib/modules";
import { formatDubai } from "@/lib/utils";


interface Overview {
  pages: number; pages_en: number; pages_ar: number; keywords: number; tracked_keywords: number;
  competitors: number; tasks_enabled: number; runs_failed_7d: number;
  last_runs: { module: string; status: string; started_at: string; summary: string | null }[];
}

interface Budget { spent_usd: number; budget_usd: number }

export default async function DashboardPage() {
  const { supabase } = await requireUser();
  const [{ data: overview }, { data: budget }, { data: activity }] = await Promise.all([
    supabase.rpc("dashboard_overview").returns<Overview>(),
    supabase.rpc("ai_budget_status").returns<Budget>(),
    supabase.from("activity_logs").select("id, created_at, actor_type, actor_label, module, action")
      .order("created_at", { ascending: false }).limit(8),
  ]);
  const o = overview as Overview | null;
  const b = budget as Budget | null;
  const integrations = integrationStatus();
  const ready = integrations.filter((i) => i.configured).length;

  return (
    <>
      <PageHeader
        title="Executive dashboard"
        description="Search Console, Analytics, rankings and authority figures appear here as each integration is connected (phases 2–3)."
      />

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Stat label="Pages tracked" value={o?.pages ?? 0} hint={`${o?.pages_en ?? 0} English · ${o?.pages_ar ?? 0} Arabic`} />
        <Stat label="Keywords" value={o?.keywords ?? 0} hint={`${o?.tracked_keywords ?? 0} tracked daily`} />
        <Stat label="Competitors" value={o?.competitors ?? 0} />
        <Stat
          label="AI spend this month"
          value={`$${Number(b?.spent_usd ?? 0).toFixed(2)}`}
          hint={`Budget cap $${Number(b?.budget_usd ?? 0).toFixed(0)}`}
        />
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader
            title="Setup checklist"
            description={`${ready} of ${integrations.length} integrations configured`}
            action={<Link href="/settings" className="text-sm font-medium text-red-700 hover:underline">Settings</Link>}
          />
          <CardBody>
            <ul className="divide-y divide-ink-100">
              {integrations.map((i) => (
                <li key={i.key} className="flex items-center gap-3 py-2.5">
                  {i.configured
                    ? <CircleCheck className="size-4 shrink-0 text-success" aria-label="Configured" />
                    : <CircleDashed className="size-4 shrink-0 text-ink-400" aria-label="Not configured" />}
                  <span className="flex-1 text-sm text-ink-800">{i.label}</span>
                  {!i.configured && <Badge tone={i.phase <= CURRENT_PHASE && i.required ? "warning" : "neutral"}>needed in phase {i.phase}</Badge>}
                </li>
              ))}
            </ul>
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="Scheduled jobs" description={`${o?.tasks_enabled ?? 0} enabled · ${o?.runs_failed_7d ?? 0} failed in 7 days`} />
          <CardBody>
            {o?.last_runs?.length ? (
              <ul className="space-y-3">
                {o.last_runs.map((r) => (
                  <li key={r.module} className="flex items-start justify-between gap-3 text-sm">
                    <div>
                      <p className="font-medium text-ink-800">{r.module.replaceAll("_", " ")}</p>
                      <p className="text-xs text-ink-500">{formatDubai(r.started_at)}</p>
                    </div>
                    <RunStatus status={r.status} />
                  </li>
                ))}
              </ul>
            ) : <EmptyState title="No jobs have run yet">Jobs start once their integration is configured.</EmptyState>}
          </CardBody>
        </Card>
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader title="Modules" description="Delivery phase of each part of the dashboard" />
          <CardBody>
            <ul className="grid gap-2 sm:grid-cols-2">
              {MODULES.filter((m) => m.slug !== "").map((m) => (
                <li key={m.slug}>
                  <Link href={hrefFor(m)} className="flex items-center justify-between gap-2 rounded-lg border border-ink-100 px-3 py-2 text-sm hover:border-ink-300">
                    <span className="text-ink-800">{m.label}</span>
                    {m.phase <= CURRENT_PHASE ? <Badge tone="success">live</Badge> : <Badge>phase {m.phase}</Badge>}
                  </Link>
                </li>
              ))}
            </ul>
          </CardBody>
        </Card>

        <Card>
          <CardHeader
            title="Recent activity"
            action={<Link href="/activity" className="text-sm font-medium text-red-700 hover:underline">All</Link>}
          />
          <CardBody>
            {activity?.length ? (
              <ul className="space-y-3">
                {activity.map((a) => (
                  <li key={a.id} className="text-sm">
                    <p className="text-ink-800">{a.action}</p>
                    <p className="text-xs text-ink-500">{a.actor_label ?? a.actor_type} · {formatDubai(a.created_at)}</p>
                  </li>
                ))}
              </ul>
            ) : <EmptyState title="Nothing yet" />}
          </CardBody>
        </Card>
      </div>
    </>
  );
}
