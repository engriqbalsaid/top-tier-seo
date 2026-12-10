import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { deleteKeyword, updateKeyword } from "@/app/actions/seo";
import { ActionForm, SubmitButton } from "@/components/action-form";
import { LineChart } from "@/components/charts/line-chart";
import { Badge, Card, CardBody, CardHeader, EmptyState, Label, PageHeader, Stat } from "@/components/ui";
import { requireUser, roleAtLeast } from "@/lib/auth";
import { fmtInt } from "@/lib/format";
import { addDays, isoDate } from "@/lib/seo/dates";
import { RANK_DEPTH_PAGES } from "@/lib/serp/serper";

export const metadata: Metadata = { title: "Keyword" };

const SOURCES: Record<string, string> = {
  manual: "added manually", gsc: "added from Search Console", moz: "added from Moz", ai: "suggested by the AI assistant", import: "imported", google_ads: "added from Google Ads Keyword Planner (earlier)",
};

const INTENTS = ["informational", "commercial", "transactional", "navigational", "local"] as const;

export default async function KeywordPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const { supabase, profile } = await requireUser();
  const canEdit = roleAtLeast(profile?.role, "editor");
  const { data: k } = await supabase.from("seo_keywords")
    .select("id, keyword, locale, intent, cluster, tracked, source, target_page_id, search_volume, difficulty, metrics_source, metrics_updated_at")
    .eq("id", id).maybeSingle();
  if (!k) notFound();

  const to = isoDate(new Date());
  const from = addDays(to, -89);
  const [{ data: series }, { data: pages }, { data: comp }, { data: devSeries }] = await Promise.all([
    supabase.rpc("keyword_rank_series", { p_keyword_id: id, p_from: from, p_to: to }),
    supabase.from("seo_pages").select("id, path").eq("locale", k.locale).eq("in_sitemap", true).is("removed_at", null).order("path").limit(1000),
    supabase.from("competitor_keyword_positions").select("checked_on, position, url, competitors(domain, name)")
      .eq("keyword_id", id).order("checked_on", { ascending: false }).limit(50),
    supabase.rpc("keyword_device_series", { p_keyword_id: id, p_from: from, p_to: to }),
  ]);
  const [{ data: serp }, { data: compList }] = await Promise.all([
    supabase.from("serp_results").select("checked_on, position, url, domain, title, own")
      .eq("keyword_id", id).eq("device", "desktop").order("checked_on", { ascending: false }).order("position").limit(RANK_DEPTH_PAGES * 10 * 2),
    supabase.from("competitors").select("domain, name, source"),
  ]);
  type SerpRow = { checked_on: string; position: number; url: string; domain: string; title: string | null; own: boolean };
  const serpAll = (serp ?? []) as SerpRow[];
  const serpDay = serpAll.length ? serpAll.filter((r) => r.checked_on === serpAll[0].checked_on) : [];
  const ownPos = serpDay.find((r) => r.own)?.position ?? null;
  // everything above our page, plus our page; when we are not in the results, Google's top 10
  const serpShown = serpDay.filter((r) => (ownPos == null ? r.position <= 10 : r.position <= ownPos));
  const compOf = (d: string) => ((compList ?? []) as { domain: string; name: string | null; source: string }[])
    .find((c) => d === c.domain || d.endsWith(`.${c.domain}`));
  const dev = (devSeries ?? []) as { date: string; gsc_desktop_position: number | null; gsc_mobile_position: number | null; local_pack_shown: boolean | null; local_pack_position: number | null }[];
  const latestPack = [...dev].reverse().find((d) => d.local_pack_shown != null);
  const hasDevice = dev.some((d) => d.gsc_desktop_position != null || d.gsc_mobile_position != null);
  const days = (series ?? []) as { date: string; serp_position: number | null; gsc_position: number | null; gsc_clicks: number | null; gsc_impressions: number | null }[];
  const serpDays = days.filter((d) => d.serp_position != null);
  const latestSerp = [...days].reverse().find((d) => d.serp_position != null);
  const gscClicks = days.reduce((s, d) => s + Number(d.gsc_clicks ?? 0), 0);
  const gscImpr = days.reduce((s, d) => s + Number(d.gsc_impressions ?? 0), 0);
  const latestComp = comp?.length ? comp.filter((c) => c.checked_on === comp[0].checked_on) : [];

  return (
    <>
      <p className="mb-2 text-sm"><Link href="/keywords" className="text-red-700 hover:underline">← Keywords</Link></p>
      <PageHeader title={k.keyword} description={`${k.locale === "ar" ? "Arabic" : "English"} keyword · ${SOURCES[k.source] ?? "added"} · last 90 days`} />

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-5">
        <Stat label="Google rank (Dubai)" value={latestSerp ? `#${latestSerp.serp_position}` : serpDays.length ? `not in top ${RANK_DEPTH_PAGES * 10}` : "–"}
          hint={k.tracked ? (latestSerp ? `checked ${latestSerp.date}` : "no check yet") : "not tracked"} />
        <Stat label="Map pack (Dubai)" value={!latestPack ? "–" : !latestPack.local_pack_shown ? "no pack" : latestPack.local_pack_position == null ? "not in top 3" : `#${latestPack.local_pack_position}`}
          hint={latestPack ? `Google's local pack, checked ${latestPack.date}` : "no check yet"} />
        <Stat label="Search Console clicks" value={fmtInt(gscClicks)} hint={`${fmtInt(gscImpr)} impressions`} />
        <Stat label="Search volume" value={k.search_volume == null ? "–" : fmtInt(k.search_volume)}
          hint={!k.metrics_source ? "Moz, weekly" : `${String(k.metrics_source).startsWith("google_ads") ? "Google Ads Keyword Planner, UAE" : `Moz${String(k.metrics_source).includes(":") ? ` (${String(k.metrics_source).split(":")[1]} market)` : ""}`}${k.metrics_updated_at ? `, ${String(k.metrics_updated_at).slice(0, 10)}` : ""}`} />
        <Stat label="Difficulty" value={k.difficulty == null ? "–" : `${Math.round(Number(k.difficulty))} / 100`} hint={k.difficulty == null ? undefined : "Moz, organic"} />
      </div>

      <div className="mt-6 grid gap-6 xl:grid-cols-2">
        <Card>
          <CardHeader title="Google position in Dubai" description="Daily check, desktop. Higher on the chart is better." />
          <CardBody>
            {serpDays.length ? <LineChart invert label="Position" data={days.map((d) => ({ date: d.date, value: d.serp_position }))} />
              : <EmptyState title="No ranking checks yet">{k.tracked ? "Daily checks need the rank_tracking job (SERPER_API_KEY)." : "Turn on tracking below."}</EmptyState>}
          </CardBody>
        </Card>
        <Card>
          <CardHeader title="Search Console average position" description="All searches for this exact query. Higher on the chart is better." />
          <CardBody>
            {days.some((d) => d.gsc_position != null) ? <LineChart invert label="Avg. position" valueFormat="decimal" data={days.map((d) => ({ date: d.date, value: d.gsc_position == null ? null : Number(d.gsc_position) }))} />
              : <EmptyState title="No Search Console data for this exact query" />}
          </CardBody>
        </Card>
      </div>

      <Card className="mt-6">
        <CardHeader title="Search Console position by device" description="Actual searches from every location, average position per day. Serper has no mobile results, so this is the mobile view. Higher on the chart is better." />
        <CardBody>
          {!hasDevice ? <EmptyState title="No device data yet">It arrives with the next gsc_sync run (Search Console needs impressions for this exact query).</EmptyState> : (
            <div className="grid gap-6 xl:grid-cols-2">
              <div><p className="mb-2 text-xs font-medium uppercase tracking-wide text-ink-500">Desktop</p>
                <LineChart invert label="Desktop position" valueFormat="decimal" data={dev.map((d) => ({ date: d.date, value: d.gsc_desktop_position == null ? null : Number(d.gsc_desktop_position) }))} /></div>
              <div><p className="mb-2 text-xs font-medium uppercase tracking-wide text-ink-500">Mobile</p>
                <LineChart invert label="Mobile position" valueFormat="decimal" data={dev.map((d) => ({ date: d.date, value: d.gsc_mobile_position == null ? null : Number(d.gsc_mobile_position) }))} /></div>
            </div>
          )}
        </CardBody>
      </Card>

      <div className="mt-6 grid gap-6 xl:grid-cols-2">
        <Card className="xl:col-span-2">
          <CardHeader title={ownPos == null ? "Google Dubai top 10" : `Sites above you in Google Dubai (${serpShown.length - 1})`}
            description={serpDay.length ? `Actual results of the daily check on ${serpDay[0].checked_on} (desktop)${ownPos == null ? `; your site was not in the top ${RANK_DEPTH_PAGES * 10}` : ""}.` : undefined} />
          <CardBody className="overflow-x-auto p-0">
            {!serpDay.length ? <div className="p-5"><EmptyState title="No results stored yet">{k.tracked ? "They appear after the next daily rank check." : "Track this keyword to check Google daily."}</EmptyState></div> : (
              <table className="w-full min-w-[640px] text-sm">
                <thead className="border-b border-ink-100 text-xs uppercase tracking-wide text-ink-500">
                  <tr>
                    <th className="w-14 px-3 py-2.5 text-end font-medium">#</th>
                    <th className="px-3 py-2.5 text-start font-medium">Page</th>
                    <th className="px-3 py-2.5 text-start font-medium"><span className="sr-only">Type</span></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-ink-100">
                  {serpShown.map((r) => {
                    const co = r.own ? null : compOf(r.domain);
                    return (
                      <tr key={r.position} className={r.own ? "bg-red-50/60" : ""}>
                        <td className="px-3 py-2 text-end font-medium tabular-nums">{r.position}</td>
                        <td className="max-w-0 px-3 py-2">
                          <p className="truncate font-medium text-ink-900">{r.title ?? r.domain}</p>
                          <a href={r.url} target="_blank" rel="noopener noreferrer nofollow" className="block truncate text-xs text-ink-500 hover:underline" dir="ltr">{r.url}</a>
                        </td>
                        <td className="px-3 py-2 text-end">
                          {r.own ? <Badge tone="brand">your page</Badge> : co ? <Badge>{co.source === "auto" ? "competitor (found automatically)" : "competitor"}</Badge> : null}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="Competitors on this keyword" description={latestComp.length ? `Latest check ${latestComp[0].checked_on}` : undefined} />
          <CardBody>
            {!latestComp.length ? <EmptyState title="No competitor positions yet" /> : (
              <ul className="divide-y divide-ink-100 text-sm">
                {latestComp.sort((a, b) => a.position - b.position).map((c) => {
                  const co = c.competitors as unknown as { domain: string; name: string | null } | null;
                  return (
                    <li key={co?.domain ?? c.url} className="flex justify-between gap-3 py-2">
                      <span className="text-ink-800">{co?.name ?? co?.domain}</span>
                      <span className="font-medium tabular-nums text-ink-900">#{c.position}</span>
                    </li>
                  );
                })}
                {latestSerp && <li className="flex justify-between gap-3 py-2 font-medium"><span className="text-red-700">You</span><span className="tabular-nums">#{latestSerp.serp_position}</span></li>}
              </ul>
            )}
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="Keyword settings" />
          <CardBody>
            <ActionForm action={updateKeyword} className="space-y-3">
                <fieldset disabled={!canEdit} className="space-y-3">
                  <input type="hidden" name="id" value={k.id} />
                  <label className="flex items-center gap-2 text-sm text-ink-700">
                    <input type="checkbox" name="tracked" defaultChecked={k.tracked} className="size-4 accent-red-600" /> Track daily rankings
                  </label>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div>
                      <Label htmlFor="intent">Search intent</Label>
                      <select id="intent" name="intent" defaultValue={k.intent ?? ""} className="h-9 w-full rounded-lg border border-ink-200 bg-white px-2 text-sm">
                        <option value="">Not set</option>
                        {INTENTS.map((i) => <option key={i} value={i}>{i}</option>)}
                      </select>
                    </div>
                    <div>
                      <Label htmlFor="cluster">Group</Label>
                      <input id="cluster" name="cluster" defaultValue={k.cluster ?? ""} className="h-9 w-full rounded-lg border border-ink-200 px-3 text-sm" />
                    </div>
                  </div>
                  <div>
                    <Label htmlFor="target_page_id">Target page</Label>
                    <select id="target_page_id" name="target_page_id" defaultValue={k.target_page_id ?? ""} dir="auto"
                      className="h-9 w-full rounded-lg border border-ink-200 bg-white px-2 text-sm">
                      <option value="">Not set</option>
                      {(pages ?? []).map((p) => <option key={p.id} value={p.id}>{p.path}</option>)}
                    </select>
                    <p className="mt-1 text-xs text-ink-500">The page that should rank for this keyword. Used for cannibalization checks and content suggestions.</p>
                  </div>
                  {canEdit ? <SubmitButton pendingText="Saving…">Save</SubmitButton> : <p className="text-xs text-ink-500">Editors can change these settings.</p>}
                </fieldset>
            </ActionForm>
            {roleAtLeast(profile?.role, "admin") && (
              <ActionForm action={deleteKeyword} className="mt-4 border-t border-ink-100 pt-4">
                <input type="hidden" name="id" value={k.id} />
                <SubmitButton variant="danger" className="h-8 px-3 text-xs">Delete keyword and its history</SubmitButton>
              </ActionForm>
            )}
            <p className="mt-3 text-xs text-ink-500">{k.tracked ? <Badge tone="success">tracked</Badge> : <Badge>not tracked</Badge>}</p>
          </CardBody>
        </Card>
      </div>
    </>
  );
}
