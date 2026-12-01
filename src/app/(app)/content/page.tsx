import type { Metadata } from "next";
import Link from "next/link";
import { FilterGroup, FilterRow } from "@/components/filters";
import { NoDataYet } from "@/components/no-data";
import { Badge, Card, CardBody, EmptyState, PageHeader, Stat } from "@/components/ui";
import { requireUser } from "@/lib/auth";
import { CONTENT_CHECKS } from "@/lib/content-checks";
import { ctr, fmtInt, fmtPct, fmtPos } from "@/lib/format";
import { LOCALES, parseFilters, periodRange } from "@/lib/periods";

export const metadata: Metadata = { title: "Content optimisation" };

interface Row {
  page_id: string; path: string; url: string; locale: string; page_type: string; score: number; clicks: number; impressions: number;
  avg_position: number | null; top_query: string | null; failed: string[]; striking_missing: number;
}

const SORTS = [{ key: "opportunity", label: "Biggest opportunity" }, { key: "score", label: "Lowest score" }] as const;
const tone = (s: number) => (s >= 80 ? "success" : s >= 60 ? "warning" : "error") as "success" | "warning" | "error";

export default async function ContentPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { supabase } = await requireUser();
  const sp = await searchParams;
  const f = parseFilters(sp);
  const sort = sp.sort === "score" ? "score" : "opportunity";
  const { data: range } = await supabase.rpc("google_data_range");
  const last = (range as { gsc_last: string | null } | null)?.gsc_last;
  const header = <PageHeader title="Content optimisation" description="Each page is checked against the searches it actually gets in Google: is the main query in the title and H1, are near-page-1 queries covered, is the content deep enough, does it get clicked." />;
  if (!last) return <>{header}<NoDataYet source="Search Console" task="gsc_sync" /></>;

  const { from, to } = periodRange("3m", last);
  const { data } = await supabase.rpc("content_scores", { p_from: from, p_to: to });
  let rows = (data ?? []) as Row[];
  if (!rows.length) return <>{header}<NoDataYet source="audit" task="technical_audit" /></>;
  if (f.locale !== "all") rows = rows.filter((r) => r.locale === f.locale);
  // opportunity: impressions weighted by how much the score can still improve
  rows = [...rows].sort(sort === "score" ? (a, b) => a.score - b.score : (a, b) => b.impressions * (100 - b.score) - a.impressions * (100 - a.score));
  const avg = rows.length ? Math.round(rows.reduce((s, r) => s + r.score, 0) / rows.length) : 0;
  const counts = new Map<string, number>();
  rows.forEach((r) => r.failed.forEach((c) => counts.set(c, (counts.get(c) ?? 0) + 1)));
  const params = { lang: f.locale, sort };

  return (
    <>
      {header}
      <FilterRow note={`Search Console data ${from} – ${to}`}>
        <FilterGroup basePath="/content" param="sort" options={SORTS} current={sort} params={params} label="Sort" />
        <FilterGroup basePath="/content" param="lang" options={LOCALES} current={f.locale} params={params} label="Language" />
      </FilterRow>
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Stat label="Average score" value={`${avg} / 100`} hint={`${rows.length} pages`} />
        <Stat label="Pages under 60" value={fmtInt(rows.filter((r) => r.score < 60).length)} />
        <Stat label="Low click-through" value={fmtInt(counts.get("low_ctr") ?? 0)} hint="page 1 but few clicks" />
        <Stat label="Near-page-1 gaps" value={fmtInt(rows.reduce((s, r) => s + r.striking_missing, 0))} hint="queries ranking 4–20 not covered" />
      </div>

      <Card className="mt-6">
        <CardBody className="overflow-x-auto p-0">
          {!rows.length ? <div className="p-5"><EmptyState title="No pages" /></div> : (
            <table className="w-full min-w-[760px] text-sm">
              <thead className="border-b border-ink-100 text-xs uppercase tracking-wide text-ink-500">
                <tr>
                  <th className="px-3 py-2.5 text-start font-medium">Page</th>
                  <th className="px-3 py-2.5 text-end font-medium">Score</th>
                  <th className="px-3 py-2.5 text-end font-medium">Impr.</th>
                  <th className="px-3 py-2.5 text-end font-medium">CTR</th>
                  <th className="px-3 py-2.5 text-end font-medium">Pos.</th>
                  <th className="px-3 py-2.5 text-start font-medium">To improve</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ink-100">
                {rows.slice(0, 200).map((r) => (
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
        </CardBody>
      </Card>
      <p className="mt-2 text-xs text-ink-500">Open a page to write an AI improvement draft (English + Arabic). A proposed change goes to the Approval center and becomes a pull request on the website only after an admin approves it.</p>
    </>
  );
}
