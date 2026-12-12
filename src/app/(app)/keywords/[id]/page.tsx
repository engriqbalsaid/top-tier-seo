import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { draftFromCompetitors, getCompetitorSuggestions, setRecommendationStatus } from "@/app/actions/ai";
import { deleteKeyword, updateKeyword } from "@/app/actions/seo";
import { ActionForm, SubmitButton } from "@/components/action-form";
import { LineChart } from "@/components/charts/line-chart";
import { Badge, Card, CardBody, CardHeader, EmptyState, Label, PageHeader, Stat } from "@/components/ui";
import { requireUser, roleAtLeast } from "@/lib/auth";
import { fmtInt } from "@/lib/format";
import { addDays, isoDate } from "@/lib/seo/dates";
import { loadKeywordComparison, type MeasuredRow } from "@/lib/seo/keyword-compare";
import { containsKeyword } from "@/lib/seo/serp-compare";
import { RANK_DEPTH_PAGES } from "@/lib/serp/serper";

export const metadata: Metadata = { title: "Keyword" };

const SOURCES: Record<string, string> = {
  manual: "added manually", gsc: "added from Search Console", moz: "added from Moz", ai: "suggested by the AI assistant", import: "imported", google_ads: "added from Google Ads Keyword Planner (earlier)",
};

const KINDS: Record<string, string> = {
  content: "content", title_meta: "title & description", faq: "FAQs", schema: "structured data", internal_links: "internal links", trust: "trust", other: "other",
};

const REC_NEXT: Record<string, [string, string][]> = {
  open: [["accepted", "Accept"], ["done", "Done"], ["dismissed", "Dismiss"]],
  accepted: [["done", "Done"], ["dismissed", "Dismiss"]],
  done: [["open", "Reopen"]],
};

