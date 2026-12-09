import type { Metadata } from "next";
import Link from "next/link";
import { updateCitationNap } from "@/app/actions/seo";
import { ActionForm, FieldError, SubmitButton } from "@/components/action-form";
import { LineChart } from "@/components/charts/line-chart";
import { Delta } from "@/components/delta";
import { FilterGroup, FilterRow } from "@/components/filters";
import { Badge, Card, CardBody, CardHeader, EmptyState, PageHeader, Stat } from "@/components/ui";
import { requireUser, roleAtLeast } from "@/lib/auth";
import { change, fmtInt, fmtLongDate, fmtPct } from "@/lib/format";
import { PERIODS, parseFilters, periodRange } from "@/lib/periods";
import { isoDaysAgo } from "@/lib/seo/dates";
import { canonicalNap, compareNap, napStatus, type NapFound } from "@/lib/seo/nap";

export const metadata: Metadata = { title: "Local SEO" };

interface Overview {
  metrics: Record<string, { cur: number; prev: number | null }>;
  metrics_last: string | null;
  reviews: { total: number; average: number | null; replied: number; unanswered: number; period_new: number; period_average: number | null;
    period_replied: number; median_reply_hours: number | null; by_stars: Record<string, number> };
  posts: { total: number; period: number; last_post: string | null };
}
interface Day { date: string; calls: number; directions: number; website: number; views: number }
interface Profile { title: string | null; primary_phone: string | null; address: string | null; website_uri: string | null; maps_uri: string | null; average_rating: number | null; total_reviews: number | null; fetched_at: string }
interface Review { review_id: string; star_rating: number | null; comment: string | null; reviewer_name: string | null; create_time: string; reply_comment: string | null }
interface Post { post_name: string; summary: string | null; topic_type: string | null; state: string | null; create_time: string | null; search_url: string | null }
interface Citation {
  id: string; name: string; category: string; status: string; listing_url: string | null;
  listed_name: string | null; listed_address: string | null; listed_phone: string | null;
  nap_status: string | null; nap_found: NapFound | null; nap_error: string | null; nap_checked_at: string | null;
}

const VIEWS = ["BUSINESS_IMPRESSIONS_DESKTOP_MAPS", "BUSINESS_IMPRESSIONS_DESKTOP_SEARCH", "BUSINESS_IMPRESSIONS_MOBILE_MAPS", "BUSINESS_IMPRESSIONS_MOBILE_SEARCH"];
const NAP_TONE: Record<string, "success" | "warning" | "error" | "neutral"> = { match: "success", partial: "warning", not_found: "error", blocked: "neutral", unreachable: "neutral" };
const NAP_LABEL: Record<string, string> = { match: "Matches", partial: "Partly matches", not_found: "Details not found", blocked: "Directory blocks checks", unreachable: "Could not load" };
const n = (v: unknown) => Number(v) || 0;
const daysSince = (iso: string | null) => (iso ? Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000) : null);

export default async function LocalSeoPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { supabase, profile: me } = await requireUser();
  const canEdit = roleAtLeast(me?.role, "editor");
  const f = parseFilters(await searchParams);
  const [{ data: gbp }, { data: settings }, { data: citations }] = await Promise.all([
    supabase.from("gbp_profile").select("title, primary_phone, address, website_uri, maps_uri, average_rating, total_reviews, fetched_at").maybeSingle(),
    supabase.from("seo_settings").select("business_name, business_phone, business_address").maybeSingle(),
    supabase.from("citation_sources").select("id, name, category, status, listing_url, listed_name, listed_address, listed_phone, nap_status, nap_found, nap_error, nap_checked_at")
      .neq("status", "not_suitable").order("name"),
  ]);
  const profile = gbp as Profile | null;
  const nap = canonicalNap(settings, profile);

  return (
    <>
      <PageHeader title="Local SEO" description="Google Business Profile actions, reviews and posts, and whether directories show the same name, address and phone (NAP)." />
      {profile ? <BusinessProfile supabase={supabase} profile={profile} period={f.period} /> : <GbpSetup />}
      <NapCard nap={nap} citations={(citations ?? []) as Citation[]} canEdit={canEdit} />
    </>
  );
}

