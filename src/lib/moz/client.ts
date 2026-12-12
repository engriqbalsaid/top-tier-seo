// Moz API v3 client (JSON-RPC 2.0, https://api.moz.com/jsonrpc, token in the x-moz-token header).
//
// IMPORTANT: Moz's reference documentation could not be reached while this was written. The endpoint,
// header and the data.site.metrics.fetch / data.keyword.metrics.fetch method names match several
// independent sources; the list methods and some parameter/field names are best evidence only.
// Everything Moz-specific lives in this file: method names and request templates in MOZ_METHODS, and
// response fields are read through pick(), which accepts the known alternative spellings. If Moz answers
// in a shape this file does not recognise, MozShapeError lists the fields it did return, so a
// `--task moz_weekly --dry-run` run shows exactly what to adjust here.

import { randomUUID } from "node:crypto";

export const MOZ_ENDPOINT = "https://api.moz.com/jsonrpc";

export const MOZ_METHODS = {
  siteMetrics: "data.site.metrics.fetch",
  linkingDomains: "data.site.linking-domain.list",
  linkList: "data.site.link.list",
  keywordMetrics: "data.keyword.metrics.fetch",
  keywordSuggestions: "data.keyword.suggestions.list",
} as const;

export class MozApiError extends Error {
  constructor(public code: number | string | undefined, message: string) { super(message); }
}
export class MozShapeError extends Error {}

type Json = Record<string, unknown>;
type FetchLike = typeof fetch;

export interface MozOptions {
  token: string;
  fetchImpl?: FetchLike;
  signal?: AbortSignal;
  /** Called after each request with the number of result rows it returned (for quota accounting). */
  onRows?: (rows: number) => void;
}

const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** First numeric value among the candidate keys (Moz has renamed some fields between API versions). */
export function pick(obj: unknown, keys: string[]): number | null {
  if (!isObj(obj)) return null;
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  }
  return null;
}

const describe = (v: unknown) => (isObj(v) ? `{${Object.keys(v).slice(0, 15).join(", ")}}` : Array.isArray(v) ? `array(${v.length})` : typeof v);

export async function mozCall(o: MozOptions, method: string, data: Json): Promise<Json> {
  const fetchImpl = o.fetchImpl ?? fetch;
  for (let attempt = 0; ; attempt++) {
    const timeout = AbortSignal.timeout(60_000);
    const res = await fetchImpl(MOZ_ENDPOINT, {
      method: "POST",
      headers: { "x-moz-token": o.token, "content-type": "application/json" },
      // Moz only accepts request IDs made of letters, digits and hyphens ([A-Za-z0-9-]), e.g. a UUID.
      body: JSON.stringify({ jsonrpc: "2.0", id: randomUUID(), method, params: { data } }),
      signal: o.signal ? AbortSignal.any([o.signal, timeout]) : timeout,
    });
    const body = (await res.json().catch(() => null)) as { result?: unknown; error?: { code?: number | string; message?: string; data?: unknown } } | null;
    if ((res.status === 429 || res.status >= 500) && attempt < 3) {
      await new Promise((r) => setTimeout(r, 2 ** attempt * 1500));
      continue;
    }
    if (body?.error) throw new MozApiError(body.error.code, `Moz ${method}: ${body.error.message ?? "error"} (code ${body.error.code ?? res.status})`);
    if (!res.ok) throw new MozApiError(res.status, `Moz ${method}: HTTP ${res.status}`);
    if (!isObj(body?.result)) throw new MozShapeError(`Moz ${method}: unexpected response ${describe(body)}`);
    return body.result;
  }
}

export interface DomainMetrics {
  domain: string;
  domain_authority: number | null;
  page_authority: number | null;
  spam_score: number | null;
  linking_root_domains: number | null;
  external_links: number | null;
  raw: Json;
}

