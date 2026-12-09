import Link from "next/link";
import { CircleCheck, CircleDashed } from "lucide-react";
import { LineChart } from "@/components/charts/line-chart";
import { Delta } from "@/components/delta";
import { Badge, Card, CardBody, CardHeader, EmptyState, PageHeader, RunStatus, Stat } from "@/components/ui";
import { requireUser } from "@/lib/auth";
import { integrationStatus } from "@/lib/env";
import { change, ctr, fmtInt, fmtLongDate, preliminaryNote, fmtPct, fmtPos } from "@/lib/format";
import { periodRange } from "@/lib/periods";
import { formatDubai } from "@/lib/utils";

interface Overview {
  pages: number; pages_en: number; pages_ar: number; keywords: number; tracked_keywords: number;
  competitors: number; tasks_enabled: number; runs_failed_7d: number;
  last_runs: { module: string; status: string; started_at: string; summary: string | null }[];
}
interface Range { gsc_last: string | null; gsc_incomplete_from?: string | null; ga4_last: string | null }
interface Gsc { clicks: number; impressions: number; position: number | null; prev: { clicks: number | null; impressions: number | null; position: number | null } }
interface Ga4 { sessions: number; key_events: number; prev: { sessions: number | null; key_events: number | null } }
interface Indexing { in_sitemap: number; inspected: number; indexed: number; not_indexed: number; missing_pair: number }

