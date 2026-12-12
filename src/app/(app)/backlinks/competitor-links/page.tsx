import type { Metadata } from "next";
import Link from "next/link";
import { setOpportunity } from "@/app/actions/seo";
import { ActionForm, SubmitButton } from "@/components/action-form";
import { FilterGroup, FilterRow } from "@/components/filters";
import { Pager, pageSlice, parsePage } from "@/components/pager";
import { Badge, Card, CardBody, EmptyState, PageHeader, Stat } from "@/components/ui";
import { requireUser, roleAtLeast } from "@/lib/auth";
import { fmtInt } from "@/lib/format";
import {
  filterSites, FOLLOW_FILTERS, groupSites, SITE_STATUSES, siteTotals, type LinkPageRow, type LinkSite, type SiteFilters, type StatusFilter,
} from "@/lib/seo/competitor-links";
import { PLACEMENT_TYPES, type PlacementType } from "@/lib/seo/link-placement";

export const metadata: Metadata = { title: "Competitor backlinks: where to post" };

const BASE = "/backlinks/competitor-links";
const SIZE = 20;
const STATUS_TONE = { new: "neutral", contacting: "warning", won: "success", rejected: "error" } as const;
const TYPES = [{ key: "all", label: "All types" }, ...PLACEMENT_TYPES] as const;

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";
const short = (url: string) => { try { const u = new URL(url); return decodeURI(u.hostname.replace(/^www\./, "") + u.pathname).replace(/\/$/, ""); } catch { return url; } };
const da = (v: number | string | null) => (v == null ? "–" : Math.round(Number(v)));

function StatusForm({ s }: { s: LinkSite }) {
  return (
    <ActionForm action={setOpportunity} hideSuccess className="flex flex-wrap items-center gap-2">
      <input type="hidden" name="domain" value={s.domain} />
      <select name="status" defaultValue={s.status} aria-label={`Status for ${s.domain}`} className="h-8 rounded-lg border border-ink-200 bg-white px-2 text-xs">
        <option value="new">to do</option><option value="contacting">contacting</option>
        <option value="won">won</option><option value="rejected">not suitable</option>
      </select>
      <input name="notes" defaultValue={s.notes ?? ""} placeholder="Notes" aria-label={`Notes for ${s.domain}`} className="h-8 w-44 rounded-lg border border-ink-200 px-2 text-xs" />
      <SubmitButton variant="secondary" className="h-8 px-2.5 text-xs">Save</SubmitButton>
    </ActionForm>
  );
}