export async function siteMetrics(o: MozOptions, domain: string): Promise<DomainMetrics> {
  const result = await mozCall(o, MOZ_METHODS.siteMetrics, { site_query: { query: domain, scope: "domain" } });
  const m = result.site_metrics ?? result.metrics ?? result;
  if (!isObj(m)) throw new MozShapeError(`Moz site metrics: unexpected result ${describe(result)}`);
  o.onRows?.(1);
  const out: DomainMetrics = {
    domain,
    domain_authority: pick(m, ["domain_authority", "da"]),
    page_authority: pick(m, ["page_authority", "pa"]),
    spam_score: pick(m, ["spam_score"]),
    linking_root_domains: pick(m, ["root_domains_to_root_domain", "linking_root_domains", "root_domains_to_page"]),
    external_links: pick(m, ["external_pages_to_root_domain", "pages_to_root_domain", "external_links"]),
    raw: m,
  };
  if (out.domain_authority === null && out.linking_root_domains === null) {
    throw new MozShapeError(`Moz site metrics: no authority fields in ${describe(m)}`);
  }
  return out;
}

export interface LinkingDomain { domain: string; domain_authority: number | null; spam_score: number | null; links_count: number | null }

function itemsOf(result: Json): unknown[] | null {
  for (const k of ["linking_domains", "results", "domains", "items"]) if (Array.isArray(result[k])) return result[k] as unknown[];
  return null;
}

const DOMAIN_KEYS = ["root_domain", "domain", "source_root_domain", "source_domain", "site", "subdomain"];

function domainIn(obj: Json): string | null {
  for (const k of DOMAIN_KEYS) {
    const v = obj[k];
    if (typeof v === "string" && v.includes(".")) return bareDomain(v);
    if (isObj(v) && typeof v.query === "string") return bareDomain(v.query);
  }
  return null;
}

/** The linking domain of a list row: at the top level, or one level down (e.g. under "source"). */
function domainOf(item: Json): { domain: string; where: Json } | null {
  const top = domainIn(item);
  if (top) return { domain: top, where: item };
  for (const v of Object.values(item)) {
    if (isObj(v)) {
      const d = domainIn(v);
      if (d) return { domain: d, where: v };
    }
  }
  return null;
}

/**
 * Domains linking to `domain`, best first, up to `max`. `complete` is true when the list ended before `max`
 * (only then can a missing domain be treated as lost).
 */
export async function linkingDomains(o: MozOptions, domain: string, max: number, pageSize = 50): Promise<{ items: LinkingDomain[]; complete: boolean }> {
  const items: LinkingDomain[] = [];
  let nextToken: string | null = null;
  while (items.length < max) {
    const limit = Math.min(pageSize, max - items.length);
    const data: Json = { site_query: { query: domain, scope: "domain" }, options: { sort: "source_domain_authority" }, offset: { limit, ...(nextToken ? { token: nextToken } : {}) } };
    const result = await mozCall(o, MOZ_METHODS.linkingDomains, data);
    const list = itemsOf(result);
    if (!list) throw new MozShapeError(`Moz linking domains: no list in ${describe(result)}`);
    o.onRows?.(Math.max(list.length, 1));
    let read = 0;
    for (const raw of list) {
      if (!isObj(raw)) continue;
      const found = domainOf(raw);
      if (!found) continue;
      read++;
      const w = found.where;
      items.push({
        domain: found.domain,
        domain_authority: pick(w, ["domain_authority", "source_domain_authority"]) ?? pick(raw, ["domain_authority", "source_domain_authority"]) ?? pick(raw.site_metrics, ["domain_authority"]),
        spam_score: pick(w, ["spam_score", "source_spam_score"]) ?? pick(raw, ["spam_score", "source_spam_score"]) ?? pick(raw.site_metrics, ["spam_score"]),
        links_count: pick(raw, ["targeted_pages", "links", "link_count", "pages_to_root_domain", "to_target_links"]) ?? pick(w, ["links", "link_count"]),
      });
    }
    // Rows came back but none could be read: never drop them silently, say what Moz sent.
    if (list.length > 0 && read === 0) {
      throw new MozShapeError(`Moz linking domains: ${list.length} rows but no domain field found; a row looks like ${describe(list[0])}`
        + (isObj(list[0]) ? ` with nested ${Object.entries(list[0]).filter(([, v]) => isObj(v)).map(([k, v]) => `${k}: ${describe(v)}`).join("; ") || "nothing"}` : ""));
    }
    nextToken = nextTokenOf(result);
    if (!nextToken || list.length < limit) return { items, complete: true };
  }
  return { items, complete: false };
}

