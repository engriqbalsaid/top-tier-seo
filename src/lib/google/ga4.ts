// Google Analytics 4 Data API (runReport).
import type { FetchLike } from "./auth";
import { googleJson } from "./http";

export interface Ga4ClientOptions {
  propertyId: string;            // numeric property ID
  token: () => Promise<string>;
  fetchImpl?: FetchLike;
  signal?: AbortSignal;
  onRequest?: () => void;
}

interface RunReportResponse {
  dimensionHeaders?: { name: string }[];
  metricHeaders?: { name: string }[];
  rows?: { dimensionValues: { value: string }[]; metricValues: { value: string }[] }[];
  rowCount?: number;
}

export type Ga4Row = Record<string, string>;

/** A GA4 Data API FilterExpression (https://developers.google.com/analytics/devguides/reporting/data/v1/rest/v1beta/FilterExpression). */
export type Ga4Filter = Record<string, unknown>;

const PAGE_SIZE = 100_000; // API maximum

/** Runs a report and returns rows as { dimensionOrMetricName: value }, following pagination. */
export async function runReport(o: Ga4ClientOptions, startDate: string, endDate: string, dimensions: string[], metrics: string[], dimensionFilter?: Ga4Filter): Promise<Ga4Row[]> {
  const out: Ga4Row[] = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const res = await googleJson<RunReportResponse>({
      url: `https://analyticsdata.googleapis.com/v1beta/properties/${encodeURIComponent(o.propertyId)}:runReport`,
      token: o.token, fetchImpl: o.fetchImpl, signal: o.signal, onRequest: o.onRequest,
      body: {
        dateRanges: [{ startDate, endDate }],
        dimensions: dimensions.map((name) => ({ name })),
        metrics: metrics.map((name) => ({ name })),
        limit: PAGE_SIZE, offset, keepEmptyRows: false, ...(dimensionFilter ? { dimensionFilter } : {}),
      },
    });
    const dims = res.dimensionHeaders?.map((h) => h.name) ?? dimensions;
    const mets = res.metricHeaders?.map((h) => h.name) ?? metrics;
    for (const row of res.rows ?? []) {
      const r: Ga4Row = {};
      row.dimensionValues.forEach((v, i) => { r[dims[i]] = v.value; });
      row.metricValues.forEach((v, i) => { r[mets[i]] = v.value; });
      out.push(r);
    }
    if (!res.rows || offset + res.rows.length >= (res.rowCount ?? 0)) break;
  }
  return out;
}
