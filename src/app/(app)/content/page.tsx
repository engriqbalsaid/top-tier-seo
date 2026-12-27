import type { Metadata } from "next";
import { Pager, pageSlice, parsePage } from "@/components/pager";
import Link from "next/link";
import { FilterGroup, FilterRow } from "@/components/filters";
import { LoadFailed, NoDataYet } from "@/components/no-data";
import { FixedPagesNote, RefreshControl } from "@/components/refresh-control";
import { parseSort, SortHeader } from "@/components/sort-header";
import { Badge, Card, CardBody, EmptyState, PageHeader, Stat } from "@/components/ui";
import { requireUser, roleAtLeast } from "@/lib/auth";
import { CONTENT_CHECKS } from "@/lib/content-checks";
import { ctr, fmtInt, fmtPct, fmtPos } from "@/lib/format";
import { LOCALES, parseFilters, periodRange } from "@/lib/periods";
import { pageFixes } from "@/lib/seo/fixes";

export const metadata: Metadata = { title: "Content optimisation" };

interface Row {
  page_id: string; path: string; url: string; locale: string; page_type: string; score: number; clicks: number; impressions: number;
  avg_position: number | null; top_query: string | null; failed: string[]; striking_missing: number;
}

const COLUMNS = ["opportunity", "page", "score", "impressions", "ctr", "position"] as const;
type Column = (typeof COLUMNS)[number];
const tone = (s: number) => (s >= 80 ? "success" : s >= 60 ? "warning" : "error") as "success" | "warning" | "error";

