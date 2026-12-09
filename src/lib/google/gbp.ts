// Google Business Profile APIs, read only. A service account cannot manage a Business Profile, so these calls use
// OAuth for a Google account that manages the profile: a client ID/secret and a refresh token, from server env vars
// only. Tokens and secrets are never logged or returned; errors carry Google's error code and message only.
//
// - Account Management v1 (accounts) and Business Information v1 (locations): find the location and read its
//   name, address and phone. Request formats checked against Google's discovery documents.
// - Business Profile Performance v1: daily calls, direction requests, website clicks and profile views.
// - My Business v4: reviews and posts (the only API that serves them).
import type { FetchLike } from "./auth";
import { googleJson } from "./http";

export const GBP_SCOPE = "https://www.googleapis.com/auth/business.manage";
export const GBP_ENV = ["GBP_OAUTH_CLIENT_ID", "GBP_OAUTH_CLIENT_SECRET", "GBP_OAUTH_REFRESH_TOKEN"] as const;

export const GBP_METRICS = [
  "CALL_CLICKS", "BUSINESS_DIRECTION_REQUESTS", "WEBSITE_CLICKS", "BUSINESS_CONVERSATIONS",
  "BUSINESS_IMPRESSIONS_DESKTOP_MAPS", "BUSINESS_IMPRESSIONS_DESKTOP_SEARCH", "BUSINESS_IMPRESSIONS_MOBILE_MAPS", "BUSINESS_IMPRESSIONS_MOBILE_SEARCH",
] as const;

export interface GbpClient {
  token: () => Promise<string>;
  fetchImpl: FetchLike;
  signal?: AbortSignal;
  onRequest?: () => void;
}

/** Names of the GBP env vars that are missing (names only, never values). */
export function missingGbpEnv(env: Record<string, string | undefined>): string[] {
  return GBP_ENV.filter((k) => !env[k]?.trim());
}

/** Access tokens from the refresh token, cached until a minute before expiry. */
export function gbpTokenProvider(env: Record<string, string | undefined>, fetchImpl: FetchLike = fetch) {
  let cached: { token: string; expiresAt: number } | null = null;
  return async (): Promise<string> => {
    if (cached && cached.expiresAt - 60_000 > Date.now()) return cached.token;
    const res = await fetchImpl("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token", client_id: env.GBP_OAUTH_CLIENT_ID!.trim(),
        client_secret: env.GBP_OAUTH_CLIENT_SECRET!.trim(), refresh_token: env.GBP_OAUTH_REFRESH_TOKEN!.trim(),
      }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string; error_description?: string };
    if (!res.ok || !body.access_token) {
      const hint = body.error === "invalid_grant" ? " The refresh token was revoked or has expired: create a new one (docs/GOOGLE.md, Business Profile)." : "";
      throw new Error(`Business Profile sign-in failed (${res.status} ${body.error ?? "no access token"}).${hint}`);
    }
    cached = { token: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 };
    return cached.token;
  };
}

const get = <T>(c: GbpClient, url: string) => googleJson<T>({ url, token: c.token, fetchImpl: c.fetchImpl, signal: c.signal, onRequest: c.onRequest, method: "GET" });

export interface GbpLocation {
  account_name: string;   // accounts/123
  location_name: string;  // locations/456
  title: string | null;
  primary_phone: string | null;
  address: string | null;
  website_uri: string | null;
  maps_uri: string | null;
  place_id: string | null;
}

interface RawLocation {
  name?: string; title?: string; websiteUri?: string;
  phoneNumbers?: { primaryPhone?: string };
  storefrontAddress?: { addressLines?: string[]; sublocality?: string; locality?: string; administrativeArea?: string; postalCode?: string; regionCode?: string };
  metadata?: { mapsUri?: string; placeId?: string };
}

export function formatAddress(a: RawLocation["storefrontAddress"]): string | null {
  if (!a) return null;
  const parts = [...(a.addressLines ?? []), a.sublocality, a.locality, a.administrativeArea, a.postalCode]
    .map((p) => p?.trim()).filter((p): p is string => !!p);
  const unique = parts.filter((p, i) => parts.findIndex((q) => q.toLowerCase() === p.toLowerCase()) === i);
  return unique.length ? unique.join(", ") : null;
}