function SiteCard({ s, canEdit }: { s: LinkSite; canEdit: boolean }) {
  const p = s.placement;
  return (
    <Card id={`site-${s.domain}`}>
      <CardBody className="space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="flex flex-wrap items-center gap-2">
              <a href={`https://${s.domain}`} target="_blank" rel="noreferrer nofollow" className="text-base font-semibold text-ink-900 hover:text-red-700">{s.domain}</a>
              <Badge>{p.label} · guessed from the address</Badge>
              {!s.follow && <Badge tone="warning">nofollow only</Badge>}
            </p>
            <p className="mt-0.5 text-xs text-ink-500">
              DA {da(s.domain_authority)} <Badge className="ms-1">Moz</Badge> · links to {s.competitors_on_site} of your competitors{s.competitors_on_site > s.competitors.length ? ` (pages found for ${s.competitors.join(", ")})` : ` (${s.competitors.join(", ")})`} · not linking to you
            </p>
          </div>
          {canEdit ? <StatusForm s={s} /> : (
            <span className="flex items-center gap-2">
              <Badge tone={STATUS_TONE[s.status as keyof typeof STATUS_TONE] ?? "neutral"}>{s.status === "new" ? "to do" : s.status === "rejected" ? "not suitable" : s.status}</Badge>
              {s.notes && <span className="text-xs text-ink-500">{s.notes}</span>}
            </span>
          )}
        </div>

        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-sm">
            <thead className="border-b border-ink-100 text-xs uppercase tracking-wide text-ink-500">
              <tr>
                <th scope="col" className="py-2 pe-3 text-start font-medium">Page with the competitor’s link</th>
                <th scope="col" className="px-3 py-2 text-start font-medium">Links to</th>
                <th scope="col" className="px-3 py-2 text-start font-medium">Anchor text</th>
                <th scope="col" className="px-3 py-2 text-end font-medium">PA</th>
                <th scope="col" className="ps-3 py-2 text-end font-medium">First seen</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-ink-100">
              {s.pages.map((r) => (
                <tr key={`${r.competitor}|${r.source_url}`} className="align-top">
                  <td className="max-w-md py-2 pe-3">
                    <a href={r.source_url} target="_blank" rel="noreferrer nofollow" className="font-medium text-ink-900 hover:text-red-700">
                      {r.source_title || short(r.source_url)}
                    </a>
                    <span className="block break-all text-xs text-ink-500">{r.source_url}</span>
                  </td>
                  <td className="px-3 py-2 text-xs text-ink-700">
                    <span className="font-medium">{r.competitor}</span>
                    {r.target_url && <span className="block break-all text-ink-500">{short(r.target_url)}</span>}
                  </td>
                  <td className="px-3 py-2 text-xs text-ink-700">
                    {r.anchor_text ?? <span className="text-ink-400">–</span>}
                    <span className="block">{r.nofollow ? <Badge tone="warning">nofollow</Badge> : <Badge tone="success">follow</Badge>}</span>
                  </td>
                  <td className="px-3 py-2 text-end tabular-nums">{da(r.page_authority)}</td>
                  <td className="ps-3 py-2 text-end text-xs text-ink-500">{r.first_seen ?? "–"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="rounded-lg bg-ink-50 px-3 py-2 text-sm text-ink-700">
          <p><span className="font-medium text-ink-900">Where to post: </span>{p.advice}</p>
          {p.searches.length > 0 && (
            <p className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-xs">
              {p.searches.map((x) => (
                <a key={x.label} href={x.url} target="_blank" rel="noreferrer" className="font-medium text-red-700 hover:underline">{x.label} ↗</a>
              ))}
            </p>
          )}
        </div>
      </CardBody>
    </Card>
  );
}

export default async function CompetitorLinksPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { supabase, profile } = await requireUser();
  const canEdit = roleAtLeast(profile?.role, "editor");
  const sp = await searchParams;

  const [{ data, error }, { data: comps }] = await Promise.all([
    supabase.rpc("competitor_link_opportunities", { p_limit: 2000 }),
    supabase.from("competitors").select("domain").eq("active", true).order("domain"),
  ]);
  const competitors = ((comps ?? []) as { domain: string }[]).map((c) => c.domain);
  const f: SiteFilters = {
    type: (TYPES.find((t) => t.key === one(sp.type))?.key ?? "all") as PlacementType | "all",
    follow: one(sp.follow) === "follow" ? "follow" : "all",
    competitor: competitors.includes(one(sp.competitor)) ? one(sp.competitor) : "",
    status: (SITE_STATUSES.find((s) => s.key === one(sp.status))?.key ?? "open") as StatusFilter,
    site: one(sp.site).toLowerCase().slice(0, 255),
  };
  const params: Record<string, string> = { type: f.type, follow: f.follow, status: f.status, ...(f.competitor ? { competitor: f.competitor } : {}) };

  const header = (
    <PageHeader title="Competitor backlinks: where to post"
      description="The exact pages that link to your competitors but whose sites do not link to you yet, from Moz (best link per site, updated weekly), with how to get listed or published there. Spam, link networks, disavowed domains and competitors’ own sites are left out. Record what you decide for each site; nothing is posted automatically."
      action={<Link href="/backlinks#link-gap" className="text-sm font-medium text-red-700 hover:underline">← Backlinks</Link>} />
  );

  if (error) {
    return (
      <>{header}
        <Card><CardBody className="py-8 text-center text-sm text-ink-600">
          <p className="font-medium text-ink-800">Competitor backlink pages are not set up in the database yet</p>
          <p className="mx-auto mt-1 max-w-xl">Run <code className="text-xs">supabase/migrations/20270810000001_competitor_link_pages.sql</code> in the Supabase SQL Editor, then run the <code className="text-xs">moz_weekly</code> job from <Link href="/settings" className="font-medium text-red-700 hover:underline">Settings → Scheduled jobs</Link>.</p>
        </CardBody></Card>
      </>
    );
  }

  const all = groupSites((data ?? []) as LinkPageRow[]);
  if (!all.length) {
    return (
      <>{header}
        <Card><CardBody className="py-8 text-center text-sm text-ink-600">
          <p className="font-medium text-ink-800">No competitor backlink pages yet</p>
          <p className="mx-auto mt-1 max-w-xl">
            {competitors.length
              ? <>Pages are fetched from Moz by the weekly <code className="text-xs">moz_weekly</code> job (needs <code className="text-xs">MOZ_API_TOKEN</code>). Run it from <Link href="/settings" className="font-medium text-red-700 hover:underline">Settings → Scheduled jobs</Link>; pages appear once it has run. Sites that already link to you are not listed.</>
              : <>Add your competitors on <Link href="/competitors" className="font-medium text-red-700 hover:underline">Competitors</Link> first; their backlink pages are fetched in the weekly Moz run.</>}
          </p>
        </CardBody></Card>
      </>
    );
  }

  const t = siteTotals(all);
  const shown = filterSites(all, f);
  const pg = pageSlice(shown, parsePage(sp), SIZE);
  const fetched = all.reduce<string | null>((m, s) => s.pages.reduce((mm, p) => (!mm || p.fetched_on > mm ? p.fetched_on : mm), m), null);
  const competitorOptions = [{ key: "", label: "All competitors" }, ...competitors.map((c) => ({ key: c, label: c }))];

  return (
    <>
      {header}
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Stat label="Sites to approach" value={fmtInt(t.todo)} hint={`${fmtInt(t.sites)} sites, ${fmtInt(t.pages)} pages found`} />
        <Stat label="Link to 2+ competitors" value={fmtInt(t.shared)} hint="most likely to link to you too" />
        <Stat label="With followed links" value={fmtInt(t.follow)} hint="pass ranking value (Moz)" />
        <Stat label="Won" value={fmtInt(t.won)} hint="marked won here or on the Link gap" />
      </div>

      <div className="mt-6">
        <FilterRow note={fetched ? `Moz link list of ${fetched}` : undefined}>
          <FilterGroup basePath={BASE} param="status" options={SITE_STATUSES} current={f.status} params={params} label="Status" />
          <FilterGroup basePath={BASE} param="type" options={TYPES} current={f.type} params={params} label="Site type" />
          <FilterGroup basePath={BASE} param="follow" options={FOLLOW_FILTERS} current={f.follow} params={params} label="Follow" />
          {competitors.length > 1 && <FilterGroup basePath={BASE} param="competitor" options={competitorOptions} current={f.competitor} params={params} label="Competitor" />}
        </FilterRow>
        {f.site && (
          <p className="-mt-3 mb-4 text-sm text-ink-700">Showing <span className="font-medium">{f.site}</span> only. <Link href={`${BASE}?${new URLSearchParams(params)}`} className="font-medium text-red-700 hover:underline">Show all sites</Link></p>
        )}
      </div>

      {!pg.rows.length ? (
        <Card><CardBody><EmptyState title="No site matches these filters">{f.site ? "This site has no page linking to a competitor in the latest Moz data, or it already links to you." : "Try another status or type."}</EmptyState></CardBody></Card>
      ) : (
        <div className="space-y-4">
          {pg.rows.map((s) => <SiteCard key={s.domain} s={s} canEdit={canEdit} />)}
        </div>
      )}
      <Pager basePath={BASE} params={{ ...params, ...(f.site ? { site: f.site } : {}) }} page={pg.page} total={shown.length} size={SIZE} label="sites" className="mt-4" />

      <p className="mt-6 text-xs text-ink-500">
        Site types are guessed from the page address and title only; open the page to check. Each page is the strongest link Moz found from that site to the
        competitor; a site can link from more pages. Status and notes are shared with the Link gap on the Backlinks page. Paid or sponsored links must be marked
        sponsored or nofollow, and directory listings should use the same name, address and phone as your Google Business Profile.
      </p>
    </>
  );
}
