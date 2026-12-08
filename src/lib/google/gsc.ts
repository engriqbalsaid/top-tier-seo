// Google Search Console API: Search Analytics, URL Inspection and sitemap submission.
import type { FetchLike } from "./auth";
import { googleJson } from "./http";

export type GscDimension = "date" | "device" | "page" | "query" | "country";

export interface GscRow {
  keys: string[];
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}

export interface GscClientOptions {
  siteUrl: string;               // "sc-domain:example.com" or "https://www.example.com/"
  token: () => Promise<string>;
  fetchImpl?: FetchLike;
  signal?: AbortSignal;
  onRequest?: () => void;
  /** "all" includes Google's preliminary figures for the most recent days (as the Search Console screen does). */
  dataState?: "final" | "all";
  /** With dataState "all" and a date dimension: the first day Google is still processing, when the range has one. */
  onIncompleteFrom?: (date: string) => void;
}

const API = "https://searchconsole.googleapis.com";
const PAGE_SIZE = 25_000; // API maximum

/** All rows for a date range and set of dimensions, following pagination. */
export async function searchAnalytics(o: GscClientOptions, startDate: string, endDate: string, dimensions: GscDimension[], maxRows = 500_000): Promise<GscRow[]> {
  const out: GscRow[] = [];
  for (let startRow = 0; startRow < maxRows; startRow += PAGE_SIZE) {
    const res = await googleJson<{ rows?: GscRow[]; metadata?: { firstIncompleteDate?: string; first_incomplete_date?: string } }>({
      url: `${API}/webmasters/v3/sites/${encodeURIComponent(o.siteUrl)}/searchAnalytics/query`,
      token: o.token, fetchImpl: o.fetchImpl, signal: o.signal, onRequest: o.onRequest,
      body: { startDate, endDate, dimensions, type: "web", rowLimit: PAGE_SIZE, startRow, dataState: o.dataState ?? "final" },
    });
    const incomplete = res.metadata?.firstIncompleteDate ?? res.metadata?.first_incomplete_date;
    if (incomplete && /^\d{4}-\d{2}-\d{2}$/.test(incomplete)) o.onIncompleteFrom?.(incomplete);
    const rows = res.rows ?? [];
    out.push(...rows);
    if (rows.length < PAGE_SIZE) break;
  }
  return out;
}

export interface IndexStatusResult {
  verdict?: string;
  coverageState?: string;
  indexingState?: string;
  robotsTxtState?: string;
  pageFetchState?: string;
  googleCanonical?: string;
  userCanonical?: string;
  lastCrawlTime?: string;
  crawledAs?: string;
  sitemap?: string[];
  referringUrls?: string[];
  /** Search Console's own link to this inspection (from inspectionResult, kept with the result). */
  inspectionResultLink?: string;
}

/** URL Inspection API (quota: 2,000 per day and 600 per minute per property). */
export async function inspectUrl(o: GscClientOptions, inspectionUrl: string): Promise<IndexStatusResult> {
  const res = await googleJson<{ inspectionResult?: { indexStatusResult?: IndexStatusResult; inspectionResultLink?: string } }>({
    url: `${API}/v1/urlInspection/index:inspect`,
    token: o.token, fetchImpl: o.fetchImpl, signal: o.signal, onRequest: o.onRequest,
    body: { inspectionUrl, siteUrl: o.siteUrl, languageCode: "en-US" },
  });
  const link = res.inspectionResult?.inspectionResultLink;
  return { ...(res.inspectionResult?.indexStatusResult ?? {}), ...(link ? { inspectionResultLink: link } : {}) };
}

/**
 * Asks Google to re-read a sitemap (sitemaps.submit). This is the supported way to tell Google about new or
 * changed pages. Needs the read-write scope and Full or Owner permission for the service account.
 */
export async function submitSitemap(o: GscClientOptions, feedpath: string): Promise<void> {
  await googleJson<unknown>({
    url: `${API}/webmasters/v3/sites/${encodeURIComponent(o.siteUrl)}/sitemaps/${encodeURIComponent(feedpath)}`,
    method: "PUT", token: o.token, fetchImpl: o.fetchImpl, signal: o.signal, onRequest: o.onRequest,
  });
}
