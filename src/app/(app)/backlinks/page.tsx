import type { Metadata } from "next";
import { currentSite } from "@/lib/site";
import Link from "next/link";
import { addCitation, setDomainReview, setOpportunity, updateCitation } from "@/app/actions/seo";
import { ActionForm, SubmitButton } from "@/components/action-form";
import { LineChart } from "@/components/charts/line-chart";
import { FilterGroup, FilterRow } from "@/components/filters";
import { NoDataYet } from "@/components/no-data";
import { Badge, Card, CardBody, CardHeader, EmptyState, PageHeader, Stat } from "@/components/ui";
import { requireUser, roleAtLeast } from "@/lib/auth";
import { fmtInt } from "@/lib/format";
import { isoDaysAgo } from "@/lib/seo/dates";
import { reasonLabel, TOXIC_REASONS } from "@/lib/seo/disavow";

export const metadata: Metadata = { title: "Backlinks" };

interface Snapshot { snapshot_date: string; domain_authority: number | null; linking_root_domains: number | null; spam_score: number | null }
interface Overview { latest: Snapshot | null; previous: Snapshot | null; live: number; new_30d: number; lost_30d: number; spammy: number }
interface Gap { domain: string; competitor_count: number; competitors: string[]; domain_authority: number | null; spam_score: number | null; status: string; notes: string | null }

interface Toxic { domain: string; domain_authority: number | null; spam_score: number | null; links_count: number | null; first_seen_on: string; reasons: string[]; decision: string | null; note: string | null }
interface Excluded { domain: string; competitor_count: number; domain_authority: number | null; spam_score: number | null; reasons: string[]; decision: string | null }
interface Citation { id: string; name: string; url: string | null; category: string; description: string | null; status: string; listing_url: string | null; notes: string | null; built_in: boolean }

const VIEWS = [{ key: "live", label: "Top referring domains" }, { key: "new", label: "New (30 days)" }, { key: "lost", label: "Lost (30 days)" }, { key: "toxic", label: "Flagged toxic" }] as const;
const CITATION_STATUS = [{ value: "todo", label: "to do" }, { value: "submitted", label: "submitted" }, { value: "live", label: "listed" }, { value: "not_suitable", label: "not suitable" }] as const;
const CATEGORY_LABEL: Record<string, string> = { map: "Maps", chamber: "Chamber of commerce", directory: "UAE directory", marketplace: "Marketplace", social: "Social profile", partner: "Supplier / brand partner" };
const hostOf = (u: string | null) => { try { return u ? new URL(u).hostname.replace(/^www\./, "") : null; } catch { return null; } };

function ReviewButtons({ domain, decision }: { domain: string; decision: string | null }) {
  const button = (value: string, label: string, variant: "secondary" | "ghost" | "danger") => (
    <ActionForm action={setDomainReview} hideSuccess>
      <input type="hidden" name="domain" value={domain} /><input type="hidden" name="decision" value={value} />
      <SubmitButton variant={variant} className="h-7 px-2 text-xs">{label}</SubmitButton>
    </ActionForm>
  );
  return (
    <div className="flex flex-wrap justify-end gap-1.5">
      {decision !== "keep" && button("keep", "Keep", "secondary")}
      {decision !== "disavow" && button("disavow", "Disavow", "danger")}
      {decision && button("clear", "Undo", "ghost")}
    </div>
  );
}
const STATUS_TONE = { new: "neutral", contacting: "warning", won: "success", rejected: "error" } as const;

