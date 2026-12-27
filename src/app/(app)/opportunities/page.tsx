import type { Metadata } from "next";
import { currentSite } from "@/lib/site";
import Link from "next/link";
import { setGrowthStatus } from "@/app/actions/seo";
import { ActionForm, SubmitButton } from "@/components/action-form";
import { FilterGroup, FilterRow } from "@/components/filters";
import { NoDataYet } from "@/components/no-data";
import { RefreshControl } from "@/components/refresh-control";
import { Pager, pageSlice, parsePage } from "@/components/pager";
import { Badge, Card, CardBody, CardHeader, EmptyState, PageHeader } from "@/components/ui";
import { requireUser, roleAtLeast } from "@/lib/auth";
import { fmtInt, fmtPct, fmtPos } from "@/lib/format";
import { PERIODS } from "@/lib/periods";
import { BANDS, OPEN_STATUSES, STATUSES, filterOpportunities, parseOppFilters, type Opportunity } from "@/lib/seo/opportunities";
import { MIN_IMPRESSIONS, loadOpportunities, parsePeriod } from "@/lib/seo/opportunities-data";
import { pageFixes, recentLiveChanges } from "@/lib/seo/fixes";
import { formatDubai } from "@/lib/utils";

export const metadata: Metadata = { title: "SEO opportunities" };

const BAND_OPTIONS = [{ key: "all", label: "All bands" }, ...BANDS.map((b) => ({ key: b.key, label: b.label }))];
const STATUS_OPTIONS = [{ key: "open", label: "Open" }, ...STATUSES.map((s) => ({ key: s.key, label: s.label })), { key: "all", label: "All" }];
const INTENT_OPTIONS = [{ key: "all", label: "Any intent" }, { key: "transactional", label: "Transactional" }, { key: "commercial", label: "Commercial" },
  { key: "informational", label: "Informational" }, { key: "navigational", label: "Brand" }, { key: "unclear", label: "Unclear" }];
const RELEVANCE_OPTIONS = [{ key: "all", label: "Any relevance" }, { key: "high", label: "High" }, { key: "medium", label: "Medium" }, { key: "low", label: "Low" }];
const LANG_OPTIONS = [{ key: "all", label: "All languages" }, { key: "en", label: "English" }, { key: "ar", label: "Arabic" }];
const SORT_OPTIONS = [{ key: "priority", label: "Priority" }, { key: "estimate", label: "Est. clicks" }, { key: "impressions", label: "Impressions" }, { key: "position", label: "Position" }];
const PERIOD_OPTIONS = PERIODS.filter((p) => p.key !== "7d");

const RELEVANCE_TONE = { high: "success", medium: "neutral", low: "warning" } as const;
const BAND_TONE = { A: "brand", B: "success", C: "neutral", D: "neutral" } as const;

