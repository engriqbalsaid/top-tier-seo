import type { Metadata } from "next";
import { Pager, pageSlice, parsePage } from "@/components/pager";
import { dismissCannibalization } from "@/app/actions/seo";
import { ActionForm, SubmitButton } from "@/components/action-form";
import { FilterGroup, FilterRow } from "@/components/filters";
import { NoDataYet } from "@/components/no-data";
import { Badge, Card, CardBody, EmptyState, PageHeader } from "@/components/ui";
import { requireUser, roleAtLeast } from "@/lib/auth";
import { fmtInt, fmtPct, fmtPos } from "@/lib/format";
import { PERIODS, parseFilters, periodRange } from "@/lib/periods";

export const metadata: Metadata = { title: "Cannibalization" };

interface Candidate {
  query_id: string; query: string; locale: string; impressions: number; clicks: number; page_count: number; top_share: number;
  severity: number; dismissed: boolean; dismissal_note: string | null;
  pages: { page_id: string; path: string; url: string; impressions: number; clicks: number; position: number; share: number }[];
}

export default async function CannibalizationPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { supabase, profile } = await requireUser();
  const canEdit = roleAtLeast(profile?.role, "editor");
  const sp = await searchParams;
  const f = parseFilters(sp);
  const { data: range } = await supabase.rpc("google_data_range");
  const last = (range as { gsc_last: string | null } | null)?.gsc_last;
  const header = <PageHeader title="Cannibalization" description="Search queries where two or more of your pages in the same language share Google's impressions, so they compete with each other instead of one page ranking strongly." />;
  if (!last) return <>{header}<NoDataYet source="Search Console" task="gsc_sync" /></>;

  const { from, to } = periodRange(f.period === "7d" ? "28d" : f.period, last);
  const { data } = await supabase.rpc("cannibalization_candidates", { p_from: from, p_to: to, p_min_impressions: 50, p_min_share: 0.1 });
  const rows = (data ?? []) as Candidate[];
  const open = rows.filter((r) => !r.dismissed);
  const periods = PERIODS.filter((p) => p.key !== "7d");
  const pg = pageSlice(rows, parsePage(sp), 20);

  return (
    <>
      {header}
      <FilterRow note={`${open.length} open · ${rows.length - open.length} dismissed · queries with 50+ impressions, pages with 10%+ share`}>
        <FilterGroup basePath="/cannibalization" param="period" options={periods} current={f.period === "7d" ? "28d" : f.period} params={{ period: f.period }} label="Period" />
      </FilterRow>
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
                {!r.dismissed && (
                  <p className="mt-2 text-xs text-ink-500">
                    Usually fixed by making one page the clear target (strengthen it, link to it from the other with this phrase as the anchor) or by
                    refocusing the other page on a different query. Content suggestions arrive in phase 4.
                  </p>
                )}
                {canEdit && (
                  <ActionForm action={dismissCannibalization} hideSuccess className="mt-3 flex flex-wrap items-center gap-2">
                        <input type="hidden" name="query_id" value={r.query_id} />
                        {r.dismissed ? (
                          <><input type="hidden" name="undo" value="true" />
                            <SubmitButton variant="ghost" className="h-7 px-2 text-xs">Reopen</SubmitButton></>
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
