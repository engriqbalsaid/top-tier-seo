import type { Metadata } from "next";
import { Pager, pageSlice, parsePage } from "@/components/pager";
import Link from "next/link";
import { addKeywords, autoAssignTargetPages, setKeywordIdea, trackQuery } from "@/app/actions/seo";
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
  metrics_source: string | null; ads_competition: string | null; ads_competition_index: number | null;
  ads_low_bid: number | null; ads_high_bid: number | null; ads_currency: string | null;
}

interface Idea { id: string; keyword: string; locale: string; avg_monthly_searches: number | null; competition: string | null; competition_index: number | null;
  low_bid: number | null; high_bid: number | null; currency: string | null }

const COMPETITION_LABEL: Record<string, string> = { LOW: "Low", MEDIUM: "Medium", HIGH: "High" };

function VolumeCell({ r }: { r: Row }) {
  if (r.search_volume == null) return <span className="text-ink-400">–</span>;
  const google = r.metrics_source?.startsWith("google_ads");
  return (
    <span className="inline-flex flex-col items-end" title={google ? "Average monthly searches in the UAE, Google Ads Keyword Planner" : "Monthly volume estimate from Moz"}>
      <span>{fmtInt(r.search_volume)}</span>
      <span className="text-[10px] uppercase tracking-wide text-ink-400">{google ? "Google" : "Moz"}</span>
    </span>
  );
}

function AdsCell({ r }: { r: Row }) {
  if (!r.ads_competition || !COMPETITION_LABEL[r.ads_competition]) return <span className="text-ink-400">–</span>;
  const bids = r.ads_low_bid != null && r.ads_high_bid != null ? `${r.ads_currency ?? ""} ${Number(r.ads_low_bid).toFixed(2)}–${Number(r.ads_high_bid).toFixed(2)}`.trim() : null;
  return (
    <span className="inline-flex flex-col items-end" title="Paid-search competition and top-of-page bid range from Google Ads (how commercial the keyword is; not how hard it is to rank organically)">
      <span>{COMPETITION_LABEL[r.ads_competition]}{r.ads_competition_index != null ? ` · ${r.ads_competition_index}` : ""}</span>
      {bids && <span className="text-[10px] text-ink-400">{bids}</span>}
    </span>
  );
}

