import type { Metadata } from "next";
import Link from "next/link";
import { CircleAlert, CircleCheck, ListChecks } from "lucide-react";
import { Badge, Card, CardBody, CardHeader, EmptyState, PageHeader, Stat } from "@/components/ui";
import { requireUser } from "@/lib/auth";
import { change, ctr, fmtInt, fmtPct, fmtPos } from "@/lib/format";
import { cn, formatDubai } from "@/lib/utils";

export const metadata: Metadata = { title: "Reports" };

interface Summary { headline?: string; highlights?: string[]; concerns?: string[]; actions?: string[] }
type Totals = { clicks?: number; impressions?: number; position?: number | null; prev?: { clicks?: number | null; impressions?: number | null } };
type Ga = { sessions?: number; key_events?: number; prev?: { sessions?: number | null; key_events?: number | null } };

const pct = (v: number | null) => (v == null ? "" : ` (${v >= 0 ? "+" : ""}${(v * 100).toFixed(1)}%)`);

export default async function ReportsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { supabase } = await requireUser();
  const sp = await searchParams;
  const { data: list } = await supabase.from("seo_reports").select("id, period_type, period_start, period_end, summary, delivered_at, created_at")
    .order("period_start", { ascending: false }).order("period_type").limit(60);
  const selectedId = typeof sp.r === "string" ? sp.r : list?.[0]?.id;
  const { data: report } = selectedId
    ? await supabase.from("seo_reports").select("*").eq("id", selectedId).maybeSingle()
    : { data: null };

  const header = <PageHeader title="Reports" description="A daily and a weekly SEO report, written by Claude from your dashboard figures, emailed to the recipients in Settings and kept here." />;
  if (!list?.length) {
    return (
      <>{header}
        <Card><CardBody className="py-10 text-center">
          <p className="text-sm font-medium text-ink-800">No reports yet</p>
          <p className="mx-auto mt-1 max-w-lg text-sm text-ink-500">Reports are written by the <code className="text-xs">report_daily</code> (21:00 Dubai) and <code className="text-xs">report_weekly</code> (Monday 08:00) jobs. Run one now from <Link href="/settings" className="font-medium text-red-700 hover:underline">Settings</Link>.</p>
        </CardBody></Card>
      </>
    );
  }

  const s = (report?.summary ?? {}) as Summary;
  const data = (report?.data ?? {}) as { search_console?: { totals?: Totals } | string; organic_analytics?: { totals?: Ga } | string };
  const sc = typeof data.search_console === "object" ? data.search_console.totals : null;
  const ga = typeof data.organic_analytics === "object" ? data.organic_analytics.totals : null;
  const delivery = (report?.delivery ?? {}) as { emailed?: boolean; to?: string[]; reason?: string; error?: string };

  return (
    <>
      {header}
      <div className="grid gap-6 xl:grid-cols-[18rem_1fr]">
        <nav aria-label="Reports" className="space-y-1">
          {list.map((r) => (
            <Link key={r.id} href={`/reports?r=${r.id}`}
              className={cn("block rounded-lg px-3 py-2", r.id === report?.id ? "bg-ink-200" : "hover:bg-ink-100")}>
              <p className="flex items-center gap-2 text-sm font-medium text-ink-900">
                <Badge tone={r.period_type === "weekly" ? "brand" : "neutral"}>{r.period_type}</Badge>
                {r.period_start}{r.period_start !== r.period_end ? ` – ${r.period_end.slice(5)}` : ""}
              </p>
              <p className="mt-0.5 line-clamp-2 text-xs text-ink-600">{(r.summary as Summary)?.headline}</p>
            </Link>
          ))}
        </nav>

        {report && (
          <div className="space-y-6">
            <Card>
              <CardBody>
                <p className="text-xs text-ink-500">
                  {report.period_type === "daily" ? "Daily" : "Weekly"} report · {report.period_start}{report.period_start !== report.period_end ? ` – ${report.period_end}` : ""} · written {formatDubai(report.created_at)}
                  {report.model ? ` · ${report.model}` : ""}
                </p>
                <h2 className="mt-2 text-xl font-semibold text-ink-950">{s.headline}</h2>
                <p className="mt-2 text-xs text-ink-500">
                  {delivery.emailed ? `Emailed to ${delivery.to?.join(", ")}` : `Not emailed: ${delivery.error ?? delivery.reason ?? "pending"}`}
                </p>
              </CardBody>
            </Card>

            <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
              <Stat label="Search clicks" value={sc ? fmtInt(sc.clicks) : "–"} hint={sc ? `vs ${fmtInt(sc.prev?.clicks)}${pct(change(sc.clicks, sc.prev?.clicks))}` : "not connected"} />
              <Stat label="Impressions · CTR" value={sc ? `${fmtInt(sc.impressions)} · ${fmtPct(ctr(Number(sc.clicks ?? 0), Number(sc.impressions ?? 0)))}` : "–"}
                hint={sc ? `avg position ${fmtPos(sc.position)}` : undefined} />
              <Stat label="Organic sessions" value={ga ? fmtInt(ga.sessions) : "–"} hint={ga ? `vs ${fmtInt(ga.prev?.sessions)}${pct(change(ga.sessions, ga.prev?.sessions))}` : "not connected"} />
              <Stat label="Key events (leads)" value={ga ? fmtInt(Math.round(Number(ga.key_events ?? 0))) : "–"} hint={ga ? `vs ${fmtInt(Math.round(Number(ga.prev?.key_events ?? 0)))}` : undefined} />
            </div>

            <div className="grid gap-6 lg:grid-cols-3">
              {([["Highlights", s.highlights, CircleCheck, "text-success"], ["Concerns", s.concerns, CircleAlert, "text-error"], ["Next actions", s.actions, ListChecks, "text-ink-900"]] as const)
                .map(([title, items, Icon, color]) => (
                  <Card key={title}>
                    <CardHeader title={<span className={cn("inline-flex items-center gap-1.5", color)}><Icon className="size-4" aria-hidden />{title}</span>} />
                    <CardBody>
                      {!items?.length ? <EmptyState title="Nothing to report" /> : (
                        <ul className="list-disc space-y-2 ps-5 text-sm text-ink-800">{items.map((i, n) => <li key={n}>{i}</li>)}</ul>
                      )}
                    </CardBody>
                  </Card>
                ))}
            </div>
            <details className="text-xs text-ink-500">
              <summary className="cursor-pointer">Figures the report was written from</summary>
              <pre className="mt-2 max-h-96 overflow-auto rounded-lg bg-white p-3 text-[11px] text-ink-700">{JSON.stringify(report.data, null, 2)}</pre>
            </details>
          </div>
        )}
      </div>
    </>
  );
}
