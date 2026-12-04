import type { Metadata } from "next";
import { Pager, pageSlice, parsePage } from "@/components/pager";
import Link from "next/link";
import { addKeywords, autoAssignTargetPages, trackQuery } from "@/app/actions/seo";
import { ActionForm, FieldError, SubmitButton } from "@/components/action-form";
import { FilterGroup, FilterRow } from "@/components/filters";
import { Badge, Card, CardBody, CardHeader, EmptyState, Label, PageHeader } from "@/components/ui";
import { requireUser, roleAtLeast } from "@/lib/auth";
import { fmtInt, fmtPos } from "@/lib/format";
import { PERIODS, parseFilters, periodRange } from "@/lib/periods";
import { isoDate } from "@/lib/seo/dates";
import { RANK_DEPTH_PAGES } from "@/lib/serp/serper";

export const metadata: Metadata = { title: "Keywords & rankings" };

interface Row {
  id: string; keyword: string; locale: string; intent: string | null; cluster: string | null; tracked: boolean; source: string;
  target_path: string | null; search_volume: number | null; difficulty: number | null;
  gsc_clicks: number | null; gsc_impressions: number | null; gsc_position: number | null;
  rank: number | null; rank_checked_on: string | null; rank_prev: number | null;
}

const VIEWS = [{ key: "tracked", label: "Tracked" }, { key: "all", label: "All keywords" }] as const;

function RankCell({ rank, prev, checked }: { rank: number | null; prev: number | null; checked: string | null }) {
  if (!checked) return <span className="text-ink-400">–</span>;
  if (rank == null) return <span className="text-xs text-ink-500">not in top {RANK_DEPTH_PAGES * 10}</span>;
  const diff = prev == null ? null : prev - rank; // positive = moved up
  return (
    <span className="inline-flex flex-col items-end">
      <span className="font-medium tabular-nums text-ink-900">#{rank}</span>
      {diff ? <span className={`text-[11px] tabular-nums ${diff > 0 ? "text-success" : "text-error"}`}>{diff > 0 ? "▲" : "▼"} {Math.abs(diff)} in 7d</span> : null}
    </span>
  );
}

