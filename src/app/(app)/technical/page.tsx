import type { Metadata } from "next";
import Link from "next/link";
import { draftMetaFix } from "@/app/actions/ai";
import { assignOldUrl, checkOldUrlsNow, proposeConsolidation } from "@/app/actions/consolidate";
import { ActionForm, SubmitButton } from "@/components/action-form";
import { Pager, pageRange, parsePage } from "@/components/pager";
import { CircleAlert, Info, TriangleAlert } from "lucide-react";
import { NoDataYet } from "@/components/no-data";
import { RefreshControl } from "@/components/refresh-control";
import { Badge, Card, CardBody, CardHeader, EmptyState, Input, PageHeader, Stat } from "@/components/ui";
import { ISSUE_INFO } from "@/lib/audit/analyze";
import { issueEditable, issueFixHelp, issueFixKind } from "@/lib/audit/issue-actions";
import { requireUser, roleAtLeast } from "@/lib/auth";
import { fmtInt } from "@/lib/format";
import { addDays } from "@/lib/seo/dates";
import { pageFixes } from "@/lib/seo/fixes";
import type { Cluster, MemberView } from "@/lib/seo/url-clusters";
import { loadClusters } from "@/lib/seo/url-clusters-data";
import { formatDubai } from "@/lib/utils";

export const metadata: Metadata = { title: "Technical audit" };

interface Overview {
  pages: number; audited: number; last_audit: string | null; critical: number; warning: number; info: number; pages_with_critical: number;
  by_code: { code: string; severity: "critical" | "warning" | "info"; pages: number }[];
  psi_tested: number; psi_avg: number | null; cwv_poor: number; duplicate_titles: number; duplicate_meta: number; orphans: number; broken_links: number;
  inspected?: number; google_duplicates?: number; old_urls?: number;
}
interface SiteIssues {
  duplicate_titles: { value: string; locale: string; paths: string[] }[]; duplicate_meta: { value: string; locale: string; paths: string[] }[];
  broken_links: { source: string; target: string; status: number; anchor: string | null }[];
  orphans: { path: string; locale: string; page_type: string }[]; hreflang_not_returned: { page: string; points_to: string }[];
}

const SEV = {
  critical: { tone: "error", Icon: CircleAlert, label: "critical" },
  warning: { tone: "warning", Icon: TriangleAlert, label: "warning" },
  info: { tone: "neutral", Icon: Info, label: "info" },
} as const;

function Sev({ s }: { s: keyof typeof SEV }) {
  const { tone, Icon, label } = SEV[s];
  return <Badge tone={tone}><Icon className="me-1 size-3" aria-hidden />{label}</Badge>;
}

const cwv = (v: number | null, good: number, poor: number, fmt: (n: number) => string) => {
  if (v == null) return <span className="text-ink-400">–</span>;
  const n = Number(v);
  return <span className={n > poor ? "font-medium text-error" : n > good ? "text-warning" : "text-success"}>{fmt(n)}</span>;
};