type Db = Awaited<ReturnType<typeof requireUser>>["supabase"];

async function BusinessProfile({ supabase, profile, period }: { supabase: Db; profile: Profile; period: ReturnType<typeof parseFilters>["period"] }) {
  const { data: range } = await supabase.rpc("gbp_metrics_range");
  const last = (range as { last: string | null } | null)?.last ?? isoDaysAgo(1);
  const { from, to } = periodRange(period, last);
  const [{ data: o }, { data: series }, { data: unanswered }, { data: posts }] = await Promise.all([
    supabase.rpc("gbp_overview", { p_from: from, p_to: to }),
    supabase.rpc("gbp_metric_series", { p_from: from, p_to: to }),
    supabase.from("gbp_reviews").select("review_id, star_rating, comment, reviewer_name, create_time, reply_comment")
      .is("removed_at", null).is("reply_comment", null).order("create_time", { ascending: false }).limit(8),
    supabase.from("gbp_posts").select("post_name, summary, topic_type, state, create_time, search_url").is("removed_at", null).order("create_time", { ascending: false }).limit(5),
  ]);
  const ov = o as Overview;
  const days = (series ?? []) as Day[];
  const metric = (k: string) => ov.metrics[k] ?? { cur: 0, prev: null };
  const views = VIEWS.reduce((t, k) => t + n(metric(k).cur), 0);
  const prevViews = VIEWS.some((k) => metric(k).prev != null) ? VIEWS.reduce((t, k) => t + n(metric(k).prev), 0) : null;
  const r = ov.reviews;
  const responseRate = n(r.total) ? n(r.replied) / n(r.total) : null;
  const periodRate = n(r.period_new) ? n(r.period_replied) / n(r.period_new) : null;
  const sincePost = daysSince(ov.posts.last_post);
  const stat = (label: string, key: string) => (
    <Stat label={label} value={fmtInt(n(metric(key).cur))} hint={<Delta value={change(n(metric(key).cur), metric(key).prev == null ? null : n(metric(key).prev))} />} />
  );

  return (
    <>
      <FilterRow note={`${fmtLongDate(from)} – ${fmtLongDate(to)} · ${profile.title ?? "Business Profile"} · imported ${fmtLongDate(profile.fetched_at.slice(0, 10))}`}>
        <FilterGroup basePath="/local-seo" param="period" options={PERIODS} current={period} params={{ period }} label="Period" />
      </FilterRow>
      <p className="-mt-2 mb-4 text-xs text-ink-500">Actual figures from the Google Business Profile Performance API. Google publishes them a few days late; days without activity count as 0.</p>
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        {stat("Calls", "CALL_CLICKS")}
        {stat("Direction requests", "BUSINESS_DIRECTION_REQUESTS")}
        {stat("Website clicks", "WEBSITE_CLICKS")}
        <Stat label="Profile views" value={fmtInt(views)} hint={<Delta value={change(views, prevViews)} />} />
      </div>

      <div className="mt-6 grid gap-6 xl:grid-cols-2 [&>*]:min-w-0">
        <Card><CardHeader title="Calls, directions and website clicks per day" />
          <CardBody><LineChart label="Actions" data={days.map((d) => ({ date: d.date, value: n(d.calls) + n(d.directions) + n(d.website) }))} /></CardBody></Card>
        <Card><CardHeader title="Profile views per day" description="Google Search and Maps, mobile and desktop" />
          <CardBody><LineChart label="Views" data={days.map((d) => ({ date: d.date, value: n(d.views) }))} /></CardBody></Card>
      </div>

      <div className="mt-6 grid gap-6 xl:grid-cols-5 [&>*]:min-w-0">
        <Card className="xl:col-span-3">
          <CardHeader title="Reviews" description={`${fmtInt(n(r.total))} reviews imported${profile.total_reviews != null ? ` (Google counts ${fmtInt(profile.total_reviews)})` : ""}`} />
          <CardBody>
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
              <Mini label="Average rating" value={r.average != null ? `${Number(r.average).toFixed(1)} ★` : "–"} />
              <Mini label="New in period" value={fmtInt(n(r.period_new))} sub={r.period_average != null ? `${Number(r.period_average).toFixed(1)} ★ average` : undefined} />
              <Mini label="Response rate" value={fmtPct(responseRate, 0)} sub={periodRate != null ? `${fmtPct(periodRate, 0)} for this period's reviews` : "all reviews"} />
              <Mini label="Median reply time" value={r.median_reply_hours != null ? (n(r.median_reply_hours) < 48 ? `${n(r.median_reply_hours).toFixed(0)} h` : `${(n(r.median_reply_hours) / 24).toFixed(0)} days`) : "–"} />
            </div>
            <p className="mt-5 text-xs font-medium uppercase tracking-wide text-ink-500">Waiting for a reply ({fmtInt(n(r.unanswered))})</p>
            {!(unanswered ?? []).length ? <p className="mt-2 text-sm text-ink-500">Every review has a reply.</p> : (
              <ul className="mt-2 divide-y divide-ink-100">
                {((unanswered ?? []) as Review[]).map((v) => (
                  <li key={v.review_id} className="py-2.5 text-sm">
                    <div className="flex flex-wrap items-baseline gap-2">
                      <span className="text-amber-600" aria-label={`${v.star_rating ?? "no"} stars`}>{"★".repeat(v.star_rating ?? 0)}<span className="text-ink-200">{"★".repeat(5 - (v.star_rating ?? 0))}</span></span>
                      <span className="font-medium text-ink-800">{v.reviewer_name ?? "Anonymous"}</span>
                      <span className="text-xs text-ink-500">{fmtLongDate(v.create_time.slice(0, 10))}</span>
                    </div>
                    {v.comment && <p className="mt-0.5 line-clamp-2 text-ink-700" dir="auto">{v.comment}</p>}
                  </li>
                ))}
              </ul>
            )}
            <p className="mt-3 text-xs text-ink-500">
              Reply in <a href="https://business.google.com/reviews" target="_blank" rel="noreferrer" className="font-medium text-red-700 hover:underline">Google Business Profile</a>.
              The portal only reads reviews; it never posts replies.
            </p>
          </CardBody>
        </Card>
        <Card className="xl:col-span-2">
          <CardHeader title="Posts" description={`${fmtInt(n(ov.posts.period))} in this period · ${fmtInt(n(ov.posts.total))} in total`} />
          <CardBody>
            {sincePost == null ? <p className="text-sm text-warning">No posts on the profile yet.</p>
              : sincePost > 30 ? <p className="text-sm text-warning">Last post {sincePost} days ago. Regular posts (offers, finished jobs, seasonal AC tips) keep the profile active.</p>
              : <p className="text-sm text-ink-700">Last post {sincePost === 0 ? "today" : `${sincePost} day${sincePost === 1 ? "" : "s"} ago`}.</p>}
            <ul className="mt-3 divide-y divide-ink-100">
              {((posts ?? []) as Post[]).map((p) => (
                <li key={p.post_name} className="py-2 text-sm">
                  <div className="flex flex-wrap items-center gap-2 text-xs text-ink-500">
                    {p.create_time && <span>{fmtLongDate(p.create_time.slice(0, 10))}</span>}
                    {p.topic_type && <Badge>{p.topic_type.toLowerCase()}</Badge>}
                    {p.state && p.state !== "LIVE" && <Badge tone="warning">{p.state.toLowerCase()}</Badge>}
                    {p.search_url && <a href={p.search_url} target="_blank" rel="noreferrer" className="text-red-700 hover:underline">view</a>}
                  </div>
                  {p.summary && <p className="mt-0.5 line-clamp-2 text-ink-700" dir="auto">{p.summary}</p>}
                </li>
              ))}
            </ul>
          </CardBody>
        </Card>
      </div>
    </>
  );
}

