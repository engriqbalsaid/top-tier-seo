import { adsConfigured } from "@/lib/google/ads";
import { bareDomain, keywordMetrics, linkingDomains, MozApiError, MozShapeError, siteMetrics, type MozOptions } from "@/lib/moz/client";

/** Moz error code for "No keyword metrics found for the provided query". */
const NO_KEYWORD_DATA = "-32655";
import { isoDate } from "@/lib/seo/dates";
import type { TaskContext, TaskHandler } from "../tasks";
import { loadSettings, numParam } from "./common";

/**
 * Weekly Moz update, in order of value, each step only if the monthly row quota allows it:
 *   1. Domain Authority, spam score and linking root domains for our site and each active competitor
 *   2. our linking domains (new / lost referring domains)
 *   3. each competitor's linking domains (for the link gap)
 *   4. search volume and difficulty for keywords without fresh metrics, until Google Ads Keyword Planner actually
 *      delivers volumes (saved in the last 45 days). Being configured is not enough: with Explorer access, for
 *      example, Keyword Planner is refused and Moz must keep supplying volumes. Once Google does, Moz rows are kept
 *      for backlinks; if Google stops delivering for 45 days, Moz takes over again by itself.
 * A failing step is recorded and the remaining steps still run.
 */
export const mozWeekly: TaskHandler = async (ctx) => {
  const token = ctx.env.MOZ_API_TOKEN?.trim();
  if (!token) return { status: "skipped", summary: "MOZ_API_TOKEN is not set (add it to the web app environment variables)" };
  const settings = await loadSettings(ctx.db);
  const ownDomain = bareDomain(settings.site_url);
  const snapshot = isoDate(ctx.now());

  // quota: monthly limit from Settings minus this month's usage; a per-run cap applies either way
  const { data: quota } = await ctx.db.rpc("moz_quota_status");
  const q = (quota ?? {}) as { used?: number; limit?: number | null };
  const perRun = numParam(ctx.params, "max_rows_per_run", 5000, 10, 1_000_000);
  let budget = Math.min(perRun, q.limit ? Math.max(Number(q.limit) - Number(q.used ?? 0), 0) : perRun);
  let rowsUsed = 0, requests = 0;
  const moz: MozOptions = {
    token, fetchImpl: ctx.fetch, signal: ctx.signal,
    onRows: (n) => { rowsUsed += n; budget -= n; requests++; },
  };
  const counts: Record<string, unknown> = {};
  const errors: { step: string; message: string }[] = [];
  const step = async (name: string, needs: number, fn: () => Promise<void>) => {
    if (ctx.signal.aborted) return;
    if (budget < needs) { errors.push({ step: name, message: `skipped: needs about ${needs} Moz rows, ${Math.max(budget, 0)} left this run/month` }); return; }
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
  await step("linking_domains", Math.min(maxOwn, 50), async () => {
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
  for (const c of comps) {
    await step(`competitor_links:${c.domain}`, Math.min(maxComp, 50), async () => {
      const { items } = await linkingDomains(moz, c.domain, Math.min(maxComp, Math.max(budget, 0)));
      if (!ctx.dryRun) {
        const { error } = await ctx.db.rpc("ingest_competitor_linking_domains", { p_competitor_id: c.id, p_rows: items, p_snapshot: snapshot });
        if (error) throw new Error(error.message);
      }
      counts[`competitor_links_${c.domain}`] = items.length;
    });
  }

  const maxKw = numParam(ctx.params, "max_keywords", 100, 0, 5000);
  const locale = typeof ctx.params.moz_locale === "string" ? ctx.params.moz_locale : "en-US";
  if (maxKw > 0 && await adsVolumesDelivered(ctx)) counts.keyword_metrics = "from Google Ads Keyword Planner (google_ads_keywords job)";
  else if (maxKw > 0) {
    await step("keyword_metrics", 1, async () => {
      const staleBefore = new Date(ctx.now().getTime() - 30 * 86_400_000).toISOString();
      const { data: kws, error } = await ctx.db.from("seo_keywords").select("id, keyword, locale")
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

  if (requests) await ctx.db.rpc("record_api_usage", { p_provider: "moz", p_operation: "weekly", p_requests: requests, p_units: rowsUsed, p_cost_usd: 0 });
  counts.moz_rows_used = rowsUsed;
  const anyDone = counts.domains_measured !== undefined || counts.linking_domains !== undefined || counts.keywords_measured !== undefined;
  return {
    status: ctx.signal.aborted ? "partial" : errors.length === 0 ? "succeeded" : anyDone ? "partial" : "failed",
    counts, errors,
    summary: `DA ${counts.domain_authority ?? "–"}; ${counts.linking_domains ?? 0} linking domains (+${counts.referring_new ?? 0} / -${counts.referring_lost ?? 0}); ${counts.keywords_measured ?? 0} keywords${counts.keywords_without_moz_data ? ` (${counts.keywords_without_moz_data} without Moz data)` : ""}; ${rowsUsed} Moz rows`,
  };
};

/** Days Google Ads volumes count as "delivered" for the Moz hand-over. */
export const ADS_HANDOVER_DAYS = 45;

/** True when Google Ads is set up AND Keyword Planner saved volumes recently; only then does Moz stop fetching them. */
export async function adsVolumesDelivered(ctx: Pick<TaskContext, "db" | "env" | "now">): Promise<boolean> {
  if (!adsConfigured(ctx.env)) return false;
  const since = new Date(ctx.now().getTime() - ADS_HANDOVER_DAYS * 86_400_000).toISOString();
  const { data, error } = await ctx.db.from("seo_keywords").select("id").eq("metrics_source", "google_ads:AE").gte("metrics_updated_at", since).limit(1);
  return !error && (data ?? []).length > 0;
}
