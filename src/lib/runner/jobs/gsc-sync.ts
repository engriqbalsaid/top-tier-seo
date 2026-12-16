import { SCOPES, serviceAccountFromEnv, tokenProvider } from "@/lib/google/auth";
import { searchAnalytics, type GscClientOptions, type GscDimension, type GscRow } from "@/lib/google/gsc";
import { addDays, addMonths, chunkRange, daysBetween, isoDate } from "@/lib/seo/dates";
import { classifyPath, queryLocale, toPageRef } from "@/lib/seo/urls";
import type { TaskContext, TaskHandler } from "../tasks";
import { ingestInBatches, loadDataRange, loadSettings, numParam, planRanges, recordUsage } from "./common";

type Kind = "site" | "page" | "query" | "query_page";
const DIMENSIONS: Record<Kind, GscDimension[]> = {
  site: ["date", "device"], page: ["date", "page"], query: ["date", "query"], query_page: ["date", "query", "page"],
};

/** Maps Search Console rows to the shape ingest_gsc expects. Rows for other hosts are dropped. */
export function gscRowsFor(kind: Kind, rows: GscRow[], siteOrigin: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const r of rows) {
    const base = { date: r.keys[0], clicks: r.clicks, impressions: r.impressions, position: r.position };
    if (kind === "site") { out.push({ ...base, device: r.keys[1] }); continue; }
    const pageKey = kind === "page" ? r.keys[1] : kind === "query_page" ? r.keys[2] : null;
    const queryKey = kind === "query" || kind === "query_page" ? r.keys[1] : null;
    const row: Record<string, unknown> = { ...base };
    if (pageKey !== null) {
      const ref = toPageRef(pageKey, siteOrigin);
      if (!ref) continue;
      Object.assign(row, ref, { page_type: classifyPath(ref.path) });
    }
    if (queryKey !== null) Object.assign(row, { query: queryKey, query_locale: queryLocale(queryKey) });
    out.push(row);
  }
  return out;
}

const keyKey = (q: string) => q.trim().replace(/\s+/g, " ").toLowerCase();

/** Search Console rows (date, query, device) for queries that are in the keyword library, shaped for ingest_gsc_keyword_devices. */
export function keywordDeviceRows(rows: GscRow[], keywords: Set<string>): Record<string, unknown>[] {
  return rows.filter((r) => keywords.has(keyKey(r.keys[1])))
    .map((r) => ({ date: r.keys[0], query: r.keys[1], device: r.keys[2], clicks: r.clicks, impressions: r.impressions, position: r.position }));
}

/**
 * Average position per device (desktop / mobile / tablet) for the keywords in the library, over the last `days`
 * days through `end`. Search Console's query report is not split by device, and Serper has no mobile results, so
 * this is where mobile positions come from. Re-read every run, so preliminary days are replaced.
 */
async function syncKeywordDevices(ctx: TaskContext, client: GscClientOptions, end: string, days: number): Promise<number> {
  const { data, error } = await ctx.db.from("seo_keywords").select("normalized").limit(5000);
  if (error) throw new Error(`Could not list keywords: ${error.message}`);
  const keywords = new Set(((data ?? []) as { normalized: string }[]).map((k) => k.normalized));
  if (!keywords.size) return 0;
  const rows = keywordDeviceRows(await searchAnalytics(client, addDays(end, -(days - 1)), end, ["date", "query", "device"]), keywords);
  if (ctx.dryRun) return rows.length;
  return ingestInBatches(ctx.db, "ingest_gsc_keyword_devices", rows, (b) => ({ p_rows: b }));
}

/**
 * Imports Search Console data: the last 7 days on every run, any missed days, and up to 16 months of history,
 * newest first. Safe to stop at any point and re-run.
 * By default (param fresh: true) it includes Google's preliminary figures up to yesterday, as the Search Console
 * screen does; the first preliminary day is saved so pages can label it, and the 7-day refresh replaces those
 * figures with final ones. fresh: false imports final data only (2-3 days behind).
 */
