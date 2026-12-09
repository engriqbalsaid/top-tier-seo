import type { Metadata } from "next";
import Link from "next/link";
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
interface EventSum { event_name: string; kind: string; is_key_event: boolean; events: number; prev_events: number; not_set_landing: number }
interface Counts { whatsapp: number; calls: number; quotes: number; emails: number; total: number; prev_total: number }
interface LandingConv extends Counts { path: string; page_id: string | null; locale: string | null; from_event_page: number; sessions: number }
interface ServiceConv extends Counts { group_key: string; service_page_id: string | null; path: string | null; title: string | null; pages: number }
interface NotSet { sessions: number; not_set_sessions: number; diagnosed: boolean; events: { event_name: string; events: number; sessions: number }[] }

const KINDS = [
  { kind: "whatsapp", label: "WhatsApp clicks", events: "whatsapp_click" },
  { kind: "call", label: "Phone clicks", events: "phone_click" },
  { kind: "quote", label: "Quote requests", events: "form_submit (quote form), webmcp_quote_request" },
  { kind: "email", label: "Email clicks", events: "email_click" },
] as const;
const GROUP_LABEL: Record<string, string> = { home: "Home page", area: "Area pages (no single service)", blog: "Blog", other: "Other pages" };
const n = (v: unknown) => Math.round(Number(v) || 0);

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
  const [{ data: s }, { data: series }, { data: channels }, { data: landing }, conv] = await Promise.all([
    supabase.rpc("ga4_summary", { p_from: from, p_to: to, p_channel: channel }),
    supabase.rpc("ga4_timeseries", { p_from: from, p_to: to, p_channel: channel }),
    supabase.rpc("ga4_channels", { p_from: from, p_to: to }),
    supabase.rpc("ga4_top_landing", { p_from: from, p_to: to, p_channel: channel, p_limit: 50 }),
    loadConversions(supabase, from, to),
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

      <Conversions data={conv} />
    </>
  );
}

type Db = Awaited<ReturnType<typeof requireUser>>["supabase"];

async function loadConversions(supabase: Db, from: string, to: string) {
  const [{ data: range }, { data: summary }, { data: landing }, { data: services }, { data: notSet }] = await Promise.all([
    supabase.rpc("ga4_events_range"),
    supabase.rpc("ga4_key_events_summary", { p_from: from, p_to: to }),
    supabase.rpc("ga4_key_events_by_landing", { p_from: from, p_to: to, p_limit: 50 }),
    supabase.rpc("ga4_key_events_by_service", { p_from: from, p_to: to }),
    supabase.rpc("ga4_notset_overview", { p_from: from, p_to: to }),
  ]);
  return {
    first: (range as { first: string | null } | null)?.first ?? null,
    summary: (summary ?? []) as EventSum[], landing: (landing ?? []) as LandingConv[],
    services: (services ?? []) as ServiceConv[], notSet: notSet as NotSet | null,
  };
}

