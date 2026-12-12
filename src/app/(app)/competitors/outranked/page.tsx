import type { Metadata } from "next";
import Link from "next/link";
import { getCompetitorSuggestionsForMany } from "@/app/actions/ai";
import { ActionForm, SubmitButton } from "@/components/action-form";
import { FilterGroup, FilterRow } from "@/components/filters";
import { Pager, pageSlice, parsePage } from "@/components/pager";
import { parseSort, SortHeader } from "@/components/sort-header";
import { Badge, Card, CardBody, EmptyState, PageHeader, Stat } from "@/components/ui";
import { requireUser, roleAtLeast } from "@/lib/auth";
import { fmtInt } from "@/lib/format";
import { LOCALES, parseFilters } from "@/lib/periods";
import { isoDate } from "@/lib/seo/dates";
import { loadAllComparisons, MAX_SUGGESTION_KEYWORDS } from "@/lib/seo/keyword-compare";
import {
  filterOutranked, OUTRANKED_COLUMNS, OUTRANKED_STATES, outrankedRows, outrankedTotals, sortOutranked,
  type AnalysisInfo, type OutrankedColumn, type OutrankedRow, type RecInfo, type StateFilter,
} from "@/lib/seo/outranked";

export const metadata: Metadata = { title: "Outranked keywords" };

const BASE = "/competitors/outranked";
const FORM = "outranked-suggest";
const SIZE = 25;

const STATE_BADGE: Record<OutrankedRow["state"], { label: string; tone: "neutral" | "warning" | "success" }> = {
  not_measured: { label: "not measured yet", tone: "neutral" },
  needs: { label: "no suggestions yet", tone: "warning" },
  changed: { label: "pages above changed", tone: "warning" },
  suggested: { label: "suggested", tone: "success" },
};

const pathOf = (url: string) => { try { return decodeURI(new URL(url).pathname); } catch { return url; } };

function SuggestionCell({ r }: { r: OutrankedRow }) {
  const b = STATE_BADGE[r.state];
  return (
    <div className="flex flex-col items-start gap-1">
      <Badge tone={b.tone}>{b.label}</Badge>
      {(r.open.length > 0 || r.accepted > 0 || r.done > 0) && (
        <span className="text-xs text-ink-500">{[r.open.length && `${r.open.length} open`, r.accepted && `${r.accepted} accepted`, r.done && `${r.done} done`].filter(Boolean).join(" · ")}</span>
      )}
    </div>
  );
}

/** The comparison in short: measured gaps, the AI summary and the open suggestions, with a link to the full page. */
function Details({ r }: { r: OutrankedRow }) {
  return (
    <div className="space-y-2 text-xs text-ink-700">
      {r.state === "not_measured" && (
        <p className="text-ink-500">Gaps and suggestions appear once your page and at least one page above it are measured by the weekly <code>competitor_pages</code> job{r.pending ? ` (${r.pending} page(s) waiting)` : ""}.</p>
      )}
      {r.gaps.length > 0 && (
        <div>
          <p className="font-medium text-ink-900">Gaps found by measuring <Badge>measured</Badge></p>
          <ul className="mt-1 list-disc space-y-0.5 ps-4">{r.gaps.map((g) => <li key={g.code}>{g.text}</li>)}</ul>
        </div>
      )}
      {!r.gaps.length && r.state !== "not_measured" && <p className="text-ink-500">No gap shared by most pages above you was found by the measuring rules.</p>}
      {r.analysis && (
        <div>
          <p className="font-medium text-ink-900">AI summary <Badge tone="warning">AI suggestion</Badge> <span className="font-normal text-ink-500">{r.analysis.created_at.slice(0, 10)}</span></p>
          <p className="mt-1">{r.analysis.summary}</p>
        </div>
      )}
      {r.open.length > 0 && (
        <div>
          <p className="font-medium text-ink-900">Open suggestions</p>
          <ul className="mt-1 list-disc space-y-0.5 ps-4">{r.open.slice(0, 5).map((o) => <li key={o.title}>{o.title}</li>)}</ul>
        </div>
      )}
      <Link href={`/keywords/${r.keyword_id}#why-they-outrank`} className="inline-block font-medium text-red-700 hover:underline">
        Full comparison, Accept / Dismiss and content draft →
      </Link>
    </div>
  );
}

