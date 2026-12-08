// Google Ads API: Keyword Planner search volumes and keyword ideas for the UAE (runner-safe: no server-only imports).
// This file is the single place that builds Google Ads requests: OAuth, headers, customer IDs, retries and logging.
// Credentials come from server env vars only and are never logged or returned:
//   GOOGLE_ADS_CLIENT_ID, GOOGLE_ADS_CLIENT_SECRET, GOOGLE_ADS_REFRESH_TOKEN,
//   GOOGLE_ADS_CUSTOMER_ID (the advertising account), GOOGLE_ADS_LOGIN_CUSTOMER_ID (the manager account it is reached
//   through; sent as the login-customer-id header on every account request) and optional GOOGLE_ADS_API_VERSION.
// Developer tokens were retired on 9 September 2026: API access (Test, Explorer, Basic, Standard) now belongs to the
// Google Cloud project of the OAuth client. GOOGLE_ADS_DEVELOPER_TOKEN is optional and only sent if still set.
// Volumes are Google's own Keyword Planner figures (exact for accounts with ad spend, ranges otherwise).
// "Competition" is PAID-search competition, not organic difficulty, and is labelled as such everywhere.

export const ADS_API_VERSION = "v26";
export const UAE_GEO = "geoTargetConstants/2784";
export const LANGUAGE: Record<"en" | "ar", string> = { en: "languageConstants/1000", ar: "languageConstants/1019" };
/** Keyword Planner accepts at most 10,000 keywords per historical-metrics request; smaller batches keep retries cheap. */
export const HISTORICAL_BATCH = 1000;

export const ADS_ENV = ["GOOGLE_ADS_CLIENT_ID", "GOOGLE_ADS_CLIENT_SECRET", "GOOGLE_ADS_REFRESH_TOKEN", "GOOGLE_ADS_CUSTOMER_ID"] as const;
const API_HOST = "https://googleads.googleapis.com";
export const ADWORDS_SCOPE = "https://www.googleapis.com/auth/adwords";

export interface AdsConfig {
  /** Legacy developer token, or "" (no longer needed: access is managed on the Google Cloud project). */
  developerToken: string; clientId: string; clientSecret: string; refreshToken: string;
  /** The advertising account every Keyword Planner and report request operates on (10 digits, no hyphens). */
  customerId: string;
  /** The manager account the signed-in user reaches it through, sent as login-customer-id (10 digits), or null. */
  loginCustomerId: string | null;
  version: string;
}

export class AdsConfigError extends Error {}
export class AdsApiError extends Error {
  constructor(message: string, public status: number, public reason: string | null, public requestId: string | null = null) { super(message); }
}