function Conversions({ data }: { data: Awaited<ReturnType<typeof loadConversions>> }) {
  const title = (
    <div className="mb-3 mt-10">
      <h2 id="conversions" className="text-lg font-semibold text-ink-900">Conversions</h2>
      <p className="text-sm text-ink-500">
        Actual GA4 event counts for WhatsApp, phone, quote-form and email clicks, all channels. The channel filter above does not apply here.
      </p>
    </div>
  );
  if (!data.first) {
    return (
      <>
        {title}
        <Card><CardBody className="py-8 text-center text-sm text-ink-500">
          No conversion events imported yet. They are imported by the next <code className="text-xs">ga4_sync</code> run (recent days first, then up to 16 months of history).
        </CardBody></Card>
      </>
    );
  }
  const byKind = (kind: string, prev = false) => data.summary.filter((e) => e.kind === kind).reduce((t, e) => t + Number(prev ? e.prev_events : e.events), 0);
  const notKey = data.summary.filter((e) => e.kind !== "other" && !e.is_key_event && Number(e.events) > 0).map((e) => e.event_name);
  const ns = data.notSet;
  const nsShare = ns && Number(ns.sessions) ? Number(ns.not_set_sessions) / Number(ns.sessions) : null;
  const nsEvents = data.summary.reduce((t, e) => t + (e.kind === "other" ? 0 : Number(e.not_set_landing)), 0);
  const countCells = (r: Counts) => [fmtInt(n(r.whatsapp)), fmtInt(n(r.calls)), fmtInt(n(r.quotes)), fmtInt(n(r.emails)),
    <span key="t" className="inline-flex flex-col items-end">
      <span className="font-semibold text-ink-900">{fmtInt(n(r.total))}</span>
      {n(r.total) !== n(r.prev_total) && <span className="text-[11px] text-ink-500">{n(r.total) > n(r.prev_total) ? "+" : "−"}{fmtInt(Math.abs(n(r.total) - n(r.prev_total)))}</span>}
    </span>];

  return (
    <>
      {title}
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        {KINDS.map((k) => (
          <Stat key={k.kind} label={k.label} value={fmtInt(n(byKind(k.kind)))}
            hint={<span className="flex flex-col gap-0.5"><Delta value={change(byKind(k.kind), byKind(k.kind, true))} /><span className="text-[11px] text-ink-500">{k.events}</span></span>} />
        ))}
      </div>
      {notKey.length > 0 && (
        <p className="mt-2 text-xs text-ink-500">
          Not marked as key events in GA4: <span className="font-medium text-ink-700">{notKey.join(", ")}</span>. They are counted here, but GA4&apos;s own key-event totals above leave them out. Mark them in GA4 under Admin → Events.
        </p>
      )}

      <div className="mt-6 space-y-6">
        <Card>
          <CardHeader title="Conversions per service" description="By the page the click happened on. Area and Arabic pages count for their service. Small numbers under the total: change vs the previous period." />
          <CardBody className="overflow-x-auto p-0">
            <ReportTable
              empty="No conversions in this period."
              head={["Service", "WhatsApp", "Calls", "Quotes", "Email", "Total"]}
              rows={data.services.map((r) => ({
                key: r.service_page_id ?? r.group_key,
                first: r.service_page_id ? (
                  <span className="block max-w-md">
                    <Link href={`/content/${r.service_page_id}`} className="block truncate font-medium text-ink-900 hover:text-red-700" dir="auto" title={r.title ?? ""}>{r.title}</Link>
                    <span className="block truncate text-xs text-ink-500" dir="auto">{r.path}{n(r.pages) > 1 && ` · ${n(r.pages)} pages`}</span>
                  </span>
                ) : <span className="text-ink-700">{GROUP_LABEL[r.group_key] ?? r.group_key}</span>,
                cells: countCells(r),
              }))}
            />
          </CardBody>
        </Card>
        <Card>
          <CardHeader title="Conversions per landing page" description="The page the visit started on. Rate = conversions per session that started there (all channels)." />
          <CardBody className="overflow-x-auto p-0">
            <ReportTable
              empty="No conversions in this period."
              head={["Landing page", "WhatsApp", "Calls", "Quotes", "Email", "Total", "Rate"]}
              rows={data.landing.map((r) => ({
                key: r.path,
                first: (
                  <span className="block max-w-md">
                    {r.page_id
                      ? <Link href={`/content/${r.page_id}`} className="block truncate text-ink-900 hover:text-red-700" dir="auto" title={r.path}>{r.locale && <Badge className="me-1.5">{r.locale.toUpperCase()}</Badge>}{r.path}</Link>
                      : <span className="block truncate text-ink-900" dir="auto" title={r.path}>{r.path}</span>}
                    {n(r.from_event_page) > 0 && <span className="block text-[11px] text-ink-500">{fmtInt(n(r.from_event_page))} from visits with no landing page (credited to this page, where the click happened)</span>}
                  </span>
                ),
                cells: [...countCells(r), Number(r.sessions) > 0 ? fmtPct(Number(r.total) / Number(r.sessions), 1) : "—"],
              }))}
            />
          </CardBody>
        </Card>
      </div>

      {ns && (
        <Card className="mt-6">
          <CardHeader title="Landing page “(not set)”" description="Sessions GA4 could not give a landing page" />
          <CardBody className="grid gap-6 lg:grid-cols-2">
            <div className="min-w-0 space-y-3 text-sm text-ink-700">
              <p>
                <span className="text-2xl font-semibold tabular-nums text-ink-900">{fmtPct(nsShare, 1)}</span>{" "}
                of sessions ({fmtInt(n(ns.not_set_sessions))} of {fmtInt(n(ns.sessions))}) have landing page “(not set)”.
                {nsEvents > 0 && <> {fmtInt(n(nsEvents))} conversions came from those sessions; the tables above credit them to the page where the click happened.</>}
              </p>
              <p>
                GA4 names a session&apos;s landing page after its first <code className="text-xs">page_view</code>. A session with no page view gets “(not set)”.
                This usually happens when a visitor leaves a tab open for 30+ minutes and then taps WhatsApp or Call (GA4 starts a new session with that click),
                when a visitor leaves before Tag Manager has loaded, or when the GA4 tag does not fire on every page.
              </p>
              <div>
                <p className="font-medium text-ink-900">To reduce it (in Google Tag Manager and GA4, not on this portal)</p>
                <ul className="mt-1 list-disc space-y-1 ps-5">
                  <li>The Google tag (GA4) must fire on <em>Initialization – All Pages</em>, so <code className="text-xs">page_view</code> is the first hit of every visit.</li>
                  <li>In GA4 → Admin → Data streams → Enhanced measurement, keep “Page changes based on browser history events” on: the website changes pages without a full reload.</li>
                  <li>If the table on the right is mostly <code className="text-xs">user_engagement</code> or click events, the cause is idle tabs (normal for some visits) or the delayed Tag Manager load on the website.</li>
                </ul>
              </div>
            </div>
            <div className="min-w-0 overflow-x-auto">
              <p className="mb-2 text-xs font-medium uppercase tracking-wide text-ink-500">Events in “(not set)” sessions</p>
              {ns.diagnosed ? (
                <ReportTable
                  empty="No events."
                  head={["Event", "Sessions", "Events"]}
                  rows={ns.events.slice(0, 12).map((e) => ({ key: e.event_name, first: <code className="text-xs text-ink-800">{e.event_name}</code>, cells: [fmtInt(n(e.sessions)), fmtInt(n(e.events))] }))}
                />
              ) : <p className="text-sm text-ink-500">Imported by the next <code className="text-xs">ga4_sync</code> run.</p>}
            </div>
          </CardBody>
        </Card>
      )}
    </>
  );
}
