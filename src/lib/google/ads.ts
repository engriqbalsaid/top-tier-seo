// Google Ads API: Keyword Planner search volumes and keyword ideas for the UAE (runner-safe: no server-only imports).
// Credentials come from server env vars only and are never logged or returned:
//   GOOGLE_ADS_DEVELOPER_TOKEN, GOOGLE_ADS_CLIENT_ID, GOOGLE_ADS_CLIENT_SECRET, GOOGLE_ADS_REFRESH_TOKEN,
//   GOOGLE_ADS_CUSTOMER_ID, optional GOOGLE_ADS_LOGIN_CUSTOMER_ID (manager account) and GOOGLE_ADS_API_VERSION.
// Volumes are Google's own Keyword Planner figures (exact for accounts with ad spend, ranges otherwise).
// "Competition" is PAID-search competition, not organic difficulty, and is labelled as such everywhere.

export const ADS_API_VERSION = "v26";
export const UAE_GEO = "geoTargetConstants/2784";
export const LANGUAGE: Record<"en" | "ar", string> = { en: "languageConstants/1000", ar: "languageConstants/1019" };
/** Keyword Planner accepts at most 10,000 keywords per historical-metrics request; smaller batches keep retries cheap. */
export const HISTORICAL_BATCH = 1000;

export const ADS_ENV = ["GOOGLE_ADS_DEVELOPER_TOKEN", "GOOGLE_ADS_CLIENT_ID", "GOOGLE_ADS_CLIENT_SECRET", "GOOGLE_ADS_REFRESH_TOKEN", "GOOGLE_ADS_CUSTOMER_ID"] as const;

export interface AdsConfig {
  developerToken: string; clientId: string; clientSecret: string; refreshToken: string;
  customerId: string; loginCustomerId: string | null; version: string;
}

export class AdsConfigError extends Error {}
export class AdsApiError extends Error {
  constructor(message: string, public status: number, public reason: string | null) { super(message); }
}

const digits = (v: string | undefined) => (v ?? "").replace(/[^0-9]/g, "");

/** Reads the Ads settings from env; throws AdsConfigError naming the missing variables (names only, never values). */
export function adsConfig(env: Record<string, string | undefined>): AdsConfig {
  const missing = ADS_ENV.filter((k) => !env[k]?.trim());
  if (missing.length) throw new AdsConfigError(`Google Ads is not set up: missing ${missing.join(", ")}`);
  const version = env.GOOGLE_ADS_API_VERSION?.trim() || ADS_API_VERSION;
  if (!/^v\d+$/.test(version)) throw new AdsConfigError("GOOGLE_ADS_API_VERSION must look like v26");
  const customerId = digits(env.GOOGLE_ADS_CUSTOMER_ID);
  if (customerId.length !== 10) throw new AdsConfigError("GOOGLE_ADS_CUSTOMER_ID must be the 10-digit Ads customer ID (dashes are fine)");
  const login = digits(env.GOOGLE_ADS_LOGIN_CUSTOMER_ID);
  return {
    developerToken: env.GOOGLE_ADS_DEVELOPER_TOKEN!.trim(), clientId: env.GOOGLE_ADS_CLIENT_ID!.trim(),
    clientSecret: env.GOOGLE_ADS_CLIENT_SECRET!.trim(), refreshToken: env.GOOGLE_ADS_REFRESH_TOKEN!.trim(),
    customerId, loginCustomerId: login.length === 10 ? login : null, version,
  };
}

export function adsConfigured(env: Record<string, string | undefined>): boolean {
  try { adsConfig(env); return true; } catch { return false; }
}

/** Exchanges the stored refresh token for a short-lived access token (OAuth 2.0, scope adwords). */
export async function adsAccessToken(c: AdsConfig, fetchImpl: typeof fetch): Promise<string> {
  const res = await fetchImpl("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", client_id: c.clientId, client_secret: c.clientSecret, refresh_token: c.refreshToken }),
  });
  const body = (await res.json().catch(() => ({}))) as { access_token?: string; error?: string; error_description?: string };
  if (!res.ok || !body.access_token) {
    // only Google's error code and description: never the request
    throw new AdsApiError(`Google sign-in failed: ${body.error ?? res.status}${body.error_description ? ` (${body.error_description})` : ""}`, res.status, body.error ?? null);
  }
  return body.access_token;
}

export interface AdsClient { config: AdsConfig; call: <T>(method: string, body: unknown) => Promise<T>; requests: () => number }

/** A client bound to one access token. Retries 429/5xx twice with backoff. */
export async function adsClient(env: Record<string, string | undefined>, fetchImpl: typeof fetch, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))): Promise<AdsClient> {
  const config = adsConfig(env);
  const token = await adsAccessToken(config, fetchImpl);
  let n = 0;
  const call = async <T>(method: string, body: unknown): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
      n++;
      const res = await fetchImpl(`https://googleads.googleapis.com/${config.version}/customers/${config.customerId}${method}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`, "developer-token": config.developerToken, "content-type": "application/json",
          ...(config.loginCustomerId ? { "login-customer-id": config.loginCustomerId } : {}),
        },
        body: JSON.stringify(body),
      });
      if (res.ok) return (await res.json()) as T;
      const err = (await res.json().catch(() => ({}))) as { error?: { message?: string; status?: string; details?: { errors?: { errorCode?: Record<string, string>; message?: string }[] }[] } };
      const detail = err.error?.details?.flatMap((d) => d.errors ?? [])[0];
      const reason = detail?.errorCode ? Object.values(detail.errorCode)[0] : err.error?.status ?? null;
      if ((res.status === 429 || res.status >= 500) && attempt < 2) { await sleep(2000 * 2 ** attempt); continue; }
      throw new AdsApiError(`Google Ads API ${res.status}${reason ? ` ${reason}` : ""}: ${detail?.message ?? err.error?.message ?? "request failed"}`, res.status, reason);
    }
  };
  return { config, call, requests: () => n };
}