export default async function DashboardPage() {
  const { supabase } = await requireUser();
  const [{ data: overview }, { data: budget }, { data: activity }, { data: range }, { data: idx }, { data: tasks }, { data: openCrs }] = await Promise.all([
    supabase.rpc("dashboard_overview"),
    supabase.rpc("ai_budget_status"),
    supabase.from("activity_logs").select("id, created_at, actor_type, actor_label, module, action").order("created_at", { ascending: false }).limit(6),
    supabase.rpc("google_data_range"),
    supabase.rpc("indexing_overview"),
    supabase.from("scheduled_tasks").select("task_key, last_status"),
    supabase.from("change_requests").select("id, title, status, updated_at")
      .in("status", ["pending_approval", "approved", "pr_opened", "merged", "failed"]).order("updated_at", { ascending: false }).limit(20),
  ]);
  const pending = (openCrs ?? []).filter((c) => c.status === "pending_approval");
  const o = overview as Overview | null;
  const b = budget as { spent_usd: number; budget_usd: number } | null;
  const r = (range ?? {}) as Range;
  const ix = idx as Indexing | null;

  const gscRange = r.gsc_last ? periodRange("28d", r.gsc_last) : null;
  const ga4Range = r.ga4_last ? periodRange("28d", r.ga4_last) : null;
  const gscPrelim = gscRange ? preliminaryNote(r.gsc_incomplete_from, gscRange.to) : null;
  const [gsc, gscSeries, ga4] = await Promise.all([
    gscRange ? supabase.rpc("gsc_summary", { p_from: gscRange.from, p_to: gscRange.to, p_locale: null }).then((x) => x.data as Gsc) : null,
    gscRange ? supabase.rpc("gsc_timeseries", { p_from: gscRange.from, p_to: gscRange.to, p_locale: null }).then((x) => (x.data ?? []) as { date: string; clicks: number }[]) : [],
    ga4Range ? supabase.rpc("ga4_summary", { p_from: ga4Range.from, p_to: ga4Range.to, p_channel: "Organic Search" }).then((x) => x.data as Ga4) : null,
  ]);

  const integrations = integrationStatus((tasks ?? []).filter((t) => t.last_status === "succeeded").map((t) => t.task_key));
  const ready = integrations.filter((i) => i.configured).length;
  const curCtr = gsc ? ctr(gsc.clicks, gsc.impressions) : null;
  const prevCtr = gsc?.prev.impressions ? ctr(gsc.prev.clicks ?? 0, gsc.prev.impressions) : null;

  return (
    <>
      <PageHeader
        title="Executive dashboard"
        description={gscRange ? `Last 28 days of Google data (${fmtLongDate(gscRange.from)} – ${fmtLongDate(gscRange.to)}), compared with the 28 days before${gscPrelim ? `; Search Console ${gscPrelim}` : ""}.` : "Search and analytics figures appear here after the first Google import."}
      />

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Stat label="Search clicks" value={gsc ? fmtInt(gsc.clicks) : "–"} hint={gsc ? <Delta value={change(gsc.clicks, gsc.prev.clicks)} /> : "Search Console not imported yet"} />
        <Stat label="Impressions" value={gsc ? fmtInt(gsc.impressions) : "–"} hint={gsc ? <Delta value={change(gsc.impressions, gsc.prev.impressions)} /> : undefined} />
        <Stat label="CTR · avg position" value={gsc ? `${fmtPct(curCtr)} · ${fmtPos(gsc.position)}` : "–"}
          hint={gsc ? <Delta value={curCtr != null && prevCtr != null ? (curCtr - prevCtr) * 100 : null} absolute suffix="CTR pts vs previous" /> : undefined} />
        <Stat label="Organic sessions · key events" value={ga4 ? `${fmtInt(ga4.sessions)} · ${fmtInt(Math.round(Number(ga4.key_events)))}` : "–"}
          hint={ga4 ? <Delta value={change(ga4.sessions, ga4.prev.sessions)} suffix="sessions vs previous" /> : "GA4 not imported yet"} />
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader title="Search clicks per day" action={<Link href="/search-console" className="text-sm font-medium text-red-700 hover:underline">Search Console</Link>} />
          <CardBody>
            {gscSeries.length ? <LineChart label="Clicks" data={gscSeries.map((d) => ({ date: d.date, value: Number(d.clicks) }))} />
              : <EmptyState title="No Search Console data yet">Enable the gsc_sync job once Google access is set up (docs/GOOGLE.md).</EmptyState>}
          </CardBody>
        </Card>
        <Card>
          <CardHeader title="Indexing" action={<Link href="/indexing" className="text-sm font-medium text-red-700 hover:underline">Details</Link>} />
          <CardBody>
            {ix?.in_sitemap ? (
              <dl className="space-y-3 text-sm">
                {[
                  ["Pages in sitemap", fmtInt(ix.in_sitemap)],
                  ["Indexed", `${fmtInt(ix.indexed)} of ${fmtInt(ix.inspected)} inspected`],
                  ["Not indexed", fmtInt(ix.not_indexed)],
                  ["Missing EN/AR pair", fmtInt(ix.missing_pair)],
                ].map(([k, v]) => (
                  <div key={k} className="flex justify-between gap-3"><dt className="text-ink-600">{k}</dt><dd className="font-medium tabular-nums text-ink-900">{v}</dd></div>
                ))}
              </dl>
            ) : <EmptyState title="Sitemap not imported yet" />}
          </CardBody>
        </Card>
      </div>

      {(openCrs ?? []).length > 0 && (
        <Card className="mt-6">
          <CardHeader title={pending.length ? `${pending.length} change(s) waiting for approval` : "Website changes in progress"}
            action={<Link href="/approvals" className="text-sm font-medium text-red-700 hover:underline">Approval center</Link>} />
          <CardBody>
            <ul className="divide-y divide-ink-100 text-sm">
              {(openCrs ?? []).slice(0, 5).map((c) => (
                <li key={c.id} className="flex items-center justify-between gap-3 py-2">
                  <Link href={`/approvals?cr=${c.id}`} className="min-w-0 truncate text-ink-900 hover:text-red-700" dir="auto">{c.title}</Link>
                  <Badge tone={c.status === "pending_approval" ? "warning" : c.status === "failed" ? "error" : "brand"}>{c.status.replace("_", " ")}</Badge>
                </li>
              ))}
            </ul>
          </CardBody>
        </Card>
      )}

      <div className="mt-6 grid gap-6 lg:grid-cols-3">
        <Card>
          <CardHeader title="Scheduled jobs" description={`${o?.tasks_enabled ?? 0} enabled · ${o?.runs_failed_7d ?? 0} failed in 7 days`}
            action={o?.runs_failed_7d ? <Link href="/settings#failures" className="text-sm font-medium text-red-700 hover:underline">Why?</Link> : undefined} />
          <CardBody>
            {o?.last_runs?.length ? (
              <ul className="space-y-3">
                {o.last_runs.map((run) => (
                  <li key={run.module} className="text-sm">
                    <div className="flex items-start justify-between gap-3">
                      <p className="font-medium text-ink-800">{run.module.replaceAll("_", " ")}</p>
                      <RunStatus status={run.status} />
                    </div>
                    <p className="text-xs text-ink-500">{formatDubai(run.started_at)}{run.summary ? ` · ${run.summary}` : ""}</p>
                  </li>
                ))}
              </ul>
            ) : <EmptyState title="No jobs have run yet">Jobs start once their integration is configured.</EmptyState>}
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="Setup" description={`${ready} of ${integrations.length} integrations connected`}
            action={<Link href="/settings" className="text-sm font-medium text-red-700 hover:underline">Settings</Link>} />
          <CardBody>
            <ul className="space-y-2">
              {integrations.map((i) => (
                <li key={i.key} className="flex items-center gap-2 text-sm">
                  {i.configured ? <CircleCheck className="size-4 shrink-0 text-success" aria-label="Connected" /> : <CircleDashed className="size-4 shrink-0 text-ink-400" aria-label="Not connected" />}
                  <span className="flex-1 text-ink-800">{i.label}</span>
                  {!i.configured && <Badge>phase {i.phase}</Badge>}
                </li>
              ))}
            </ul>
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="Recent activity" action={<Link href="/activity" className="text-sm font-medium text-red-700 hover:underline">All</Link>} />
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
            <p className="mt-4 border-t border-ink-100 pt-3 text-xs text-ink-500">
              AI spend this month ${Number(b?.spent_usd ?? 0).toFixed(2)} of ${Number(b?.budget_usd ?? 0).toFixed(0)} · {o?.tracked_keywords ?? 0} tracked keywords · {o?.competitors ?? 0} competitors
            </p>
          </CardBody>
        </Card>
      </div>
    </>
  );
}