export default async function ContentPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { supabase, profile } = await requireUser();
  const sp = await searchParams;
  const f = parseFilters(sp);
  const { sort, dir } = parseSort<Column>(sp, COLUMNS, "opportunity", "desc");
  const { data: range } = await supabase.rpc("google_data_range");
  const last = (range as { gsc_last: string | null } | null)?.gsc_last;
  const header = <PageHeader title="Content optimisation" description="Each page is checked against the searches it actually gets in Google: is the main query in the title and H1, are near-page-1 queries covered, is the content deep enough, does it get clicked."
    action={roleAtLeast(profile?.role, "editor") ? <RefreshControl module="content" /> : undefined} />;
  if (!last) return <>{header}<NoDataYet source="Search Console" task="gsc_sync" /></>;

  const { from, to } = periodRange("3m", last);
  const [{ data, error }, fixes] = await Promise.all([supabase.rpc("content_scores", { p_from: from, p_to: to }), pageFixes(supabase, ["meta"])]);
  if (error) return <>{header}<LoadFailed what="content scores" message={error.message} /></>;
  let rows = (data ?? []) as Row[];
  if (!rows.length) return <>{header}<NoDataYet source="audit" task="technical_audit" /></>;
  // pages whose title/description change is on its way (or live but not re-checked) are left out until Refresh re-checks them
  const fixed = rows.filter((r) => fixes.hidden.has(r.page_id) && (f.locale === "all" || r.locale === f.locale))
    .map((r) => ({ key: r.page_id, path: r.path, label: fixes.hidden.get(r.page_id)!.label }));
  rows = rows.filter((r) => !fixes.hidden.has(r.page_id));
  if (f.locale !== "all") rows = rows.filter((r) => r.locale === f.locale);
  // opportunity: impressions weighted by how much the score can still improve. Pages without a value sort last.
  const value: Record<Column, (r: Row) => number | string | null> = {
    opportunity: (r) => Number(r.impressions) * (100 - r.score), page: (r) => r.path, score: (r) => r.score,
    impressions: (r) => Number(r.impressions), ctr: (r) => (Number(r.impressions) ? Number(r.clicks) / Number(r.impressions) : null),
    position: (r) => (r.avg_position == null ? null : Number(r.avg_position)),
  };
  const sign = dir === "asc" ? 1 : -1;
  rows = [...rows].sort((a, b) => {
    const x = value[sort](a), y = value[sort](b);
    if (x == null || y == null) return x == null ? (y == null ? 0 : 1) : -1;
    return (typeof x === "string" ? x.localeCompare(String(y)) : x - Number(y)) * sign;
  });
  const avg = rows.length ? Math.round(rows.reduce((s, r) => s + r.score, 0) / rows.length) : 0;
  const counts = new Map<string, number>();
  rows.forEach((r) => r.failed.forEach((c) => counts.set(c, (counts.get(c) ?? 0) + 1)));
  const params = { lang: f.locale, sort, dir };
  const pg = pageSlice(rows, parsePage(sp));
  const headerParams = { lang: f.locale };

  return (
    <>
      {header}
      <FilterRow note={<>Search Console data {from} – {to}{sort !== "opportunity" && <> · <Link href={`/content?lang=${f.locale}`} className="text-red-700 hover:underline">sort by biggest opportunity</Link></>}</>}>
        <FilterGroup basePath="/content" param="lang" options={LOCALES} current={f.locale} params={params} label="Language" />
      </FilterRow>
      <FixedPagesNote items={fixed} />
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-5">
        <Stat label="Average score" value={`${avg} / 100`} hint={`${rows.length} pages`} />
        <Stat label="Pages under 60" value={fmtInt(rows.filter((r) => r.score < 60).length)} />
        <Stat label="Low click-through" value={fmtInt(counts.get("low_ctr") ?? 0)} hint="page 1 but few clicks" />
        <Stat label="Duplicate or competing" value={fmtInt(rows.filter((r) => r.failed.includes("duplicate_content") || r.failed.includes("cannibalized")).length)}
          hint={`${fmtInt(counts.get("duplicate_content") ?? 0)} duplicate · ${fmtInt(counts.get("cannibalized") ?? 0)} cannibalised`} />
        <Stat label="Near-page-1 gaps" value={fmtInt(rows.reduce((s, r) => s + r.striking_missing, 0))} hint="queries ranking 4–20 not covered" />
      </div>

      <Card className="mt-6">
        <CardBody className="overflow-x-auto p-0">
          {!rows.length ? <div className="p-5"><EmptyState title="No pages" /></div> : (
            <table className="w-full min-w-[760px] text-sm">
              <thead className="border-b border-ink-100 text-xs uppercase tracking-wide text-ink-500">
                <tr>
                  <SortHeader label="Page" column="page" align="start" firstDir="asc" sort={sort} dir={dir} basePath="/content" params={headerParams} />
                  <SortHeader label="Score" column="score" firstDir="asc" sort={sort} dir={dir} basePath="/content" params={headerParams} />
                  <SortHeader label="Impr." column="impressions" sort={sort} dir={dir} basePath="/content" params={headerParams} />
                  <SortHeader label="CTR" column="ctr" firstDir="asc" sort={sort} dir={dir} basePath="/content" params={headerParams} />
                  <SortHeader label="Pos." column="position" firstDir="asc" sort={sort} dir={dir} basePath="/content" params={headerParams} />
                  <th className="px-3 py-2.5 text-start font-medium">To improve</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ink-100">
                {pg.rows.map((r) => (
                  <tr key={r.page_id} className="align-top hover:bg-ink-50">
                    <td className="px-3 py-2">
                      <Link href={`/content/${r.page_id}`} className="font-medium text-ink-900 hover:text-red-700"><Badge className="me-1.5">{r.locale.toUpperCase()}</Badge><bdi>{r.path}</bdi></Link>
                      {r.top_query && <p className="mt-0.5 text-xs text-ink-500">top query: <bdi>{r.top_query}</bdi></p>}
                    </td>
                    <td className="px-3 py-2 text-end"><Badge tone={tone(r.score)}>{r.score}</Badge></td>
                    <td className="px-3 py-2 text-end tabular-nums">{fmtInt(r.impressions)}</td>
                    <td className="px-3 py-2 text-end tabular-nums">{fmtPct(ctr(Number(r.clicks), Number(r.impressions)))}</td>
                    <td className="px-3 py-2 text-end tabular-nums">{fmtPos(r.avg_position)}</td>
                    <td className="max-w-xs px-3 py-2 text-xs text-ink-600">{r.failed.map((c) => CONTENT_CHECKS[c]?.label ?? c).join(" · ") || "–"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <Pager basePath="/content" params={params} page={pg.page} total={rows.length} label="pages" />
        </CardBody>
      </Card>
      <p className="mt-2 text-xs text-ink-500">Open a page to write an AI improvement draft (English + Arabic). A proposed change goes to the Approval center and becomes a pull request on the website only after an admin approves it.</p>
    </>
  );
}
