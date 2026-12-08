import type { Metadata } from "next";
import Link from "next/link";
import { CircleAlert, CircleCheck, CircleDashed } from "lucide-react";
import { FilterGroup, FilterRow } from "@/components/filters";
import { Pager, pageRange, parsePage } from "@/components/pager";
import { NoDataYet } from "@/components/no-data";
import { RefreshControl } from "@/components/refresh-control";
import { Badge, Card, CardBody, CardHeader, EmptyState, PageHeader, Stat } from "@/components/ui";
import { runTaskNow } from "@/app/actions/settings";
import { ActionForm, SubmitButton } from "@/components/action-form";
import { requireUser, roleAtLeast } from "@/lib/auth";
import { classifyIndexState } from "@/lib/seo/index-submit";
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
  const { supabase, profile } = await requireUser();
  const isAdmin = roleAtLeast(profile?.role, "admin");
  const sp = await searchParams;
  const view = VIEWS.find((v) => v.key === sp.view)?.key ?? "problems";
  const { data } = await supabase.rpc("indexing_overview");
  const o = data as Overview | null;

  const header = <PageHeader title="Sitemap & indexing" description="Every page in the sitemap, its English/Arabic counterpart and its Google index status (URL Inspection API)."
    action={roleAtLeast(profile?.role, "editor") ? <RefreshControl module="indexing" /> : undefined} />;
  if (!o || (!o.in_sitemap && !o.last_snapshot)) return <>{header}<NoDataYet source="sitemap" task="index_inspection" /></>;

  let query = supabase.from("seo_pages")
    .select("id, url, path, locale, page_type, index_verdict, index_coverage_state, last_inspected_at, alternate_page_id", { count: "exact" })
    .eq("in_sitemap", true).is("removed_at", null);
  if (view === "problems") query = query.not("index_verdict", "is", null).neq("index_verdict", "PASS");
  if (view === "unpaired") query = query.is("alternate_page_id", null);
  if (view === "uninspected") query = query.is("last_inspected_at", null);
  const page = parsePage(sp);
  const { from: rowFrom, to: rowTo } = pageRange(page);
  const [{ data: pages, count: total }, { data: subs }, { data: settings }] = await Promise.all([
    query.order("path").range(rowFrom, rowTo),
    supabase.from("index_submissions").select("page_id, url, channel, status, message, run_id, submitted_at").order("submitted_at", { ascending: false }).limit(2000),
    supabase.from("seo_settings").select("gsc_site_url").maybeSingle(),
  ]);
  // Google's own inspection link, from each problem page's latest URL Inspection result
  const inspectLinks = new Map<string, string>();
  if (view === "problems" && pages?.length) {
    const { data: hist } = await supabase.from("index_status_history").select("page_id, link:raw->>inspectionResultLink, inspected_at")
      .in("page_id", pages.map((p) => p.id)).order("inspected_at", { ascending: false }).limit(5000);
    for (const h of (hist ?? []) as unknown as { page_id: string; link: string | null }[]) {
      if (!inspectLinks.has(h.page_id) && h.link?.startsWith("https://search.google.com/")) inspectLinks.set(h.page_id, h.link);
    }
  }
  type Sub = { page_id: string | null; url: string; channel: string; status: string; message: string | null; run_id: string | null; submitted_at: string };
  const subRows = (subs ?? []) as Sub[];
  const lastSent = new Map<string, string>();
  for (const r of subRows) if (r.page_id && r.status === "sent" && !lastSent.has(r.page_id)) lastSent.set(r.page_id, r.submitted_at);
  const lastSitemap = subRows.find((r) => r.channel === "google_sitemap");
  const lastIndexNow = subRows.find((r) => r.channel === "indexnow");
  const lastIndexNowRun = lastIndexNow ? subRows.filter((r) => r.channel === "indexnow" && r.run_id === lastIndexNow.run_id) : [];
  const { data: unindexed } = await supabase.from("seo_pages").select("index_verdict, index_coverage_state")
    .eq("in_sitemap", true).is("removed_at", null).not("index_verdict", "is", null).neq("index_verdict", "PASS").limit(10000);
  const fixCount = (unindexed ?? []).filter((p) => classifyIndexState(p.index_coverage_state, p.index_verdict).action === "fix").length;
  const gscProperty = settings?.gsc_site_url ?? null;
  // Search Console's inspection page needs the link Google returns with each URL Inspection result (its "id" is a
  // token, not the page address); pages not re-inspected since this was added fall back to the property overview.
  const overviewLink = gscProperty ? `https://search.google.com/search-console?resource_id=${encodeURIComponent(gscProperty)}` : null;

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
                {o.not_in_sitemap_with_clicks} URL(s) not in the sitemap appeared in Google search in the last 30 days.
                These are usually old addresses that now redirect; Google drops them over time if the redirects stay in place.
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

      <Card className="mt-6">
        <CardHeader title="Submit unindexed pages"
          description="Resubmits the sitemap to Google (Search Console API) and sends unindexed pages to IndexNow (Bing, Yandex and others). Pages with a problem on the page itself are not submitted until it is fixed."
          action={isAdmin ? (
            <ActionForm action={runTaskNow} className="flex flex-col items-end gap-1">
              <input type="hidden" name="task_key" value="index_submit" />
              <SubmitButton pendingText="Starting…">Submit now</SubmitButton>
            </ActionForm>
          ) : undefined} />
        <CardBody className="grid gap-4 text-sm sm:grid-cols-3">
          <div>
            <p className="text-xs uppercase tracking-wide text-ink-500">Not indexed</p>
            <p className="mt-1 text-ink-900"><span className="text-lg font-semibold tabular-nums">{fmtInt(o.not_indexed - fixCount)}</span> to submit · <span className="tabular-nums">{fmtInt(fixCount)}</span> need a fix first</p>
          </div>
          <div>
            <p className="text-xs uppercase tracking-wide text-ink-500">Google sitemap</p>
            <p className="mt-1 text-ink-900">{lastSitemap ? <>{lastSitemap.status === "sent" ? "Resubmitted" : <span className="text-error">Failed</span>} {formatDubai(lastSitemap.submitted_at)}</> : "Not submitted yet"}</p>
            {lastSitemap?.status === "failed" && <p className="mt-0.5 text-xs text-error">{lastSitemap.message}</p>}
          </div>
          <div>
            <p className="text-xs uppercase tracking-wide text-ink-500">IndexNow</p>
            <p className="mt-1 text-ink-900">{lastIndexNow ? <>{fmtInt(lastIndexNowRun.filter((r) => r.status === "sent").length)} page(s) sent {formatDubai(lastIndexNow.submitted_at)}</> : "Not sent yet"}</p>
            {lastIndexNow?.status === "failed" && <p className="mt-0.5 text-xs text-error">{lastIndexNow.message}</p>}
          </div>
          <p className="text-xs text-ink-500 sm:col-span-3">
            Google&apos;s Indexing API is not used: Google allows it only for job postings and livestreams, and using it for other pages can get access revoked.
            For an important page, use <b>Inspect</b> below and click &ldquo;Request indexing&rdquo; in Search Console (a few per day).
            {isAdmin ? " The job also runs daily at 07:30 Dubai when enabled in Settings; a page is re-sent at most once a week." : ""}
          </p>
        </CardBody>
      </Card>

      <div className="mt-6">
        <FilterRow note={`${(total ?? 0).toLocaleString("en")} page(s)`}>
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
                    {view === "problems" && <th className="px-4 py-2.5 text-start font-medium">What to do</th>}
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
                      <td className="px-4 py-2 text-xs text-ink-500">
                        {formatDubai(p.last_inspected_at)}
                        {lastSent.has(p.id) && <p className="mt-0.5">submitted {formatDubai(lastSent.get(p.id)!)}</p>}
                      </td>
                      {view === "problems" && (() => {
                        const a = classifyIndexState(p.index_coverage_state, p.index_verdict);
                        const link = inspectLinks.get(p.id) ?? null;
                        return (
                          <td className="max-w-sm px-4 py-2 text-xs">
                            <Badge tone={a.action === "fix" ? "warning" : "neutral"}>{a.action === "fix" ? `Fix: ${a.reason}` : "Submitted automatically"}</Badge>
                            <p className="mt-1 text-ink-600">{a.advice}</p>
                            {link ? <a href={link} target="_blank" rel="noreferrer" className="mt-1 inline-block font-medium text-red-700 hover:underline">Inspect in Search Console</a>
                              : overviewLink && <p className="mt-1"><a href={overviewLink} target="_blank" rel="noreferrer" className="font-medium text-red-700 hover:underline">Open Search Console</a>
                                <span className="text-ink-500"> and paste the address into “Inspect any URL” at the top. (A direct link appears after the next daily inspection.)</span></p>}
                          </td>
                        );
                      })()}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <Pager basePath="/indexing" params={{ view }} page={page} total={total ?? 0} label="pages" />
          </CardBody>
        </Card>
        <p className="mt-2 text-xs text-ink-500">
          Pages are re-inspected oldest first, up to 200 a day (adjustable via the <code>index_inspection</code> job). <Link href="/settings" className="text-red-700 hover:underline">Settings</Link>
        </p>
      </div>
    </>
  );
}
