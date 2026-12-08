const int = new Intl.NumberFormat("en-US");
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const shortDate = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const longDate = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

export const fmtInt = (n: number | string | null | undefined) => (n == null ? "–" : int.format(Number(n)));
export const fmtCompact = (n: number) => (Math.abs(n) >= 10_000 ? compact.format(n) : int.format(n));
export const fmtPct = (n: number | null | undefined, digits = 1) => (n == null || !Number.isFinite(n) ? "–" : `${(n * 100).toFixed(digits)}%`);
export const fmtPos = (n: number | string | null | undefined) => (n == null ? "–" : Number(n).toFixed(1));
export const fmtShortDate = (iso: string) => shortDate.format(new Date(`${iso}T00:00:00Z`));
export const fmtLongDate = (iso: string) => longDate.format(new Date(`${iso}T00:00:00Z`));

/** Relative change, or null when there is no baseline. */
export function change(cur: number | null | undefined, prev: number | null | undefined): number | null {
  if (cur == null || prev == null || Number(prev) === 0) return null;
  return (Number(cur) - Number(prev)) / Number(prev);
}

export const ctr = (clicks: number, impressions: number) => (impressions > 0 ? clicks / impressions : null);

/**
 * Note for Search Console figures that include Google's preliminary days, e.g. "figures from 7 Dec 2026 are
 * preliminary"; null when everything in [.., to] is final.
 */
export function preliminaryNote(incompleteFrom: string | null | undefined, to: string): string | null {
  if (!incompleteFrom || incompleteFrom > to) return null;
  return `figures from ${fmtLongDate(incompleteFrom)} are preliminary and can still change`;
}