// ------------------------------------------------------------------ Keyword Planner

export type Competition = "LOW" | "MEDIUM" | "HIGH" | "UNSPECIFIED" | "UNKNOWN";

export interface PlannerMetrics {
  keyword: string;
  avgMonthlySearches: number | null;
  competition: Competition | null;
  competitionIndex: number | null;
  lowBid: number | null;    // top-of-page bid, low range, in the account currency
  highBid: number | null;
  monthly: { month: string; searches: number }[];
}

interface RawMetrics {
  avgMonthlySearches?: string | number; competition?: string; competitionIndex?: string | number;
  lowTopOfPageBidMicros?: string | number; highTopOfPageBidMicros?: string | number;
  monthlySearchVolumes?: { year?: string | number; month?: string; monthlySearches?: string | number }[];
}

const MONTHS = ["JANUARY", "FEBRUARY", "MARCH", "APRIL", "MAY", "JUNE", "JULY", "AUGUST", "SEPTEMBER", "OCTOBER", "NOVEMBER", "DECEMBER"];
const num = (v: unknown) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const micros = (v: unknown) => (num(v) == null ? null : Math.round(Number(v) / 10_000) / 100);

export function parseMetrics(keyword: string, m: RawMetrics | undefined): PlannerMetrics {
  return {
    keyword,
    avgMonthlySearches: num(m?.avgMonthlySearches),
    competition: (m?.competition as Competition | undefined) ?? null,
    competitionIndex: num(m?.competitionIndex),
    lowBid: micros(m?.lowTopOfPageBidMicros),
    highBid: micros(m?.highTopOfPageBidMicros),
    monthly: (m?.monthlySearchVolumes ?? []).flatMap((v) => {
      const mi = MONTHS.indexOf(String(v.month ?? ""));
      const y = num(v.year);
      return mi >= 0 && y ? [{ month: `${y}-${String(mi + 1).padStart(2, "0")}`, searches: num(v.monthlySearches) ?? 0 }] : [];
    }),
  };
}

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");

/**
 * Average monthly searches in the UAE for each keyword (Google Search only). Close variants Google merges into one
 * row are matched back to every keyword they cover. Keywords Google has no data for are left out of the map.
 */
export async function historicalMetrics(client: AdsClient, keywords: string[], locale: "en" | "ar"): Promise<Map<string, PlannerMetrics>> {
  const out = new Map<string, PlannerMetrics>();
  const unique = [...new Set(keywords.map(norm).filter(Boolean))];
  for (let i = 0; i < unique.length; i += HISTORICAL_BATCH) {
    const batch = unique.slice(i, i + HISTORICAL_BATCH);
    const res = await client.call<{ results?: { text?: string; closeVariants?: string[]; keywordMetrics?: RawMetrics }[] }>(
      ":generateKeywordHistoricalMetrics",
      { keywords: batch, language: LANGUAGE[locale], geoTargetConstants: [UAE_GEO], keywordPlanNetwork: "GOOGLE_SEARCH", includeAdultKeywords: false });
    for (const r of res.results ?? []) {
      if (!r.text) continue;
      for (const k of [r.text, ...(r.closeVariants ?? [])].map(norm)) {
        if (batch.includes(k) && !out.has(k)) out.set(k, parseMetrics(k, r.keywordMetrics));
      }
    }
  }
  return out;
}

/** Keyword ideas related to seed keywords and/or a page URL, for the UAE, with Google's search volumes. */
export async function keywordIdeas(client: AdsClient, o: { keywords?: string[]; url?: string; locale: "en" | "ar"; max?: number }): Promise<PlannerMetrics[]> {
  const seeds = (o.keywords ?? []).map(norm).filter(Boolean).slice(0, 20);
  const seed = seeds.length && o.url ? { keywordAndUrlSeed: { keywords: seeds, url: o.url } }
    : seeds.length ? { keywordSeed: { keywords: seeds } } : o.url ? { urlSeed: { url: o.url } } : null;
  if (!seed) return [];
  const max = Math.min(o.max ?? 100, 1000);
  const out: PlannerMetrics[] = [];
  let pageToken: string | undefined;
  do {
    const res = await client.call<{ results?: { text?: string; keywordIdeaMetrics?: RawMetrics }[]; nextPageToken?: string }>(":generateKeywordIdeas", {
      ...seed, language: LANGUAGE[o.locale], geoTargetConstants: [UAE_GEO], keywordPlanNetwork: "GOOGLE_SEARCH",
      includeAdultKeywords: false, pageSize: Math.min(max - out.length, 1000), ...(pageToken ? { pageToken } : {}),
    });
    for (const r of res.results ?? []) if (r.text) out.push(parseMetrics(norm(r.text), r.keywordIdeaMetrics));
    pageToken = res.nextPageToken || undefined;
  } while (pageToken && out.length < max);
  return out.slice(0, max);
}

/** The Ads account's currency (bids are reported in it). */
export async function accountCurrency(client: AdsClient): Promise<string | null> {
  const res = await client.call<{ results?: { customer?: { currencyCode?: string } }[] }>("/googleAds:search", { query: "SELECT customer.currency_code FROM customer LIMIT 1" });
  return res.results?.[0]?.customer?.currencyCode ?? null;
}
