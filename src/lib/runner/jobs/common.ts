import type { SupabaseClient } from "@supabase/supabase-js";

export interface SiteSettings {
  site_url: string;
  gsc_site_url: string | null;
  ga4_property_id: string | null;
  /** The website's languages, e.g. {en, ar}; missing in older test fixtures (= treated as bilingual). */
  locales?: string[] | null;
}

export async function loadSettings(db: SupabaseClient, siteId: string): Promise<SiteSettings> {
  const { data, error } = await db.from("seo_settings").select("site_url, gsc_site_url, ga4_property_id, locales")
    .eq("company_id", siteId).maybeSingle<SiteSettings>();
  if (error || !data) throw new Error(`Could not read settings: ${error?.message ?? "no settings row"}`);
  return data;
}

export interface DataRange { gsc_first: string | null; gsc_last: string | null; gsc_latest?: string | null; ga4_first: string | null; ga4_last: string | null }

export async function loadDataRange(db: SupabaseClient): Promise<DataRange> {
  const { data, error } = await db.rpc("google_data_range");
  if (error) throw new Error(`google_data_range failed: ${error.message}`);
  return data as DataRange;
}

/** Calls an ingest RPC in batches so a request never carries more than `size` rows. Returns rows written. */
export async function ingestInBatches<T>(db: SupabaseClient, fn: string, rows: T[], args: (batch: T[]) => Record<string, unknown>, size = 5000): Promise<number> {
  let written = 0;
  for (let i = 0; i < rows.length; i += size) {
    const { data, error } = await db.rpc(fn, args(rows.slice(i, i + size)));
    if (error) throw new Error(`${fn} failed: ${error.message}`);
    written += Number(data ?? 0);
  }
  return written;
}

export async function recordUsage(db: SupabaseClient, provider: string, operation: string, requests: number) {
  if (requests <= 0) return;
  await db.rpc("record_api_usage", { p_provider: provider, p_operation: operation, p_requests: requests, p_units: 0, p_cost_usd: 0 });
}

/**
 * Plans which date ranges to import: always the most recent `refreshDays` (Google revises recent data),
 * then any gap after the newest stored day, then history back to `earliest`, all newest first.
 */
export function planRanges(o: {
  end: string; earliest: string; refreshDays: number; chunkDays: number;
  first: string | null; last: string | null;
  addDays: (d: string, n: number) => string; daysBetween: (a: string, b: string) => number;
  chunk: (from: string, to: string, size: number) => { start: string; end: string }[];
}): { start: string; end: string; kind: "refresh" | "gap" | "backfill" }[] {
  const out: { start: string; end: string; kind: "refresh" | "gap" | "backfill" }[] = [];
  const refreshStart = o.addDays(o.end, -(o.refreshDays - 1));
  out.push({ start: refreshStart, end: o.end, kind: "refresh" });
  const beforeRefresh = o.addDays(refreshStart, -1);
  if (!o.first || !o.last) {
    for (const r of o.chunk(o.earliest, beforeRefresh, o.chunkDays)) out.push({ ...r, kind: "backfill" });
    return out;
  }
  if (o.daysBetween(o.last, beforeRefresh) > 0) {
    const gapStart = o.daysBetween(o.earliest, o.addDays(o.last, 1)) > 0 ? o.addDays(o.last, 1) : o.earliest;
    for (const r of o.chunk(gapStart, beforeRefresh, o.chunkDays)) out.push({ ...r, kind: "gap" });
  }
  if (o.daysBetween(o.earliest, o.first) > 0) {
    const histEnd = o.addDays(o.first, -1);
    for (const r of o.chunk(o.earliest, histEnd, o.chunkDays)) out.push({ ...r, kind: "backfill" });
  }
  return out;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Page IDs a run should handle first (from a Refresh button); anything that is not a UUID is ignored. */
export function idsParam(params: Record<string, unknown>, key = "page_ids", max = 2000): string[] {
  const v = params[key];
  return Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === "string" && UUID.test(x)))].slice(0, max) : [];
}

/** `first` (in order), then `rest` without duplicates, at most `max` rows. */
export function firstThenRest<T extends { id: string }>(first: T[], rest: T[], max: number): T[] {
  const seen = new Set<string>();
  return [...first, ...rest].filter((r) => !seen.has(r.id) && !!seen.add(r.id)).slice(0, max);
}

export function numParam(params: Record<string, unknown>, key: string, fallback: number, min: number, max: number): number {
  const n = Number(params[key]);
  return Number.isFinite(n) ? Math.min(Math.max(Math.round(n), min), max) : fallback;
}
