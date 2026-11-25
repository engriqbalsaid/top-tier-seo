import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

const dubai = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Dubai", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit",
});

/** Formats a timestamp in Dubai time, e.g. "25 Nov 2026, 17:05". */
export function formatDubai(ts: string | Date | null | undefined): string {
  if (!ts) return "–";
  const d = typeof ts === "string" ? new Date(ts) : ts;
  return Number.isNaN(d.getTime()) ? "–" : dubai.format(d);
}
