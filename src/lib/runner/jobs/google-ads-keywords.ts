// Weekly Google Ads Keyword Planner update (UAE, Google Search):
//   1. search volume, paid-search competition and top-of-page bids for keywords without figures from the last 30 days;
//   2. keyword ideas from your tracked keywords and website, saved for people to track or dismiss.
// Keyword data no longer comes from Moz once this is set up (Moz keeps backlinks and Domain Authority).
// Nothing is invented: keywords Google has no data for keep no volume and are retried after 30 days.
import {
  AdsApiError, AdsConfigError, accountInfo, accountProblem, adsClient, historicalMetrics, keywordIdeas, type PlannerMetrics,
} from "@/lib/google/ads";
import type { TaskHandler } from "../tasks";
import { loadSettings, numParam } from "./common";

const STALE_DAYS = 30;
/** Ideas with fewer searches than this are noise for a local business. */
export const MIN_IDEA_SEARCHES = 10;

type Locale = "en" | "ar";

/** Idea rows worth saving: enough searches, not already in the keyword library, one per keyword. */
export function ideaRows(ideas: PlannerMetrics[], known: Set<string>, locale: Locale, seed: string, currency: string | null) {
  const seen = new Set<string>();
  return ideas
    .filter((i) => (i.avgMonthlySearches ?? 0) >= MIN_IDEA_SEARCHES && !known.has(`${i.keyword}|${locale}`) && !seen.has(i.keyword) && !!seen.add(i.keyword))
    .map((i) => ({
      keyword: i.keyword, normalized: i.keyword, locale, avg_monthly_searches: i.avgMonthlySearches, competition: i.competition,
      competition_index: i.competitionIndex, low_bid: i.lowBid, high_bid: i.highBid, currency, seed: seed.slice(0, 300),
      fetched_at: new Date().toISOString(),
    }));
}