export const gscSync: TaskHandler = async (ctx) => {
  const settings = await loadSettings(ctx.db, ctx.siteId);
  if (!settings.gsc_site_url) return { status: "skipped", summary: "Search Console property is not set in Settings" };
  const sa = serviceAccountFromEnv(ctx.env);
  let requests = 0;
  const fresh = ctx.params.fresh !== false;
  let incompleteFrom: string | null = null;
  const client = {
    siteUrl: settings.gsc_site_url, token: tokenProvider(sa, SCOPES.searchConsole, ctx.fetch),
    fetchImpl: ctx.fetch, signal: ctx.signal, onRequest: () => { requests++; },
    dataState: fresh ? "all" as const : "final" as const,
    onIncompleteFrom: (d: string) => { if (!incompleteFrom || d < incompleteFrom) incompleteFrom = d; },
  };

  const end = addDays(isoDate(ctx.now()), -numParam(ctx.params, "lag_days", fresh ? 1 : 2, 1, 5));
  const earliest = addDays(addMonths(end, -16), 1);
  const range = await loadDataRange(ctx.db);
  const ranges = planRanges({
    end, earliest, refreshDays: numParam(ctx.params, "refresh_days", 7, 1, 30), chunkDays: numParam(ctx.params, "chunk_days", 30, 1, 90),
    first: range.gsc_first, last: range.gsc_latest ?? range.gsc_last, addDays, daysBetween, chunk: chunkRange,
  });
  const maxRanges = numParam(ctx.params, "max_ranges_per_run", 20, 1, 100);

  const counts: Record<Kind, number> = { site: 0, page: 0, query: 0, query_page: 0 };
  let done = 0;
  let refreshed = false;
  let stopped = false;
  let keywordDevices: number | null = null, deviceError: string | null = null;
  try {
    try {
      for (const r of ranges.slice(0, maxRanges)) {
        if (ctx.signal.aborted) { stopped = true; break; }
        for (const kind of Object.keys(DIMENSIONS) as Kind[]) {
          const rows = gscRowsFor(kind, await searchAnalytics(client, r.start, r.end, DIMENSIONS[kind]), settings.site_url);
          if (!ctx.dryRun) counts[kind] += await ingestInBatches(ctx.db, "ingest_gsc", rows, (b) => ({ p_kind: kind, p_rows: b }));
          else counts[kind] += rows.length;
        }
        done++;
        if (r.kind === "refresh") refreshed = true;
        ctx.log("gsc_range_done", { start: r.start, end: r.end, kind: r.kind });
      }
    } catch (e) {
      if (!ctx.signal.aborted) throw e;
      stopped = true;
    }
    const deviceDays = numParam(ctx.params, "device_days", 28, 0, 90);
    if (deviceDays > 0 && !stopped && !ctx.signal.aborted) {
      try { keywordDevices = await syncKeywordDevices(ctx, { ...client, onIncompleteFrom: undefined }, end, deviceDays); }
      catch (e) {
        if (!ctx.signal.aborted) { deviceError = (e as Error).message; ctx.log("keyword_devices_failed", { message: deviceError }); }
      }
    }
  } finally {
    await recordUsage(ctx.db, "google_gsc", "search_analytics", requests);
  }

  // only the refresh range covers the newest days, so only a run that finished it knows what is still preliminary
  if (refreshed && !ctx.dryRun) {
    const { error } = await ctx.db.rpc("set_gsc_incomplete_from", { p_date: incompleteFrom });
    if (error) throw new Error(error.message);
  }
  const remaining = Math.max(ranges.length - done, 0);
  return {
    status: stopped ? "partial" : "succeeded",
    counts: { ...counts, ranges_done: done, ranges_remaining: remaining, requests, through: end, preliminary_from: incompleteFrom,
      ...(keywordDevices != null ? { keyword_device_rows: keywordDevices } : {}), ...(deviceError ? { keyword_devices_error: deviceError } : {}) },
    summary: `Imported ${done} date range(s) through ${end}${incompleteFrom ? ` (preliminary from ${incompleteFrom})` : ""}` + (remaining ? `; ${remaining} older range(s) continue next run` : "; history complete"),
  };
};
