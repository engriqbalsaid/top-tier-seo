import { SCOPES, serviceAccountFromEnv, tokenProvider } from "@/lib/google/auth";
import { runReport, type Ga4Row } from "@/lib/google/ga4";
import { addDays, addMonths, chunkRange, daysBetween, ga4Date, isoDate } from "@/lib/seo/dates";
import { normalizePath } from "@/lib/seo/urls";
import type { TaskHandler } from "../tasks";
import { ingestInBatches, loadDataRange, loadSettings, numParam, planRanges, recordUsage } from "./common";

const DIMENSIONS = ["date", "landingPage", "sessionDefaultChannelGroup"];
const METRICS = ["sessions", "engagedSessions", "totalUsers", "keyEvents"];

export function ga4RowsFor(rows: Ga4Row[]): Record<string, unknown>[] {
  return rows.map((r) => {
    const landing = r.landingPage?.trim();
    return {
      date: ga4Date(r.date),
      landing_path: !landing || landing === "(not set)" ? "(not set)" : normalizePath(landing),
      channel_group: r.sessionDefaultChannelGroup || "(not set)",
      sessions: Number(r.sessions) || 0,
      engaged_sessions: Number(r.engagedSessions) || 0,
      total_users: Number(r.totalUsers) || 0,
      key_events: Number(r.keyEvents) || 0,
    };
  });
}

/** Imports GA4 landing-page data by channel: recent days every run, then up to 16 months of history. */
export const ga4Sync: TaskHandler = async (ctx) => {
  const settings = await loadSettings(ctx.db);
  if (!settings.ga4_property_id) return { status: "skipped", summary: "GA4 property ID is not set in Settings" };
  const sa = serviceAccountFromEnv(ctx.env);
  let requests = 0;
  const client = {
    propertyId: settings.ga4_property_id, token: tokenProvider(sa, SCOPES.analytics, ctx.fetch),
    fetchImpl: ctx.fetch, signal: ctx.signal, onRequest: () => { requests++; },
  };

  const end = addDays(isoDate(ctx.now()), -1);
  const earliest = addDays(addMonths(end, -16), 1);
  const range = await loadDataRange(ctx.db);
  const ranges = planRanges({
    end, earliest, refreshDays: numParam(ctx.params, "refresh_days", 3, 1, 30), chunkDays: numParam(ctx.params, "chunk_days", 31, 1, 92),
    first: range.ga4_first, last: range.ga4_last, addDays, daysBetween, chunk: chunkRange,
  });
  const maxRanges = numParam(ctx.params, "max_ranges_per_run", 20, 1, 100);

  let rowsWritten = 0, done = 0, stopped = false;
  try {
    for (const r of ranges.slice(0, maxRanges)) {
      if (ctx.signal.aborted) { stopped = true; break; }
      const rows = ga4RowsFor(await runReport(client, r.start, r.end, DIMENSIONS, METRICS));
      rowsWritten += ctx.dryRun ? rows.length : await ingestInBatches(ctx.db, "ingest_ga4", rows, (b) => ({ p_rows: b }));
      done++;
      ctx.log("ga4_range_done", { start: r.start, end: r.end, kind: r.kind, rows: rows.length });
    }
  } catch (e) {
    if (!ctx.signal.aborted) throw e;
    stopped = true;
  } finally {
    await recordUsage(ctx.db, "google_ga4", "run_report", requests);
  }

  const remaining = Math.max(ranges.length - done, 0);
  return {
    status: stopped ? "partial" : "succeeded",
    counts: { rows: rowsWritten, ranges_done: done, ranges_remaining: remaining, requests, through: end },
    summary: `Imported ${done} date range(s) through ${end}` + (remaining ? `; ${remaining} older range(s) continue next run` : "; history complete"),
  };
};