/** Env values pasted into hPanel often keep their quotes or a trailing newline. */
const clean = (v: string | undefined) => (v ?? "").trim().replace(/^(["'])(.*)\1$/, "$2").trim();

/** "231-871-2095" → "2318712095". Throws (naming the variable) unless exactly 10 digits remain. */
export function normalizeCustomerId(value: string | undefined, name: string): string {
  const id = clean(value).replace(/[\s-]/g, "");
  if (!/^\d{10}$/.test(id)) throw new AdsConfigError(`${name} must be a 10-digit Google Ads customer ID such as 123-456-7890 (hyphens are fine)`);
  return id;
}

/** Shows an ID the way Google Ads does (123-456-7890). Customer IDs are not secret. */
export const formatCustomerId = (id: string) => id.replace(/^(\d{3})(\d{3})(\d{4})$/, "$1-$2-$3");

/**
 * Reads the Google Ads settings from env; throws AdsConfigError naming the missing or malformed variables (names only,
 * never values). A malformed GOOGLE_ADS_LOGIN_CUSTOMER_ID is an error: dropping it silently would send requests
 * without the manager account, and Google answers USER_PERMISSION_DENIED.
 */
export function adsConfig(env: Record<string, string | undefined>): AdsConfig {
  const missing = ADS_ENV.filter((k) => !clean(env[k]));
  if (missing.length) throw new AdsConfigError(`Google Ads is not set up: missing ${missing.join(", ")}`);
  const version = clean(env.GOOGLE_ADS_API_VERSION) || ADS_API_VERSION;
  if (!/^v\d+$/.test(version)) throw new AdsConfigError("GOOGLE_ADS_API_VERSION must look like v26");
  const developerToken = clean(env.GOOGLE_ADS_DEVELOPER_TOKEN);
  if (/\s/.test(developerToken)) throw new AdsConfigError("GOOGLE_ADS_DEVELOPER_TOKEN contains spaces. Developer tokens are no longer needed: remove it from the server environment");
  const customerId = normalizeCustomerId(env.GOOGLE_ADS_CUSTOMER_ID, "GOOGLE_ADS_CUSTOMER_ID");
  const login = clean(env.GOOGLE_ADS_LOGIN_CUSTOMER_ID) ? normalizeCustomerId(env.GOOGLE_ADS_LOGIN_CUSTOMER_ID, "GOOGLE_ADS_LOGIN_CUSTOMER_ID") : null;
  return {
    developerToken, clientId: clean(env.GOOGLE_ADS_CLIENT_ID), clientSecret: clean(env.GOOGLE_ADS_CLIENT_SECRET),
    refreshToken: clean(env.GOOGLE_ADS_REFRESH_TOKEN), customerId, loginCustomerId: login === customerId ? null : login, version,
  };
}

export function adsConfigured(env: Record<string, string | undefined>): boolean {
  try { adsConfig(env); return true; } catch { return false; }
}

/** What to do about the errors people hit while setting this up. */
const HINTS: Record<string, string> = {
  USER_PERMISSION_DENIED: "The signed-in Google user cannot reach this account with this login-customer-id. Set GOOGLE_ADS_LOGIN_CUSTOMER_ID to the manager account the advertising account is linked under, and create the refresh token with a Google user who has access to that manager account.",
  DEVELOPER_TOKEN_NOT_APPROVED: "The Google Cloud project's Google Ads API access level does not allow this call. Explorer access cannot use Keyword Planner: complete Brand verification, then apply for Basic access on the Google Ads API Overview page of the Cloud project (console.cloud.google.com/google/ads-apis/overview).",
  DEVELOPER_TOKEN_PROHIBITED: "This developer token may not be used with this Google Cloud project. Developer tokens are no longer needed: remove GOOGLE_ADS_DEVELOPER_TOKEN from the server environment.",
  DEVELOPER_TOKEN_INVALID: "GOOGLE_ADS_DEVELOPER_TOKEN is not valid. Developer tokens are no longer needed: remove it from the server environment.",
  CUSTOMER_NOT_ENABLED: "The advertising account is not active (cancelled, or set-up such as billing not finished).",
  CUSTOMER_NOT_FOUND: "No account with GOOGLE_ADS_CUSTOMER_ID exists. Check the 10-digit ID shown top right in Google Ads.",
  NOT_ADS_USER: "The Google user behind the refresh token has no Google Ads access. Run npm run google-ads:auth with a user of the manager account.",
  OAUTH_TOKEN_INVALID: "The access token was rejected. Create a new refresh token with npm run google-ads:auth.",
  RESOURCE_EXHAUSTED: "The Google Cloud project's daily operation limit or rate limit was reached. Try again later.",
  invalid_grant: "The refresh token is expired or revoked (consent screen left in Testing, password change or access removed). Run npm run google-ads:auth again.",
  invalid_client: "GOOGLE_ADS_CLIENT_ID or GOOGLE_ADS_CLIENT_SECRET is wrong, or the OAuth client was deleted.",
  unauthorized_client: "The refresh token was created with a different OAuth client. Run npm run google-ads:auth with this client ID and secret.",
};
export const adsHint = (reason: string | null) => (reason && HINTS[reason]) || null;

/** Exchanges the stored refresh token for a short-lived access token (OAuth 2.0, scope adwords). */
export async function adsAccessToken(c: AdsConfig, fetchImpl: typeof fetch): Promise<string> {
  const res = await fetchImpl("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", client_id: c.clientId, client_secret: c.clientSecret, refresh_token: c.refreshToken }),
  });
  const body = (await res.json().catch(() => ({}))) as { access_token?: string; scope?: string; error?: string; error_description?: string };
  if (!res.ok || !body.access_token) {
    // only Google's error code and description: never the request
    const reason = body.error ?? null;
    const hint = adsHint(reason);
    throw new AdsApiError(`Google sign-in failed: ${reason ?? res.status}${body.error_description ? ` (${body.error_description})` : ""}${hint ? `. ${hint}` : ""}`, res.status, reason);
  }
  if (body.scope && !body.scope.split(" ").includes(ADWORDS_SCOPE)) {
    throw new AdsApiError("Google sign-in worked, but the refresh token was created without the Google Ads (adwords) scope. Run npm run google-ads:auth again.", 403, "missing_scope");
  }
  return body.access_token;
}

/**
 * The headers of every Google Ads request, in one place so the manager account
 * (login-customer-id) are sent the same way by every module. `login: false` only for calls that are not about one
 * account (customers:listAccessibleCustomers).
 */
export function adsHeaders(c: AdsConfig, accessToken: string, o: { login?: boolean } = {}): Record<string, string> {
  return {
    authorization: `Bearer ${accessToken}`, "content-type": "application/json",
    ...(c.developerToken ? { "developer-token": c.developerToken } : {}),
    ...(o.login !== false && c.loginCustomerId ? { "login-customer-id": c.loginCustomerId } : {}),
  };
}

