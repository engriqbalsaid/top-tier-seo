import {
  bareDomain, keywordMetrics, keywordSuggestions, linkingDomains, linkPages, MozApiError, MozShapeError, siteMetrics, type MozOptions,
} from "@/lib/moz/client";
import { isoDate } from "@/lib/seo/dates";
import type { TaskContext, TaskHandler } from "../tasks";
import { loadSettings, numParam } from "./common";

/** Moz error code for "No keyword metrics found for the provided query". */
const NO_KEYWORD_DATA = "-32655";
/** Ideas with fewer monthly searches than this are noise for a local business. */
export const MIN_IDEA_SEARCHES = 10;

/**
 * Weekly Moz update, in order of value, each step only if the monthly row quota allows it:
 *   1. Domain Authority, spam score and linking root domains for our site and each active competitor
 *   2. our linking domains (new / lost referring domains)
 *   3. each competitor's linking domains (for the link gap)
 *   4. search volume and difficulty for keywords without fresh metrics (older than 30 days)
 *   5. keyword ideas: Moz suggestions for a few tracked keywords, saved with Moz volume and difficulty for people
 *      to track or dismiss (only ideas Moz has a volume for; nothing is invented)
 *   6. competitor backlink pages: for each competitor, the page on each linking site that links to it (the best link
 *      per site, strongest sites first), shown on Backlinks > Competitor backlinks with where to post
 * A failing step is recorded and the remaining steps still run.
 */
