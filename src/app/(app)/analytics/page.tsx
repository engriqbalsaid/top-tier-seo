import type { Metadata } from "next";
import { LineChart } from "@/components/charts/line-chart";
import { Delta } from "@/components/delta";
import { FilterGroup, FilterRow } from "@/components/filters";
import { NoDataYet } from "@/components/no-data";
import { ReportTable } from "@/components/report-table";
import { Badge, Card, CardBody, CardHeader, PageHeader, Stat } from "@/components/ui";
import { requireUser } from "@/lib/auth";
import { change, fmtInt, fmtLongDate, fmtPct } from "@/lib/format";
import { CHANNELS, PERIODS, channelValue, parseFilters, periodRange } from "@/lib/periods";

export const metadata: Metadata = { title: "Analytics" };

interface Summary { sessions: number; engaged_sessions: number; users: number; key_events: number; prev: Record<string, number | null> }
interface Day { date: string; sessions: number; key_events: number }
interface Channel { channel_group: string; sessions: number; engaged_sessions: number; key_events: number }
interface Landing { landing_path: string; page_id: string | null; locale: string | null; sessions: number; engaged_sessions: number; key_events: number; prev_sessions: number }

export default async function AnalyticsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { supabase } = await requireUser();
  const f = parseFilters(await searchParams);
  const { data: range } = await supabase.rpc("google_data_range");
  const last = (range as { ga4_last: string | null } | null)?.ga4_last;

  const header = <PageHeader title="Analytics" description="Sessions, engagement and key events (quote requests, WhatsApp and phone clicks) from Google Analytics 4." />;
  if (!last) return <>{header}<NoDataYet source="Google Analytics" task="ga4_sync" /></>;

  const { from, to } = periodRange(f.period, last);
  const channel = channelValue(f.channel);
  const [{ data: s }, { data: series }, { data: channels }, { data: landing }] = await Promise.all([
    supabase.rpc("ga4_summary", { p_from: from, p_to: to, p_channel: channel }),
    supabase.rpc("ga4_timeseries", { p_from: from, p_to: to, p_channel: channel }),
    supabase.rpc("ga4_channels", { p_from: from, p_to: to }),
    supabase.rpc("ga4_top_landing", { p_from: from, p_to: to, p_channel: channel, p_limit: 50 }),
  ]);
  const sum = s as Summary;
  const days = (series ?? []) as Day[];
  const chans = (channels ?? []) as Channel[];
  const totalSessions = chans.reduce((t, c) => t + Number(c.sessions), 0);
  const engagement = sum.sessions ? sum.engaged_sessions / sum.sessions : null;
  const prevEngagement = sum.prev.sessions ? Number(sum.prev.engaged_sessions) / Number(sum.prev.sessions) : null;
  const params = { period: f.period, channel: f.channel };

  return (
    <>
      {header}
      <FilterRow note={`${fmtLongDate(from)} – ${fmtLongDate(to)}`}>
        <FilterGroup basePath="/analytics" param="period" options={PERIODS} current={f.period} params={params} label="Period" />
        <FilterGroup basePath="/analytics" param="channel" options={CHANNELS} current={f.channel} params={params} label="Channel" />
      </FilterRow>

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Stat label="Sessions" value={fmtInt(sum.sessions)} hint={<Delta value={change(sum.sessions, sum.prev.sessions)} />} />
        <Stat label="Users" value={fmtInt(sum.users)} hint={<Delta value={change(sum.users, sum.prev.users)} />} />
        <Stat label="Engagement rate" value={fmtPct(engagement)}
          hint={<Delta value={engagement != null && prevEngagement != null ? (engagement - prevEngagement) * 100 : null} absolute suffix="pts vs previous" />} />
        <Stat label="Key events" value={fmtInt(Math.round(Number(sum.key_events)))} hint={<Delta value={change(Number(sum.key_events), sum.prev.key_events)} />} />
      </div>

      <div className="mt-6 grid gap-6 xl:grid-cols-2">
        <Card><CardHeader title="Sessions per day" /><CardBody><LineChart label="Sessions" data={days.map((d) => ({ date: d.date, value: Number(d.sessions) }))} /></CardBody></Card>
        <Card><CardHeader title="Key events per day" /><CardBody><LineChart label="Key events" data={days.map((d) => ({ date: d.date, value: Number(d.key_events) }))} /></CardBody></Card>
      </div>

      <div className="mt-6 grid gap-6 xl:grid-cols-5">
        <Card className="xl:col-span-2">
          <CardHeader title="Channels" description="All traffic in the period" />
          <CardBody className="space-y-3">
            {chans.map((c) => {
              const share = totalSessions ? Number(c.sessions) / totalSessions : 0;
              return (
                <div key={c.channel_group}>
                  <div className="flex items-baseline justify-between gap-2 text-sm">
                    <span className="text-ink-800">{c.channel_group}</span>
                    <span className="tabular-nums text-ink-700">{fmtInt(c.sessions)} <span className="text-xs text-ink-500">({fmtPct(share, 0)})</span></span>
                  </div>
                  <div className="mt-1 h-2 rounded-full bg-ink-100" aria-hidden>
                    <div className="h-2 rounded-full bg-primary" style={{ width: `${Math.max(share * 100, 1)}%` }} />
                  </div>
                </div>
              );
            })}
          </CardBody>
        </Card>
        <Card className="xl:col-span-3">
          <CardHeader title="Top landing pages" description={channel ? `${channel} sessions` : "All channels"} />
          <CardBody className="overflow-x-auto p-0">
            <ReportTable
              empty="No landing page data for this period."
              head={["Landing page", "Sessions", "Engaged", "Key events"]}
              rows={((landing ?? []) as Landing[]).map((l) => ({
                key: l.landing_path,
                first: (
                  <span className="block max-w-sm truncate text-ink-900" dir="auto" title={l.landing_path}>
                    {l.locale && <Badge className="me-1.5">{l.locale.toUpperCase()}</Badge>}{l.landing_path}
                  </span>
                ),
                cells: [
                  <span key="s" className="inline-flex flex-col items-end">
                    <span>{fmtInt(l.sessions)}</span>
                    {Number(l.sessions) !== Number(l.prev_sessions) && (
                      <span className="text-[11px] text-ink-500">{Number(l.sessions) > Number(l.prev_sessions) ? "+" : "−"}{fmtInt(Math.abs(Number(l.sessions) - Number(l.prev_sessions)))}</span>
                    )}
                  </span>,
                  fmtInt(l.engaged_sessions), fmtInt(Math.round(Number(l.key_events))),
                ],
              }))}
            />
          </CardBody>
        </Card>
      </div>
    </>
  );
}