/** What a measured page cell shows when the page could not be measured. */
function notMeasured(p: MeasuredRow): string {
  if (!p.fetched_at) return "not measured yet";
  if (p.blocked_by_robots) return p.error === "robots.txt could not be read" ? "robots.txt unreadable" : "blocked by robots.txt";
  return p.error ?? "could not be read";
}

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
  const [{ data: serp }, { data: compList }, compare, { data: analysis }, { data: compRecs }] = await Promise.all([
    supabase.from("serp_results").select("checked_on, position, url, domain, title, own")
      .eq("keyword_id", id).eq("device", "desktop").order("checked_on", { ascending: false }).order("position").limit(RANK_DEPTH_PAGES * 10 * 2),
    supabase.from("competitors").select("domain, name, source"),
    loadKeywordComparison(supabase, id, to),
    supabase.from("competitor_analyses").select("summary, missing_topics, compared_urls, model, cost_usd, created_at").eq("keyword_id", id).maybeSingle(),
    supabase.from("seo_recommendations").select("id, title, rationale, impact, effort, status, created_at")
      .eq("keyword_id", id).eq("module", "competitors").in("status", ["open", "accepted", "done"]).order("impact", { ascending: false }).limit(20),
  ]);
  const a = analysis as { summary: string; missing_topics: string[]; compared_urls: string[]; model: string | null; cost_usd: number; created_at: string } | null;
  const recs = (compRecs ?? []) as { id: string; title: string; rationale: string; impact: number; effort: number; status: string }[];
  const comparedRows = compare ? [...compare.above, compare.ours].sort((x, y) => x.position - y.position) : [];
  const lastFetch = comparedRows.reduce<string | null>((m, p) => (p.fetched_at && (!m || p.fetched_at > m) ? p.fetched_at : m), null);
  const canCompare = !!compare?.ours.measured && !!compare?.above.some((p) => p.measured);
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

        {compare && (
          <Card className="xl:col-span-2 scroll-mt-6" id="why-they-outrank">
            <CardHeader title="Why they outrank you"
              description={`Your page and the pages above it for "${k.keyword}": Google's top 3 and the 2 just above you. Actual values read from each page by the weekly competitor_pages job${lastFetch ? ` (last measured ${lastFetch.slice(0, 10)})` : ""}; robots.txt is respected.`}
              action={<Link href="/competitors/outranked" className="text-sm font-medium text-red-700 hover:underline">All outranked keywords →</Link>} />
            <CardBody className="space-y-5">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[860px] text-sm">
                  <thead className="border-b border-ink-100 text-xs uppercase tracking-wide text-ink-500">
                    <tr>
                      <th className="w-12 px-2 py-2 text-end font-medium">#</th>
                      <th className="px-2 py-2 text-start font-medium">Page</th>
                      <th className="px-2 py-2 text-end font-medium">Words</th>
                      <th className="px-2 py-2 text-end font-medium" title="H2 and H3 headings">Sections</th>
                      <th className="px-2 py-2 text-end font-medium">FAQs</th>
                      <th className="px-2 py-2 text-end font-medium">Images</th>
                      <th className="px-2 py-2 text-start font-medium" title="Whether every word of the keyword is in the title / H1">Keyword in</th>
                      <th className="px-2 py-2 text-start font-medium">Structured data</th>
                      <th className="px-2 py-2 text-start font-medium">Updated</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-ink-100">
                    {comparedRows.map((p) => (
                      <tr key={p.url} className={p.own ? "bg-red-50/60" : ""}>
                        <td className="px-2 py-2 text-end font-medium tabular-nums">{p.position}</td>
                        <td className="w-[24%] max-w-0 px-2 py-2">
                          <p className="truncate font-medium text-ink-900">{p.own ? "Your page" : p.domain}</p>
                          <a href={p.url} target="_blank" rel="noopener noreferrer nofollow" className="block truncate text-xs text-ink-500 hover:underline" dir="ltr">{p.url}</a>
                        </td>
                        {p.measured ? (
                          <>
                            <td className="px-2 py-2 text-end tabular-nums">{fmtInt(p.word_count ?? 0)}</td>
                            <td className="px-2 py-2 text-end tabular-nums">{p.headings.filter((h) => h.level <= 3).length}</td>
                            <td className="px-2 py-2 text-end tabular-nums">{p.faq_count ?? 0}</td>
                            <td className="px-2 py-2 text-end tabular-nums">{p.images_total ?? 0}</td>
                            <td className="px-2 py-2 text-xs">{[containsKeyword(p.title, k.keyword) && "title", containsKeyword(p.h1, k.keyword) && "H1"].filter(Boolean).join(", ") || "–"}</td>
                            <td className="px-2 py-2 text-xs text-ink-600">{p.schema_types.slice(0, 5).join(", ") || "none"}</td>
                            <td className="px-2 py-2 text-xs tabular-nums text-ink-600">{p.modified_on ?? "–"}</td>
                          </>
                        ) : (
                          <td colSpan={7} className="px-2 py-2 text-xs text-ink-500">{notMeasured(p)}</td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div>
                <p className="mb-2 flex items-center gap-2 text-sm font-medium text-ink-900">Gaps found by measuring <Badge>measured</Badge></p>
                {!canCompare ? (
                  <p className="text-sm text-ink-600">Appears once your page and at least one page above it are measured (weekly competitor_pages job{compare.pending ? `; ${compare.pending} page(s) waiting` : ""}).</p>
                ) : !compare.gaps.length ? (
                  <p className="text-sm text-ink-600">No clear gap in length, sections, FAQs, structured data, keyword use, images or freshness. The difference is likely in topics, links or authority: ask for AI suggestions.</p>
                ) : (
                  <ul className="list-disc space-y-1 ps-5 text-sm text-ink-700">{compare.gaps.map((g) => <li key={g.code}>{g.text}</li>)}</ul>
                )}
              </div>

              <div>
                <p className="mb-2 flex items-center gap-2 text-sm font-medium text-ink-900">Suggestions <Badge tone="warning">AI suggestion</Badge></p>
                {a ? (
                  <div className="space-y-3">
                    <p className="text-sm text-ink-700" dir="auto">{a.summary}</p>
                    {a.missing_topics.length > 0 && (
                      <div className="text-sm"><span className="text-ink-600">Topics they cover and you do not: </span>
                        {a.missing_topics.map((t) => <Badge key={t} className="me-1 mt-1">{t}</Badge>)}</div>
                    )}
                    <ul className="space-y-3">
                      {recs.map((r) => (
                        <li key={r.id} className="border-b border-ink-100 pb-3 last:border-0">
                          <p className="text-sm font-medium text-ink-900" dir="auto">{r.title}</p>
                          <p className="mt-0.5 text-xs text-ink-600" dir="auto">{r.rationale.replace(/^\[[a-z_]+\]\s*/, "")}</p>
                          <div className="mt-1 flex flex-wrap items-center gap-1">
                            {KINDS[r.rationale.match(/^\[([a-z_]+)\]/)?.[1] ?? ""] && <Badge>{KINDS[r.rationale.match(/^\[([a-z_]+)\]/)![1]]}</Badge>}
                            <Badge tone={r.impact >= 4 ? "brand" : "neutral"}>impact {r.impact}</Badge>
                            <Badge>effort {r.effort}</Badge>
                            {r.status !== "open" && <Badge tone="success">{r.status}</Badge>}
                            {canEdit && (REC_NEXT[r.status] ?? []).map(([st, label]) => (
                              <ActionForm key={st} action={setRecommendationStatus} hideSuccess className="inline-block">
                                <input type="hidden" name="id" value={r.id} />
                                <input type="hidden" name="status" value={st} />
                                <SubmitButton variant="ghost" className="h-6 px-2 text-xs">{label}</SubmitButton>
                              </ActionForm>
                            ))}
                          </div>
                        </li>
                      ))}
                    </ul>
                    <p className="text-xs text-ink-500">Written by AI on {a.created_at.slice(0, 10)} from {a.compared_urls.length} pages (${Number(a.cost_usd).toFixed(2)}). Check each suggestion before acting on it.</p>
                  </div>
                ) : (
                  <p className="text-sm text-ink-600">Not asked yet. Claude compares the measured pages (titles, headings, FAQs, structured data and text) and lists specific changes for your page.</p>
                )}
                {canEdit && (
                  <div className="mt-3 flex flex-wrap gap-2">
                    <ActionForm action={getCompetitorSuggestions}>
                      <input type="hidden" name="keyword_id" value={k.id} />
                      <SubmitButton variant="secondary" disabled={!canCompare} pendingText="Comparing pages… (about a minute)">{a ? "Get new suggestions" : "Get suggestions"}</SubmitButton>
                    </ActionForm>
                    <ActionForm action={draftFromCompetitors}>
                      <input type="hidden" name="keyword_id" value={k.id} />
                      <SubmitButton disabled={!canCompare} pendingText="Writing English + Arabic draft… (about a minute)">Write content draft</SubmitButton>
                    </ActionForm>
                  </div>
                )}
                {canEdit && <p className="mt-2 text-xs text-ink-500">Each click is one Claude call, counted against the monthly AI budget and logged. New suggestions replace the ones nobody acted on. The draft opens on the page&apos;s Content page; nothing goes to the website without approval.</p>}
              </div>
            </CardBody>
          </Card>
        )}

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
