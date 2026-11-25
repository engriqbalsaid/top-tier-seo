import type { Metadata } from "next";
import Link from "next/link";
import { CircleAlert, CircleCheck, CircleDashed } from "lucide-react";
import { FilterGroup, FilterRow } from "@/components/filters";
import { NoDataYet } from "@/components/no-data";
import { Badge, Card, CardBody, CardHeader, EmptyState, PageHeader, Stat } from "@/components/ui";
import { requireUser } from "@/lib/auth";
import { fmtInt } from "@/lib/format";
import { formatDubai } from "@/lib/utils";

export const metadata: Metadata = { title: "Sitemap & indexing" };

interface Overview {
  in_sitemap: number; en: number; ar: number; inspected: number; indexed: number; not_indexed: number; missing_pair: number;
  not_in_sitemap_with_clicks: number; by_coverage: { state: string; count: number }[];
  last_snapshot: { fetched_at: string; url_count: number; added: string[]; removed: string[] } | null;
}

const VIEWS = [
  { key: "problems", label: "Not indexed" },
  { key: "unpaired", label: "Missing EN/AR pair" },
  { key: "uninspected", label: "Not inspected yet" },
  { key: "all", label: "All pages" },
] as const;

// Plain-language labels for the URL Inspection verdicts (the coverage state underneath gives Google's detail).
const VERDICTS: Record<string, { label: string; tone: "success" | "warning" | "error" }> = {
  PASS: { label: "indexed", tone: "success" },
  PARTIAL: { label: "indexed with issues", tone: "warning" },
  NEUTRAL: { label: "not indexed", tone: "error" },
  FAIL: { label: "error", tone: "error" },
};

function VerdictBadge({ verdict }: { verdict: string | null }) {
  if (!verdict) return <Badge><CircleDashed className="me-1 size-3" aria-hidden />not inspected</Badge>;
  const v = VERDICTS[verdict] ?? { label: verdict.toLowerCase(), tone: "warning" as const };
  const Icon = v.tone === "success" ? CircleCheck : CircleAlert;
  return <Badge tone={v.tone}><Icon className="me-1 size-3" aria-hidden />{v.label}</Badge>;
}

