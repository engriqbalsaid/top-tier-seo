import { bareDomain } from "@/lib/moz/client";
import { positionOf, RANK_DEPTH_PAGES, serperTopResults } from "@/lib/serp/serper";
import { isoDate } from "@/lib/seo/dates";
import { assignTargetPages } from "@/lib/seo/target-pages";
import { toPageRef } from "@/lib/seo/urls";
import type { TaskHandler } from "../tasks";
import { loadSettings, numParam } from "./common";

/**
 * Daily Google (UAE, Dubai) positions for tracked keywords, ours and each active competitor's, from the
 * first `pages` results pages per keyword (default 3 = top 30; one Serper request per page). Without SERPER_API_KEY the job is skipped: Search Console positions still show.
 */
export const rankTracking: TaskHandler = async (ctx) => {
  const apiKey = ctx.env.SERPER_API_KEY?.trim();
  if (!apiKey) return { status: "skipped", summary: "SERPER_API_KEY is not set: daily SERP tracking is off (Search Console positions are still shown)" };
  const settings = await loadSettings(ctx.db);
  const own = bareDomain(settings.site_url);
  const checkedOn = isoDate(ctx.now());
  const max = numParam(ctx.params, "max_keywords", 200, 1, 2000);
  const pause = numParam(ctx.params, "pause_ms", 250, 0, 5000);
  const pages = numParam(ctx.params, "pages", RANK_DEPTH_PAGES, 1, 10);

  const [{ data: kws, error }, { data: comps }] = await Promise.all([
    ctx.db.from("seo_keywords").select("id, keyword, locale").eq("tracked", true).order("keyword").limit(max),
    ctx.db.from("competitors").select("id, domain").eq("active", true),
  ]);
  if (error) throw new Error(`Could not list keywords: ${error.message}`);
  if (!kws?.length) return { status: "skipped", summary: "No tracked keywords yet" };

  const rows: Record<string, unknown>[] = [];
  const errors: { keyword: string; message: string }[] = [];
  let requests = 0, ranked = 0;
  for (const k of kws as { id: string; keyword: string; locale: "en" | "ar" }[]) {
    if (ctx.signal.aborted) break;
    try {
      const page = await serperTopResults({ apiKey, fetchImpl: ctx.fetch, signal: ctx.signal }, k.keyword,
        k.locale === "ar" ? "ar" : "en", pages, () => { requests++; });
      const ours = positionOf(page.organic, own);
      if (ours) ranked++;
      rows.push({
        keyword_id: k.id, checked_on: checkedOn, device: "desktop",
        position: ours?.position ?? null,
        ranking_url: ours ? toPageRef(ours.link, settings.site_url)?.url ?? ours.link : null,
        serp_features: page.features,
        competitors: ((comps ?? []) as { id: string; domain: string }[])
          .map((c) => ({ c, hit: positionOf(page.organic, c.domain) }))
          .filter((x) => x.hit).map((x) => ({ competitor_id: x.c.id, position: x.hit!.position, url: x.hit!.link })),
      });
    } catch (e) {
      if (ctx.signal.aborted) break;
      errors.push({ keyword: k.keyword, message: (e as Error).message });
      if (errors.length >= 5 && rows.length === 0) break; // likely a key or quota problem: stop early
    }
    if (pause) await new Promise((r) => setTimeout(r, pause));
  }

  if (!ctx.dryRun) {
    for (let i = 0; i < rows.length; i += 50) {
      const { error: e } = await ctx.db.rpc("ingest_rankings", { p_rows: rows.slice(i, i + 50) });
      if (e) throw new Error(`ingest_rankings failed: ${e.message}`);
    }
  }
  if (requests) await ctx.db.rpc("record_api_usage", { p_provider: "serper", p_operation: "search", p_requests: requests, p_units: requests, p_cost_usd: 0 });
  // New keywords get a target page from today's evidence (never overwrites one set by a person).
  // A problem here is noted in the run's details but does not mark the rankings as failed.
  let targetsSet = 0, targetError: string | null = null;
  if (!ctx.dryRun) {
    try { targetsSet = (await assignTargetPages(ctx.db, ctx.now())).assigned; }
    catch (e) { targetError = (e as Error).message; ctx.log("target_pages_failed", { message: targetError }); }
  }
  return {
    status: ctx.signal.aborted ? "partial" : errors.length === 0 ? "succeeded" : rows.length ? "partial" : "failed",
    counts: { keywords_checked: rows.length, ranked_in_depth: ranked, depth: pages * 10, requests, target_pages_set: targetsSet, ...(targetError ? { target_pages_error: targetError } : {}) },
    errors: errors.slice(0, 10),
    summary: `Checked ${rows.length} keyword(s): ${ranked} in Google's top ${pages * 10} for Dubai${targetsSet ? `; set ${targetsSet} target page(s)` : ""}`,
  };
};
