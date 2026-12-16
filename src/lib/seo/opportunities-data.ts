import type { SupabaseClient } from "@supabase/supabase-js";
import { PERIODS, periodRange, type PeriodKey } from "@/lib/periods";
import { daysBetween } from "@/lib/seo/dates";
import { buildCtrCurve, buildOpportunities, type Opportunity, type OpportunityRow } from "@/lib/seo/opportunities";

/** Minimum impressions in the period for a query to be listed: fewer is noise, not an opportunity. */
export const MIN_IMPRESSIONS = 10;

export function parsePeriod(v: string | string[] | undefined): PeriodKey {
  const s = Array.isArray(v) ? v[0] : v;
  return (PERIODS.find((p) => p.key === s && p.key !== "7d")?.key ?? "3m") as PeriodKey;
}

/** Loads and scores the growth opportunities for a period ending on the newest Search Console day (RLS applies). */
export async function loadOpportunities(supabase: SupabaseClient, period: PeriodKey, brandTerms?: string[]):
  Promise<{ last: string | null; from: string; to: string; list: Opportunity[]; curveSiteShare: number }> {
  const { data: range } = await supabase.rpc("google_data_range");
  const last = (range as { gsc_last: string | null } | null)?.gsc_last ?? null;
  if (!last) return { last: null, from: "", to: "", list: [], curveSiteShare: 0 };
  const { from, to } = periodRange(period, last);
  const [{ data: rows }, { data: ctr }] = await Promise.all([
    supabase.rpc("growth_opportunities", { p_from: from, p_to: to, p_min_impressions: MIN_IMPRESSIONS }),
    supabase.rpc("gsc_ctr_by_position", { p_from: from, p_to: to }),
  ]);
  const curve = buildCtrCurve((ctr ?? []) as { pos: number; clicks: number; impressions: number }[]);
  const curveSiteShare = [...curve.values()].filter((c) => c.source === "site").length / curve.size;
  const list = buildOpportunities((rows ?? []) as OpportunityRow[], curve, daysBetween(from, to) + 1, brandTerms);
  return { last, from, to, list, curveSiteShare };
}
