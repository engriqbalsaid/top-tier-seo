import type { Metadata } from "next";
import { LineChart } from "@/components/charts/line-chart";
import { Delta } from "@/components/delta";
import { FilterGroup, FilterRow } from "@/components/filters";
import { NoDataYet } from "@/components/no-data";
import { ReportTable } from "@/components/report-table";
import { Badge, Card, CardBody, CardHeader, PageHeader, Stat } from "@/components/ui";
import { requireUser } from "@/lib/auth";
import { change, ctr, fmtInt, fmtLongDate, preliminaryNote, fmtPct, fmtPos } from "@/lib/format";
import { LOCALES, PERIODS, localeParam, parseFilters, periodRange } from "@/lib/periods";

export const metadata: Metadata = { title: "Search Console" };

interface Summary { clicks: number; impressions: number; position: number | null; prev: { clicks: number | null; impressions: number | null; position: number | null } }
interface Day { date: string; clicks: number; impressions: number }
interface PageRow { page_id: string; url: string; path: string; locale: string; page_type: string; clicks: number; impressions: number; avg_position: number; prev_clicks: number }
interface QueryRow { query_id: string; query: string; locale: string; clicks: number; impressions: number; avg_position: number; prev_clicks: number }
interface Device { device: string; clicks: number; impressions: number; avg_position: number }