function Mini({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div>
      <p className="text-xs uppercase tracking-wide text-ink-500">{label}</p>
      <p className="mt-1 text-xl font-semibold tabular-nums text-ink-900">{value}</p>
      {sub && <p className="text-xs text-ink-500">{sub}</p>}
    </div>
  );
}

function GbpSetup() {
  return (
    <Card>
      <CardHeader title="Google Business Profile" description="Not connected yet" />
      <CardBody className="space-y-2 text-sm text-ink-700">
        <p>Calls, direction requests, website clicks, reviews and posts appear here after the first <code className="text-xs">gbp_sync</code> run.</p>
        <ol className="list-decimal space-y-1 ps-5">
          <li>Ask Google for Business Profile API access for your Google Cloud project (approval can take a few days).</li>
          <li>Create an OAuth client and a refresh token for the Google account that manages the profile.</li>
          <li>Set <code className="text-xs">GBP_OAUTH_CLIENT_ID</code>, <code className="text-xs">GBP_OAUTH_CLIENT_SECRET</code> and <code className="text-xs">GBP_OAUTH_REFRESH_TOKEN</code> in the runner&apos;s environment (server only).</li>
          <li>Enable <code className="text-xs">gbp_sync</code> in <Link href="/settings" className="font-medium text-red-700 hover:underline">Settings → Scheduled jobs</Link>.</li>
        </ol>
        <p className="text-xs text-ink-500">Step by step: <code>docs/GOOGLE.md</code>, section “Google Business Profile”.</p>
      </CardBody>
    </Card>
  );
}