/** Every location the signed-in account manages, with the account it belongs to. */
export async function listLocations(c: GbpClient): Promise<GbpLocation[]> {
  const accounts: string[] = [];
  let token = "";
  for (let i = 0; i < 10; i++) {
    const r = await get<{ accounts?: { name: string }[]; nextPageToken?: string }>(c,
      `https://mybusinessaccountmanagement.googleapis.com/v1/accounts?pageSize=20${token ? `&pageToken=${encodeURIComponent(token)}` : ""}`);
    accounts.push(...(r.accounts ?? []).map((a) => a.name));
    if (!r.nextPageToken) break;
    token = r.nextPageToken;
  }
  const out: GbpLocation[] = [];
  const readMask = "name,title,phoneNumbers,storefrontAddress,websiteUri,metadata";
  for (const account of accounts) {
    let page = "";
    for (let i = 0; i < 10; i++) {
      const r = await get<{ locations?: RawLocation[]; nextPageToken?: string }>(c,
        `https://mybusinessbusinessinformation.googleapis.com/v1/${account}/locations?readMask=${readMask}&pageSize=100${page ? `&pageToken=${encodeURIComponent(page)}` : ""}`);
      for (const l of r.locations ?? []) {
        if (!l.name) continue;
        out.push({
          account_name: account, location_name: l.name, title: l.title ?? null, primary_phone: l.phoneNumbers?.primaryPhone ?? null,
          address: formatAddress(l.storefrontAddress), website_uri: l.websiteUri ?? null,
          maps_uri: l.metadata?.mapsUri ?? null, place_id: l.metadata?.placeId ?? null,
        });
      }
      if (!r.nextPageToken) break;
      page = r.nextPageToken;
    }
  }
  return out;
}

const host = (u: string | null | undefined) => { try { return new URL(u ?? "").hostname.replace(/^www\./, ""); } catch { return null; } };

/** The location to use: the one set in Settings, else the only one, else the one whose website is ours. */
export function pickLocation(all: GbpLocation[], locationId: string | null, siteUrl: string | null): GbpLocation {
  if (locationId) {
    const hit = all.find((l) => l.location_name === `locations/${locationId}`);
    if (!hit) throw new Error(`Business Profile location ${locationId} (Settings) is not managed by the signed-in Google account. It manages: ${describe(all)}`);
    return hit;
  }
  if (all.length === 1) return all[0];
  const mine = all.filter((l) => host(l.website_uri) && host(l.website_uri) === host(siteUrl));
  if (mine.length === 1) return mine[0];
  if (!all.length) throw new Error("The signed-in Google account manages no Business Profile locations.");
  throw new Error(`Several Business Profile locations found; set the location ID in Settings. Locations: ${describe(all)}`);
}
const describe = (all: GbpLocation[]) => all.slice(0, 10).map((l) => `${l.title ?? "untitled"} (${l.location_name.replace("locations/", "")})`).join(", ") || "none";

const ymd = (iso: string) => { const [y, m, d] = iso.split("-").map(Number); return { y, m, d }; };
const iso = (d: { year?: number; month?: number; day?: number }) =>
  d.year && d.month && d.day ? `${d.year}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}` : null;

interface PerfResponse {
  multiDailyMetricTimeSeries?: { dailyMetricTimeSeries?: { dailyMetric?: string; timeSeries?: { datedValues?: { date?: { year?: number; month?: number; day?: number }; value?: string }[] } }[] }[];
}

/** Daily values for the metrics; Google leaves out the value when it is zero, so those days are stored as 0. */
export function metricRows(res: PerfResponse): { date: string; metric: string; value: number }[] {
  const out: { date: string; metric: string; value: number }[] = [];
  for (const m of res.multiDailyMetricTimeSeries ?? []) {
    for (const s of m.dailyMetricTimeSeries ?? []) {
      if (!s.dailyMetric || !(GBP_METRICS as readonly string[]).includes(s.dailyMetric)) continue;
      for (const v of s.timeSeries?.datedValues ?? []) {
        const date = v.date ? iso(v.date) : null;
        if (date) out.push({ date, metric: s.dailyMetric, value: Number(v.value ?? 0) || 0 });
      }
    }
  }
  return out;
}

