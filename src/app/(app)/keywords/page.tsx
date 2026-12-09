import type { Metadata } from "next";
import { Pager, pageSlice, parsePage } from "@/components/pager";
import Link from "next/link";
import { addKeywords, autoAssignTargetPages, setKeywordIdea, trackQuery } from "@/app/actions/seo";
import { ActionForm, FieldError, SubmitButton } from "@/components/action-form";
import { FilterGroup, FilterRow } from "@/components/filters";
import { Badge, Card, CardBody, CardHeader, EmptyState, Label, PageHeader } from "@/components/ui";
import { requireUser, roleAtLeast } from "@/lib/auth";
import { preliminaryNote, fmtInt, fmtPos } from "@/lib/format";
import { PERIODS, parseFilters, periodRange } from "@/lib/periods";
import { isoDate } from "@/lib/seo/dates";
import { GAP_BIG, GAP_MIN_IMPRESSIONS, rankGap, type RankGap } from "@/lib/seo/rank-gap";
import { RANK_DEPTH_PAGES } from "@/lib/serp/serper";

export const metadata: Metadata = { title: "Keywords & rankings" };

interface Row {
  id: string; keyword: string; locale: string; intent: string | null; cluster: string | null; tracked: boolean; source: string;
  target_path: string | null; search_volume: number | null; difficulty: number | null;
  gsc_clicks: number | null; gsc_impressions: number | null; gsc_position: number | null;
  rank: number | null; rank_checked_on: string | null; rank_prev: number | null;
  metrics_source: string | null;
}

interface Compare {
  keyword_id: string; local_pack_shown: boolean | null; local_pack_position: number | null; local_pack_top: string[];
  gsc_desktop_position: number | null; gsc_desktop_impressions: number | null; gsc_mobile_position: number | null; gsc_mobile_impressions: number | null;
}

interface Idea { id: string; keyword: string; locale: string; source: string; market: string | null; avg_monthly_searches: number | null; difficulty: number | null }

function VolumeCell({ r }: { r: Row }) {
  if (r.search_volume == null) return <span className="text-ink-400">–</span>;
  const google = r.metrics_source?.startsWith("google_ads");
  return (
    <span className="inline-flex flex-col items-end" title={google ? "Average monthly searches in the UAE, Google Ads Keyword Planner (measured before Moz took over; Moz refreshes it within 30 days)" : `Monthly volume estimate from Moz${r.metrics_source?.includes(":") ? ` (${r.metrics_source.split(":")[1]} market)` : ""}`}>
      <span>{fmtInt(r.search_volume)}</span>
      <span className="text-[10px] uppercase tracking-wide text-ink-400">{google ? "Google" : "Moz"}</span>
    </span>
  );
}

const VIEWS = [{ key: "tracked", label: "Tracked" }, { key: "all", label: "All keywords" }] as const;
type TargetFilter = "any" | "missing";

function RankCell({ rank, prev, checked }: { rank: number | null; prev: number | null; checked: string | null }) {
  if (!checked) return <span className="text-ink-400">–</span>;
  if (rank == null) return <span className="whitespace-nowrap text-xs text-ink-500">not in top {RANK_DEPTH_PAGES * 10}</span>;
  const diff = prev == null ? null : prev - rank; // positive = moved up
  return (
    <span className="inline-flex flex-col items-end">
      <span className="font-medium tabular-nums text-ink-900">#{rank}</span>
      {diff ? <span className={`text-[11px] tabular-nums ${diff > 0 ? "text-success" : "text-error"}`}>{diff > 0 ? "▲" : "▼"} {Math.abs(diff)} in 7d</span> : null}
    </span>
  );
}

function MapPackCell({ c, checked }: { c: Compare | undefined; checked: boolean }) {
  if (!checked || !c || c.local_pack_shown == null) return <span className="text-ink-400">–</span>;
  if (!c.local_pack_shown) return <span className="whitespace-nowrap text-xs text-ink-500">no map pack</span>;
  const top = c.local_pack_top.length ? `Top 3 in the map pack: ${c.local_pack_top.join(" · ")}` : undefined;
  if (c.local_pack_position == null) return <span className="whitespace-nowrap text-xs text-warning" title={top}>not in top 3</span>;
  return <span className={`font-medium tabular-nums ${c.local_pack_position <= 3 ? "text-success" : "text-ink-900"}`} title={top}>#{c.local_pack_position}</span>;
}

const devicePos = (pos: number | null, impr: number | null) => pos == null || !Number(impr) ? null : Number(pos);

