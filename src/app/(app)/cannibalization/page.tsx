import type { Metadata } from "next";
import { Pager, pageSlice, parsePage } from "@/components/pager";
import Link from "next/link";
import { fixCannibalization } from "@/app/actions/cannibalization";
import { dismissCannibalization } from "@/app/actions/seo";
import { ActionForm, SubmitButton } from "@/components/action-form";
import { FilterGroup, FilterRow } from "@/components/filters";
import { NoDataYet } from "@/components/no-data";
import { FixedPagesNote, RefreshControl } from "@/components/refresh-control";
import { Badge, Card, CardBody, EmptyState, PageHeader } from "@/components/ui";
import { requireUser, roleAtLeast } from "@/lib/auth";
import { fmtInt, fmtLongDate, fmtPct, fmtPos } from "@/lib/format";
import { MAX_REFOCUS } from "@/lib/seo/cannibalization";
import { DUP_REASONS, duplicatePairs, loadDupPages, mergeAdvice, mergePlans, type DupPage, type MergePlan } from "@/lib/seo/duplicates";
import { FIX_IN_PROGRESS } from "@/lib/seo/fixes";
import { PERIODS, parseFilters, periodRange } from "@/lib/periods";

export const metadata: Metadata = { title: "Cannibalization" };

/** A query's fix that went live counts as settled once Search Console has this many days of data after it. */
const GSC_SETTLE_DAYS = 28;

interface Candidate {
  query_id: string; query: string; locale: string; impressions: number; clicks: number; page_count: number; top_share: number;
  severity: number; dismissed: boolean; dismissal_note: string | null;
  pages: { page_id: string; path: string; url: string; impressions: number; clicks: number; position: number; share: number }[];
}

interface Fix { query_id: string; primary_page_id: string | null; change_request_ids: string[]; notes: string[]; created_at: string }