function StatusForm({ o }: { o: Opportunity }) {
  return (
    <ActionForm action={setGrowthStatus} hideSuccess className="flex items-center gap-1">
      <input type="hidden" name="query_id" value={o.query_id} />
      <select name="status" defaultValue={o.status} aria-label={`Status for ${o.query}`}
        className="h-7 rounded-md border border-ink-200 bg-white px-1.5 text-xs">
        {STATUSES.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
      </select>
      <SubmitButton variant="secondary" className="h-7 px-2 text-xs" pendingText="…">Save</SubmitButton>
    </ActionForm>
  );
}

/**
 * What is happening to the row's page: a change on its way (approval, pull request, deploy), or a change that went live
 * recently, whose effect Google's figures show only after it re-crawls the page.
 */
function PageChange({ fix, liveSince }: { fix?: { crId: string; status: string; label: string }; liveSince?: { crId: string; verifiedAt: string } }) {
  if (fix && fix.status !== "verified") {
    return <Link href={`/approvals?cr=${fix.crId}`} className="mt-1 block text-[11px] font-medium text-ink-700 hover:text-red-700">Change {fix.label} →</Link>;
  }
  const since = liveSince ?? (fix ? { crId: fix.crId, verifiedAt: "" } : undefined);
  if (!since) return null;
  return (
    <Link href={`/approvals?cr=${since.crId}`} className="mt-1 block text-[11px] text-green-700 hover:text-red-700"
      title="Google needs to re-crawl the page before impressions and position change; this usually takes 1 to 4 weeks.">
      Changed live{since.verifiedAt ? ` ${formatDubai(since.verifiedAt)}` : ""}: Google&rsquo;s figures follow in 1–4 weeks
    </Link>
  );
}

export default async function OpportunitiesPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { supabase, profile } = await requireUser();
  const canEdit = roleAtLeast(profile?.role, "editor");
  const sp = await searchParams;
  const period = parsePeriod(sp.period);
  const f = parseOppFilters(sp);
  const header = (
    <PageHeader title="SEO growth opportunities"
      description="Search Console queries you already appear for, grouped by how far they are from winning clicks, with the next step for each. Figures are real Search Console data; intent, relevance, priority and click estimates are worked out by the dashboard and labelled."
      action={canEdit ? <RefreshControl module="opportunities" /> : undefined} />
  );
  const [{ last, from, to, list, curveSiteShare }, { data: auto }, fixes, live] = await Promise.all([
    loadOpportunities(supabase, period, (await currentSite())?.brand_names),
    supabase.from("seo_settings").select("automation_mode, automation_opportunities").maybeSingle(),
    pageFixes(supabase, ["meta", "internal_link"]),
    recentLiveChanges(supabase),
  ]);
  const automationOn = !!auto && auto.automation_mode !== "off" && auto.automation_opportunities !== false;
  if (!last) return <>{header}<NoDataYet source="Search Console" task="gsc_sync" /></>;

  const params: Record<string, string> = { period, band: f.band, status: f.status, intent: f.intent, relevance: f.relevance, lang: f.lang, sort: f.sort, ...(f.q ? { q: f.q } : {}) };
  const shown = filterOpportunities(list, f);
  const pg = pageSlice(shown, parsePage(sp));
  const open = list.filter((o) => OPEN_STATUSES.includes(o.status));
  const exportQs = new URLSearchParams(params).toString();

  return (
    <>
      {header}
      <FilterRow note={`Search Console ${from} – ${to} (Google's final figures, 2–4 days behind) · queries with ${MIN_IMPRESSIONS}+ impressions`}>
        <FilterGroup basePath="/opportunities" param="period" options={PERIOD_OPTIONS} current={period} params={params} label="Period" />
        <FilterGroup basePath="/opportunities" param="band" options={BAND_OPTIONS} current={f.band} params={params} label="Band" />
      </FilterRow>

      <p className={`mb-4 rounded-lg px-4 py-2.5 text-sm ${automationOn ? "bg-green-50 text-ink-800" : "bg-ink-100 text-ink-700"}`}>
        {automationOn ? (
          <>Automation is working through these every night ({auto?.automation_mode === "auto" ? "fully automatic" : "drafts for approval"}): band A searches get a new title and description; band B searches get their words into the title and H1 when missing, a new section when the page never mentions them (service pages) and internal links; strong C searches get internal links. Pages per night is set in Settings → Automation. Handled ones move to &ldquo;In progress&rdquo;.</>
        ) : (
          <>Automation is not working through these. Turn on the automation and &ldquo;Work through SEO opportunities&rdquo; in <Link href="/settings#automation" className="font-medium text-red-700 hover:underline">Settings → Automation</Link>.</>
        )}
      </p>

      <div className="mb-6 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {BANDS.map((b) => {
          const inBand = open.filter((o) => o.band === b.key);
          const impressions = inBand.reduce((n, o) => n + o.impressions, 0);
          const est = inBand.reduce((n, o) => n + o.estClicks28d, 0);
          const qs = new URLSearchParams({ ...params, band: b.key, page: "1" }).toString();
          return (
            <Link key={b.key} href={`/opportunities?${qs}`} scroll={false}
              className={`rounded-xl border bg-white px-5 py-4 transition hover:border-ink-300 ${f.band === b.key ? "border-ink-900" : "border-ink-100"}`}>
              <p className="text-xs font-medium uppercase tracking-wide text-ink-500">{b.label}</p>
              <p className="mt-1 text-2xl font-semibold text-ink-950">{fmtInt(inBand.length)} <span className="text-sm font-normal text-ink-500">open</span></p>
              <p className="mt-1 text-xs text-ink-500">{b.range} · {fmtInt(impressions)} impressions</p>
              <p className="mt-1 text-xs text-ink-500">Estimate: ~{fmtInt(Math.round(est))} more clicks / 28 days</p>
              <p className="mt-2 text-xs text-ink-700">{b.goal}</p>
            </Link>
          );
        })}
      </div>

      <FilterRow>
        <FilterGroup basePath="/opportunities" param="status" options={STATUS_OPTIONS} current={f.status} params={params} label="Status" />
        <FilterGroup basePath="/opportunities" param="intent" options={INTENT_OPTIONS} current={f.intent} params={params} label="Intent" />
        <FilterGroup basePath="/opportunities" param="relevance" options={RELEVANCE_OPTIONS} current={f.relevance} params={params} label="Business relevance" />
        <FilterGroup basePath="/opportunities" param="lang" options={LANG_OPTIONS} current={f.lang} params={params} label="Language" />
        <FilterGroup basePath="/opportunities" param="sort" options={SORT_OPTIONS} current={f.sort} params={params} label="Sort by" />
      </FilterRow>

      <Card>
        <CardHeader title={`Opportunities (${fmtInt(shown.length)})`}
          description="Actual: impressions, clicks, CTR, position, page (Search Console). Worked out: intent (a guess from the query's words), relevance, priority 0–100 (impressions 40 + position 25 + relevance 25 + intent 10) and the click estimate."
          action={
            <div className="flex flex-wrap items-center justify-end gap-2">
              <form method="get" action="/opportunities" className="flex items-center gap-1">
                {Object.entries(params).filter(([k]) => k !== "q").map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />)}
                <input name="q" defaultValue={f.q} placeholder="Search query or page" aria-label="Search query or page" dir="auto"
                  className="h-8 w-48 rounded-lg border border-ink-200 px-2.5 text-sm" />
                <button type="submit" className="h-8 rounded-lg border border-ink-200 bg-white px-3 text-xs font-medium text-ink-700 hover:bg-ink-50">Search</button>
              </form>
              <a href={`/opportunities/export?${exportQs}`} className="inline-flex h-8 items-center rounded-lg border border-ink-200 bg-white px-3 text-xs font-medium text-ink-700 hover:bg-ink-50">
                Export CSV
              </a>
            </div>
          } />
        <CardBody className="overflow-x-auto p-0">
          {!shown.length ? <div className="p-5"><EmptyState title="Nothing matches these filters">Try another band, status or period.</EmptyState></div> : (
            <table className="w-full min-w-[1100px] text-sm">
              <thead className="border-b border-ink-100 text-xs uppercase tracking-wide text-ink-500">
                <tr>
                  <th className="px-3 py-2.5 text-start font-medium">Query and page</th>
                  <th className="px-3 py-2.5 text-end font-medium">Impr.</th>
                  <th className="px-3 py-2.5 text-end font-medium">Clicks</th>
                  <th className="px-3 py-2.5 text-end font-medium">CTR</th>
                  <th className="px-3 py-2.5 text-end font-medium">Pos.</th>
                  <th className="px-3 py-2.5 text-end font-medium" title="Moz keyword difficulty, only for queries in your keyword library">Difficulty</th>
                  <th className="px-3 py-2.5 text-end font-medium">Priority</th>
                  <th className="px-3 py-2.5 text-end font-medium" title="Estimated extra clicks per 28 days at the target position">Est. clicks</th>
                  <th className="px-3 py-2.5 text-start font-medium">Recommended action</th>
                  <th className="px-3 py-2.5 text-start font-medium">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ink-100 align-top">
                {pg.rows.map((o) => (
                  <tr key={o.query_id} className="hover:bg-ink-50">
                    <td className="max-w-[280px] px-3 py-2">
                      <p className="font-medium text-ink-900"><bdi>{o.query}</bdi></p>
                      <div className="mt-1 flex flex-wrap items-center gap-1 text-xs">
                        <Badge tone={BAND_TONE[o.band]}>{o.band}</Badge>
                        <Badge>{o.locale.toUpperCase()}</Badge>
                        <Badge title="A guess from the query's words">{o.intent}</Badge>
                        <Badge tone={RELEVANCE_TONE[o.relevance]} title={o.relevanceReason}>{o.relevance} relevance</Badge>
                      </div>
                      {o.url ? (
                        <a href={o.url} target="_blank" rel="noreferrer" className="mt-1 block truncate text-xs text-ink-500 hover:text-red-700" title={o.url}>
                          <bdi>{o.path}</bdi>{o.page_count >= 2 ? ` (+${o.page_count - 1} more)` : ""}
                        </a>
                      ) : <p className="mt-1 text-xs text-warning">no page found</p>}
                      <PageChange fix={o.page_id ? fixes.hidden.get(o.page_id) : undefined} liveSince={o.page_id ? live.get(o.page_id) : undefined} />
                    </td>
                    <td className="px-3 py-2 text-end tabular-nums text-ink-700">{fmtInt(o.impressions)}</td>
                    <td className="px-3 py-2 text-end tabular-nums text-ink-700">{fmtInt(o.clicks)}</td>
                    <td className="px-3 py-2 text-end tabular-nums text-ink-700">{fmtPct(o.ctr)}</td>
                    <td className="px-3 py-2 text-end tabular-nums text-ink-700">{fmtPos(o.avg_position)}</td>
                    <td className="px-3 py-2 text-end tabular-nums text-ink-700">{o.difficulty == null ? "–" : Math.round(Number(o.difficulty))}</td>
                    <td className="px-3 py-2 text-end tabular-nums font-medium text-ink-900">{o.priority}</td>
                    <td className="px-3 py-2 text-end tabular-nums text-ink-700"
                      title={`Estimate at position ${o.targetPosition}, from ${o.estSource === "site" ? "your own CTR there" : "a generic CTR curve (too little of your own data)"}`}>
                      ~{fmtInt(Math.round(o.estClicks28d))}
                      <span className="block text-[11px] text-ink-400">at pos. {o.targetPosition}{o.estSource === "generic" ? " · generic" : ""}</span>
                    </td>
                    <td className="max-w-[340px] px-3 py-2 text-xs text-ink-700">
                      <ul className="list-disc space-y-0.5 ps-4">{o.actions.map((a) => <li key={a}>{a}</li>)}</ul>
                    </td>
                    <td className="px-3 py-2">
                      {canEdit ? <StatusForm o={o} /> : <Badge>{STATUSES.find((s) => s.key === o.status)?.label}</Badge>}
                      {o.status_note && <p className="mt-1 max-w-[180px] text-[11px] text-ink-500">{o.status_note.startsWith("Automation: title change ")
                        ? <Link href={`/approvals?cr=${o.status_note.slice("Automation: title change ".length)}`} className="hover:text-red-700">Automation: title change →</Link>
                        : o.status_note}</p>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <Pager basePath="/opportunities" params={params} page={pg.page} total={shown.length} label="opportunities" />
        </CardBody>
      </Card>

      <p className="mt-4 text-xs text-ink-500">
        Click estimates are estimates, not measurements: impressions per 28 days × (CTR at the target position − current CTR).
        {" "}{Math.round(curveSiteShare * 100)}% of positions use your own Search Console CTR; the rest use a generic industry curve.
        Moz difficulty is shown only for queries in your keyword library. Queries on page 1 that already get clicks are not listed.
      </p>
    </>
  );
}