export async function fetchMetrics(c: GbpClient, locationName: string, start: string, end: string) {
  const a = ymd(start), b = ymd(end);
  const q = new URLSearchParams();
  for (const m of GBP_METRICS) q.append("dailyMetrics", m);
  q.set("dailyRange.startDate.year", String(a.y)); q.set("dailyRange.startDate.month", String(a.m)); q.set("dailyRange.startDate.day", String(a.d));
  q.set("dailyRange.endDate.year", String(b.y)); q.set("dailyRange.endDate.month", String(b.m)); q.set("dailyRange.endDate.day", String(b.d));
  return metricRows(await get<PerfResponse>(c, `https://businessprofileperformance.googleapis.com/v1/${locationName}:fetchMultiDailyMetricsTimeSeries?${q}`));
}

const STARS: Record<string, number> = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };

interface RawReview {
  reviewId?: string; name?: string; starRating?: string; comment?: string; createTime?: string; updateTime?: string;
  reviewer?: { displayName?: string; isAnonymous?: boolean };
  reviewReply?: { comment?: string; updateTime?: string };
}

export function reviewRow(r: RawReview) {
  const id = r.reviewId ?? r.name?.split("/").pop();
  if (!id || !r.createTime) return null;
  return {
    review_id: id, star_rating: STARS[r.starRating ?? ""] ?? null, comment: r.comment?.slice(0, 10000) ?? null,
    reviewer_name: r.reviewer?.isAnonymous ? null : r.reviewer?.displayName?.slice(0, 200) ?? null,
    create_time: r.createTime, update_time: r.updateTime ?? null,
    reply_comment: r.reviewReply?.comment?.slice(0, 10000) ?? null, reply_time: r.reviewReply?.updateTime ?? null,
  };
}

/** All reviews (up to maxPages × 50), Google's average rating and total. complete = every page was read. */
export async function fetchReviews(c: GbpClient, loc: GbpLocation, maxPages = 40) {
  const rows: NonNullable<ReturnType<typeof reviewRow>>[] = [];
  let token = "", average: number | null = null, total: number | null = null, complete = false;
  for (let i = 0; i < maxPages; i++) {
    const r = await get<{ reviews?: RawReview[]; averageRating?: number; totalReviewCount?: number; nextPageToken?: string }>(c,
      `https://mybusiness.googleapis.com/v4/${loc.account_name}/${loc.location_name}/reviews?pageSize=50${token ? `&pageToken=${encodeURIComponent(token)}` : ""}`);
    if (i === 0) { average = typeof r.averageRating === "number" ? r.averageRating : null; total = typeof r.totalReviewCount === "number" ? r.totalReviewCount : null; }
    for (const x of r.reviews ?? []) { const row = reviewRow(x); if (row) rows.push(row); }
    if (!r.nextPageToken) { complete = true; break; }
    token = r.nextPageToken;
  }
  return { rows, average, total, complete };
}

interface RawPost { name?: string; summary?: string; topicType?: string; state?: string; createTime?: string; updateTime?: string; searchUrl?: string }

export async function fetchPosts(c: GbpClient, loc: GbpLocation, maxPages = 10) {
  const rows: { post_name: string; summary: string | null; topic_type: string | null; state: string | null; create_time: string | null; update_time: string | null; search_url: string | null }[] = [];
  let token = "", complete = false;
  for (let i = 0; i < maxPages; i++) {
    const r = await get<{ localPosts?: RawPost[]; nextPageToken?: string }>(c,
      `https://mybusiness.googleapis.com/v4/${loc.account_name}/${loc.location_name}/localPosts?pageSize=100${token ? `&pageToken=${encodeURIComponent(token)}` : ""}`);
    for (const p of r.localPosts ?? []) {
      if (!p.name) continue;
      rows.push({ post_name: p.name, summary: p.summary?.slice(0, 3000) ?? null, topic_type: p.topicType ?? null, state: p.state ?? null,
        create_time: p.createTime ?? null, update_time: p.updateTime ?? null, search_url: p.searchUrl ?? null });
    }
    if (!r.nextPageToken) { complete = true; break; }
    token = r.nextPageToken;
  }
  return { rows, complete };
}