export default async function CannibalizationPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { supabase, profile } = await requireUser();
  const canEdit = roleAtLeast(profile?.role, "editor");
  const sp = await searchParams;
  const f = parseFilters(sp);
  const { data: range } = await supabase.rpc("google_data_range");
  const last = (range as { gsc_last: string | null } | null)?.gsc_last;
  const header = <PageHeader title="Cannibalization" description="Search queries where two or more of your pages in the same language share Google's impressions, so they compete with each other instead of one page ranking strongly. An old URL that redirects counts as the page it reaches (old URLs with no live destination are on Technical audit → Duplicate URL clusters, where “Check old URLs now” updates where each one goes)."
    action={canEdit ? <RefreshControl module="cannibalization" /> : undefined} />;
  if (!last) return <>{header}<NoDataYet source="Search Console" task="gsc_sync" /></>;

  const { from, to } = periodRange(f.period === "7d" ? "28d" : f.period, last);
  const { data } = await supabase.rpc("cannibalization_candidates", { p_from: from, p_to: to, p_min_impressions: 50, p_min_share: 0.1 });
  // Queries whose fix is on its way, or went live too recently for Search Console to show the effect, are left out.
  const { data: recentFixes } = await supabase.from("cannibalization_fixes").select("query_id, change_request_ids, created_at")
    .order("created_at", { ascending: false }).limit(500);
  const latestFix = new Map<string, string[]>();
  for (const x of (recentFixes ?? []) as { query_id: string; change_request_ids: string[] }[]) if (!latestFix.has(x.query_id)) latestFix.set(x.query_id, x.change_request_ids);
  const fixCrIds = [...latestFix.values()].flat();
  const fixCrs = new Map<string, { status: string; verified_at: string | null }>();
  for (let i = 0; i < fixCrIds.length; i += 200) {
    const { data: c } = await supabase.from("change_requests").select("id, status, verified_at").in("id", fixCrIds.slice(i, i + 200));
    for (const x of (c ?? []) as { id: string; status: string; verified_at: string | null }[]) fixCrs.set(x.id, x);
  }
  const settleFrom = Date.parse(`${last}T00:00:00Z`) - GSC_SETTLE_DAYS * 86_400_000;
  const onItsWay = (qid: string) => {
    const ids = latestFix.get(qid);
    return !!ids?.length && ids.every((id) => {
      const c = fixCrs.get(id);
      return !!c && ((FIX_IN_PROGRESS as readonly string[]).includes(c.status) || (c.status === "verified" && !!c.verified_at && Date.parse(c.verified_at) > settleFrom));
    });
  };
  const all = (data ?? []) as Candidate[];
  const fixed = all.filter((r) => !r.dismissed && onItsWay(r.query_id))
    .map((r) => ({ key: r.query_id, path: r.query,
      label: latestFix.get(r.query_id)!.every((id) => fixCrs.get(id)?.status === "verified") ? "live, waiting for Search Console data" : "fix in progress" }));
  const rows = all.filter((r) => r.dismissed || !onItsWay(r.query_id));
  const open = rows.filter((r) => !r.dismissed);
  const periods = PERIODS.filter((p) => p.key !== "7d");
  const pg = pageSlice(rows, parsePage(sp), 20);

  // earlier fixes, their change requests, and the keyword library's target page for each query on this page
  const qids = pg.rows.map((r) => r.query_id);
  const [{ data: fixRows }, { data: kwRows }] = qids.length ? await Promise.all([
    supabase.from("cannibalization_fixes").select("query_id, primary_page_id, change_request_ids, notes, created_at").in("query_id", qids).order("created_at", { ascending: false }),
    supabase.from("seo_keywords").select("normalized, locale, target_page_id").in("normalized", pg.rows.map((r) => r.query.toLowerCase())).not("target_page_id", "is", null),
  ]) : [{ data: [] }, { data: [] }];
  const fixes = new Map<string, Fix>();
  for (const x of (fixRows ?? []) as Fix[]) if (!fixes.has(x.query_id)) fixes.set(x.query_id, x);
  const crIds = [...fixes.values()].flatMap((x) => x.change_request_ids);
  const { data: crRows } = crIds.length ? await supabase.from("change_requests").select("id, title, status").in("id", crIds) : { data: [] };
  const crs = new Map(((crRows ?? []) as { id: string; title: string; status: string }[]).map((c) => [c.id, c]));
  // competing pages that are duplicates of each other: dismissing is blocked and a 301 + merge is recommended instead
  const dupPages = await loadDupPages(supabase, pg.rows.flatMap((r) => r.pages.map((p) => p.page_id))).catch(() => [] as DupPage[]);
  const dupById = new Map(dupPages.map((p) => [p.id, p]));
  const merges = new Map<string, MergePlan[]>();
  for (const r of pg.rows) {
    const own = r.pages.map((p) => dupById.get(p.page_id)).filter((p): p is DupPage => !!p);
    const pairs = duplicatePairs(own);
    if (pairs.length) merges.set(r.query_id, mergePlans(own, pairs, new Map(r.pages.map((p) => [p.page_id, Number(p.impressions)]))));
  }
  const targets = new Map(((kwRows ?? []) as { normalized: string; locale: string; target_page_id: string }[]).map((k) => [`${k.normalized}|${k.locale}`, k.target_page_id]));

  return (
    <>
      {header}
      <FilterRow note={`${open.length} open · ${rows.length - open.length} dismissed · queries with 50+ impressions, pages with 10%+ share`}>
        <FilterGroup basePath="/cannibalization" param="period" options={periods} current={f.period === "7d" ? "28d" : f.period} params={{ period: f.period }} label="Period" />
      </FilterRow>
      <FixedPagesNote items={fixed} what="query" />
      {!rows.length ? <Card><CardBody><EmptyState title="No cannibalization found">Each query in this period is dominated by one page.</EmptyState></CardBody></Card> : (
        <div className="space-y-4">
          {pg.rows.map((r) => (
            <Card key={r.query_id} className={r.dismissed ? "opacity-70" : ""}>
              <CardBody>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <p className="font-semibold text-ink-950"><bdi>{r.query}</bdi></p>
                    <p className="text-xs text-ink-500">
                      {fmtInt(r.impressions)} impressions · {fmtInt(r.clicks)} clicks · {r.page_count} pages compete · top page has {fmtPct(Number(r.top_share), 0)}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    {merges.has(r.query_id) && <Badge tone="error">duplicate pages</Badge>}
                    {r.dismissed ? <Badge>dismissed{r.dismissal_note ? `: ${r.dismissal_note}` : ""}</Badge>
                      : <Badge tone={r.severity >= 60 ? "error" : r.severity >= 35 ? "warning" : "neutral"}>severity {r.severity}</Badge>}
                  </div>
                </div>
                <ul className="mt-3 divide-y divide-ink-100 rounded-lg border border-ink-100 text-sm">
                  {r.pages.map((p) => (
                    <li key={p.page_id} className="flex flex-wrap items-center gap-3 px-3 py-2">
                      <a href={p.url} target="_blank" rel="noreferrer" className="min-w-0 flex-1 truncate text-ink-900 hover:text-red-700"><bdi>{p.path}</bdi></a>
                      <span className="w-40" aria-hidden>
                        <span className="block h-1.5 rounded-full bg-ink-100"><span className="block h-1.5 rounded-full bg-primary" style={{ width: `${Math.round(Number(p.share) * 100)}%` }} /></span>
                      </span>
                      <span className="w-12 text-end tabular-nums text-ink-700">{fmtPct(Number(p.share), 0)}</span>
                      <span className="w-24 text-end text-xs tabular-nums text-ink-500">pos. {fmtPos(p.position)}</span>
                      <span className="w-20 text-end text-xs tabular-nums text-ink-500">{fmtInt(p.clicks)} clicks</span>
                    </li>
                  ))}
                </ul>
                {merges.has(r.query_id) && (
                  <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-ink-800">
                    <p className="font-medium text-ink-900">Recommended: 301 redirect + merge</p>
                    <p className="mt-0.5 text-xs text-ink-600">
                      {r.dismissed ? "This search was dismissed earlier, but some" : "Some"} of these pages are the same page under different URLs, so this search cannot be dismissed as intended.
                      Keep one page, move anything unique into it and redirect the duplicates to it with a single 301 (English and Arabic together).
                    </p>
                    {merges.get(r.query_id)!.map((m) => (
                      <div key={m.keep.page_id} className="mt-2">
                        <p className="text-xs"><span className="font-medium text-ink-900">Keep</span> <bdi>{m.keep.path}</bdi></p>
                        <ul className="mt-1 space-y-1 text-xs">
                          {m.steps.map((st) => (
                            <li key={st.page_id}>
                              <bdi className="font-medium text-ink-900">{st.path}</bdi>: {mergeAdvice(st, m.keep.path)}
                              <span className="block text-ink-500">Why: {st.reasons.map((x) => DUP_REASONS[x]).join("; ")}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ))}
                    <p className="mt-2 text-xs">
                      <Link href="/technical#clusters" className="text-red-700 hover:underline">Technical audit → Duplicate URL clusters</Link> drafts one-hop 301s for old URLs as a change request.
                      Removing a live page is a website change made by hand, after which its old URL appears there too.
                    </p>
                  </div>
                )}
                {fixes.get(r.query_id) && (() => {
                  const fx = fixes.get(r.query_id)!;
                  const main = r.pages.find((p) => p.page_id === fx.primary_page_id);
                  return (
                    <div className="mt-3 rounded-lg bg-ink-50 px-3 py-2 text-xs text-ink-700">
                      <p className="font-medium text-ink-900">Fix drafted {fmtLongDate(fx.created_at.slice(0, 10))}{main ? <> · main page <bdi>{main.path}</bdi></> : null}</p>
                      {fx.change_request_ids.length ? (
                        <ul className="mt-1 space-y-0.5">
                          {fx.change_request_ids.map((id) => crs.get(id) && (
                            <li key={id}><Link href={`/approvals?cr=${id}`} className="text-red-700 hover:underline">{crs.get(id)!.title}</Link> <Badge>{crs.get(id)!.status.replace("_", " ")}</Badge></li>
                          ))}
                        </ul>
                      ) : <p className="mt-1">No change request was drafted.</p>}
                      {fx.notes.length > 0 && <ul className="mt-1 list-disc ps-4 text-ink-500">{fx.notes.map((n) => <li key={n}>{n}</li>)}</ul>}
                    </div>
                  );
                })()}
                {!r.dismissed && canEdit && (() => {
                  const target = targets.get(`${r.query.toLowerCase()}|${r.locale}`);
                  const preset = r.pages.find((p) => p.page_id === (fixes.get(r.query_id)?.primary_page_id ?? target))?.page_id ?? r.pages[0]?.page_id;
                  return (
                    <details className="group mt-3 rounded-lg border border-ink-100">
                      <summary className="cursor-pointer select-none px-3 py-2 text-sm font-medium text-ink-900 hover:bg-ink-50">{fixes.get(r.query_id) ? "Fix again" : "Fix this"}</summary>
                      <ActionForm action={fixCannibalization} className="space-y-3 border-t border-ink-100 px-3 py-3 text-sm">
                        <input type="hidden" name="query_id" value={r.query_id} />
                        {r.pages.map((p) => <input key={p.page_id} type="hidden" name="others" value={p.page_id} />)}
                        <fieldset>
                          <legend className="mb-1 text-xs font-medium text-ink-700">Which page should rank for <bdi>&ldquo;{r.query}&rdquo;</bdi>?</legend>
                          {r.pages.map((p) => (
                            <label key={p.page_id} className="flex items-center gap-2 py-0.5 text-sm text-ink-800">
                              <input type="radio" name="primary_page_id" value={p.page_id} defaultChecked={p.page_id === preset} className="size-4 accent-red-600" />
                              <bdi className="truncate">{p.path}</bdi>
                              <span className="text-xs text-ink-500">{fmtPct(Number(p.share), 0)} · pos. {fmtPos(p.position)}{p.page_id === target ? " · current target page" : ""}</span>
                            </label>
                          ))}
                        </fieldset>
                        <fieldset className="space-y-1">
                          <legend className="mb-1 text-xs font-medium text-ink-700">What to draft for the other pages</legend>
                          <label className="flex items-start gap-2 text-sm text-ink-800">
                            <input type="checkbox" name="links" defaultChecked className="mt-0.5 size-4 accent-red-600" />
                            <span>Link them to the chosen page, using the words of this search where they already appear (no wording changes)</span>
                          </label>
                          <label className="flex items-start gap-2 text-sm text-ink-800">
                            <input type="checkbox" name="refocus" defaultChecked className="mt-0.5 size-4 accent-red-600" />
                            <span>Rewrite their title, description and H1 with AI so they stop targeting this search (English + Arabic, up to {MAX_REFOCUS} pages, about a minute each)</span>
                          </label>
                        </fieldset>
                        <p className="text-xs text-ink-500">
                          The chosen page also becomes this search&apos;s target page in Keywords. Everything is drafted as change requests for the Approval center;
                          nothing changes on the website until it is approved. Merging or redirecting pages is not done here: do that by hand if two pages are really the same.
                        </p>
                        <SubmitButton pendingText="Drafting… (up to 2 minutes with AI)">Draft fix</SubmitButton>
                      </ActionForm>
                    </details>
                  );
                })()}
                {canEdit && (
                  <ActionForm action={dismissCannibalization} hideSuccess className="mt-3 flex flex-wrap items-center gap-2">
                        <input type="hidden" name="query_id" value={r.query_id} />
                        <input type="hidden" name="period" value={f.period === "7d" ? "28d" : f.period} />
                        {r.dismissed ? (
                          <><input type="hidden" name="undo" value="true" />
                            <SubmitButton variant="ghost" className="h-7 px-2 text-xs">Reopen</SubmitButton></>
                        ) : merges.has(r.query_id) ? (
                          <p className="text-xs text-ink-500">&ldquo;Dismiss as intended&rdquo; is not available for duplicate pages.</p>
                        ) : (
                          <><input name="note" placeholder="Why this is intended (optional)" aria-label="Reason" className="h-8 w-64 rounded-lg border border-ink-200 px-2 text-xs" />
                            <SubmitButton variant="secondary" className="h-8 px-2.5 text-xs">Dismiss as intended</SubmitButton></>
                        )}
                  </ActionForm>
                )}
              </CardBody>
            </Card>
          ))}
          {rows.length > 20 && <Card><Pager basePath="/cannibalization" params={{ period: f.period }} page={pg.page} total={rows.length} size={20} label="queries" className="border-t-0" /></Card>}
        </div>
      )}
    </>
  );
}