export default async function SearchConsolePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { supabase } = await requireUser();
  const f = parseFilters(await searchParams);
  const { data: range } = await supabase.rpc("google_data_range");
  const { gsc_last: last, gsc_incomplete_from: incompleteFrom } = (range ?? {}) as { gsc_last?: string | null; gsc_incomplete_from?: string | null };

  const header = <PageHeader title="Search Console" description="Clicks, impressions, CTR and average position from Google Search Console, for English and Arabic pages." />;
  if (!last) return <>{header}<NoDataYet source="Search Console" task="gsc_sync" /></>;

  const { from, to } = periodRange(f.period, last);
  const locale = localeParam(f.locale);
  const args = { p_from: from, p_to: to, p_locale: locale };
  const [{ data: s }, { data: series }, { data: pages }, { data: queries }, { data: devices }] = await Promise.all([
    supabase.rpc("gsc_summary", args),
    supabase.rpc("gsc_timeseries", args),
    supabase.rpc("gsc_top_pages", { ...args, p_limit: 50 }),
    supabase.rpc("gsc_top_queries", { ...args, p_limit: 50 }),
    supabase.rpc("gsc_devices", { p_from: from, p_to: to }),
  ]);
  const sum = s as Summary;
  const days = (series ?? []) as Day[];
  const curCtr = ctr(sum.clicks, sum.impressions);
  const prevCtr = sum.prev.impressions ? ctr(sum.prev.clicks ?? 0, sum.prev.impressions) : null;
  const params = { period: f.period, lang: f.locale };

  return (
    <>
      {header}
      <FilterRow note={`${fmtLongDate(from)} – ${fmtLongDate(to)} · ${preliminaryNote(incompleteFrom, to) ?? "final figures"}`}>
        <FilterGroup basePath="/search-console" param="period" options={PERIODS} current={f.period} params={params} label="Period" />
        <FilterGroup basePath="/search-console" param="lang" options={LOCALES} current={f.locale} params={params} label="Language" />
      </FilterRow>

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Stat label="Clicks" value={fmtInt(sum.clicks)} hint={<Delta value={change(sum.clicks, sum.prev.clicks)} />} />
        <Stat label="Impressions" value={fmtInt(sum.impressions)} hint={<Delta value={change(sum.impressions, sum.prev.impressions)} />} />
        <Stat label="CTR" value={fmtPct(curCtr)} hint={<Delta value={curCtr != null && prevCtr != null ? (curCtr - prevCtr) * 100 : null} absolute suffix="pts vs previous" />} />
        <Stat label="Average position" value={fmtPos(sum.position)}
          hint={<Delta value={sum.position != null && sum.prev.position != null ? Number(sum.position) - Number(sum.prev.position) : null} absolute lowerIsBetter />} />
      </div>
      {locale && <p className="mt-2 text-xs text-ink-500">Language totals add up page-level rows, so they can differ slightly from the whole-site totals.</p>}

      <div className="mt-6 grid gap-6 xl:grid-cols-2">
        <Card><CardHeader title="Clicks per day" /><CardBody><LineChart label="Clicks" data={days.map((d) => ({ date: d.date, value: Number(d.clicks) }))} /></CardBody></Card>
        <Card><CardHeader title="Impressions per day" /><CardBody><LineChart label="Impressions" data={days.map((d) => ({ date: d.date, value: Number(d.impressions) }))} /></CardBody></Card>
      </div>

      <div className="mt-6 grid gap-6 xl:grid-cols-2">
        <Card>
          <CardHeader title="Top pages" description="By clicks, with change against the previous period" />
          <CardBody className="overflow-x-auto p-0">
            <ReportTable
              empty="No page data for this period."
              head={["Page", "Clicks", "Impr.", "CTR", "Pos."]}
              rows={((pages ?? []) as PageRow[]).map((p) => ({
                key: p.page_id,
                first: (
                  <a href={p.url} target="_blank" rel="noreferrer" className="block max-w-56 truncate text-ink-900 hover:text-red-700 sm:max-w-64" title={p.url}>
                    <Badge className="me-1.5">{p.locale.toUpperCase()}</Badge>{p.path}
                  </a>
                ),
                cells: [<ClicksCell key="c" cur={p.clicks} prev={p.prev_clicks} />, fmtInt(p.impressions), fmtPct(ctr(Number(p.clicks), Number(p.impressions))), fmtPos(p.avg_position)],
              }))}
            />
          </CardBody>
        </Card>
        <Card>
          <CardHeader title="Top queries" description="By clicks. Anonymised queries are not reported by Google." />
          <CardBody className="overflow-x-auto p-0">
            <ReportTable
              empty="No query data for this period."
              head={["Query", "Clicks", "Impr.", "CTR", "Pos."]}
              rows={((queries ?? []) as QueryRow[]).map((q) => ({
                key: q.query_id,
                first: <bdi className="inline-block max-w-56 truncate align-bottom text-ink-900 sm:max-w-64" title={q.query}>{q.query}</bdi>,
                cells: [<ClicksCell key="c" cur={q.clicks} prev={q.prev_clicks} />, fmtInt(q.impressions), fmtPct(ctr(Number(q.clicks), Number(q.impressions))), fmtPos(q.avg_position)],
              }))}
            />
          </CardBody>
        </Card>
      </div>

      <Card className="mt-6">
        <CardHeader title="Devices" description="Whole site, all languages" />
        <CardBody className="overflow-x-auto p-0">
          <ReportTable
            empty="No device data for this period."
            head={["Device", "Clicks", "Impressions", "CTR", "Position"]}
            rows={((devices ?? []) as Device[]).map((d) => ({
              key: d.device,
              first: <span className="capitalize text-ink-900">{d.device.toLowerCase()}</span>,
              cells: [fmtInt(d.clicks), fmtInt(d.impressions), fmtPct(ctr(Number(d.clicks), Number(d.impressions))), fmtPos(d.avg_position)],
            }))}
          />
        </CardBody>
      </Card>
    </>
  );
}

function ClicksCell({ cur, prev }: { cur: number; prev: number }) {
  const diff = Number(cur) - Number(prev);
  return (
    <span className="inline-flex flex-col items-end">
      <span className="tabular-nums text-ink-900">{fmtInt(cur)}</span>
      {diff !== 0 && <span className="text-[11px] tabular-nums text-ink-500">{diff > 0 ? "+" : "−"}{fmtInt(Math.abs(diff))}</span>}
    </span>
  );
}