export default async function KeywordsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { supabase, profile } = await requireUser();
  const canEdit = roleAtLeast(profile?.role, "editor");
  const sp = await searchParams;
  const f = parseFilters(sp);
  const view = sp.view === "all" ? "all" : "tracked";
  const { data: range } = await supabase.rpc("google_data_range");
  const last = (range as { gsc_last: string | null } | null)?.gsc_last ?? isoDate(new Date());
  const { from, to } = periodRange(f.period, last);

  const [{ data: rows }, { data: topQueries }] = await Promise.all([
    supabase.rpc("keyword_overview", { p_from: from, p_to: to }),
    supabase.rpc("gsc_top_queries", { p_from: from, p_to: to, p_locale: null, p_limit: 60 }),
  ]);
  const all = (rows ?? []) as Row[];
  const list = view === "tracked" ? all.filter((r) => r.tracked) : all;
  const noTarget = all.filter((r) => !r.target_path).length;
  const pg = pageSlice(list, parsePage(sp));
  const known = new Set(all.map((r) => `${r.keyword.toLowerCase()}|${r.locale}`));
  const suggestions = ((topQueries ?? []) as { query: string; locale: string; impressions: number; clicks: number; avg_position: number }[])
    .filter((q) => !known.has(`${q.query.toLowerCase()}|${q.locale}`)).slice(0, 12);

  return (
    <>
      <PageHeader title="Keywords & rankings"
        description="Your keyword library: Search Console clicks and position for each keyword, daily Google rankings in Dubai, and Moz volume and difficulty." />
      <FilterRow note={`Search Console figures for ${from} – ${to}`}>
        <FilterGroup basePath="/keywords" param="view" options={VIEWS} current={view} params={{ view, period: f.period }} label="Keywords to show" />
        <FilterGroup basePath="/keywords" param="period" options={PERIODS} current={f.period} params={{ view, period: f.period }} label="Period" />
      </FilterRow>

      <div className="grid gap-6 xl:grid-cols-3">
        <Card className="xl:col-span-2">
          <CardHeader title={view === "tracked" ? `Tracked keywords (${list.length})` : `All keywords (${list.length})`}
            description="Rank = latest Google position for Dubai (desktop). Search Console position is the average across all searches. Target page = the page that should rank for the keyword."
            action={canEdit ? (
              <ActionForm action={autoAssignTargetPages} className="flex max-w-xs flex-col items-end gap-1 text-end">
                <SubmitButton variant="secondary" pendingText="Matching…" disabled={noTarget === 0}>
                  {noTarget ? `Set target pages (${noTarget})` : "All keywords have a target page"}
                </SubmitButton>
              </ActionForm>
            ) : undefined} />
          <CardBody className="overflow-x-auto p-0">
            {!list.length ? <div className="p-5"><EmptyState title="No keywords yet">Add keywords on the right, or track queries people already find you with.</EmptyState></div> : (
              <table className="w-full min-w-[720px] text-sm">
                <thead className="border-b border-ink-100 text-xs uppercase tracking-wide text-ink-500">
                  <tr>
                    <th className="px-3 py-2.5 text-start font-medium">Keyword</th>
                    <th className="px-3 py-2.5 text-end font-medium">Rank</th>
                    <th className="px-3 py-2.5 text-end font-medium">GSC clicks</th>
                    <th className="px-3 py-2.5 text-end font-medium">GSC pos.</th>
                    <th className="px-3 py-2.5 text-end font-medium">Volume</th>
                    <th className="px-3 py-2.5 text-end font-medium">Difficulty</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-ink-100">
                  {pg.rows.map((r) => (
                    <tr key={r.id} className="hover:bg-ink-50">
                      <td className="px-3 py-2">
                        <Link href={`/keywords/${r.id}`} className="font-medium text-ink-900 hover:text-red-700"><bdi>{r.keyword}</bdi></Link>
                        <div className="mt-0.5 flex flex-wrap items-center gap-1 text-xs text-ink-500">
                          <Badge>{r.locale.toUpperCase()}</Badge>
                          {!r.tracked && <Badge>not tracked</Badge>}
                          {r.cluster && <span>{r.cluster}</span>}
                          {r.target_path ? <span className="truncate" title={r.target_path}>→ <bdi>{r.target_path}</bdi></span> : <span className="text-warning">no target page</span>}
                        </div>
                      </td>
                      <td className="px-3 py-2 text-end"><RankCell rank={r.rank} prev={r.rank_prev} checked={r.rank_checked_on} /></td>
                      <td className="px-3 py-2 text-end tabular-nums text-ink-700">{r.gsc_clicks == null ? "–" : fmtInt(r.gsc_clicks)}</td>
                      <td className="px-3 py-2 text-end tabular-nums text-ink-700">{fmtPos(r.gsc_position)}</td>
                      <td className="px-3 py-2 text-end tabular-nums text-ink-700">{r.search_volume == null ? "–" : fmtInt(r.search_volume)}</td>
                      <td className="px-3 py-2 text-end tabular-nums text-ink-700">{r.difficulty == null ? "–" : Math.round(Number(r.difficulty))}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <Pager basePath="/keywords" params={{ view, period: f.period }} page={pg.page} total={list.length} label="keywords" />
          </CardBody>
        </Card>

        <div className="space-y-6">
          {canEdit && (
            <Card>
              <CardHeader title="Add keywords" description="One per line. Duplicates are skipped." />
              <CardBody>
                <ActionForm action={addKeywords} className="space-y-3">
                      <div>
                        <Label htmlFor="keywords">Keywords</Label>
                        <textarea id="keywords" name="keywords" rows={5} required dir="auto"
                          className="w-full rounded-lg border border-ink-200 px-3 py-2 text-sm focus:border-red-600 focus:outline-none focus:ring-2 focus:ring-red-100"
                          placeholder={"ac repair dubai\nvilla painting dubai"} />
                        <FieldError name="keywords" />
                      </div>
                      <div className="flex flex-wrap items-end gap-3">
                        <div>
                          <Label htmlFor="locale">Language</Label>
                          <select id="locale" name="locale" className="h-9 rounded-lg border border-ink-200 bg-white px-2 text-sm">
                            <option value="en">English</option><option value="ar">Arabic</option>
                          </select>
                        </div>
                        <div className="flex-1">
                          <Label htmlFor="cluster">Group (optional)</Label>
                          <input id="cluster" name="cluster" className="h-9 w-full rounded-lg border border-ink-200 px-3 text-sm" placeholder="AC services" />
                        </div>
                      </div>
                      <label className="flex items-center gap-2 text-sm text-ink-700">
                        <input type="checkbox" name="tracked" defaultChecked className="size-4 accent-red-600" /> Track daily rankings
                      </label>
                      <SubmitButton pendingText="Adding…">Add keywords</SubmitButton>
                </ActionForm>
              </CardBody>
            </Card>
          )}

          <Card>
            <CardHeader title="Suggested from Search Console" description="Queries you already appear for that are not in your list" />
            <CardBody>
              {!suggestions.length ? <EmptyState title="No suggestions">All of your top queries are already in the list.</EmptyState> : (
                <ul className="divide-y divide-ink-100">
                  {suggestions.map((s) => (
                    <li key={`${s.query}|${s.locale}`} className="flex items-center gap-3 py-2">
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm text-ink-900"><bdi>{s.query}</bdi></p>
                        <p className="text-xs text-ink-500">{fmtInt(s.impressions)} impr. · {fmtInt(s.clicks)} clicks · pos. {fmtPos(s.avg_position)}</p>
                      </div>
                      {canEdit && (
                        <ActionForm action={trackQuery} hideSuccess>
                          <input type="hidden" name="query" value={s.query} />
                          <input type="hidden" name="locale" value={s.locale} />
                          <SubmitButton variant="secondary" className="h-7 px-2.5 text-xs">Track</SubmitButton>
                        </ActionForm>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </CardBody>
          </Card>
        </div>
      </div>
    </>
  );
}