export default async function BacklinksPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { supabase, profile } = await requireUser();
  const canEdit = roleAtLeast(profile?.role, "editor");
  const sp = await searchParams;
  const view = VIEWS.find((v) => v.key === sp.view)?.key ?? "live";

  const OWN = (await currentSite())?.domain ?? "";
  const since = isoDaysAgo(30);
  let domainsQuery = supabase.from("referring_domains").select("domain, domain_authority, spam_score, first_seen_on, last_seen_on, lost_on");
  if (view === "live") domainsQuery = domainsQuery.is("lost_on", null).order("domain_authority", { ascending: false, nullsFirst: false });
  if (view === "new") domainsQuery = domainsQuery.is("lost_on", null).gt("first_seen_on", since).order("first_seen_on", { ascending: false });
  if (view === "lost") domainsQuery = domainsQuery.gt("lost_on", since).order("lost_on", { ascending: false });

  const [{ data: ov }, { data: series }, { data: domains }, { data: gap }, { data: quota }, { data: toxicRows }, { data: excludedRows }, { data: citationRows }, { data: liveDomains }, { data: pageRows }] = await Promise.all([
    supabase.rpc("backlink_overview", { p_domain: OWN }),
    supabase.rpc("domain_metrics_series", { p_domain: OWN }),
    domainsQuery.limit(100),
    supabase.rpc("link_gap", { p_min_competitors: 2, p_limit: 100 }),
    supabase.rpc("moz_quota_status"),
    supabase.rpc("toxic_backlinks"),
    supabase.rpc("link_gap_excluded", { p_min_competitors: 2, p_limit: 100 }),
    supabase.from("citation_sources").select("id, name, url, category, description, status, listing_url, notes, built_in").order("name"),
    supabase.from("referring_domains").select("domain").is("lost_on", null).limit(5000),
    // linking pages per site, for the "pages" links in the Link gap (empty until the competitor_link_pages SQL is applied)
    supabase.from("competitor_link_pages").select("source_domain").limit(10000),
  ]);
  const o = ov as Overview | null;
  const header = <PageHeader title="Backlinks" description="Domain Authority, linking domains and link opportunities from Moz, updated weekly; toxic domains, disavow.txt and local citations."
    action={<Link href="/backlinks/mentions" className="text-sm font-medium text-red-700 hover:underline">Brand mentions (who mentions you without a link) →</Link>} />;
  const toxic = (toxicRows ?? []) as Toxic[];
  const toDisavow = toxic.filter((t) => t.decision !== "keep");
  const excluded = (excludedRows ?? []) as Excluded[];
  const order = Object.keys(CATEGORY_LABEL);
  const citations = ((citationRows ?? []) as Citation[]).sort((a, b) => order.indexOf(a.category) - order.indexOf(b.category));
  const linking = new Set(((liveDomains ?? []) as { domain: string }[]).map((d) => d.domain));
  const pagesBySite = new Map<string, number>();
  for (const r of (pageRows ?? []) as { source_domain: string }[]) pagesBySite.set(r.source_domain, (pagesBySite.get(r.source_domain) ?? 0) + 1);
  if (!o?.latest && !o?.live) return <>{header}<NoDataYet source="Moz" task="moz_weekly" /><Citations citations={citations} linking={linking} canEdit={canEdit} /></>;

  const da = o.latest?.domain_authority, prevDa = o.previous?.domain_authority;
  const q = quota as { used: number; limit: number | null } | null;
  const gaps = (gap ?? []) as Gap[];

  return (
    <>
      {header}
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Stat label="Domain Authority" value={da == null ? "–" : Math.round(Number(da))}
          hint={prevDa != null && da != null ? `${Number(da) - Number(prevDa) >= 0 ? "+" : ""}${(Number(da) - Number(prevDa)).toFixed(0)} since ${o.previous!.snapshot_date}` : o.latest ? `measured ${o.latest.snapshot_date}` : undefined} />
        <Stat label="Linking root domains" value={o.latest?.linking_root_domains == null ? "–" : fmtInt(o.latest.linking_root_domains)} hint="Moz index" />
        <Stat label="Referring domains tracked" value={fmtInt(o.live)} hint={`+${o.new_30d} new · −${o.lost_30d} lost in 30 days`} />
        <Stat label="Flagged toxic" value={fmtInt(toDisavow.length)} hint={`for disavow.txt · ${fmtInt(o.spammy)} with spam score ≥ 30%`} />
      </div>

      {(series?.length ?? 0) > 1 && (
        <Card className="mt-6">
          <CardHeader title="Domain Authority over time" description="Weekly Moz measurement" />
          <CardBody>
            <LineChart label="Domain Authority" summary="latest" data={((series ?? []) as Snapshot[]).map((s) => ({ date: s.snapshot_date, value: s.domain_authority == null ? null : Number(s.domain_authority) }))} />
          </CardBody>
        </Card>
      )}

      <div className="mt-6">
        <FilterRow note={q ? `Moz rows this month: ${fmtInt(q.used)}${q.limit ? ` of ${fmtInt(q.limit)}` : " (set your quota in Settings)"}` : undefined}>
          <FilterGroup basePath="/backlinks" param="view" options={VIEWS} current={view} params={{ view }} label="Referring domains" />
        </FilterRow>
        <Card>
          {view === "toxic" ? <ToxicList toxic={toxic} canEdit={canEdit} count={toDisavow.length} /> : (
          <CardBody className="overflow-x-auto p-0">
            {!domains?.length ? <div className="p-5"><EmptyState title="No domains in this view" /></div> : (
              <table className="w-full min-w-[560px] text-sm">
                <thead className="border-b border-ink-100 text-xs uppercase tracking-wide text-ink-500">
                  <tr>
                    <th className="px-3 py-2.5 text-start font-medium">Domain</th>
                    <th className="px-3 py-2.5 text-end font-medium">DA</th>
                    <th className="px-3 py-2.5 text-end font-medium">Spam score</th>
                    <th className="px-3 py-2.5 text-end font-medium">{view === "lost" ? "Lost on" : "First seen"}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-ink-100">
                  {domains.map((d) => (
                    <tr key={d.domain}>
                      <td className="px-3 py-2 text-ink-900">{d.domain}</td>
                      <td className="px-3 py-2 text-end tabular-nums">{d.domain_authority == null ? "–" : Math.round(Number(d.domain_authority))}</td>
                      <td className="px-3 py-2 text-end tabular-nums">
                        {d.spam_score == null ? "–" : <span className={Number(d.spam_score) >= 30 ? "font-medium text-error" : ""}>{Math.round(Number(d.spam_score))}%</span>}
                      </td>
                      <td className="px-3 py-2 text-end text-xs text-ink-500">{view === "lost" ? d.lost_on : d.first_seen_on}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </CardBody>
          )}
        </Card>
      </div>

      <Card className="mt-6" id="link-gap">
        <CardHeader title="Link gap" description="Sites linking to at least two of your competitors but not to you, strongest first. Spam and link-network domains are left out (listed below). Record what you decide for each."
          action={<Link href="/backlinks/competitor-links" className="text-sm font-medium text-red-700 hover:underline">Exact pages and where to post →</Link>} />
        <CardBody className="overflow-x-auto p-0">
          {!gaps.length ? <div className="p-5"><EmptyState title="No link gap yet">Add competitors; their linking domains are fetched in the weekly Moz run.</EmptyState></div> : (
            <table className="w-full min-w-[760px] text-sm">
              <thead className="border-b border-ink-100 text-xs uppercase tracking-wide text-ink-500">
                <tr>
                  <th className="px-3 py-2.5 text-start font-medium">Domain</th>
                  <th className="px-3 py-2.5 text-end font-medium">DA</th>
                  <th className="px-3 py-2.5 text-start font-medium">Links to</th>
                  <th className="px-3 py-2.5 text-start font-medium">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ink-100">
                {gaps.map((g) => (
                  <tr key={g.domain} className="align-top">
                    <td className="px-3 py-2">
                      <a href={`https://${g.domain}`} target="_blank" rel="noreferrer nofollow" className="font-medium text-ink-900 hover:text-red-700">{g.domain}</a>
                      {g.spam_score != null && Number(g.spam_score) >= 30 && <p className="text-xs text-error">spam score {Math.round(Number(g.spam_score))}%</p>}
                    </td>
                    <td className="px-3 py-2 text-end tabular-nums">{g.domain_authority == null ? "–" : Math.round(Number(g.domain_authority))}</td>
                    <td className="px-3 py-2 text-xs text-ink-600">
                      {g.competitors.join(", ")}
                      {pagesBySite.has(g.domain) && (
                        <Link href={`/backlinks/competitor-links?site=${encodeURIComponent(g.domain)}`} className="block font-medium text-red-700 hover:underline">
                          {pagesBySite.get(g.domain)} page(s) and where to post →
                        </Link>
                      )}
                    </td>
                    <td className="px-3 py-2">
                      {canEdit ? (
                        <ActionForm action={setOpportunity} hideSuccess className="flex flex-wrap items-center gap-2">
                              <input type="hidden" name="domain" value={g.domain} />
                              <select name="status" defaultValue={g.status} aria-label={`Status for ${g.domain}`} className="h-8 rounded-lg border border-ink-200 bg-white px-2 text-xs">
                                <option value="new">new</option><option value="contacting">contacting</option>
                                <option value="won">won</option><option value="rejected">not suitable</option>
                              </select>
                              <input name="notes" defaultValue={g.notes ?? ""} placeholder="Notes" aria-label={`Notes for ${g.domain}`} className="h-8 w-40 rounded-lg border border-ink-200 px-2 text-xs" />
                              <SubmitButton variant="secondary" className="h-8 px-2.5 text-xs">Save</SubmitButton>
                        </ActionForm>
                      ) : <Badge tone={STATUS_TONE[g.status as keyof typeof STATUS_TONE] ?? "neutral"}>{g.status}</Badge>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {excluded.length > 0 && (
            <details className="border-t border-ink-100 px-5 py-3 text-sm">
              <summary className="cursor-pointer text-ink-700">{excluded.length} domain(s) left out of the link gap (spam or link networks)</summary>
              <ul className="mt-2 divide-y divide-ink-100">
                {excluded.map((e) => (
                  <li key={e.domain} className="flex flex-wrap items-center justify-between gap-2 py-2">
                    <span>
                      <span className="font-medium text-ink-900">{e.domain}</span>
                      <span className="ms-2 text-xs text-ink-500">DA {e.domain_authority == null ? "–" : Math.round(Number(e.domain_authority))} · links to {e.competitor_count} competitors</span>
                      <span className="block text-xs text-error">{e.decision === "disavow" ? "marked disavow" : e.reasons.map(reasonLabel).join(" · ")}</span>
                    </span>
                    {canEdit && <ReviewButtons domain={e.domain} decision={e.decision} />}
                  </li>
                ))}
              </ul>
              <p className="mt-2 text-xs text-ink-500">“Keep” puts a domain back in the link gap.</p>
            </details>
          )}
        </CardBody>
      </Card>

      <Citations citations={citations} linking={linking} canEdit={canEdit} />
    </>
  );
}

function ToxicList({ toxic, canEdit, count }: { toxic: Toxic[]; canEdit: boolean; count: number }) {
  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-ink-100 p-5">
        <div className="max-w-3xl space-y-1 text-sm text-ink-700">
          <p>Referring domains flagged by these rules (Moz figures, weekly). They are estimates, not Google&apos;s verdict: mark a domain <strong>Keep</strong> if the link is genuine, or <strong>Disavow</strong> to add any domain by hand.</p>
          <ul className="list-disc ps-5 text-xs text-ink-500">
            {Object.entries(TOXIC_REASONS).map(([k, r]) => <li key={k}><strong>{r.label}</strong>: {r.text}</li>)}
          </ul>
          <p className="text-xs text-ink-500">Nothing is sent to Google. Upload the file yourself in Search Console&apos;s disavow links tool, and only when spammy links are a real problem (for example after a manual action): disavowing good links can hurt.</p>
        </div>
        <a href="/backlinks/disavow.txt" className="inline-flex h-9 items-center rounded-lg bg-red-600 px-3 text-sm font-medium text-white hover:bg-red-700">Download disavow.txt ({count})</a>
      </div>
      <CardBody className="overflow-x-auto p-0">
        {!toxic.length ? <div className="p-5"><EmptyState title="No flagged domains">None of your referring domains match the rules.</EmptyState></div> : (
          <table className="w-full min-w-[760px] text-sm">
            <thead className="border-b border-ink-100 text-xs uppercase tracking-wide text-ink-500">
              <tr>
                <th className="px-3 py-2.5 text-start font-medium">Domain</th>
                <th className="px-3 py-2.5 text-end font-medium">DA</th>
                <th className="px-3 py-2.5 text-end font-medium">Spam score</th>
                <th className="px-3 py-2.5 text-end font-medium">Links</th>
                <th className="px-3 py-2.5 text-start font-medium">Why</th>
                <th className="px-3 py-2.5 text-end font-medium">Decision</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-ink-100">
              {toxic.map((t) => (
                <tr key={t.domain} className={t.decision === "keep" ? "text-ink-400" : undefined}>
                  <td className="px-3 py-2 font-medium">{t.domain}</td>
                  <td className="px-3 py-2 text-end tabular-nums">{t.domain_authority == null ? "–" : Math.round(Number(t.domain_authority))}</td>
                  <td className="px-3 py-2 text-end tabular-nums">{t.spam_score == null ? "–" : `${Math.round(Number(t.spam_score))}%`}</td>
                  <td className="px-3 py-2 text-end tabular-nums">{t.links_count == null ? "–" : fmtInt(t.links_count)}</td>
                  <td className="px-3 py-2 text-xs">{t.reasons.length ? t.reasons.map(reasonLabel).join(" · ") : "marked by hand"}</td>
                  <td className="px-3 py-2 text-end">
                    <div className="flex flex-col items-end gap-1">
                      {t.decision && <Badge tone={t.decision === "keep" ? "success" : "error"}>{t.decision === "keep" ? "kept" : "disavow"}</Badge>}
                      {canEdit && <ReviewButtons domain={t.domain} decision={t.decision} />}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </CardBody>
    </>
  );
}

function Citations({ citations, linking, canEdit }: { citations: Citation[]; linking: Set<string>; canEdit: boolean }) {
  const listed = citations.filter((c) => c.status === "live").length;
  return (
    <Card className="mt-6" id="citations">
      <CardHeader title="Local citation opportunities"
        description={`Places a Dubai home-services business should be listed with the same name, address and phone: maps, UAE directories, chambers of commerce, marketplaces, and supplier or brand partner pages. ${listed} of ${citations.length} listed. Nothing is submitted automatically.`} />
      <CardBody className="overflow-x-auto p-0">
        {!citations.length ? <div className="p-5"><EmptyState title="No citation sources">Apply the latest database migration.</EmptyState></div> : (
          <table className="w-full min-w-[860px] text-sm">
            <thead className="border-b border-ink-100 text-xs uppercase tracking-wide text-ink-500">
              <tr>
                <th className="px-3 py-2.5 text-start font-medium">Where</th>
                <th className="px-3 py-2.5 text-start font-medium">Type</th>
                <th className="px-3 py-2.5 text-start font-medium">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-ink-100">
              {citations.map((c) => {
                const host = hostOf(c.listing_url) ?? hostOf(c.url);
                const links = host != null && [...linking].some((d) => host === d || host.endsWith(`.${d}`));
                return (
                  <tr key={c.id} className="align-top">
                    <td className="max-w-md px-3 py-2">
                      {c.url ? <a href={c.url} target="_blank" rel="noreferrer nofollow" className="font-medium text-ink-900 hover:text-red-700">{c.name}</a> : <span className="font-medium text-ink-900">{c.name}</span>}
                      {links && <Badge tone="success" className="ms-2">links to you</Badge>}
                      {c.description && <p className="text-xs text-ink-500">{c.description}</p>}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-xs text-ink-600">{CATEGORY_LABEL[c.category] ?? c.category}</td>
                    <td className="px-3 py-2">
                      {canEdit ? (
                        <ActionForm action={updateCitation} hideSuccess className="flex flex-wrap items-center gap-1.5">
                          <input type="hidden" name="id" value={c.id} />
                          <select name="status" defaultValue={c.status} aria-label={`Status for ${c.name}`} className="h-8 rounded-lg border border-ink-200 bg-white px-2 text-xs">
                            {CITATION_STATUS.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
                          </select>
                          <input name="listing_url" defaultValue={c.listing_url ?? ""} placeholder="https:// your listing" aria-label={`Listing address for ${c.name}`} className="h-8 w-44 rounded-lg border border-ink-200 px-2 text-xs" />
                          <input name="notes" defaultValue={c.notes ?? ""} placeholder="Notes" aria-label={`Notes for ${c.name}`} className="h-8 w-28 rounded-lg border border-ink-200 px-2 text-xs" />
                          <SubmitButton variant="secondary" className="h-8 px-2.5 text-xs">Save</SubmitButton>
                        </ActionForm>
                      ) : (
                        <span className="text-xs">
                          <Badge tone={c.status === "live" ? "success" : c.status === "submitted" ? "warning" : "neutral"}>{CITATION_STATUS.find((s) => s.value === c.status)?.label ?? c.status}</Badge>
                          {c.listing_url && <a href={c.listing_url} target="_blank" rel="noreferrer nofollow" className="ms-2 text-red-700 hover:underline">listing</a>}
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        {canEdit && (
          <ActionForm action={addCitation} className="flex flex-wrap items-end gap-2 border-t border-ink-100 p-4">
            <div><label htmlFor="cit-name" className="mb-1 block text-xs text-ink-600">Add a source</label>
              <input id="cit-name" name="name" required placeholder="e.g. a supplier's installer page" className="h-8 w-56 rounded-lg border border-ink-200 px-2 text-xs" /></div>
            <input name="url" placeholder="https://" aria-label="Address" className="h-8 w-56 rounded-lg border border-ink-200 px-2 text-xs" />
            <select name="category" defaultValue="partner" aria-label="Type" className="h-8 rounded-lg border border-ink-200 bg-white px-2 text-xs">
              {Object.entries(CATEGORY_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
            <SubmitButton variant="secondary" className="h-8 px-2.5 text-xs">Add</SubmitButton>
          </ActionForm>
        )}
      </CardBody>
    </Card>
  );
}
