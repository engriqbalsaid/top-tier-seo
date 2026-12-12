// The Outranked keywords list: every tracked keyword where other sites rank above our page, with what is known about
// each comparison (measured gaps, AI suggestions) and what to do next. Pure, so it is unit-tested.
import type { KeywordComparisonRow } from "./keyword-compare";

export interface AnalysisInfo { keyword_id: string; summary: string; compared_urls: string[]; created_at: string }
export interface RecInfo { keyword_id: string; title: string; status: string; impact: number }

/**
 * not_measured: the weekly competitor_pages job has not measured our page and at least one page above it yet.
 * needs: measured, no AI suggestions yet. changed: suggestions exist, but other pages rank above us now.
 * suggested: suggestions exist for the pages above us now.
 */
export type OutrankedState = "not_measured" | "needs" | "changed" | "suggested";

export interface OutrankedRow {
  keyword_id: string; keyword: string; locale: "en" | "ar"; checked_on: string;
  position: number; url: string; volume: number | null;
  above: { position: number; domain: string; url: string; measured: boolean }[];
  measured_above: number; pending: number;
  gaps: { code: string; text: string }[];
  state: OutrankedState;
  analysis: { summary: string; created_at: string } | null;
  open: { title: string; impact: number }[]; accepted: number; done: number;
}

export function outrankedState(c: KeywordComparisonRow, a: AnalysisInfo | undefined): OutrankedState {
  if (!c.ours.measured || !c.above.some((p) => p.measured)) return "not_measured";
  if (!a) return "needs";
  const compared = new Set(a.compared_urls);
  return c.above.filter((p) => p.measured).every((p) => compared.has(p.url)) ? "suggested" : "changed";
}

export function outrankedRows(comparisons: KeywordComparisonRow[], analyses: AnalysisInfo[], recs: RecInfo[],
  volumes: Map<string, number | null>): OutrankedRow[] {
  const analysis = new Map(analyses.map((a) => [a.keyword_id, a]));
  return comparisons.map((c) => {
    const a = analysis.get(c.keyword_id);
    const mine = recs.filter((r) => r.keyword_id === c.keyword_id);
    return {
      keyword_id: c.keyword_id, keyword: c.keyword, locale: c.locale, checked_on: c.checked_on,
      position: c.ours.position, url: c.ours.url, volume: volumes.get(c.keyword_id) ?? null,
      above: c.above.map((p) => ({ position: p.position, domain: p.domain, url: p.url, measured: p.measured })),
      measured_above: c.above.filter((p) => p.measured).length, pending: c.pending,
      gaps: c.gaps, state: outrankedState(c, a),
      analysis: a ? { summary: a.summary, created_at: a.created_at } : null,
      open: mine.filter((r) => r.status === "open").sort((x, y) => y.impact - x.impact).map((r) => ({ title: r.title, impact: r.impact })),
      accepted: mine.filter((r) => r.status === "accepted").length,
      done: mine.filter((r) => r.status === "done").length,
    };
  });
}

export const OUTRANKED_STATES = [
  { key: "all", label: "All" },
  { key: "todo", label: "Needs suggestions" },
  { key: "suggested", label: "Has suggestions" },
  { key: "not_measured", label: "Not measured yet" },
] as const;
export type StateFilter = (typeof OUTRANKED_STATES)[number]["key"];

export const OUTRANKED_COLUMNS = ["position", "volume", "above", "gaps"] as const;
export type OutrankedColumn = (typeof OUTRANKED_COLUMNS)[number];

export function filterOutranked(rows: OutrankedRow[], locale: string, state: StateFilter): OutrankedRow[] {
  return rows.filter((r) => (locale === "all" || r.locale === locale) && (
    state === "all" ? true
      : state === "todo" ? r.state === "needs" || r.state === "changed"
        : r.state === state));
}

/** Sorted by the column; ties by position (closest to the top first), then keyword. Missing volumes sort last. */
export function sortOutranked(rows: OutrankedRow[], sort: OutrankedColumn, dir: "asc" | "desc"): OutrankedRow[] {
  const value = (r: OutrankedRow): number | null =>
    sort === "position" ? r.position : sort === "volume" ? r.volume : sort === "above" ? r.above.length : r.gaps.length;
  const sign = dir === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const x = value(a), y = value(b);
    if (x == null || y == null) { if (x != y) return x == null ? 1 : -1; }
    else if (x !== y) return (x - y) * sign;
    return a.position - b.position || a.keyword.localeCompare(b.keyword);
  });
}

/** Totals for the stat cards. */
export function outrankedTotals(rows: OutrankedRow[]) {
  return {
    keywords: rows.length,
    measured: rows.filter((r) => r.state !== "not_measured").length,
    with_gaps: rows.filter((r) => r.gaps.length > 0).length,
    todo: rows.filter((r) => r.state === "needs" || r.state === "changed").length,
    open_suggestions: rows.reduce((n, r) => n + r.open.length, 0),
    page_one: rows.filter((r) => r.position <= 10).length,
  };
}