/** Diagnostic log: receives customer IDs, endpoint, HTTP status and Google's request-id only. */
export type AdsLog = (event: string, data: Record<string, unknown>) => void;

export interface AdsClient {
  config: AdsConfig;
  /** POST customers/{customerId}{method}; customerId defaults to GOOGLE_ADS_CUSTOMER_ID. */
  call: <T>(method: string, body: unknown, o?: { customerId?: string }) => Promise<T>;
  /** GET on the API root, e.g. "customers:listAccessibleCustomers". */
  get: <T>(path: string) => Promise<T>;
  requests: () => number;
}

/**
 * The one Google Ads client every module uses. Retries 429/5xx twice with backoff and gets a fresh access token once
 * on 401. Logs each response with the operating and login customer IDs, the HTTP status and Google's request-id,
 * never a token or secret.
 */
export async function adsClient(env: Record<string, string | undefined>, fetchImpl: typeof fetch,
  sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)), log: AdsLog = () => {}): Promise<AdsClient> {
  const config = adsConfig(env);
  let token = await adsAccessToken(config, fetchImpl);
  let n = 0;
  const send = async <T>(httpMethod: "GET" | "POST", path: string, body: unknown, customerId: string | null): Promise<T> => {
    const login = customerId != null;
    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
      n++;
      const res = await fetchImpl(`${API_HOST}/${config.version}/${path}`, {
        method: httpMethod, headers: adsHeaders(config, token, { login }), ...(httpMethod === "POST" ? { body: JSON.stringify(body) } : {}),
      });
      const headerId = res.headers?.get?.("request-id") ?? null;
      log("google_ads_request", {
        endpoint: path.replace(/^customers\/\d+/, "customers/{id}"), customer_id: customerId,
        login_customer_id: login ? config.loginCustomerId : null, status: res.status, request_id: headerId,
      });
      if (res.ok) return (await res.json()) as T;
      const err = (await res.json().catch(() => ({}))) as { error?: { message?: string; status?: string; details?: { requestId?: string; errors?: { errorCode?: Record<string, string>; message?: string }[] }[] } };
      const detail = err.error?.details?.flatMap((d) => d.errors ?? [])[0];
      const reason = detail?.errorCode ? Object.values(detail.errorCode)[0] : err.error?.status ?? null;
      const requestId = headerId ?? err.error?.details?.find((d) => d.requestId)?.requestId ?? null;
      if (res.status === 401 && !refreshed) { refreshed = true; token = await adsAccessToken(config, fetchImpl); continue; }
      if ((res.status === 429 || res.status >= 500) && attempt < 2) { await sleep(2000 * 2 ** attempt); continue; }
      const hint = adsHint(reason);
      const ids = customerId ? ` (customer ${formatCustomerId(customerId)}, login-customer-id ${config.loginCustomerId ? formatCustomerId(config.loginCustomerId) : "not set"})` : "";
      throw new AdsApiError(
        `Google Ads API ${res.status}${reason ? ` ${reason}` : ""}: ${detail?.message ?? err.error?.message ?? "request failed"}${ids}${requestId ? ` [request-id ${requestId}]` : ""}${hint ? `. ${hint}` : ""}`,
        res.status, reason, requestId);
    }
  };
  return {
    config,
    call: (method, body, o = {}) => { const id = o.customerId ?? config.customerId; return send("POST", `customers/${id}${method}`, body, id); },
    get: (path) => send("GET", path, undefined, null),
    requests: () => n,
  };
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


// ------------------------------------------------------------------ account access

export interface AdsAccount { id: string; name: string | null; currency: string | null; manager: boolean; testAccount: boolean; status: string | null }

/** The operating account's name, currency (bids are reported in it), status and type. Doubles as the access check. */
export async function accountInfo(client: AdsClient): Promise<AdsAccount> {
  const res = await client.call<{ results?: { customer?: { id?: string | number; descriptiveName?: string; currencyCode?: string; manager?: boolean; testAccount?: boolean; status?: string } }[] }>(
    "/googleAds:search", { query: "SELECT customer.id, customer.descriptive_name, customer.currency_code, customer.manager, customer.test_account, customer.status FROM customer LIMIT 1" });
  const c = res.results?.[0]?.customer ?? {};
  return { id: String(c.id ?? client.config.customerId), name: c.descriptiveName ?? null, currency: c.currencyCode ?? null,
    manager: c.manager === true, testAccount: c.testAccount === true, status: c.status ?? null };
}