export default async function IndexingPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { supabase } = await requireUser();
  const sp = await searchParams;
  const view = VIEWS.find((v) => v.key === sp.view)?.key ?? "problems";
  const { data } = await supabase.rpc("indexing_overview");
  const o = data as Overview | null;

  const header = <PageHeader title="Sitemap & indexing" description="Every page in the sitemap, its English/Arabic counterpart and its Google index status (URL Inspection API)." />;
  if (!o || (!o.in_sitemap && !o.last_snapshot)) return <>{header}<NoDataYet source="sitemap" task="index_inspection" /></>;

  let query = supabase.from("seo_pages")
    .select("id, url, path, locale, page_type, index_verdict, index_coverage_state, last_inspected_at, alternate_page_id")
    .eq("in_sitemap", true).is("removed_at", null);
  if (view === "problems") query = query.not("index_verdict", "is", null).neq("index_verdict", "PASS");
  if (view === "unpaired") query = query.is("alternate_page_id", null);
  if (view === "uninspected") query = query.is("last_inspected_at", null);
  const { data: pages } = await query.order("path").limit(500);

  const snap = o.last_snapshot;
  return (
    <>
      {header}
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Stat label="Pages in sitemap" value={fmtInt(o.in_sitemap)} hint={`${fmtInt(o.en)} English · ${fmtInt(o.ar)} Arabic`} />
        <Stat label="Indexed" value={fmtInt(o.indexed)} hint={`of ${fmtInt(o.inspected)} inspected`} />
        <Stat label="Not indexed" value={fmtInt(o.not_indexed)} hint={o.not_indexed ? "see the list below" : "none found"} />
        <Stat label="Missing EN/AR pair" value={fmtInt(o.missing_pair)} hint="no hreflang counterpart in the sitemap" />
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-3">
        <Card>
          <CardHeader title="Latest sitemap check" description={snap ? formatDubai(snap.fetched_at) : "not fetched yet"} />
          <CardBody className="space-y-3 text-sm">
            {snap ? (
              <>
                <p className="text-ink-700">{fmtInt(snap.url_count)} URLs · <span className="text-success">+{snap.added.length} added</span> · <span className="text-error">−{snap.removed.length} removed</span></p>
                {[["Added", snap.added], ["Removed", snap.removed]].map(([label, list]) => (list as string[]).length > 0 && (
                  <details key={label as string}>
                    <summary className="cursor-pointer text-xs font-medium text-ink-600">{label as string} ({(list as string[]).length})</summary>
                    <ul className="mt-1 max-h-40 space-y-0.5 overflow-y-auto text-xs text-ink-600" dir="auto">
                      {(list as string[]).slice(0, 100).map((u) => <li key={u} className="truncate">{decodeURI(u)}</li>)}
                    </ul>
                  </details>
                ))}
              </>
            ) : <EmptyState title="No sitemap fetched yet" />}
            {o.not_in_sitemap_with_clicks > 0 && (
              <p className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-warning">
                {o.not_in_sitemap_with_clicks} page(s) received search clicks in the last 30 days but are not in the sitemap.
              </p>
            )}
          </CardBody>
        </Card>
        <Card className="lg:col-span-2">
          <CardHeader title="Index coverage" description="Google's coverage state for pages in the sitemap" />
          <CardBody>
            <ul className="divide-y divide-ink-100 text-sm">
              {o.by_coverage.map((c) => (
                <li key={c.state} className="flex justify-between gap-3 py-2">
                  <span className="text-ink-800">{c.state}</span>
                  <span className="tabular-nums text-ink-700">{fmtInt(c.count)}</span>
                </li>
              ))}
            </ul>
          </CardBody>
        </Card>
      </div>

      <div className="mt-6">
        <FilterRow note={`${pages?.length ?? 0} page(s)${(pages?.length ?? 0) === 500 ? " (first 500)" : ""}`}>
          <FilterGroup basePath="/indexing" param="view" options={VIEWS} current={view} params={{ view }} label="Pages to show" />
        </FilterRow>
        <Card>
          <CardBody className="overflow-x-auto p-0">
            {!pages?.length ? <div className="p-5"><EmptyState title="No pages in this view" /></div> : (
              <table className="w-full min-w-[640px] text-sm">
                <thead className="border-b border-ink-100 text-xs uppercase tracking-wide text-ink-500">
                  <tr>
                    <th className="px-4 py-2.5 text-start font-medium">Page</th>
                    <th className="px-4 py-2.5 text-start font-medium">Type</th>
                    <th className="px-4 py-2.5 text-start font-medium">Index status</th>
                    <th className="px-4 py-2.5 text-start font-medium">Last inspected</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-ink-100">
                  {pages.map((p) => (
                    <tr key={p.id} className="align-top hover:bg-ink-50">
                      <td className="px-4 py-2">
                        <a href={p.url} target="_blank" rel="noreferrer" className="block max-w-md truncate text-ink-900 hover:text-red-700" dir="auto" title={p.url}>
                          <Badge className="me-1.5">{p.locale.toUpperCase()}</Badge>{p.path}
                        </a>
                        {!p.alternate_page_id && <p className="mt-0.5 text-xs text-warning">No {p.locale === "en" ? "Arabic" : "English"} counterpart in the sitemap</p>}
                      </td>
                      <td className="px-4 py-2 text-ink-600">{p.page_type.replace("_", " ")}</td>
                      <td className="px-4 py-2">
                        <VerdictBadge verdict={p.index_verdict} />
                        {p.index_coverage_state && <p className="mt-0.5 text-xs text-ink-500">{p.index_coverage_state}</p>}
                      </td>
                      <td className="px-4 py-2 text-xs text-ink-500">{formatDubai(p.last_inspected_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </CardBody>
        </Card>
        <p className="mt-2 text-xs text-ink-500">
          Pages are re-inspected oldest first, up to 200 a day (adjustable via the <code>index_inspection</code> job). <Link href="/settings" className="text-red-700 hover:underline">Settings</Link>
        </p>
      </div>
    </>
  );
}