const VIEWS = [{ key: "tracked", label: "Tracked" }, { key: "all", label: "All keywords" }] as const;
type TargetFilter = "any" | "missing";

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

  const [{ data: rows }, { data: topQueries }, { data: ideaRows, count: ideaCount }] = await Promise.all([
    supabase.rpc("keyword_overview", { p_from: from, p_to: to }),
    supabase.rpc("gsc_top_queries", { p_from: from, p_to: to, p_locale: null, p_limit: 60 }),
    supabase.from("keyword_ideas").select("id, keyword, locale, avg_monthly_searches, competition, competition_index, low_bid, high_bid, currency", { count: "exact" })
      .eq("status", "new").order("avg_monthly_searches", { ascending: false, nullsFirst: false }).limit(15),
  ]);
  const ideas = (ideaRows ?? []) as Idea[];
  const all = (rows ?? []) as Row[];
  const inView = view === "tracked" ? all.filter((r) => r.tracked) : all;
  const noTarget = all.filter((r) => !r.target_path).length;
  const missingInView = inView.filter((r) => !r.target_path).length;
  const target: TargetFilter = sp.target === "missing" ? "missing" : "any";
  const list = target === "missing" ? inView.filter((r) => !r.target_path) : inView;
  const pg = pageSlice(list, parsePage(sp));
  const base = { view, period: f.period, ...(target === "missing" ? { target } : {}) };
  const TARGETS = [{ key: "any", label: `All (${inView.length})` }, { key: "missing", label: `No target page (${missingInView})` }] as const;
  const known = new Set(all.map((r) => `${r.keyword.toLowerCase()}|${r.locale}`));
  const suggestions = ((topQueries ?? []) as { query: string; locale: string; impressions: number; clicks: number; avg_position: number }[])
    .filter((q) => !known.has(`${q.query.toLowerCase()}|${q.locale}`)).slice(0, 12);

  return (
    <>
      <PageHeader title="Keywords & rankings"
        description="Your keyword library: Search Console clicks and position for each keyword, daily Google rankings in Dubai, Google Ads Keyword Planner search volume and paid competition for the UAE, and Moz difficulty where measured earlier." />
      <FilterRow note={`Search Console figures for ${from} – ${to}`}>
        <FilterGroup basePath="/keywords" param="view" options={VIEWS} current={view} params={base} label="Keywords to show" />
        <FilterGroup basePath="/keywords" param="period" options={PERIODS} current={f.period} params={base} label="Period" />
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
          {inView.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 border-b border-ink-100 px-5 py-3">
              <FilterGroup basePath="/keywords" param="target" options={TARGETS} current={target} params={{ view, period: f.period }} label="Target page" />
              {target === "missing" && missingInView > 0 && (
                <span className="text-xs text-ink-500">Open a keyword to choose its page by hand, or plan a new page for it.</span>
              )}
            </div>
          )}
          <CardBody className="overflow-x-auto p-0">
            {!list.length ? <div className="p-5">{target === "missing"
              ? <EmptyState title="Every keyword has a target page">Nothing to fix here.</EmptyState>
              : <EmptyState title="No keywords yet">Add keywords on the right, or track queries people already find you with.</EmptyState>}</div> : (
              <table className="w-full min-w-[720px] text-sm">
                <thead className="border-b border-ink-100 text-xs uppercase tracking-wide text-ink-500">
                  <tr>
                    <th className="px-3 py-2.5 text-start font-medium">Keyword</th>
                    <th className="px-3 py-2.5 text-end font-medium">Rank</th>
                    <th className="px-3 py-2.5 text-end font-medium">GSC clicks</th>
                    <th className="px-3 py-2.5 text-end font-medium">GSC pos.</th>
                    <th className="px-3 py-2.5 text-end font-medium" title="Average monthly searches">Volume</th>
                    <th className="px-3 py-2.5 text-end font-medium" title="Paid-search competition from Google Ads, not organic difficulty">Ads comp.</th>
                    <th className="px-3 py-2.5 text-end font-medium" title="Organic keyword difficulty from Moz">Moz diff.</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-ink-100">
                  {pg.rows.map((r) => (
                    <tr key={r.id} className={r.target_path ? "hover:bg-ink-50" : "bg-amber-50 shadow-[inset_3px_0_0_var(--color-warning)] hover:bg-amber-100/70"}>
                      <td className="px-3 py-2">
                        <Link href={`/keywords/${r.id}`} className="font-medium text-ink-900 hover:text-red-700"><bdi>{r.keyword}</bdi></Link>
                        <div className="mt-0.5 flex flex-wrap items-center gap-1 text-xs text-ink-500">
                          <Badge>{r.locale.toUpperCase()}</Badge>
                          {!r.tracked && <Badge>not tracked</Badge>}
                          {r.cluster && <span>{r.cluster}</span>}
                          {r.target_path ? <span className="truncate" title={r.target_path}>→ <bdi>{r.target_path}</bdi></span> : <span className="font-medium text-warning">no target page</span>}
                        </div>
                      </td>
                      <td className="px-3 py-2 text-end"><RankCell rank={r.rank} prev={r.rank_prev} checked={r.rank_checked_on} /></td>
                      <td className="px-3 py-2 text-end tabular-nums text-ink-700">{r.gsc_clicks == null ? "–" : fmtInt(r.gsc_clicks)}</td>
                      <td className="px-3 py-2 text-end tabular-nums text-ink-700">{fmtPos(r.gsc_position)}</td>
                      <td className="px-3 py-2 text-end tabular-nums text-ink-700"><VolumeCell r={r} /></td>
                      <td className="px-3 py-2 text-end text-xs tabular-nums text-ink-700"><AdsCell r={r} /></td>
                      <td className="px-3 py-2 text-end tabular-nums text-ink-700">{r.difficulty == null ? "–" : Math.round(Number(r.difficulty))}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <Pager basePath="/keywords" params={base} page={pg.page} total={list.length} label="keywords" />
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
            <CardHeader title="Keyword ideas from Google Ads" description={`Related searches in the UAE from Keyword Planner, with Google's monthly volume${ideaCount ? ` (${ideaCount} new)` : ""}`} />
            <CardBody>
              {!ideas.length ? (
                <EmptyState title="No ideas yet">They arrive with the weekly Google Ads job once the Google Ads API is set up (Settings → Integrations).</EmptyState>
              ) : (
                <ul className="divide-y divide-ink-100">
                  {ideas.map((i) => (
                    <li key={i.id} className="flex items-center gap-2 py-2">
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm text-ink-900"><bdi>{i.keyword}</bdi> <span className="text-xs text-ink-400">{i.locale.toUpperCase()}</span></p>
                        <p className="text-xs text-ink-500">
                          {i.avg_monthly_searches == null ? "–" : fmtInt(i.avg_monthly_searches)} searches/month
                          {i.competition && COMPETITION_LABEL[i.competition] ? ` · ads competition ${COMPETITION_LABEL[i.competition].toLowerCase()}` : ""}
                          {i.low_bid != null && i.high_bid != null ? ` · bids ${i.currency ?? ""} ${Number(i.low_bid).toFixed(2)}–${Number(i.high_bid).toFixed(2)}` : ""}
                        </p>
                      </div>
                      {canEdit && (
                        <>
                          <ActionForm action={setKeywordIdea} hideSuccess>
                            <input type="hidden" name="id" value={i.id} /><input type="hidden" name="action" value="track" />
                            <SubmitButton variant="secondary" className="h-7 px-2.5 text-xs">Track</SubmitButton>
                          </ActionForm>
                          <ActionForm action={setKeywordIdea} hideSuccess>
                            <input type="hidden" name="id" value={i.id} /><input type="hidden" name="action" value="dismiss" />
                            <SubmitButton variant="ghost" className="h-7 px-2 text-xs" aria-label={`Dismiss ${i.keyword}`}>✕</SubmitButton>
                          </ActionForm>
                        </>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </CardBody>
          </Card>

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
