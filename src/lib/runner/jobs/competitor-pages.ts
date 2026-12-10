import { CRAWLER_AGENT, fetchExternalPage, isPublicHost, measurePage } from "@/lib/seo/competitor-page";
import { robotsAllows, robotsRules, type RobotsRule } from "@/lib/seo/robots";
import type { TaskHandler } from "../tasks";
import { numParam } from "./common";

/** Values for a page that was not measured. Every row in one upsert must carry the same columns: a missing key in a
 * mixed batch is sent as null (not the column default), which the not-null `headings` / `schema_types` reject. */
const NOT_MEASURED = { final_url: null, title: null, meta_description: null, h1: null, headings: [], word_count: null,
  faq_count: null, schema_types: [], images_total: null, images_missing_alt: null, internal_links: null, external_links: null,
  modified_on: null, text_excerpt: null };

interface Target { keyword_id: string; keyword: string; locale: "en" | "ar"; checked_on: string; position: number; url: string; domain: string; own: boolean }

/**
 * Weekly: measures the pages that rank above ours for each tracked keyword (Google's top 3 and the 2 just above our
 * page, from the latest daily check; directories and social sites left out), and our own ranking page the same way,
 * so the keyword page can compare them. Each page is fetched at most once per `refresh_days` (default 7), robots.txt
 * is respected, one request at a time per site with a pause, at most `max_pages` (default 300) per run. Results are saved
 * every 10 pages, so a run stopped early keeps what it measured.
 * Needs the daily rank check (serp_results); no API keys.
 */
