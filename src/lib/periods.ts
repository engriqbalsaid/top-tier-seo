import { addDays, addMonths } from "@/lib/seo/dates";

// Period, language and channel filters shared by the reporting pages (read from the URL query string).

export const PERIODS = [
  { key: "7d", label: "7 days" },
  { key: "28d", label: "28 days" },
  { key: "3m", label: "3 months" },
  { key: "6m", label: "6 months" },
  { key: "12m", label: "12 months" },
  { key: "16m", label: "16 months" },
] as const;
export type PeriodKey = (typeof PERIODS)[number]["key"];

export const LOCALES = [
  { key: "all", label: "All languages" },
  { key: "en", label: "English" },
  { key: "ar", label: "Arabic" },
] as const;
export type LocaleKey = (typeof LOCALES)[number]["key"];

export const CHANNELS = [
  { key: "organic", label: "Organic Search", value: "Organic Search" },
  { key: "all", label: "All channels", value: null },
] as const;
export type ChannelKey = (typeof CHANNELS)[number]["key"];

type Params = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export function parseFilters(sp: Params) {
  const period = (PERIODS.find((p) => p.key === one(sp.period))?.key ?? "28d") as PeriodKey;
  const locale = (LOCALES.find((l) => l.key === one(sp.lang))?.key ?? "all") as LocaleKey;
  const channel = (CHANNELS.find((c) => c.key === one(sp.channel))?.key ?? "organic") as ChannelKey;
  return { period, locale, channel };
}

/** Date range for a period ending on `lastDate` (the newest day with data), inclusive. */
export function periodRange(period: PeriodKey, lastDate: string): { from: string; to: string } {
  const to = lastDate;
  switch (period) {
    case "7d": return { from: addDays(to, -6), to };
    case "28d": return { from: addDays(to, -27), to };
    default: return { from: addDays(addMonths(to, -Number(period.slice(0, -1))), 1), to };
  }
}

export function localeParam(locale: LocaleKey): "en" | "ar" | null {
  return locale === "all" ? null : locale;
}

export function channelValue(channel: ChannelKey): string | null {
  return CHANNELS.find((c) => c.key === channel)?.value ?? null;
}
