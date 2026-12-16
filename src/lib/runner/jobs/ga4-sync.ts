import { SCOPES, serviceAccountFromEnv, tokenProvider } from "@/lib/google/auth";
import { runReport, type Ga4ClientOptions, type Ga4Row } from "@/lib/google/ga4";
import { addDays, addMonths, chunkRange, daysBetween, ga4Date, isoDate } from "@/lib/seo/dates";
import { normalizePath } from "@/lib/seo/urls";
import type { TaskContext, TaskHandler } from "../tasks";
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

/** The website's conversion events (PhoneClickTracker, QuoteForm, WebMCP quote tool). */
export const KEY_EVENT_NAMES = ["whatsapp_click", "phone_click", "form_submit", "webmcp_quote_request", "email_click", "generate_lead"];
const EVENT_DIMENSIONS = ["date", "eventName", "landingPage", "pagePath", "isKeyEvent"];
const NOTSET_DIMENSIONS = ["date", "eventName"];

const cleanPath = (p: string | undefined) => {
  const v = p?.trim();
  return !v || v === "(not set)" ? "(not set)" : normalizePath(v);
};

export function ga4EventRowsFor(rows: Ga4Row[]): Record<string, unknown>[] {
  return rows.map((r) => ({
    date: ga4Date(r.date),
    event_name: r.eventName || "(not set)",
    landing_path: cleanPath(r.landingPage),
    page_path: cleanPath(r.pagePath),
    is_key_event: r.isKeyEvent === "true",
    events: Number(r.eventCount) || 0,
  }));
}

export function ga4NotSetRowsFor(rows: Ga4Row[]): Record<string, unknown>[] {
  return rows.map((r) => ({
    date: ga4Date(r.date), event_name: r.eventName || "(not set)",
    events: Number(r.eventCount) || 0, sessions: Number(r.sessions) || 0,
  }));
}

/**
 * Conversion events by landing page and by the page they fired on, plus the events seen in sessions whose landing
 * page is "(not set)". Its own date range (recent days every run, then history), so it backfills on existing installs.
 */
async function syncKeyEvents(ctx: TaskContext, client: Ga4ClientOptions, end: string, earliest: string): Promise<{ rows: number; ranges: number; remaining: number }> {
  const { data, error } = await ctx.db.rpc("ga4_events_range");
  if (error) throw new Error(`Could not read the key-event date range: ${error.message}`);
  const r0 = (data ?? {}) as { first?: string | null; last?: string | null };
  const ranges = planRanges({
    end, earliest, refreshDays: numParam(ctx.params, "refresh_days", 3, 1, 30), chunkDays: 92,
    first: r0.first ?? null, last: r0.last ?? null, addDays, daysBetween, chunk: chunkRange,
  });
  const max = numParam(ctx.params, "event_ranges_per_run", 6, 1, 20);
  const eventFilter = { filter: { fieldName: "eventName", inListFilter: { values: KEY_EVENT_NAMES } } };
  const notSetFilter = { filter: { fieldName: "landingPage", stringFilter: { matchType: "EXACT", value: "(not set)" } } };
  let rows = 0, done = 0;
  for (const r of ranges.slice(0, max)) {
    if (ctx.signal.aborted) break;
    const events = ga4EventRowsFor(await runReport(client, r.start, r.end, EVENT_DIMENSIONS, ["eventCount"], eventFilter));
    const notSet = ga4NotSetRowsFor(await runReport(client, r.start, r.end, NOTSET_DIMENSIONS, ["eventCount", "sessions"], notSetFilter));
    if (ctx.dryRun) rows += events.length + notSet.length;
    else {
      rows += await ingestInBatches(ctx.db, "ingest_ga4_events", events, (b) => ({ p_rows: b }));
      rows += await ingestInBatches(ctx.db, "ingest_ga4_notset", notSet, (b) => ({ p_rows: b }));
    }
    done++;
    ctx.log("ga4_events_range_done", { start: r.start, end: r.end, kind: r.kind, events: events.length, not_set: notSet.length });
  }
  return { rows, ranges: done, remaining: Math.max(ranges.length - done, 0) };
}

/** Imports GA4 landing-page data by channel: recent days every run, then up to 16 months of history. */
export const ga4Sync: TaskHandler = async (ctx) => {
  const settings = await loadSettings(ctx.db, ctx.siteId);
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
  let keyEvents: Awaited<ReturnType<typeof syncKeyEvents>> | null = null, keyEventsError: string | null = null;
  try {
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
    }
    // A separate report: if it fails (for example a filter GA4 rejects), the landing-page import above still counts.
    if (!stopped && !ctx.signal.aborted && ctx.params.key_events !== false) {
      try { keyEvents = await syncKeyEvents(ctx, client, end, earliest); }
      catch (e) {
        if (!ctx.signal.aborted) { keyEventsError = (e as Error).message; ctx.log("ga4_key_events_failed", { message: keyEventsError }); }
      }
    }
  } finally {
    await recordUsage(ctx.db, "google_ga4", "run_report", requests);
  }

  const remaining = Math.max(ranges.length - done, 0);
  return {
    status: stopped ? "partial" : "succeeded",
    counts: {
      rows: rowsWritten, ranges_done: done, ranges_remaining: remaining, requests, through: end,
      ...(keyEvents ? { key_event_rows: keyEvents.rows, key_event_ranges_done: keyEvents.ranges, key_event_ranges_remaining: keyEvents.remaining } : {}),
      ...(keyEventsError ? { key_events_error: keyEventsError } : {}),
    },
    summary: `Imported ${done} date range(s) through ${end}` + (remaining ? `; ${remaining} older range(s) continue next run` : "; history complete")
      + (keyEvents ? `; key events: ${keyEvents.ranges} range(s)${keyEvents.remaining ? `, ${keyEvents.remaining} older to go` : ""}` : "")
      + (keyEventsError ? "; key events failed (see counts)" : ""),
  };
};