export const competitorPages: TaskHandler = async (ctx) => {
  const maxPages = numParam(ctx.params, "max_pages", 300, 1, 2000);
  const refreshDays = numParam(ctx.params, "refresh_days", 7, 0, 90);
  const pause = numParam(ctx.params, "pause_ms", 1500, 0, 10_000);
  const top = numParam(ctx.params, "top", 3, 0, 10);
  const near = numParam(ctx.params, "near", 2, 0, 10);
  const concurrency = numParam(ctx.params, "concurrency", 4, 1, 8);

  const targets: Target[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await ctx.db.rpc("competitor_compare_targets", { p_days: 7, p_top: top, p_near: near }).range(from, from + 999);
    if (error) throw new Error(`Could not list the pages to compare: ${error.message}`);
    targets.push(...((data ?? []) as Target[]));
    if ((data ?? []).length < 1000) break;
  }
  if (!targets.length) return { status: "skipped", summary: "No tracked keyword has stored Google results from the last 7 days where your site ranks (the daily rank check stores them)" };

  // pages fetched recently are not fetched again
  const since = new Date(ctx.now().getTime() - refreshDays * 86_400_000).toISOString();
  const fresh = new Set<string>();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await ctx.db.from("competitor_pages").select("url").gte("fetched_at", since).range(from, from + 999);
    if (error) throw new Error(`Could not read measured pages: ${error.message}`);
    for (const r of (data ?? []) as { url: string }[]) fresh.add(r.url);
    if ((data ?? []).length < 1000) break;
  }

  const pages = new Map<string, Target>();
  for (const t of targets) if (!pages.has(t.url)) pages.set(t.url, t);
  const todo = [...pages.values()].filter((t) => !fresh.has(t.url)).slice(0, maxPages);
  const skippedFresh = pages.size - [...pages.values()].filter((t) => !fresh.has(t.url)).length;

  // one queue per site, so a site never gets two requests at once
  const bySite = new Map<string, Target[]>();
  for (const t of todo) {
    let origin: string;
    try { origin = new URL(t.url).origin; } catch { continue; }
    bySite.set(origin, [...(bySite.get(origin) ?? []), t]);
  }

  // Results are saved every 10 pages, so a run that is stopped early keeps what it measured.
  const rows: Record<string, unknown>[] = [];
  let pendingFrom = 0, saving: Promise<void> = Promise.resolve(), saveError: string | null = null;
  const flush = (all = false) => {
    if (ctx.dryRun || (!all && rows.length - pendingFrom < 10)) return saving;
    const batch = rows.slice(pendingFrom);
    pendingFrom = rows.length;
    if (!batch.length) return saving;
    saving = saving.then(async () => {
      if (saveError) return;
      const { error } = await ctx.db.from("competitor_pages").upsert(batch, { onConflict: "company_id,url" });
      if (error) saveError = error.message;
    });
    return saving;
  };
  const errors: { url: string; message: string }[] = [];
  let fetched = 0, blocked = 0;
  const robotsFor = async (origin: string): Promise<RobotsRule[] | "blocked"> => {
    try {
      if (!isPublicHost(new URL(origin).hostname)) return "blocked";   // never request internal addresses
      const res = await ctx.fetch(`${origin}/robots.txt`, { headers: { "user-agent": CRAWLER_AGENT },
        signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(10_000)]) });
      if (res.status >= 500) return "blocked";        // RFC 9309: an unreachable robots.txt means do not crawl
      if (res.status >= 400) return [];               // no robots.txt: everything allowed
      return robotsRules((await res.text()).slice(0, 500_000), CRAWLER_AGENT);
    } catch {
      return "blocked";
    }
  };

  const doSite = async (origin: string, list: Target[]) => {
    const rules = await robotsFor(origin);
    for (const t of list) {
      if (ctx.signal.aborted) return;
      const base = { ...NOT_MEASURED, url: t.url, domain: t.domain, own: t.own, fetched_at: ctx.now().toISOString() };
      const u = new URL(t.url);
      if (rules === "blocked" || !robotsAllows(rules, u.pathname + u.search)) {
        blocked++;
        rows.push({ ...base, blocked_by_robots: true, http_status: null, error: rules === "blocked" ? "robots.txt could not be read" : "blocked by robots.txt" });
        void flush();
        continue;
      }
      try {
        const page = await fetchExternalPage(t.url, { fetchImpl: ctx.fetch, signal: ctx.signal });
        if (!page.html) {
          rows.push({ ...base, blocked_by_robots: false, http_status: page.status, final_url: page.finalUrl, error: page.status >= 400 ? `HTTP ${page.status}` : "not an HTML page" });
        } else {
          fetched++;
          rows.push({ ...base, blocked_by_robots: false, http_status: page.status, final_url: page.finalUrl, error: null, ...measurePage(page.html, page.finalUrl, t.locale) });
        }
      } catch (e) {
        if (ctx.signal.aborted) return;
        const message = (e as Error).message.slice(0, 300);
        errors.push({ url: t.url, message });
        rows.push({ ...base, blocked_by_robots: false, http_status: null, error: message });
      }
      void flush();
      if (pause) await new Promise((r) => setTimeout(r, pause));
    }
  };

  const sites = [...bySite.entries()];
  await Promise.all(Array.from({ length: Math.min(concurrency, sites.length) }, async () => {
    for (let s = sites.shift(); s; s = sites.shift()) {
      if (ctx.signal.aborted) return;
      await doSite(s[0], s[1]);
    }
  }));

  await flush(true);
  if (saveError) throw new Error(`Could not save measured pages: ${saveError}`);
  if (!ctx.dryRun) {
    await ctx.db.from("competitor_pages").delete().lt("fetched_at", new Date(ctx.now().getTime() - 120 * 86_400_000).toISOString());
  }
  const keywords = new Set(targets.map((t) => t.keyword_id)).size;
  return {
    status: ctx.signal.aborted ? "partial" : errors.length && !fetched ? "failed" : errors.length ? "partial" : "succeeded",
    counts: { keywords, pages: pages.size, measured: fetched, already_fresh: skippedFresh, blocked_by_robots: blocked, failed: errors.length,
      left_for_next_run: Math.max(0, pages.size - skippedFresh - todo.length) },
    errors: errors.slice(0, 10),
    summary: `Measured ${fetched} page(s) for ${keywords} keyword(s)` + (skippedFresh ? `; ${skippedFresh} measured in the last ${refreshDays} days` : "") +
      (blocked ? `; ${blocked} blocked by robots.txt` : "") + (errors.length ? `; ${errors.length} could not be fetched` : ""),
  };
};
