// Date helpers on ISO dates (YYYY-MM-DD), all in UTC so they are stable on any server time zone.

export function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return isoDate(d);
}

export function daysBetween(fromIso: string, toIso: string): number {
  return Math.round((Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / 86_400_000);
}

export function addMonths(iso: string, months: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + months);
  return isoDate(d);
}

/** Splits [from, to] into ranges of at most `size` days, newest first. */
export function chunkRange(fromIso: string, toIso: string, size: number): { start: string; end: string }[] {
  const out: { start: string; end: string }[] = [];
  let end = toIso;
  while (daysBetween(fromIso, end) >= 0) {
    const start = daysBetween(fromIso, addDays(end, -(size - 1))) >= 0 ? addDays(end, -(size - 1)) : fromIso;
    out.push({ start, end });
    end = addDays(start, -1);
  }
  return out;
}

/** GA4 dates come as YYYYMMDD. */
export function ga4Date(yyyymmdd: string): string {
  return `${yyyymmdd.slice(0, 4)}-${yyyymmdd.slice(4, 6)}-${yyyymmdd.slice(6, 8)}`;
}

/** Today's date minus `days`, as YYYY-MM-DD (UTC). */
export function isoDaysAgo(days: number, now: Date = new Date()): string {
  return addDays(isoDate(now), -days);
}