function NapCard({ nap, citations, canEdit }: { nap: ReturnType<typeof canonicalNap>; citations: Citation[]; canEdit: boolean }) {
  const withUrl = citations.filter((c) => c.listing_url);
  const noUrl = citations.length - withUrl.length;
  const src = (s: string | null) => (s === "gbp" ? "from Business Profile" : s === "settings" ? "from Settings" : "not set");
  const counts = withUrl.reduce<Record<string, number>>((t, c) => { const k = c.nap_status ?? "unchecked"; t[k] = (t[k] ?? 0) + 1; return t; }, {});
  return (
    <Card className="mt-6" id="nap">
      <CardHeader title="NAP consistency" description="Directory listings should show exactly the same business name, address and phone as Google. The nap_check job reads each listing page weekly; you can also type the details a listing shows." />
      <CardBody className="space-y-4">
        <div className="grid gap-3 rounded-lg bg-ink-50 p-3 text-sm sm:grid-cols-3">
          {([["Name", nap.name, nap.source.name], ["Phone", nap.phone, nap.source.phone], ["Address", nap.address, nap.source.address]] as const).map(([k, v, s]) => (
            <div key={k}>
              <p className="text-xs uppercase tracking-wide text-ink-500">{k} <span className="normal-case tracking-normal">({src(s)})</span></p>
              <p className="font-medium text-ink-900" dir="auto">{v ?? <Link href="/settings" className="text-red-700 hover:underline">set in Settings</Link>}</p>
            </div>
          ))}
        </div>
        <p className="text-sm text-ink-700">
          {withUrl.length} listing{withUrl.length === 1 ? "" : "s"} with an address: {Object.entries(counts).map(([k, v]) => `${v} ${(NAP_LABEL[k] ?? "not checked yet").toLowerCase()}`).join(", ") || "none"}.
          {noUrl > 0 && <> {noUrl} more director{noUrl === 1 ? "y has" : "ies have"} no listing address yet: add it in <Link href="/backlinks#citations" className="font-medium text-red-700 hover:underline">Backlinks → Local citations</Link>.</>}
        </p>
      </CardBody>
      <CardBody className="overflow-x-auto border-t border-ink-100 p-0">
        {!withUrl.length ? <div className="p-5"><EmptyState title="No listings to check yet">Add the address of each directory listing in Backlinks → Local citations.</EmptyState></div> : (
          <table className="w-full min-w-[900px] text-sm">
            <thead className="border-b border-ink-100 text-xs uppercase tracking-wide text-ink-500">
              <tr>
                <th className="px-3 py-2.5 text-start font-medium">Directory</th>
                <th className="px-3 py-2.5 text-start font-medium">Automatic check</th>
                <th className="px-3 py-2.5 text-start font-medium">Details shown on the listing</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-ink-100">
              {withUrl.map((c) => {
                const listed = { name: c.listed_name, address: c.listed_address, phone: c.listed_phone };
                const manual = listed.name || listed.address || listed.phone ? compareNap(nap, listed) : null;
                const manualStatus = manual ? napStatus(manual) : null;
                return (
                  <tr key={c.id} className="align-top">
                    <td className="px-3 py-2">
                      <a href={c.listing_url!} target="_blank" rel="noreferrer nofollow" className="font-medium text-ink-900 hover:text-red-700">{c.name}</a>
                      <p className="text-xs text-ink-500">{c.status === "live" ? "listed" : c.status}</p>
                    </td>
                    <td className="px-3 py-2">
                      {c.nap_status ? <Badge tone={NAP_TONE[c.nap_status]}>{NAP_LABEL[c.nap_status]}</Badge> : <span className="text-xs text-ink-500">not checked yet</span>}
                      {c.nap_found && <FoundLine found={c.nap_found} />}
                      {c.nap_error && <p className="mt-0.5 max-w-xs text-xs text-ink-500">{c.nap_error}</p>}
                      {c.nap_checked_at && <p className="text-[11px] text-ink-400">{fmtLongDate(c.nap_checked_at.slice(0, 10))}</p>}
                    </td>
                    <td className="px-3 py-2">
                      {canEdit ? (
                        <ActionForm action={updateCitationNap} hideSuccess className="flex flex-wrap items-center gap-1.5">
                          <input type="hidden" name="id" value={c.id} />
                          <input name="listed_name" defaultValue={c.listed_name ?? ""} placeholder="Name" aria-label={`Name on ${c.name}`} dir="auto" className="h-8 w-40 rounded-lg border border-ink-200 px-2 text-xs" />
                          <input name="listed_phone" defaultValue={c.listed_phone ?? ""} placeholder="Phone" aria-label={`Phone on ${c.name}`} className="h-8 w-28 rounded-lg border border-ink-200 px-2 text-xs" />
                          <input name="listed_address" defaultValue={c.listed_address ?? ""} placeholder="Address" aria-label={`Address on ${c.name}`} dir="auto" className="h-8 w-52 rounded-lg border border-ink-200 px-2 text-xs" />
                          <SubmitButton variant="secondary" className="h-8 px-2.5 text-xs">Save</SubmitButton>
                          <div className="basis-full"><FieldError name="listed_name" /><FieldError name="listed_phone" /><FieldError name="listed_address" /></div>
                        </ActionForm>
                      ) : manual ? null : <span className="text-xs text-ink-500">not entered</span>}
                      {manual && (
                        <p className="mt-1 text-xs">
                          {manualStatus && <Badge tone={NAP_TONE[manualStatus]} className="me-1.5">{NAP_LABEL[manualStatus]}</Badge>}
                          <FoundLine found={manual} inline />
                        </p>
                      )}
                    </td>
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

function FoundLine({ found, inline = false }: { found: NapFound; inline?: boolean }) {
  const part = (label: string, v: boolean | null) => v == null ? null : (
    <span key={label} className={v ? "text-success" : "text-error"}>{v ? "✓" : "✗"} {label}</span>
  );
  const parts = [part("name", found.name), part("phone", found.phone), part("address", found.address)].filter(Boolean);
  if (!parts.length) return null;
  return <span className={`${inline ? "" : "mt-0.5 flex"} inline-flex flex-wrap gap-2 text-xs`}>{parts}</span>;
}
