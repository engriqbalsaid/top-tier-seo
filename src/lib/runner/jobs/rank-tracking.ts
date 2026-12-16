import { bareDomain } from "@/lib/moz/client";
import { COMPANY_ID } from "@/lib/constants";
import { localPackPosition, positionOf, RANK_DEPTH_PAGES, resultDomain, serperTopResults } from "@/lib/serp/serper";
import { isoDate } from "@/lib/seo/dates";
import { assignTargetPages } from "@/lib/seo/target-pages";
import { toPageRef } from "@/lib/seo/urls";
import type { TaskHandler } from "../tasks";
import { loadSettings, numParam } from "./common";

/**
 * Daily Google (UAE, Dubai) positions for tracked keywords, ours and each active competitor's, from the
 * first `pages` results pages per keyword (default 3 = top 30; one Serper request per page). Without SERPER_API_KEY the job is skipped: Search Console positions still show.
 * Desktop only (Serper has no device option; mobile positions come from Search Console). The first page also gives
 * the local (map) pack: whether Google shows one, its top 3, and our position in it (by Business Profile CID,
 * website or name from Settings).
 * Every result is stored (serp_results), and afterwards the domains that rank above our page on several keywords are
 * added as competitors automatically (up to max_auto_competitors, default 10; directories and ignored domains never).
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
  const maxAuto = numParam(ctx.params, "max_auto_competitors", 10, 0, 50);
  const minKeywords = numParam(ctx.params, "auto_competitor_min_keywords", 3, 1, 50);

  const [{ data: kws, error }, { data: comps }, { data: biz }] = await Promise.all([
    ctx.db.from("seo_keywords").select("id, keyword, locale").eq("tracked", true).order("keyword").limit(max),
    ctx.db.from("competitors").select("id, domain").eq("active", true),
    ctx.db.from("seo_settings").select("business_name, business_cid").eq("company_id", COMPANY_ID).maybeSingle(),
  ]);
  const me = { domain: own, name: (biz as { business_name?: string | null } | null)?.business_name ?? null,
    cid: (biz as { business_cid?: string | null } | null)?.business_cid ?? null };
  if (error) throw new Error(`Could not list keywords: ${error.message}`);
  if (!kws?.length) return { status: "skipped", summary: "No tracked keywords yet" };

  const rows: Record<string, unknown>[] = [];
  const errors: { keyword: string; message: string }[] = [];
  let requests = 0, ranked = 0, packShown = 0, inPack = 0, inTop3 = 0;
  for (const k of kws as { id: string; keyword: string; locale: "en" | "ar" }[]) {
    if (ctx.signal.aborted) break;
    try {
      const page = await serperTopResults({ apiKey, fetchImpl: ctx.fetch, signal: ctx.signal }, k.keyword,
        k.locale === "ar" ? "ar" : "en", pages, () => { requests++; });
      const ours = positionOf(page.organic, own);
      if (ours) ranked++;
      const packPos = localPackPosition(page.localPack, me);
      if (page.localPack) packShown++;
      if (packPos != null) { inPack++; if (packPos <= 3) inTop3++; }
      rows.push({
        keyword_id: k.id, checked_on: checkedOn, device: "desktop",
        position: ours?.position ?? null,
        ranking_url: ours ? toPageRef(ours.link, settings.site_url)?.url ?? ours.link : null,
        serp_features: page.features,
        local_pack_shown: page.localPack != null,
        local_pack_position: packPos,
        local_pack_top: (page.localPack ?? []).slice(0, 3).map((p) => p.title),
        competitors: ((comps ?? []) as { id: string; domain: string }[])
          .map((c) => ({ c, hit: positionOf(page.organic, c.domain) }))
          .filter((x) => x.hit).map((x) => ({ competitor_id: x.c.id, position: x.hit!.position, url: x.hit!.link })),
        results: page.organic.flatMap((r) => {
          const domain = resultDomain(r.link);
          if (!domain) return [];
          return [{ position: r.position, url: r.link.slice(0, 2000), domain, title: r.title?.trim().slice(0, 300) || null,
            snippet: r.snippet?.trim().slice(0, 600) || null, own: domain === own || domain.endsWith(`.${own}`) }];
        }),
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
  // Competitors found automatically: domains above our page on several tracked keywords (no extra requests).
  // A problem here is noted in the run's details but does not mark the rankings as failed.
  let added: { id: string; domain: string; keywords_above: number }[] = [], autoError: string | null = null;
  if (!ctx.dryRun && rows.length && maxAuto > 0) {
    try {
      const { data, error: e } = await ctx.db.rpc("auto_add_competitors", { p_max: maxAuto, p_min_keywords: minKeywords, p_days: 28 });
      if (e) throw new Error(e.message);
      added = (data ?? []) as typeof added;
      for (const c of added) {
        await ctx.db.rpc("backfill_competitor_positions", { p_competitor_id: c.id, p_days: 28 });
        await ctx.db.from("activity_logs").insert({ actor_type: "system", actor_label: "Rank tracking", module: "competitors",
          action: "competitor.auto_added", entity_type: "competitor", entity_id: c.id,
          details: { domain: c.domain, keywords_above: c.keywords_above } });
      }
    } catch (e) { autoError = (e as Error).message; ctx.log("auto_competitors_failed", { message: autoError }); }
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
    counts: { keywords_checked: rows.length, ranked_in_depth: ranked, depth: pages * 10, requests, map_pack_shown: packShown, in_map_pack: inPack, in_map_pack_top3: inTop3,
      target_pages_set: targetsSet, competitors_added: added.length, ...(targetError ? { target_pages_error: targetError } : {}),
      ...(autoError ? { auto_competitors_error: autoError } : {}) },
    errors: errors.slice(0, 10),
    summary: `Checked ${rows.length} keyword(s): ${ranked} in Google's top ${pages * 10} for Dubai; map pack shown for ${packShown}, you are in the top 3 for ${inTop3}` +
      (packShown && !me.name && !me.cid ? " (set the Business Profile name in Settings so the listing is recognised even without a website link)" : "") +
      (targetsSet ? `; set ${targetsSet} target page(s)` : "") +
      (added.length ? `; added ${added.length} competitor(s) found above you: ${added.map((c) => c.domain).join(", ")}` : ""),
  };
};