function DeviceCell({ c }: { c: Compare | undefined }) {
  const d = devicePos(c?.gsc_desktop_position ?? null, c?.gsc_desktop_impressions ?? null);
  const m = devicePos(c?.gsc_mobile_position ?? null, c?.gsc_mobile_impressions ?? null);
  if (d == null && m == null) return <span className="text-ink-400">–</span>;
  return (
    <span className="inline-flex flex-col items-end whitespace-nowrap text-xs tabular-nums text-ink-700">
      <span title={`Desktop: ${fmtInt(Number(c?.gsc_desktop_impressions ?? 0))} impressions`}>desktop {d == null ? "–" : d.toFixed(1)}</span>
      <span title={`Mobile: ${fmtInt(Number(c?.gsc_mobile_impressions ?? 0))} impressions`} className={d != null && m != null && m - d >= 5 ? "font-medium text-warning" : undefined}>
        mobile {m == null ? "–" : m.toFixed(1)}
      </span>
    </span>
  );
}

function GapCell({ gap }: { gap: RankGap | null }) {
  if (!gap) return <span className="text-ink-400">–</span>;
  const label = gap.diff == null ? "not found" : `${gap.diff > 0 ? "+" : ""}${gap.diff.toFixed(0)}`;
  return <span title={gap.text} className={gap.big ? "whitespace-nowrap rounded bg-amber-100 px-1.5 py-0.5 text-xs font-medium text-warning" : "text-xs tabular-nums text-ink-500"}>{label}</span>;
}

/** The tracker's latest rank against Search Console's desktop average (all devices when there is no device split yet). */
function gapFor(r: Row, c: Compare | undefined): RankGap | null {
  const desktop = devicePos(c?.gsc_desktop_position ?? null, c?.gsc_desktop_impressions ?? null);
  return rankGap({ rank: r.rank, checked: !!r.rank_checked_on, depth: RANK_DEPTH_PAGES * 10,
    gscPosition: desktop ?? (r.gsc_position == null ? null : Number(r.gsc_position)),
    gscImpressions: desktop != null ? Number(c?.gsc_desktop_impressions ?? 0) : Number(r.gsc_impressions ?? 0) });
}

