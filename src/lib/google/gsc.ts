// Google Search Console API: Search Analytics and URL Inspection.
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
}

const API = "https://searchconsole.googleapis.com";
const PAGE_SIZE = 25_000; // API maximum

/** All rows for a date range and set of dimensions, following pagination. */
export async function searchAnalytics(o: GscClientOptions, startDate: string, endDate: string, dimensions: GscDimension[], maxRows = 500_000): Promise<GscRow[]> {
  const out: GscRow[] = [];
  for (let startRow = 0; startRow < maxRows; startRow += PAGE_SIZE) {
    const res = await googleJson<{ rows?: GscRow[] }>({
      url: `${API}/webmasters/v3/sites/${encodeURIComponent(o.siteUrl)}/searchAnalytics/query`,
      token: o.token, fetchImpl: o.fetchImpl, signal: o.signal, onRequest: o.onRequest,
      body: { startDate, endDate, dimensions, type: "web", rowLimit: PAGE_SIZE, startRow, dataState: "final" },
    });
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
}

/** URL Inspection API (quota: 2,000 per day and 600 per minute per property). */
export async function inspectUrl(o: GscClientOptions, inspectionUrl: string): Promise<IndexStatusResult> {
  const res = await googleJson<{ inspectionResult?: { indexStatusResult?: IndexStatusResult } }>({
    url: `${API}/v1/urlInspection/index:inspect`,
    token: o.token, fetchImpl: o.fetchImpl, signal: o.signal, onRequest: o.onRequest,
    body: { inspectionUrl, siteUrl: o.siteUrl, languageCode: "en-US" },
  });
  return res.inspectionResult?.indexStatusResult ?? {};
}