export const googleAdsKeywords: TaskHandler = async (ctx) => {
  let client;
  // diagnostics: customer IDs, endpoint, HTTP status and Google's request-id only (never tokens or secrets)
  try { client = await adsClient(ctx.env, ctx.fetch, undefined, (event, data) => ctx.log(event, data)); } catch (e) {
    if (e instanceof AdsConfigError) return { status: "skipped", summary: e.message };
    if (e instanceof AdsApiError) return { status: "failed", errors: [{ step: "sign_in", message: e.message }], summary: e.message };
    throw e;
  }
  const errors: { step: string; message: string }[] = [];
  const counts: Record<string, number> = { keywords_checked: 0, keywords_measured: 0, keywords_without_data: 0, ideas_saved: 0 };

  // ---------------------------------------------------------------- 0. account access, before any keyword research
  let currency: string | null = null;
  try {
    const account = await accountInfo(client);
    const problem = accountProblem(account);
    if (problem) return { status: "failed", errors: [{ step: "account_access", message: problem }], summary: problem };
    currency = account.currency;
  } catch (e) {
    const message = (e as Error).message;
    const summary = `No access to the Google Ads account: ${message} Run the connection test (Settings → Integrations) for details.`;
    return { status: "failed", errors: [{ step: "account_access", message }], summary };
  }

  // ---------------------------------------------------------------- 1. metrics for the keyword library
  const maxKw = numParam(ctx.params, "max_keywords", 2000, 0, 20000);
  const staleBefore = new Date(ctx.now().getTime() - STALE_DAYS * 86_400_000).toISOString();
  const { data: kws, error } = await ctx.db.from("seo_keywords").select("id, normalized, locale")
    .or(`ads_updated_at.is.null,ads_updated_at.lt.${staleBefore}`).order("tracked", { ascending: false }).limit(maxKw);
  if (error) throw new Error(error.message);
  const list = (kws ?? []) as { id: string; normalized: string; locale: Locale }[];
  for (const locale of ["en", "ar"] as const) {
    const mine = list.filter((k) => k.locale === locale);
    if (!mine.length || ctx.signal.aborted) continue;
    try {
      const metrics = await historicalMetrics(client, mine.map((k) => k.normalized), locale);
      counts.keywords_checked += mine.length;
      const rows = mine.flatMap((k) => {
        const m = metrics.get(k.normalized);
        return m && m.avgMonthlySearches != null ? [{ keyword_id: k.id, search_volume: m.avgMonthlySearches, competition: m.competition,
          competition_index: m.competitionIndex, low_bid: m.lowBid, high_bid: m.highBid, currency, monthly: m.monthly }] : [];
      });
      const without = mine.filter((k) => !rows.some((r) => r.keyword_id === k.id)).map((k) => k.id);
      if (!ctx.dryRun && rows.length) {
        const { error: e1 } = await ctx.db.rpc("ingest_ads_keyword_metrics", { p_rows: rows });
        if (e1) throw new Error(e1.message);
      }
      for (let i = 0; !ctx.dryRun && i < without.length; i += 200) {
        // checked, no data: no volume is invented; retried after 30 days
        const { error: e2 } = await ctx.db.from("seo_keywords").update({ ads_updated_at: new Date().toISOString() }).in("id", without.slice(i, i + 200));
        if (e2) throw new Error(e2.message);
      }
      counts.keywords_measured += rows.length;
      counts.keywords_without_data += without.length;
    } catch (e) {
      errors.push({ step: `metrics_${locale}`, message: (e as Error).message });
      if (e instanceof AdsApiError && (e.status === 401 || e.status === 403)) break;   // credentials or access level: no point going on
    }
  }

  // ---------------------------------------------------------------- 2. keyword ideas
  const maxIdeas = numParam(ctx.params, "max_ideas", 200, 0, 1000);
  if (maxIdeas > 0 && !ctx.signal.aborted && !errors.some((e) => /401|403/.test(e.message))) {
    const settings = await loadSettings(ctx.db);
    const site = settings.site_url.replace(/\/+$/, "");
    const { data: lib } = await ctx.db.from("seo_keywords").select("normalized, locale, tracked");
    const library = (lib ?? []) as { normalized: string; locale: Locale; tracked: boolean }[];
    const known = new Set(library.map((k) => `${k.normalized}|${k.locale}`));
    for (const locale of ["en", "ar"] as const) {
      if (ctx.signal.aborted) break;
      const seeds = library.filter((k) => k.locale === locale && k.tracked).map((k) => k.normalized).slice(0, 20);
      const url = locale === "en" ? `${site}/` : `${site}/ar`;
      try {
        const ideas = await keywordIdeas(client, { keywords: seeds, url, locale, max: maxIdeas });
        const rows = ideaRows(ideas, known, locale, seeds.length ? `${seeds.slice(0, 5).join(", ")}${seeds.length > 5 ? "…" : ""} + ${url}` : url, currency);
        if (!ctx.dryRun && rows.length) {
          // status is left out so an idea someone dismissed or tracked keeps that status; only the figures refresh
          const { error: e3 } = await ctx.db.from("keyword_ideas").upsert(rows, { onConflict: "company_id,normalized,locale" });
          if (e3) throw new Error(e3.message);
        }
        counts.ideas_saved += rows.length;
      } catch (e) { errors.push({ step: `ideas_${locale}`, message: (e as Error).message }); }
    }
  }

  await ctx.db.rpc("record_api_usage", { p_provider: "google_ads", p_operation: "keyword_planner", p_requests: client.requests(), p_units: counts.keywords_checked, p_cost_usd: 0 });
  const did = counts.keywords_measured + counts.ideas_saved > 0;
  return {
    status: errors.length ? (did ? "partial" : "failed") : "succeeded",
    counts: { ...counts, currency: currency ?? "unknown" } as Record<string, unknown>,
    errors,
    summary: `Google Keyword Planner (UAE): volumes for ${counts.keywords_measured} keyword(s)` +
      `${counts.keywords_without_data ? `, no data for ${counts.keywords_without_data}` : ""}; ${counts.ideas_saved} keyword idea(s) saved`,
  };
};