export default async function KeywordsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { supabase, profile } = await requireUser();
  const canEdit = roleAtLeast(profile?.role, "editor");
  const sp = await searchParams;
  const f = parseFilters(sp);
  const view = sp.view === "all" ? "all" : "tracked";
  const { data: range } = await supabase.rpc("google_data_range");
  const rg = (range ?? {}) as { gsc_last?: string | null; gsc_incomplete_from?: string | null };
  const last = rg.gsc_last ?? isoDate(new Date());
  const { from, to } = periodRange(f.period, last);

  const [{ data: rows }, { data: topQueries }, { data: ideaRows, count: ideaCount }, { data: compareRows }] = await Promise.all([
    supabase.rpc("keyword_overview", { p_from: from, p_to: to }),
    supabase.rpc("gsc_top_queries", { p_from: from, p_to: to, p_locale: null, p_limit: 60 }),
    supabase.from("keyword_ideas").select("id, keyword, locale, source, market, avg_monthly_searches, difficulty", { count: "exact" })
      .eq("status", "new").eq("source", "moz").order("avg_monthly_searches", { ascending: false, nullsFirst: false }).limit(15),
    supabase.rpc("keyword_rank_compare", { p_from: from, p_to: to }),
  ]);
  const compare = new Map(((compareRows ?? []) as Compare[]).map((c) => [c.keyword_id, c]));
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
  const gaps = new Map(all.map((r) => [r.id, gapFor(r, compare.get(r.id))]));
  const mismatches = all.filter((r) => r.tracked && gaps.get(r.id)?.big);
  const packChecked = all.filter((r) => r.tracked && compare.get(r.id)?.local_pack_shown != null);
  const packShown = packChecked.filter((r) => compare.get(r.id)?.local_pack_shown);
  const packTop3 = packShown.filter((r) => (compare.get(r.id)?.local_pack_position ?? 99) <= 3);
  const suggestions = ((topQueries ?? []) as { query: string; locale: string; impressions: number; clicks: number; avg_position: number }[])
    .filter((q) => !known.has(`${q.query.toLowerCase()}|${q.locale}`)).slice(0, 12);

  return (
    <>
      <PageHeader title="Keywords & rankings"
        description="Your keyword library: Search Console clicks and position for each keyword, daily Google rankings in Dubai, and Moz search volume and difficulty." />
      <FilterRow note={`Search Console figures for ${from} – ${to}${preliminaryNote(rg.gsc_incomplete_from, to) ? " (latest days preliminary)" : ""}`}>
        <FilterGroup basePath="/keywords" param="view" options={VIEWS} current={view} params={base} label="Keywords to show" />
        <FilterGroup basePath="/keywords" param="period" options={PERIODS} current={f.period} params={base} label="Period" />
      </FilterRow>

      {view === "tracked" && (mismatches.length > 0 || packChecked.length > 0) && (
        <Card className="mb-6" id="gap">
          <CardHeader title="Search Console vs the Dubai rank check"
            description={`Both are real figures. The Dubai check is one Google search a day from Dubai (desktop); Search Console is the average over all real searches in ${from} – ${to}, from every location. A gap of ${GAP_BIG} or more places (with at least ${GAP_MIN_IMPRESSIONS} impressions) is flagged: usually the keyword is searched outside Dubai, a different page of the site ranks, or the position moved during the period.`} />
          <CardBody className="space-y-3">
            <p className="text-sm text-ink-700">
              Map pack (Dubai, latest check): shown for <strong>{packShown.length}</strong> of {packChecked.length} tracked keyword(s); you are in the top 3 for <strong>{packTop3.length}</strong>.
            </p>
            {mismatches.length ? (
              <ul className="divide-y divide-ink-100 text-sm">
                {mismatches.slice(0, 10).map((r) => (
                  <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                    <Link href={`/keywords/${r.id}`} className="font-medium text-ink-900 hover:text-red-700"><bdi>{r.keyword}</bdi></Link>
                    <span className="text-xs text-warning">{gaps.get(r.id)?.text}</span>
                  </li>
                ))}
              </ul>
            ) : <p className="text-sm text-ink-500">No big mismatches between the Dubai check and Search Console.</p>}
          </CardBody>
        </Card>
      )}

      <div className="grid gap-6 xl:grid-cols-3">
        <Card className="xl:col-span-3">
          <CardHeader title={view === "tracked" ? `Tracked keywords (${list.length})` : `All keywords (${list.length})`}
            description="Dubai rank = latest daily Google check from Dubai (desktop; Serper has no mobile results). Map pack = your place in Google's local pack on that search. Search Console = average position on desktop and mobile (actual searches, all locations). Gap = Dubai rank minus Search Console's desktop average. Target page = the page that should rank for the keyword."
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
              <table className="w-full min-w-[960px] text-sm">
                <thead className="border-b border-ink-100 text-xs uppercase tracking-wide text-ink-500">
                  <tr>
                    <th className="px-3 py-2.5 text-start font-medium">Keyword</th>
                    <th className="px-3 py-2.5 text-end font-medium">Dubai rank</th>
                    <th className="px-3 py-2.5 text-end font-medium">Map pack</th>
                    <th className="px-3 py-2.5 text-end font-medium">GSC pos.</th>
                    <th className="px-3 py-2.5 text-end font-medium" title="By device, from Search Console">GSC by device</th>
                    <th className="px-3 py-2.5 text-end font-medium" title="Dubai rank minus Search Console's desktop average position">Gap</th>
                    <th className="px-3 py-2.5 text-end font-medium">GSC clicks</th>
                    <th className="px-3 py-2.5 text-end font-medium" title="Average monthly searches">Volume</th>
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
                      <td className="px-3 py-2 text-end"><MapPackCell c={compare.get(r.id)} checked={!!r.rank_checked_on} /></td>
                      <td className="px-3 py-2 text-end tabular-nums text-ink-700">{fmtPos(r.gsc_position)}</td>
                      <td className="px-3 py-2 text-end"><DeviceCell c={compare.get(r.id)} /></td>
                      <td className="px-3 py-2 text-end"><GapCell gap={gaps.get(r.id) ?? null} /></td>
                      <td className="px-3 py-2 text-end tabular-nums text-ink-700">{r.gsc_clicks == null ? "–" : fmtInt(r.gsc_clicks)}</td>
                      <td className="px-3 py-2 text-end tabular-nums text-ink-700"><VolumeCell r={r} /></td>
                      <td className="px-3 py-2 text-end tabular-nums text-ink-700">{r.difficulty == null ? "–" : Math.round(Number(r.difficulty))}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <Pager basePath="/keywords" params={base} page={pg.page} total={list.length} label="keywords" />
          </CardBody>
        </Card>

        <div className="grid gap-6 xl:col-span-3 xl:grid-cols-3">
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
            <CardHeader title="Keyword ideas from Moz" description={`Related searches Moz suggests for your tracked keywords, with Moz's monthly volume and difficulty${ideaCount ? ` (${ideaCount} new)` : ""}`} />
            <CardBody>
              {!ideas.length ? (
                <EmptyState title="No ideas yet">They arrive with the weekly Moz job (moz_weekly) for your tracked keywords.</EmptyState>
              ) : (
                <ul className="divide-y divide-ink-100">
                  {ideas.map((i) => (
                    <li key={i.id} className="flex items-center gap-2 py-2">
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm text-ink-900"><bdi>{i.keyword}</bdi> <span className="text-xs text-ink-400">{i.locale.toUpperCase()}</span></p>
                        <p className="text-xs text-ink-500">
                          {i.avg_monthly_searches == null ? "–" : fmtInt(i.avg_monthly_searches)} searches/month
                          {i.difficulty != null ? ` · difficulty ${Math.round(Number(i.difficulty))}` : ""}
                          {` · ${i.source === "moz" ? `Moz${i.market ? `, ${i.market}` : ""}` : "Google Ads, UAE"}`}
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