export default async function TechnicalPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { supabase, profile } = await requireUser();
  const sp = await searchParams;
  const { data } = await supabase.rpc("technical_overview");
  const o = data as Overview | null;
  const header = <PageHeader title="Technical audit" description="Every page in the sitemap is crawled weekly: status, redirects, indexing, canonical, hreflang, titles, headings, structured data, images, speed and near-duplicate text. Old URLs that still get Search Console impressions are checked too, and Google's chosen canonical comes from URL Inspection."
    action={roleAtLeast(profile?.role, "editor") ? <RefreshControl module="technical" /> : undefined} />;
  if (!o?.audited) return <>{header}<NoDataYet source="audit" task="technical_audit" /></>;

  const code = typeof sp.issue === "string" && ISSUE_INFO[sp.issue] ? sp.issue : null;
  const canEdit = roleAtLeast(profile?.role, "editor");
  const metaIssue = code !== null && issueFixKind(code) === "meta";
  const editable = code !== null && issueEditable(code);
  const aiReady = Boolean(process.env.ANTHROPIC_API_KEY);
  const page = parsePage(sp);
  const { from: rowFrom, to: rowTo } = pageRange(page);
  const [{ data: site }, { data: issuePages, count: issueTotal }, speed, fixes, clusterData] = await Promise.all([
    supabase.rpc("site_issues"),
    code ? supabase.from("audit_issues").select("id, page_id, details, first_seen_at, seo_pages(path, url, locale, title, meta_description, alternate_page_id)", { count: "exact" }).eq("issue_code", code).is("resolved_at", null)
      .order("first_seen_at", { ascending: false }).range(rowFrom, rowTo)
      : Promise.resolve({ data: null, count: null }),
    loadSpeed(supabase).catch(() => null),
    code ? pageFixes(supabase, ["meta", "internal_link"]) : null,
    loadClusters(supabase).catch(() => null),
  ]);
  const s = site as SiteIssues | null;

  return (
    <>
      {header}
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Stat label="Pages audited" value={`${fmtInt(o.audited)} / ${fmtInt(o.pages)}`} hint={`last crawl ${formatDubai(o.last_audit)}`} />
        <Stat label="Critical issues" value={fmtInt(o.critical)} hint={`on ${fmtInt(o.pages_with_critical)} page(s)`} />
        <Stat label="Warnings · info" value={`${fmtInt(o.warning)} · ${fmtInt(o.info)}`} />
        <Stat label="PageSpeed (mobile)" value={o.psi_avg == null ? "–" : `${o.psi_avg} / 100`} hint={`${o.psi_tested} page(s) tested · ${o.cwv_poor} with poor Core Web Vitals`} />
      </div>
      <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Stat label="Google: duplicate / other canonical (actual)" value={fmtInt(o.google_duplicates ?? 0)}
          hint={`sitemap pages where URL Inspection reports a duplicate or a different Google canonical · ${fmtInt(o.inspected ?? 0)} of ${fmtInt(o.pages)} inspected so far`} />
        <Stat label="Old URLs still in Google (actual)" value={fmtInt(o.old_urls ?? 0)}
          hint="not in the sitemap, with Search Console impressions in the last 28 days of data" />
      </div>

      <Card className="mt-6">
        <CardHeader title="Issues by type" description={`Select an issue to see the affected pages. Issues close automatically when a later crawl no longer finds them.${canEdit ? " Edit pages opens the affected pages with Fix with AI and Edit by hand; every edit goes to the Approval center first." : ""}`} />
        <CardBody className="overflow-x-auto p-0">
          {!o.by_code.length ? <div className="p-5"><EmptyState title="No page issues found" /></div> : (
            <table className="w-full min-w-[640px] text-sm">
              <tbody className="divide-y divide-ink-100">
                {o.by_code.map((c) => (
                  <tr key={c.code} className={c.code === code ? "bg-red-50/40" : "hover:bg-ink-50"}>
                    <td className="px-4 py-2.5"><Sev s={c.severity} /></td>
                    <td className="px-4 py-2.5">
                      <a href={`/technical?issue=${c.code}#pages`} className="font-medium text-ink-900 hover:text-red-700">{ISSUE_INFO[c.code]?.title ?? c.code}</a>
                      <p className="text-xs text-ink-500">{ISSUE_INFO[c.code]?.fix}</p>
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-end tabular-nums text-ink-800">{fmtInt(c.pages)} page(s)</td>
                    <td className="w-40 px-4 py-2.5 text-end">
                      {issueEditable(c.code) ? (
                        <a href={`/technical?issue=${c.code}#pages`}
                          className="inline-flex h-8 items-center whitespace-nowrap rounded-lg border border-ink-200 bg-white px-3 text-xs font-medium text-ink-700 hover:bg-ink-50">
                          {canEdit ? "Edit pages" : "View pages"}
                        </a>
                      ) : issueFixKind(c.code) === "redirect" ? (
                        <a href="#clusters" className="whitespace-nowrap text-xs font-medium text-red-700 hover:underline">Fix with a 301 ↓</a>
                      ) : issueFixKind(c.code) === "none" ? <span className="whitespace-nowrap text-xs text-ink-500">nothing to fix</span>
                        : <span className="whitespace-nowrap text-xs text-ink-500" title="Fixed in the website code or hosting, not in a page's text">code fix</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </CardBody>
      </Card>

      {code && (
        <Card className="mt-6" id="pages">
          <CardHeader title={`${ISSUE_INFO[code].title}: ${(issueTotal ?? 0).toLocaleString("en")} page(s)`}
            description={canEdit && !["code", "none"].includes(issueFixKind(code))
              ? `${ISSUE_INFO[code].fix} ${issueFixHelp(code, aiReady)}${editable ? " Either way you check it first, and it reaches the website only after approval." : ""}`
              : `${ISSUE_INFO[code].fix}${issueFixKind(code) === "code" ? ` ${issueFixHelp(code, aiReady)}` : ""}`} />
          <CardBody className="p-0">
            <ul className="divide-y divide-ink-100 text-sm">
              {(issuePages ?? []).map((i) => {
                const pg = i.seo_pages as unknown as { path: string; url: string; locale: string; title: string | null; meta_description: string | null; alternate_page_id: string | null } | null;
                const current = code.startsWith("title") ? pg?.title : pg?.meta_description;
                const openFix = fixes?.hidden.get(i.page_id);
                const d = (i.details ?? {}) as Record<string, unknown>;
                const googleCanonical = typeof d.google_canonical === "string" && /^https?:\/\//i.test(d.google_canonical) ? d.google_canonical : null;
                const similarTo = typeof d.similar_to === "string" ? d.similar_to : null;
                const details = Object.entries(d).filter(([k]) => !(k === "google_canonical" && googleCanonical) && !(k === "similar_to" && similarTo)).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(" → ") : String(v)}`).join(" · ");
                return (
                  <li key={i.id} className="flex flex-wrap items-start gap-3 px-4 py-2.5">
                    <div className="min-w-0 flex-1">
                      <a href={pg?.url} target="_blank" rel="noreferrer" className="text-ink-900 hover:text-red-700"><Badge className="me-1.5">{pg?.locale.toUpperCase()}</Badge><bdi>{pg?.path}</bdi></a>
                      {openFix && <Badge tone="brand" className="ms-2">fix {openFix.label}</Badge>}
                      {metaIssue && current && <p className="mt-0.5 text-xs text-ink-700" dir="auto">Now ({current.length} characters): <bdi>{current}</bdi></p>}
                      {googleCanonical && (
                        <p className="mt-0.5 break-all text-xs text-ink-700">Google chose: <a href={googleCanonical} target="_blank" rel="noreferrer" className="text-red-700 hover:underline" dir="auto"><bdi>{googleCanonical}</bdi></a></p>
                      )}
                      {similarTo && <p className="mt-0.5 break-all text-xs text-ink-700" dir="auto">Mostly the same text as <bdi>{similarTo}</bdi></p>}
                      {details && <p className="mt-0.5 break-all text-xs text-ink-500">{details}</p>}
                    </div>
                    {editable && canEdit && openFix && (
                      <Link href="/approvals" className="shrink-0 text-xs font-medium text-red-700 hover:underline">Change waiting in the Approval center →</Link>
                    )}
                    {editable && canEdit && !openFix && (pg?.alternate_page_id ? (
                      <div className="flex shrink-0 flex-wrap items-start gap-2">
                        {aiReady && (
                          <ActionForm action={draftMetaFix} className="flex max-w-xs flex-col items-end gap-1">
                            <input type="hidden" name="page_id" value={i.page_id} />
                            <input type="hidden" name="issue" value={code} />
                            <SubmitButton className="h-8 px-3 text-xs" pendingText={metaIssue ? "Writing… (about a minute)" : "Rewriting the page… (1–2 minutes)"}>Fix with AI</SubmitButton>
                          </ActionForm>
                        )}
                        <Link href={`/approvals?new=${i.page_id}${metaIssue ? `&lang=${pg.locale}` : ""}`}
                          className="inline-flex h-8 items-center rounded-lg border border-ink-200 bg-white px-3 text-xs font-medium text-ink-700 hover:bg-ink-50">Edit by hand</Link>
                      </div>
                    ) : <p className="shrink-0 text-xs text-ink-500">No linked {pg?.locale === "en" ? "Arabic" : "English"} page: English and Arabic change together.</p>)}
                  </li>
                );
              })}
            </ul>
            <Pager basePath="/technical" params={{ issue: code }} page={page} total={issueTotal ?? 0} label="pages" />
          </CardBody>
        </Card>
      )}

      {clusterData && <Clusters clusters={clusterData.clusters} unassigned={clusterData.unassigned} unchecked={clusterData.unchecked} canEdit={canEdit} />}

      <div className="mt-6 grid gap-6 xl:grid-cols-2">
        <SiteList title={`Duplicate titles (${s?.duplicate_titles.length ?? 0})`} description="Pages in the same language sharing a title compete with each other."
          items={(s?.duplicate_titles ?? []).map((d) => ({ key: d.value, main: d.value, sub: d.paths.join(" · ") }))} />
        <SiteList title={`Duplicate meta descriptions (${s?.duplicate_meta.length ?? 0})`} description="Write a unique description for each page."
          items={(s?.duplicate_meta ?? []).map((d) => ({ key: d.value, main: d.value, sub: d.paths.join(" · ") }))} />
        <SiteList title={`Broken internal links (${s?.broken_links.length ?? 0})`} description="Links from your pages to pages that return an error."
          items={(s?.broken_links ?? []).map((b, i) => ({ key: `${b.source}${b.target}${i}`, main: `${b.source} → ${b.target}`, sub: `HTTP ${b.status}${b.anchor ? ` · anchor "${b.anchor}"` : ""}` }))} />
        <SiteList title={`hreflang not returned (${s?.hreflang_not_returned.length ?? 0})`} description="A page names its other-language version, but that page does not point back."
          items={(s?.hreflang_not_returned ?? []).map((h, i) => ({ key: `${h.page}${i}`, main: h.page, sub: `points to ${h.points_to}, which does not link back` }))} />
      </div>

      <SpeedCard speed={speed} />
    </>
  );
}

interface SpeedRow {
  page_id: string; url: string; path: string; locale: string; impressions: number; tested_at: string | null; performance_score: number | null;
  lab_lcp_ms: number | null; lab_cls: number | null; lab_tbt_ms: number | null;
  field_scope: "url" | "origin" | null; field_lcp_ms: number | null; field_cls: number | null; field_inp_ms: number | null; field_category: string | null;
}

/** The top pages by Search Console impressions with their latest PageSpeed result (pagespeed_targets). */
async function loadSpeed(db: Awaited<ReturnType<typeof requireUser>>["supabase"]) {
  const { data: range } = await db.rpc("google_data_range");
  const last = (range as { gsc_last?: string | null } | null)?.gsc_last;
  if (!last) return null;
  const from = addDays(last, -27);
  const { data, error } = await db.rpc("pagespeed_targets", { p_from: from, p_to: last, p_limit: 50 });
  if (error) return null;
  return { rows: (data ?? []) as SpeedRow[], from, to: last };
}

const passes = (r: SpeedRow) => r.field_lcp_ms != null && Number(r.field_lcp_ms) <= 2500 && (r.field_cls == null || Number(r.field_cls) <= 0.1)
  && (r.field_inp_ms == null || Number(r.field_inp_ms) <= 200);

function SpeedCard({ speed }: { speed: { rows: SpeedRow[]; from: string; to: string } | null }) {
  const rows = speed?.rows ?? [];
  const tested = rows.filter((r) => r.tested_at);
  const own = tested.filter((r) => r.field_scope === "url");
  const site = tested.find((r) => r.field_scope === "origin");
  const labScores = tested.map((r) => r.performance_score).filter((v): v is number => v != null).map(Number);
  return (
    <Card className="mt-6" id="speed">
      <CardHeader title={`Speed of the top ${rows.length || 50} pages by impressions (mobile)`}
        description={speed ? `Pages with the most Search Console impressions ${speed.from} – ${speed.to}, tested weekly by the pagespeed job. Real users = actual Chrome visitors over 28 days (Chrome UX Report, 75th percentile); lab = one simulated test on a throttled phone, an estimate. Good: LCP ≤ 2.5 s, CLS ≤ 0.1, INP ≤ 200 ms.` : "Search Console data is needed to pick the top pages."} />
      {tested.length > 0 && (
        <div className="grid grid-cols-2 gap-4 border-b border-ink-100 p-4 lg:grid-cols-4">
          <Stat label="Tested" value={`${tested.length} / ${rows.length}`} hint="top pages with a result" />
          <Stat label="Pass Core Web Vitals (real users)" value={own.length ? `${own.filter(passes).length} / ${own.length}` : "–"}
            hint={`actual · ${own.length} page(s) have their own real-user data`} />
          <Stat label="Whole site (real users)" value={site ? `${((site.field_lcp_ms ?? 0) / 1000).toFixed(1)} s LCP` : "–"}
            hint={site ? `actual · CLS ${site.field_cls == null ? "–" : Number(site.field_cls).toFixed(2)} · INP ${site.field_inp_ms ?? "–"} ms` : "no site-wide data from Google"} />
          <Stat label="Lab score" value={labScores.length ? `${Math.round(labScores.reduce((a, b) => a + b, 0) / labScores.length)} / 100` : "–"} hint="estimate · average of one simulated test per page" />
        </div>
      )}
      <CardBody className="overflow-x-auto p-0">
        {!rows.length ? <div className="p-5"><EmptyState title="No pages yet">Run index_inspection and gsc_sync first.</EmptyState></div> : !tested.length
          ? <div className="p-5"><EmptyState title="No PageSpeed results yet">Run the pagespeed job (Settings → Scheduled jobs).</EmptyState></div> : (
          <table className="w-full min-w-[860px] text-sm">
            <thead className="border-b border-ink-100 text-xs uppercase tracking-wide text-ink-500">
              <tr>
                <th className="px-4 py-2.5 text-start font-medium">Page</th>
                <th className="px-4 py-2.5 text-end font-medium">Impr.</th>
                <th className="px-4 py-2.5 text-end font-medium" colSpan={4}>Real users (actual)</th>
                <th className="px-4 py-2.5 text-end font-medium" colSpan={2}>Lab test (estimate)</th>
                <th className="px-4 py-2.5 text-end font-medium">Tested</th>
              </tr>
              <tr className="normal-case tracking-normal">
                <th /><th />
                <th className="px-4 pb-2 text-end font-normal">data</th><th className="px-4 pb-2 text-end font-normal">LCP</th>
                <th className="px-4 pb-2 text-end font-normal">CLS</th><th className="px-4 pb-2 text-end font-normal">INP</th>
                <th className="px-4 pb-2 text-end font-normal">score</th><th className="px-4 pb-2 text-end font-normal">LCP</th><th />
              </tr>
            </thead>
            <tbody className="divide-y divide-ink-100">
              {rows.map((p) => {
                const pageField = p.field_scope === "url";
                return (
                  <tr key={p.page_id}>
                    <td className="max-w-xs truncate px-4 py-2"><Badge className="me-1.5">{p.locale.toUpperCase()}</Badge><a href={p.url} target="_blank" rel="noreferrer" className="text-ink-900 hover:text-red-700"><bdi>{p.path}</bdi></a></td>
                    <td className="px-4 py-2 text-end tabular-nums">{fmtInt(Number(p.impressions))}</td>
                    <td className="px-4 py-2 text-end text-xs text-ink-500">{!p.tested_at ? "–" : pageField ? "this page" : p.field_scope === "origin" ? "site-wide only" : "none"}</td>
                    <td className="px-4 py-2 text-end tabular-nums">{pageField ? cwv(p.field_lcp_ms, 2500, 4000, (n) => `${(n / 1000).toFixed(1)} s`) : <span className="text-ink-400">–</span>}</td>
                    <td className="px-4 py-2 text-end tabular-nums">{pageField ? cwv(p.field_cls, 0.1, 0.25, (n) => n.toFixed(2)) : <span className="text-ink-400">–</span>}</td>
                    <td className="px-4 py-2 text-end tabular-nums">{pageField ? cwv(p.field_inp_ms, 200, 500, (n) => `${Math.round(n)} ms`) : <span className="text-ink-400">–</span>}</td>
                    <td className="px-4 py-2 text-end tabular-nums">{cwv(p.performance_score == null ? null : 100 - Number(p.performance_score), 10, 50, (n) => String(100 - n))}</td>
                    <td className="px-4 py-2 text-end tabular-nums">{cwv(p.lab_lcp_ms, 2500, 4000, (n) => `${(n / 1000).toFixed(1)} s`)}</td>
                    <td className="px-4 py-2 text-end text-xs text-ink-500">{p.tested_at ? formatDubai(p.tested_at) : "not yet"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </CardBody>
    </Card>
  );
}

function SiteList({ title, description, items }: { title: string; description: string; items: { key: string; main: string; sub: string }[] }) {
  return (
    <Card>
      <CardHeader title={title} description={description} />
      <CardBody>
        {!items.length ? <EmptyState title="None found" /> : (
          <ul className="max-h-72 space-y-2 overflow-y-auto text-sm">
            {items.slice(0, 50).map((i) => (
              <li key={i.key}><p className="text-ink-900" dir="auto">{i.main}</p><p className="break-all text-xs text-ink-500" dir="auto">{i.sub}</p></li>
            ))}
          </ul>
        )}
      </CardBody>
    </Card>
  );
}

const btn = "h-8 px-3 text-xs";

/** Duplicate-pattern clusters: each live page with the old URLs Google still shows for it (English and Arabic together). */
function Clusters({ clusters, unassigned, unchecked, canEdit }: { clusters: Cluster[]; unassigned: MemberView[]; unchecked: MemberView[]; canEdit: boolean }) {
  const needs = clusters.filter((c) => c.needsConsolidation);
  const clean = clusters.filter((c) => !c.needsConsolidation);
  const oldUrls = clusters.reduce((n, c) => n + c.members.length, 0);
  return (
    <Card className="mt-6" id="clusters">
      <CardHeader title={`Duplicate URL clusters: ${fmtInt(needs.length)} need consolidating`}
        description={`${fmtInt(clusters.length)} page(s) still have old URLs in Google (${fmtInt(oldUrls)} old URLs with Search Console impressions in the last 28 days of data, actual), grouped by the page each one ends on. ` +
          "A cluster needs consolidating when an old URL takes more than one hop or a temporary redirect, or the website still links to it. Consolidate drafts one change (one-hop 301s and link updates, English and Arabic together) for the Approval center; the website changes only after approval and a merged pull request. " +
          "Old URLs that already reach their page in one 301 need nothing: Google drops them from its results as it recrawls them."}
        action={canEdit ? (
          <ActionForm action={checkOldUrlsNow} className="flex flex-col items-end gap-1">
            <SubmitButton variant="secondary" className={btn} pendingText="Starting…">Check old URLs now</SubmitButton>
          </ActionForm>
        ) : undefined} />
      <CardBody className="space-y-5">
        {!clusters.length && !unassigned.length && !unchecked.length && <EmptyState title="No old URLs with impressions yet">The technical audit checks them on its next run.</EmptyState>}
        {unchecked.length > 0 && (
          <p className="rounded-lg bg-ink-50 px-3 py-2 text-sm text-ink-700">
            {fmtInt(unchecked.length)} old URL(s) with impressions have not been checked yet, so where they go is not known (they are not listed as problems).
            {canEdit ? " Use “Check old URLs now” to check them all; it takes a few minutes." : " The next technical audit checks them."}
          </p>
        )}
        {needs.length > 0 && (
          <ul className="divide-y divide-ink-100 rounded-lg border border-ink-100 text-sm">
            {needs.slice(0, 30).map((c) => (
              <li key={c.id} className="flex flex-wrap items-start gap-3 px-4 py-3">
                <div className="min-w-0 flex-1">
                  <ClusterPages c={c} />
                  <ul className="mt-1 space-y-0.5 text-xs text-ink-600">
                    {c.members.slice(0, 8).map((m) => (
                      <li key={m.id} dir="auto"><Badge className="me-1">{m.locale.toUpperCase()}</Badge><bdi>{m.path}</bdi> · {fmtInt(m.impressions)} impr.
                        {m.problems.length > 0 && <span className="text-warning"> · {m.problems.join(", ")}</span>}</li>
                    ))}
                    {c.members.length > 8 && <li>… and {c.members.length - 8} more</li>}
                  </ul>
                  {c.notes.map((n) => <p key={n} className="mt-1 text-xs text-ink-500" dir="auto">{n}</p>)}
                </div>
                {canEdit && (
                  <ActionForm action={proposeConsolidation} className="flex shrink-0 flex-col items-end gap-1">
                    <input type="hidden" name="cluster_id" value={c.id} />
                    <SubmitButton className={btn} pendingText="Drafting…">Consolidate</SubmitButton>
                  </ActionForm>
                )}
              </li>
            ))}
          </ul>
        )}
        {unassigned.length > 0 && (
          <div>
            <h3 className="text-sm font-medium text-ink-900">Old URLs without a destination ({fmtInt(unassigned.length)})</h3>
            <p className="text-xs text-ink-500">Google still shows these, and the last check found they do not reach a live page. Choose the page each should go to (same language); the dashboard checks the URL again and drafts a one-hop 301 only if it still needs one.</p>
            <ul className="mt-2 divide-y divide-ink-100 rounded-lg border border-ink-100 text-sm">
              {unassigned.slice(0, 30).map((m) => (
                <li key={m.id} className="flex flex-wrap items-start gap-3 px-4 py-2.5">
                  <div className="min-w-0 flex-1" dir="auto">
                    <a href={m.url} target="_blank" rel="noreferrer" className="text-ink-900 hover:text-red-700"><Badge className="me-1.5">{m.locale.toUpperCase()}</Badge><bdi>{m.path}</bdi></a>
                    <p className="text-xs text-ink-500">{fmtInt(m.impressions)} impressions · {m.problems.join(", ")}{m.checked_at ? ` · checked ${formatDubai(m.checked_at)}` : ""}</p>
                  </div>
                  {canEdit && (
                    <ActionForm action={assignOldUrl} className="flex shrink-0 flex-wrap items-start gap-2">
                      <input type="hidden" name="member_id" value={m.id} />
                      <Input name="target" required placeholder={m.locale === "ar" ? "/ar/…" : "/areas/…"} aria-label={`Page to redirect ${m.path} to`}
                        className="h-8 w-56 text-xs" dir="auto" />
                      <SubmitButton className={btn} variant="secondary" pendingText="Drafting…">Draft 301</SubmitButton>
                    </ActionForm>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
        {clean.length > 0 && (
          <details className="text-sm">
            <summary className="cursor-pointer text-ink-700">{fmtInt(clean.length)} cluster(s) already consolidated: every old URL is one 301 to its page and nothing links to it. Google moves the impressions as it recrawls.</summary>
            <ul className="mt-2 max-h-80 space-y-2 overflow-y-auto">
              {clean.slice(0, 100).map((c) => (
                <li key={c.id}><ClusterPages c={c} /><p className="text-xs text-ink-500">{c.members.length} old URL(s) · {fmtInt(c.impressions)} impressions on them</p>
                  {c.notes.map((n) => <p key={n} className="text-xs text-ink-500" dir="auto">{n}</p>)}</li>
              ))}
            </ul>
          </details>
        )}
      </CardBody>
    </Card>
  );
}

function ClusterPages({ c }: { c: Cluster }) {
  return (
    <p className="flex flex-wrap gap-x-3 text-ink-900">
      {c.pages.map((p) => (
        <a key={p.id} href={p.url} target="_blank" rel="noreferrer" className="hover:text-red-700" dir="auto"><Badge className="me-1">{p.locale.toUpperCase()}</Badge><bdi>{p.path}</bdi></a>
      ))}
    </p>
  );
}