export const mozWeekly: TaskHandler = async (ctx) => {
  const token = ctx.env.MOZ_API_TOKEN?.trim();
  if (!token) return { status: "skipped", summary: "MOZ_API_TOKEN is not set (add it to the web app environment variables)" };
  const settings = await loadSettings(ctx.db, ctx.siteId);
  const ownDomain = bareDomain(settings.site_url);
  const snapshot = isoDate(ctx.now());

  // quota: monthly limit from Settings minus this month's usage; a per-run cap applies either way
  const { data: quota } = await ctx.db.rpc("moz_quota_status");
  const q = (quota ?? {}) as { used?: number; limit?: number | null };
  const perRun = numParam(ctx.params, "max_rows_per_run", 5000, 10, 1_000_000);
  const monthLeft = q.limit ? Math.max(Number(q.limit) - Number(q.used ?? 0), 0) : null;
  let budget = Math.min(perRun, monthLeft ?? perRun);
  const why = () => monthLeft !== null && monthLeft <= perRun
    ? `monthly Moz quota in Settings is ${q.limit} rows and ${Number(q.used ?? 0) + rowsUsed} are used this month`
    : `max_rows_per_run is ${perRun}`;
  let rowsUsed = 0, requests = 0;
  const moz: MozOptions = {
    token, fetchImpl: ctx.fetch, signal: ctx.signal,
    onRows: (n) => { rowsUsed += n; budget -= n; requests++; },
  };
  const counts: Record<string, unknown> = {};
  const errors: { step: string; message: string }[] = [];
  const step = async (name: string, needs: number, fn: () => Promise<void>) => {
    if (ctx.signal.aborted) return;
    if (budget < needs) { errors.push({ step: name, message: `skipped: no Moz rows left (${why()})` }); return; }
    try { await fn(); } catch (e) {
      errors.push({ step: name, message: (e as Error).message });
      if (e instanceof MozShapeError) ctx.log("moz_shape_error", { step: name, message: (e as Error).message });
    }
  };

  const { data: competitors } = await ctx.db.from("competitors").select("id, domain").eq("active", true);
  const comps = (competitors ?? []) as { id: string; domain: string }[];

  await step("domain_metrics", 1 + comps.length, async () => {
    const rows = [];
    for (const d of [ownDomain, ...comps.map((c) => c.domain)]) {
      if (ctx.signal.aborted) break;
      rows.push({ ...(await siteMetrics(moz, d)), snapshot_date: snapshot });
    }
    if (!ctx.dryRun) {
      const { error } = await ctx.db.rpc("ingest_domain_metrics", { p_rows: rows });
      if (error) throw new Error(error.message);
    }
    counts.domains_measured = rows.length;
    counts.domain_authority = rows[0]?.domain_authority ?? null;
  });

  const maxOwn = numParam(ctx.params, "max_linking_domains", 1000, 10, 50_000);
  // With a small quota a list is cut short rather than skipped: a partial list still finds new linking domains
  // (lost ones are only judged from a complete list).
  await step("linking_domains", 1, async () => {
    const { items, complete } = await linkingDomains(moz, ownDomain, Math.min(maxOwn, Math.max(budget, 0)));
    counts.linking_domains = items.length;
    counts.linking_domains_complete = complete;
    if (!ctx.dryRun) {
      const { data, error } = await ctx.db.rpc("ingest_referring_domains", { p_rows: items, p_snapshot: snapshot, p_complete: complete });
      if (error) throw new Error(error.message);
      Object.assign(counts, { referring_new: (data as { new: number }).new, referring_lost: (data as { lost: number }).lost });
    }
  });

  const maxComp = numParam(ctx.params, "max_competitor_linking_domains", 300, 10, 10_000);
  for (const [i, c] of comps.entries()) {
    await step(`competitor_links:${c.domain}`, 1, async () => {
      // what is left is shared fairly between the competitors still to do
      const share = Math.max(Math.floor(Math.max(budget, 0) / (comps.length - i)), 1);
      const { items } = await linkingDomains(moz, c.domain, Math.min(maxComp, share));
      if (!ctx.dryRun) {
        const { error } = await ctx.db.rpc("ingest_competitor_linking_domains", { p_competitor_id: c.id, p_rows: items, p_snapshot: snapshot });
        if (error) throw new Error(error.message);
      }
      counts[`competitor_links_${c.domain}`] = items.length;
    });
  }

  const maxKw = numParam(ctx.params, "max_keywords", 100, 0, 5000);
  const locale = typeof ctx.params.moz_locale === "string" ? ctx.params.moz_locale : "en-US";
  // Moz figures are per market: only keywords in the market's language are measured (Arabic keywords against
  // en-US only came back as "no data" and wasted quota)
  const marketLang = locale.toLowerCase().startsWith("ar") ? "ar" : "en";
  if (maxKw > 0) {
    await step("keyword_metrics", 1, async () => {
      const staleBefore = new Date(ctx.now().getTime() - 30 * 86_400_000).toISOString();
      const { data: kws, error } = await ctx.db.from("seo_keywords").select("id, keyword, locale").eq("locale", marketLang)
        .or(`metrics_updated_at.is.null,metrics_updated_at.lt.${staleBefore}`)
        .order("tracked", { ascending: false }).limit(Math.min(maxKw, Math.max(budget, 0)));
      if (error) throw new Error(error.message);
      const rows = [];
      const noData: string[] = [];
      for (const k of (kws ?? []) as { id: string; keyword: string }[]) {
        if (ctx.signal.aborted || budget < 1) break;
        try {
          const m = await keywordMetrics(moz, k.keyword, locale);
          rows.push({ keyword_id: k.id, search_volume: m.volume, difficulty: m.difficulty, locale });
        } catch (e) {
          // Moz has no data for many long-tail and Arabic keywords: note it and carry on with the others.
          if (e instanceof MozApiError && String(e.code) === NO_KEYWORD_DATA) { noData.push(k.id); continue; }
          throw e;
        }
      }
      if (!ctx.dryRun && rows.length) {
        const { error: e2 } = await ctx.db.rpc("ingest_keyword_metrics", { p_rows: rows });
        if (e2) throw new Error(e2.message);
      }
      if (!ctx.dryRun && noData.length) {
        // Marked as checked (no numbers invented), so they are retried after 30 days rather than every week.
        const { error: e3 } = await ctx.db.from("seo_keywords")
          .update({ metrics_source: `moz:${locale}:no-data`, metrics_updated_at: new Date().toISOString() }).in("id", noData);
        if (e3) throw new Error(e3.message);
      }
      counts.keywords_measured = rows.length;
      counts.keywords_without_moz_data = noData.length;
      counts.keyword_locale = locale;
    });
  }

  const maxIdeas = numParam(ctx.params, "max_ideas", 30, 0, 500);
  const maxSeeds = numParam(ctx.params, "max_idea_seeds", 3, 1, 50);
  const perSeed = numParam(ctx.params, "suggestions_per_seed", 10, 1, 100);
  if (maxIdeas > 0) {
    await step("keyword_ideas", maxSeeds * perSeed, async () => {
      const r = await mozKeywordIdeas(ctx, moz, { locale, maxIdeas, maxSeeds, perSeed, budget: () => budget });
      Object.assign(counts, { ideas_saved: r.saved, ideas_without_moz_data: r.noData });
    });
  }

  // per competitor; 0 turns the step off. Each page is one Moz row; the budget left is shared between competitors.
  const maxPages = numParam(ctx.params, "max_competitor_link_pages", 50, 0, 5000);
  if (maxPages > 0) {
    for (const [i, c] of comps.entries()) {
      await step(`competitor_link_pages:${c.domain}`, 1, async () => {
        const share = Math.max(Math.floor(Math.max(budget, 0) / (comps.length - i)), 1);
        const pages = await linkPages(moz, c.domain, Math.min(maxPages, share));
        if (!ctx.dryRun) {
          const { error } = await ctx.db.rpc("ingest_competitor_link_pages", { p_competitor_id: c.id, p_rows: pages, p_snapshot: snapshot });
          if (error) throw new Error(error.message);
        }
        counts[`competitor_link_pages_${c.domain}`] = pages.length;
        counts.competitor_link_pages = Number(counts.competitor_link_pages ?? 0) + pages.length;
      });
    }
  }

  if (requests) await ctx.db.rpc("record_api_usage", { p_provider: "moz", p_operation: "weekly", p_requests: requests, p_units: rowsUsed, p_cost_usd: 0 });
  counts.moz_rows_used = rowsUsed;
  const anyDone = counts.domains_measured !== undefined || counts.linking_domains !== undefined || counts.keywords_measured !== undefined || counts.ideas_saved !== undefined
    || counts.competitor_link_pages !== undefined;
  return {
    status: ctx.signal.aborted ? "partial" : errors.length === 0 ? "succeeded" : anyDone ? "partial" : "failed",
    counts, errors,
    summary: `DA ${counts.domain_authority ?? "–"}; ${counts.linking_domains ?? 0} linking domains (+${counts.referring_new ?? 0} / -${counts.referring_lost ?? 0}); ${counts.keywords_measured ?? 0} keywords${counts.keywords_without_moz_data ? ` (${counts.keywords_without_moz_data} without Moz data)` : ""}${counts.ideas_saved ? `; ${counts.ideas_saved} keyword idea(s)` : ""}${counts.competitor_link_pages ? `; ${counts.competitor_link_pages} competitor link page(s)` : ""}; ${rowsUsed} Moz rows`,
  };
};