export default async function OutrankedPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { supabase, profile } = await requireUser();
  const canEdit = roleAtLeast(profile?.role, "editor");
  const sp = await searchParams;
  const f = parseFilters(sp);
  const state = (OUTRANKED_STATES.find((s) => s.key === sp.state)?.key ?? "all") as StateFilter;
  const { sort, dir } = parseSort<OutrankedColumn>(sp, OUTRANKED_COLUMNS, "position", "asc");

  const { rows: comparisons, error } = await loadAllComparisons(supabase, isoDate(new Date()));
  const ids = comparisons.map((c) => c.keyword_id);
  const [{ data: an }, { data: rc }, { data: kw }, { count: serpCount }] = await Promise.all([
    ids.length ? supabase.from("competitor_analyses").select("keyword_id, summary, compared_urls, created_at").in("keyword_id", ids) : Promise.resolve({ data: [] }),
    ids.length ? supabase.from("seo_recommendations").select("keyword_id, title, status, impact").eq("module", "competitors")
      .in("status", ["open", "accepted", "done"]).in("keyword_id", ids) : Promise.resolve({ data: [] }),
    ids.length ? supabase.from("seo_keywords").select("id, search_volume").in("id", ids) : Promise.resolve({ data: [] }),
    supabase.from("serp_results").select("keyword_id", { count: "exact", head: true }),
  ]);
  const volumes = new Map(((kw ?? []) as { id: string; search_volume: number | null }[]).map((k) => [k.id, k.search_volume]));
  const all = outrankedRows(comparisons, (an ?? []) as AnalysisInfo[], (rc ?? []) as RecInfo[], volumes);
  const t = outrankedTotals(all);
  const shown = sortOutranked(filterOutranked(all, f.locale, state), sort, dir);
  const pg = pageSlice(shown, parsePage(sp), SIZE);
  const params: Record<string, string> = { lang: f.locale, state, sort, dir };
  const pending = all.reduce((n, r) => n + r.pending, 0);
  const lastCheck = all.reduce<string | null>((m, r) => (!m || r.checked_on > m ? r.checked_on : m), null);

  const header = (
    <PageHeader title="Outranked keywords"
      description="Every tracked keyword where other sites rank above your page in Google Dubai (latest daily check), what the pages above you do that yours does not (measured weekly), and AI suggestions to beat them. Nothing changes on the website until you approve a change."
      action={<Link href="/competitors" className="text-sm font-medium text-red-700 hover:underline">← Competitors</Link>} />
  );

  if (error) {
    return (
      <>{header}
        <Card><CardBody className="py-8 text-center text-sm text-ink-600">
          <p className="font-medium text-ink-800">The competitor comparison is not set up in the database yet</p>
          <p className="mx-auto mt-1 max-w-xl">Run <code className="text-xs">supabase/migrations/20270727000001_competitor_pages.sql</code> in the Supabase SQL Editor, then enable the <code className="text-xs">competitor_pages</code> job in <Link href="/settings" className="font-medium text-red-700 hover:underline">Settings</Link>.</p>
        </CardBody></Card>
      </>
    );
  }
  if (!all.length) {
    return (
      <>{header}
        <Card><CardBody className="py-8 text-center text-sm text-ink-600">
          {serpCount ? (
            <><p className="font-medium text-ink-800">No site ranks above you on a tracked keyword where you appear</p>
              <p className="mx-auto mt-1 max-w-xl">Only keywords where your site is in the stored Google results of the last 28 days are compared. Track more keywords on <Link href="/keywords" className="font-medium text-red-700 hover:underline">Keywords & rankings</Link>.</p></>
          ) : (
            <><p className="font-medium text-ink-800">No Google results stored yet</p>
              <p className="mx-auto mt-1 max-w-xl">Results appear after the daily <code className="text-xs">rank_tracking</code> job runs. Enable it in <Link href="/settings" className="font-medium text-red-700 hover:underline">Settings</Link>.</p></>
          )}
        </CardBody></Card>
      </>
    );
  }

  return (
    <>
      {header}
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-5">
        <Stat label="Keywords outranked" value={fmtInt(t.keywords)} hint={`${fmtInt(t.page_one)} of them on page 1`} />
        <Stat label="Measured" value={`${fmtInt(t.measured)} / ${fmtInt(t.keywords)}`} hint={pending ? `${fmtInt(pending)} page(s) waiting for competitor_pages` : "all compared pages measured"} />
        <Stat label="With measured gaps" value={fmtInt(t.with_gaps)} hint="shared by most pages above you" />
        <Stat label="Need suggestions" value={fmtInt(t.todo)} hint="measured, no AI suggestions for the current pages" />
        <Stat label="Open suggestions" value={fmtInt(t.open_suggestions)} hint="waiting for Accept, Done or Dismiss" />
      </div>

      {pending > 0 && (
        <p className="mt-4 rounded-lg bg-amber-50 px-4 py-2 text-sm text-ink-700">
          {fmtInt(pending)} page(s) have not been measured yet. The <code className="text-xs">competitor_pages</code> job measures them every Monday;
          to measure them now, run it from <Link href="/settings" className="font-medium text-red-700 hover:underline">Settings → Scheduled jobs</Link>.
        </p>
      )}

      <div className="mt-6">
        <FilterRow note={lastCheck ? `Google results from the daily check of ${lastCheck} (desktop, Dubai)` : undefined}>
          <FilterGroup basePath={BASE} param="lang" options={LOCALES} current={f.locale} params={params} label="Language" />
          <FilterGroup basePath={BASE} param="state" options={OUTRANKED_STATES} current={state} params={params} label="Suggestions" />
        </FilterRow>
      </div>

      {canEdit && (
        <ActionForm action={getCompetitorSuggestionsForMany} id={FORM} className="mb-4 flex flex-wrap items-center gap-3">
          <SubmitButton pendingText="Comparing pages… (up to 2 minutes)">Get suggestions for ticked keywords</SubmitButton>
          <p className="text-xs text-ink-500">
            Tick up to {MAX_SUGGESTION_KEYWORDS} measured keywords. Claude compares your page with the pages above it, one AI call per keyword
            (checked against the monthly AI budget and logged). Suggestions are saved for review; nothing is published.
          </p>
        </ActionForm>
      )}

      <Card>
        <CardBody className="p-0">
          {!pg.rows.length ? (
            <div className="p-5"><EmptyState title="No keyword matches these filters" /></div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="border-b border-ink-100 text-xs text-ink-500">
                  <tr>
                    {canEdit && <th scope="col" className="w-8 px-3 py-2.5"><span className="sr-only">Select</span></th>}
                    <th scope="col" className="px-3 py-2.5 text-start font-medium uppercase">Keyword · your page</th>
                    <SortHeader label="Volume" column="volume" sort={sort} dir={dir} basePath={BASE} params={params} />
                    <SortHeader label="Your position" column="position" sort={sort} dir={dir} firstDir="asc" basePath={BASE} params={params} />
                    <SortHeader label="Above you" column="above" sort={sort} dir={dir} basePath={BASE} params={params} align="start" />
                    <SortHeader label="Gaps" column="gaps" sort={sort} dir={dir} basePath={BASE} params={params} />
                    <th scope="col" className="px-3 py-2.5 text-start font-medium uppercase">Suggestions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-ink-100">
                  {pg.rows.map((r) => (
                    <tr key={r.keyword_id} className="align-top">
                      {canEdit && (
                        <td className="px-3 py-3">
                          {r.state !== "not_measured" && (
                            <input type="checkbox" name="keyword_id" value={r.keyword_id} form={FORM} aria-label={`Get suggestions for ${r.keyword}`}
                              className="size-4 rounded border-ink-300" />
                          )}
                        </td>
                      )}
                      <td className="max-w-md px-3 py-3">
                        <Link href={`/keywords/${r.keyword_id}`} className="font-medium text-ink-900 hover:text-red-700 hover:underline">{r.keyword}</Link>
                        <span className="ms-2 text-[10px] font-semibold uppercase text-ink-400">{r.locale}</span>
                        <p className="truncate text-xs text-ink-500" title={r.url}>{pathOf(r.url)}</p>
                        <details className="mt-1">
                          <summary className="cursor-pointer text-xs font-medium text-red-700">What to change</summary>
                          <div className="mt-2"><Details r={r} /></div>
                        </details>
                      </td>
                      <td className="px-3 py-3 text-end tabular-nums">{r.volume == null ? <span className="text-ink-400">–</span> : fmtInt(r.volume)}</td>
                      <td className="px-3 py-3 text-end font-medium tabular-nums">#{r.position}</td>
                      <td className="px-3 py-3">
                        <ul className="space-y-0.5 text-xs text-ink-700">
                          {r.above.slice(0, 5).map((a) => (
                            <li key={a.url} className="whitespace-nowrap" title={a.url}>
                              <span className="tabular-nums text-ink-500">#{a.position}</span> {a.domain}
                              {!a.measured && <span className="text-ink-400"> · not measured</span>}
                            </li>
                          ))}
                        </ul>
                        <p className="mt-1 text-[11px] text-ink-500">{r.measured_above} of {r.above.length} measured</p>
                      </td>
                      <td className="px-3 py-3 text-end tabular-nums">{r.state === "not_measured" ? <span className="text-ink-400">–</span> : r.gaps.length}</td>
                      <td className="px-3 py-3"><SuggestionCell r={r} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardBody>
      </Card>
      <Pager basePath={BASE} params={params} page={pg.page} total={shown.length} size={SIZE} label="keywords" className="mt-4" />
    </>
  );
}
