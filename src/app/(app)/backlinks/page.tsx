import type { Metadata } from "next";
import { setOpportunity } from "@/app/actions/seo";
import { ActionForm, SubmitButton } from "@/components/action-form";
import { LineChart } from "@/components/charts/line-chart";
import { FilterGroup, FilterRow } from "@/components/filters";
import { NoDataYet } from "@/components/no-data";
import { Badge, Card, CardBody, CardHeader, EmptyState, PageHeader, Stat } from "@/components/ui";
import { requireUser, roleAtLeast } from "@/lib/auth";
import { fmtInt } from "@/lib/format";
import { isoDaysAgo } from "@/lib/seo/dates";

export const metadata: Metadata = { title: "Backlinks" };

const OWN = "toptiertechservices.com";
interface Snapshot { snapshot_date: string; domain_authority: number | null; linking_root_domains: number | null; spam_score: number | null }
interface Overview { latest: Snapshot | null; previous: Snapshot | null; live: number; new_30d: number; lost_30d: number; spammy: number }
interface Gap { domain: string; competitor_count: number; competitors: string[]; domain_authority: number | null; spam_score: number | null; status: string; notes: string | null }

const VIEWS = [{ key: "live", label: "Top referring domains" }, { key: "new", label: "New (30 days)" }, { key: "lost", label: "Lost (30 days)" }] as const;
const STATUS_TONE = { new: "neutral", contacting: "warning", won: "success", rejected: "error" } as const;

export default async function BacklinksPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { supabase, profile } = await requireUser();
  const canEdit = roleAtLeast(profile?.role, "editor");
  const sp = await searchParams;
  const view = VIEWS.find((v) => v.key === sp.view)?.key ?? "live";

  const since = isoDaysAgo(30);
  let domainsQuery = supabase.from("referring_domains").select("domain, domain_authority, spam_score, first_seen_on, last_seen_on, lost_on");
  if (view === "live") domainsQuery = domainsQuery.is("lost_on", null).order("domain_authority", { ascending: false, nullsFirst: false });
  if (view === "new") domainsQuery = domainsQuery.is("lost_on", null).gt("first_seen_on", since).order("first_seen_on", { ascending: false });
  if (view === "lost") domainsQuery = domainsQuery.gt("lost_on", since).order("lost_on", { ascending: false });

  const [{ data: ov }, { data: series }, { data: domains }, { data: gap }, { data: quota }] = await Promise.all([
    supabase.rpc("backlink_overview", { p_domain: OWN }),
    supabase.rpc("domain_metrics_series", { p_domain: OWN }),
    domainsQuery.limit(100),
    supabase.rpc("link_gap", { p_min_competitors: 2, p_limit: 100 }),
    supabase.rpc("moz_quota_status"),
  ]);
  const o = ov as Overview | null;
  const header = <PageHeader title="Backlinks" description="Domain Authority, linking domains and link opportunities from Moz, updated weekly." />;
  if (!o?.latest && !o?.live) return <>{header}<NoDataYet source="Moz" task="moz_weekly" /></>;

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
        <Stat label="Spam score ≥ 30%" value={fmtInt(o.spammy)} hint="referring domains worth reviewing" />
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
        </Card>
      </div>

      <Card className="mt-6" id="link-gap">
        <CardHeader title="Link gap" description="Sites linking to at least two of your competitors but not to you, strongest first. Record what you decide for each." />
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
                    <td className="px-3 py-2 text-xs text-ink-600">{g.competitors.join(", ")}</td>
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
        </CardBody>
      </Card>
    </>
  );
}