/** The cursor for the next page: offset.token (Moz API v3), or next_token at the top level. */
function nextTokenOf(result: Json): string | null {
  const t = isObj(result.offset) ? result.offset.token : result.next_token;
  return typeof t === "string" && t ? t : null;
}

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
const flag = (v: unknown) => v === true || v === 1 || v === "1" || v === "true";
const day = (v: unknown) => { const t = str(v); return t && /^\d{4}-\d{2}-\d{2}/.test(t) ? t.slice(0, 10) : null; };

export interface LinkPage {
  source_url: string; source_domain: string; source_title: string | null; target_url: string | null; anchor_text: string | null;
  nofollow: boolean; domain_authority: number | null; page_authority: number | null; spam_score: number | null;
  first_seen: string | null; last_seen: string | null;
}

/** One row of data.site.link.list: the linking page (source_site_metrics) and the page it links to (target_site_metrics). */
export function linkPageOf(raw: unknown): LinkPage | null {
  if (!isObj(raw)) return null;
  const src = isObj(raw.source_site_metrics) ? raw.source_site_metrics : isObj(raw.source) ? raw.source : raw;
  const tgt = isObj(raw.target_site_metrics) ? raw.target_site_metrics : isObj(raw.target) ? raw.target : {};
  const page = str(src.page) ?? str(src.url) ?? str(raw.source_page) ?? str(raw.source_url);
  if (!page) return null;
  const url = /^https?:\/\//i.test(page) ? page : `https://${page}`;
  let domain: string;
  try { domain = bareDomain(str(src.root_domain) ?? str(raw.source_root_domain) ?? new URL(url).hostname); } catch { return null; }
  const target = str(tgt.page) ?? str(raw.target_page) ?? str(raw.target_url);
  return {
    source_url: url.slice(0, 2000), source_domain: domain, source_title: str(src.title)?.slice(0, 300) ?? null,
    target_url: target ? (/^https?:\/\//i.test(target) ? target : `https://${target}`).slice(0, 2000) : null,
    anchor_text: str(raw.anchor_text)?.slice(0, 300) ?? null, nofollow: flag(raw.nofollow),
    domain_authority: pick(src, ["domain_authority"]) ?? pick(raw, ["source_domain_authority"]),
    page_authority: pick(src, ["page_authority"]) ?? pick(raw, ["source_page_authority"]),
    spam_score: pick(src, ["spam_score"]) ?? pick(raw, ["source_spam_score"]),
    first_seen: day(raw.date_first_seen), last_seen: day(raw.date_last_seen),
  };
}

/**
 * The pages linking to `domain`: the best link from each linking site (options.scope "domain"), strongest sites
 * first, live external links only, up to `max` (Moz returns at most 50 per request; each row uses one row of quota).
 */
export async function linkPages(o: MozOptions, domain: string, max: number, pageSize = 50): Promise<LinkPage[]> {
  const items: LinkPage[] = [];
  let nextToken: string | null = null;
  while (items.length < max) {
    const limit = Math.min(pageSize, max - items.length);
    const data: Json = {
      site_query: { query: domain, scope: "domain" },
      options: { scope: "domain", sort: "source_domain_authority", filters: ["external", "not_deleted"] },
      offset: { limit, ...(nextToken ? { token: nextToken } : {}) },
    };
    const result = await mozCall(o, MOZ_METHODS.linkList, data);
    const list = Array.isArray(result.links) ? result.links : itemsOf(result);
    if (!list) throw new MozShapeError(`Moz link list: no list in ${describe(result)}`);
    o.onRows?.(Math.max(list.length, 1));
    const read = list.map(linkPageOf).filter((x): x is LinkPage => x !== null);
    if (list.length > 0 && read.length === 0) {
      throw new MozShapeError(`Moz link list: ${list.length} rows but no source page found; a row looks like ${describe(list[0])}`
        + (isObj(list[0]) ? ` with nested ${Object.entries(list[0]).filter(([, v]) => isObj(v)).map(([k, v]) => `${k}: ${describe(v)}`).join("; ") || "nothing"}` : ""));
    }
    items.push(...read);
    nextToken = nextTokenOf(result);
    if (!nextToken || list.length < limit) break;
  }
  return items;
}

export interface KeywordMetrics { volume: number | null; difficulty: number | null; organic_ctr: number | null; priority: number | null }

export async function keywordMetrics(o: MozOptions, keyword: string, locale: string): Promise<KeywordMetrics> {
  const result = await mozCall(o, MOZ_METHODS.keywordMetrics, { serp_query: { keyword, locale, device: "desktop", engine: "google" } });
  const m = result.keyword_metrics ?? result.metrics ?? result;
  if (!isObj(m)) throw new MozShapeError(`Moz keyword metrics: unexpected result ${describe(result)}`);
  o.onRows?.(1);
  return {
    volume: pick(m, ["volume", "search_volume", "monthly_volume"]),
    difficulty: pick(m, ["difficulty"]),
    organic_ctr: pick(m, ["organic_ctr"]),
    priority: pick(m, ["priority"]),
  };
}

export interface KeywordSuggestion { keyword: string; relevance: number | null }

const SUGGESTION_LISTS = ["suggestions", "keyword_suggestions", "keywords", "results", "items"];
const SUGGESTION_TEXT = ["keyword", "query", "text", "suggestion"];

/** Text of one suggestion row: a plain string, a text field, or a nested serp_query / keyword object. */
function suggestionText(raw: unknown): string | null {
  if (typeof raw === "string") return raw.trim() || null;
  if (!isObj(raw)) return null;
  for (const k of SUGGESTION_TEXT) {
    const v = raw[k];
    if (typeof v === "string" && v.trim()) return v.trim();
    if (isObj(v)) { const inner = suggestionText(v); if (inner) return inner; }
  }
  if (isObj(raw.serp_query)) return suggestionText(raw.serp_query);
  return null;
}

/**
 * Keywords Moz suggests for a seed keyword, most relevant first, up to `max`. Moz returns no volume here;
 * volumes come from keywordMetrics. One quota row per returned suggestion.
 */
export async function keywordSuggestions(o: MozOptions, keyword: string, locale: string, max: number): Promise<KeywordSuggestion[]> {
  const result = await mozCall(o, MOZ_METHODS.keywordSuggestions, {
    serp_query: { keyword, locale, device: "desktop", engine: "google" }, page: { n: 0, limit: max },
  });
  const list = SUGGESTION_LISTS.map((k) => result[k]).find(Array.isArray) as unknown[] | undefined;
  if (!list) throw new MozShapeError(`Moz keyword suggestions: no list in ${describe(result)}`);
  o.onRows?.(Math.max(list.length, 1));
  const out: KeywordSuggestion[] = [];
  for (const raw of list) {
    const text = suggestionText(raw);
    if (text) out.push({ keyword: text, relevance: pick(raw, ["relevance", "score"]) });
  }
  if (list.length > 0 && out.length === 0) throw new MozShapeError(`Moz keyword suggestions: ${list.length} rows but no keyword field; a row looks like ${describe(list[0])}`);
  return out.slice(0, max);
}

/** Bare registrable host for comparisons: lower case, no scheme, no www, no path. */
export function bareDomain(input: string): string {
  return input.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/[/?#].*$/, "");
}