type Locale = "en" | "ar";

/** Idea rows worth saving: enough searches, not already known, one per keyword. */
export function mozIdeaRows(
  ideas: { keyword: string; volume: number | null; difficulty: number | null }[], known: Set<string>, locale: Locale, market: string, seed: string,
) {
  const seen = new Set<string>();
  const now = new Date().toISOString();
  return ideas
    .map((i) => ({ ...i, normalized: i.keyword.trim().toLowerCase().replace(/\s+/g, " ") }))
    .filter((i) => i.normalized && i.normalized.length <= 200 && (i.volume ?? 0) >= MIN_IDEA_SEARCHES
      && !known.has(`${i.normalized}|${locale}`) && !seen.has(i.normalized) && !!seen.add(i.normalized))
    .map((i) => ({
      keyword: i.normalized, normalized: i.normalized, locale, source: "moz", market: /^[a-z]{2}-[A-Z]{2}$/.test(market) ? market : null, avg_monthly_searches: i.volume,
      difficulty: i.difficulty == null ? null : Math.min(Math.max(i.difficulty, 0), 100), seed: seed.slice(0, 300), fetched_at: now,
    }));
}

/** Moz suggestions for the top tracked keywords of the Moz market's language, measured and saved as keyword ideas. */
async function mozKeywordIdeas(ctx: TaskContext, moz: MozOptions,
  o: { locale: string; maxIdeas: number; maxSeeds: number; perSeed: number; budget: () => number }) {
  const lang: Locale = o.locale.toLowerCase().startsWith("ar") ? "ar" : "en";
  const [{ data: lib, error }, { data: had, error: e1 }] = await Promise.all([
    ctx.db.from("seo_keywords").select("normalized, locale, tracked"),
    ctx.db.from("keyword_ideas").select("normalized, locale"),
  ]);
  if (error || e1) throw new Error((error ?? e1)!.message);
  const library = (lib ?? []) as { normalized: string; locale: Locale; tracked: boolean }[];
  // anything already in the library or already suggested (whatever its status) is not measured again
  const known = new Set([...library, ...((had ?? []) as { normalized: string; locale: Locale }[])].map((k) => `${k.normalized}|${k.locale}`));
  const seeds = library.filter((k) => k.locale === lang && k.tracked).map((k) => k.normalized).slice(0, o.maxSeeds);
  if (!seeds.length) return { saved: 0, noData: 0 };

  const candidates: string[] = [];
  for (const seed of seeds) {
    if (ctx.signal.aborted || o.budget() < o.perSeed) break;
    for (const s of await keywordSuggestions(moz, seed, o.locale, o.perSeed)) {
      const n = s.keyword.trim().toLowerCase().replace(/\s+/g, " ");
      if (n && !known.has(`${n}|${lang}`) && !candidates.includes(n)) candidates.push(n);
    }
  }
  const measured: { keyword: string; volume: number | null; difficulty: number | null }[] = [];
  let noData = 0;
  for (const k of candidates.slice(0, o.maxIdeas)) {
    if (ctx.signal.aborted || o.budget() < 1) break;
    try {
      const m = await keywordMetrics(moz, k, o.locale);
      measured.push({ keyword: k, volume: m.volume, difficulty: m.difficulty });
    } catch (e) {
      if (e instanceof MozApiError && String(e.code) === NO_KEYWORD_DATA) { noData++; continue; }
      throw e;
    }
  }
  const rows = mozIdeaRows(measured, known, lang, o.locale, `Moz suggestions for ${seeds.join(", ")}`);
  if (!ctx.dryRun && rows.length) {
    // status is left out so an idea someone dismissed or tracked keeps that status; only the figures refresh
    const { error: e2 } = await ctx.db.from("keyword_ideas").upsert(rows, { onConflict: "company_id,normalized,locale" });
    if (e2) throw new Error(e2.message);
  }
  return { saved: rows.length, noData };
}