/** Problems with the operating account itself that stop Keyword Planner, or null. */
export function accountProblem(a: AdsAccount): string | null {
  if (a.manager) return `${formatCustomerId(a.id)} is a manager account. Keyword Planner runs on an advertising account: set GOOGLE_ADS_CUSTOMER_ID to the advertising account and GOOGLE_ADS_LOGIN_CUSTOMER_ID to the manager.`;
  if (a.status && a.status !== "ENABLED") return `Account ${formatCustomerId(a.id)} is ${a.status.toLowerCase()}, not enabled.`;
  return null;
}

export interface AdsCheck { name: string; ok: boolean; detail: string }

/**
 * Connection test, run before keyword research and from Settings or the runner CLI. In order:
 * settings, Google sign-in, accounts the signed-in user can open, the advertising account under the manager,
 * access to the advertising account, and one Keyword Planner request. Stops at the first failure; costs at most
 * five API operations. Output holds customer IDs, statuses, request IDs and Google's messages only.
 */
export async function adsConnectionTest(env: Record<string, string | undefined>, fetchImpl: typeof fetch, log: AdsLog = () => {}): Promise<{ ok: boolean; checks: AdsCheck[]; account: AdsAccount | null }> {
  const checks: AdsCheck[] = [];
  const done = (account: AdsAccount | null = null) => ({ ok: checks.every((c) => c.ok), checks, account });
  const fail = (name: string, e: unknown) => { checks.push({ name, ok: false, detail: (e as Error).message }); return done(); };

  let config: AdsConfig;
  try { config = adsConfig(env); } catch (e) { return fail("Settings", e); }
  const login = config.loginCustomerId;
  checks.push({ name: "Settings", ok: true, detail: `operating customer ${formatCustomerId(config.customerId)}, login-customer-id ${login ? formatCustomerId(login) : "not set (direct access)"}, API ${config.version}` });

  let client: AdsClient;
  try { client = await adsClient(env, fetchImpl, undefined, log); } catch (e) { return fail("Google sign-in", e); }
  checks.push({ name: "Google sign-in", ok: true, detail: "refresh token accepted, adwords scope granted" });

  try {
    const r = await client.get<{ resourceNames?: string[] }>("customers:listAccessibleCustomers");
    const ids = (r.resourceNames ?? []).map((n) => n.replace("customers/", ""));
    const entry = login ?? config.customerId;
    if (!ids.includes(entry)) {
      checks.push({ name: "Accounts the signed-in user can open", ok: false,
        detail: `${formatCustomerId(entry)} is not among them (${ids.length ? ids.map(formatCustomerId).join(", ") : "none"}). Create the refresh token with a Google user who is a user of ${login ? "manager account" : "account"} ${formatCustomerId(entry)}.` });
      return done();
    }
    checks.push({ name: "Accounts the signed-in user can open", ok: true, detail: `${ids.length} account(s), including ${formatCustomerId(entry)}` });
  } catch (e) { return fail("Accounts the signed-in user can open", e); }

  if (login) {
    try {
      const r = await client.call<{ results?: { customerClient?: { id?: string | number; status?: string; manager?: boolean } }[] }>("/googleAds:search",
        { query: `SELECT customer_client.id, customer_client.status, customer_client.manager FROM customer_client WHERE customer_client.id = ${config.customerId}` },
        { customerId: login });
      const link = r.results?.[0]?.customerClient;
      if (!link) {
        checks.push({ name: "Advertising account under the manager", ok: false,
          detail: `${formatCustomerId(config.customerId)} is not linked under manager ${formatCustomerId(login)}. Accept the link in Google Ads, or set GOOGLE_ADS_LOGIN_CUSTOMER_ID to the manager it is linked under.` });
        return done();
      }
      checks.push({ name: "Advertising account under the manager", ok: true, detail: `${formatCustomerId(config.customerId)} is linked under ${formatCustomerId(login)} (${String(link.status ?? "status unknown").toLowerCase()})` });
    } catch (e) { return fail("Advertising account under the manager", e); }
  }

  let account: AdsAccount;
  try { account = await accountInfo(client); } catch (e) { return fail("Advertising account access", e); }
  const problem = accountProblem(account);
  checks.push({ name: "Advertising account access", ok: !problem,
    detail: problem ?? `${account.name ?? "unnamed"} (${formatCustomerId(account.id)}), currency ${account.currency ?? "unknown"}${account.testAccount ? ", TEST account" : ""}` });
  if (problem) return done(account);

  try {
    const m = await historicalMetrics(client, ["ac repair dubai"], "en");
    const v = m.get("ac repair dubai")?.avgMonthlySearches;
    checks.push({ name: "Keyword Planner (UAE)", ok: true, detail: v == null ? "request accepted; Google has no volume for the sample keyword" : `request accepted; "ac repair dubai" has ${v} searches/month` });
  } catch (e) { return fail("Keyword Planner (UAE)", e); }
  return done(account);
}
