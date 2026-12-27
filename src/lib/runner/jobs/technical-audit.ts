import { analyzePage, type Issue } from "@/lib/audit/analyze";
import { profileFor, supports, TOP_TIER_PROFILE } from "@/lib/changes/profiles";
import { COMPANY_ID } from "@/lib/constants";
import { runnerSite } from "../sites";
import { fetchOwnPage } from "@/lib/audit/fetch-page";
import { classifyOldUrl, NEAR_DUPLICATE_CODES, nearDuplicates, urlKey, type OldUrl } from "@/lib/audit/findings";
import { buildSuggestions, type Suggestion, type SuggestTarget } from "@/lib/audit/suggest";
import type { LinkChange } from "@/lib/changes/links";
import { websiteRepo } from "@/lib/github/app";
import { addDays, isoDate } from "@/lib/seo/dates";
import type { Locale } from "@/lib/seo/urls";
import type { TaskContext, TaskHandler } from "../tasks";
import { firstThenRest, idsParam, loadSettings, numParam } from "./common";
import { importSitemap } from "./index-inspection";
import { placeable, websiteTexts } from "./link-changes";

interface PageRow { id: string; url: string; locale: Locale; page_type: string }

/**
 * Crawls the pages audited longest ago (default 200 per run, 3 at a time), records each page's checks, text,
 * internal links and issues, then refreshes internal-link suggestions. Runs repeatedly at weekends, so the whole
 * site is covered over a few runs and every page is re-checked weekly.
 */
export const technicalAudit: TaskHandler = async (ctx) => {
  const settings = await loadSettings(ctx.db, ctx.siteId);
  const site = new URL(settings.site_url);
  const bilingual = !settings.locales || settings.locales.length > 1;
  if (ctx.params.only === "old_urls") return oldUrlsOnly(ctx, site);
  const max = numParam(ctx.params, "max_pages", 200, 1, 2000);
  const concurrency = numParam(ctx.params, "concurrency", 3, 1, 6);
  // pages a Refresh button asked for come first, then the pages audited longest ago
  const ids = idsParam(ctx.params).slice(0, max);
  const base = () => ctx.db.from("seo_pages").select("id, url, locale, page_type").eq("in_sitemap", true).is("removed_at", null);
  const [firstRes, restRes] = await Promise.all([
    ids.length ? base().in("id", ids) : Promise.resolve({ data: [], error: null }),
    ids.length >= max ? Promise.resolve({ data: [], error: null }) : base().order("last_audited_at", { ascending: true, nullsFirst: true }).limit(max),
  ]);
  const error = firstRes.error ?? restRes.error;
  if (error) throw new Error(`Could not list pages: ${error.message}`);
  const pages = firstThenRest((firstRes.data ?? []) as PageRow[], (restRes.data ?? []) as PageRow[], max);
  if (!pages?.length) return { status: "skipped", summary: "No pages yet: run index_inspection first to import the sitemap" };

  let audited = 0, failed = 0, opened = 0, resolved = 0;
  const errors: { page: string; message: string }[] = [];
  const queue = [...(pages as PageRow[])];
  const worker = async () => {
    for (let p = queue.shift(); p && !ctx.signal.aborted; p = queue.shift()) {
      try {
        const r = await auditOne(ctx, p, site, bilingual);
        audited++;
        if (r.failed) failed++;
        opened += r.opened; resolved += r.resolved;
      } catch (e) {
        if (ctx.signal.aborted) break;
        errors.push({ page: p.url, message: (e as Error).message });
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));

  // site-wide findings: near-duplicate pages, and old URLs Google still shows
  const findings: Record<string, number> = {};
  if (!ctx.signal.aborted && !ctx.dryRun) {
    try { Object.assign(findings, await refreshNearDuplicates(ctx)); } catch (e) { errors.push({ page: "(near-duplicates)", message: (e as Error).message }); }
  }
  if (!ctx.signal.aborted && !ctx.dryRun) {
    const maxOld = numParam(ctx.params, "max_old_urls", 300, 0, 2000);
    try { Object.assign(findings, await checkOldUrls(ctx, site, maxOld, concurrency)); } catch (e) { errors.push({ page: "(old URLs)", message: (e as Error).message }); }
  }

  let suggestions: number | null = null;
  if (!ctx.signal.aborted && !ctx.dryRun) {
    try { suggestions = await refreshSuggestions(ctx, loadWebsiteTexts); } catch (e) { errors.push({ page: "(link suggestions)", message: (e as Error).message }); }
  }
  return {
    status: ctx.signal.aborted ? "partial" : errors.length && !audited ? "failed" : errors.length ? "partial" : "succeeded",
    counts: { audited, unreachable: failed, issues_opened: opened, issues_resolved: resolved, link_suggestions: suggestions, ...findings },
    errors: errors.slice(0, 10),
    summary: `Audited ${audited} page(s): ${opened} new issue(s), ${resolved} resolved${failed ? `, ${failed} unreachable` : ""}` +
      (findings.near_duplicates != null ? `; ${findings.near_duplicates} near-duplicate page(s)` : "") +
      (findings.old_urls_checked != null ? `; ${findings.old_urls_checked} old URL(s) with impressions checked` : "") +
      (suggestions != null ? `; ${suggestions} link suggestion(s)` : ""),
  };
};

/**
 * "Check old URLs now": re-imports the sitemap (so pages the website added since are known), then checks every old URL
 * Google still shows (default up to 2,000, never-checked first) and records where each one really ends up. No crawl.
 */
async function oldUrlsOnly(ctx: TaskContext, site: URL) {
  const counts: Record<string, number> = {};
  const errors: { page: string; message: string }[] = [];
  if (!ctx.dryRun) {
    try { Object.assign(counts, await importSitemap(ctx, site)); } catch (e) { errors.push({ page: "(sitemap)", message: (e as Error).message }); }
  }
  if (!ctx.signal.aborted && !ctx.dryRun) {
    try {
      Object.assign(counts, await checkOldUrls(ctx, site, numParam(ctx.params, "max_old_urls", 2000, 1, 5000), numParam(ctx.params, "concurrency", 6, 1, 8)));
    } catch (e) { errors.push({ page: "(old URLs)", message: (e as Error).message }); }
  }
  return {
    status: ctx.signal.aborted ? "partial" as const : errors.length && counts.old_urls_checked == null ? "failed" as const : errors.length ? "partial" as const : "succeeded" as const,
    counts, errors,
    summary: `Checked ${counts.old_urls_checked ?? 0} old URL(s)` + (counts.sitemap_urls != null ? ` after importing ${counts.sitemap_urls} sitemap URL(s)` : ""),
  };
}

/** Compares the text of every crawled sitemap page with the others in its language and records near_duplicate issues. */
async function refreshNearDuplicates(ctx: TaskContext): Promise<Record<string, number>> {
  const [pagesRes, contentRes] = await Promise.all([
    ctx.db.from("seo_pages").select("id, locale, path").eq("in_sitemap", true).is("removed_at", null).not("last_audited_at", "is", null).limit(5000),
    ctx.db.from("page_content").select("page_id, text").limit(5000),
  ]);
  for (const [name, r] of Object.entries({ seo_pages: pagesRes, page_content: contentRes })) if (r.error) throw new Error(`${name}: ${r.error.message}`);
  const text = new Map((contentRes.data ?? []).map((c: { page_id: string; text: string }) => [c.page_id, c.text]));
  const pages = ((pagesRes.data ?? []) as { id: string; locale: string; path: string }[])
    .filter((p) => text.has(p.id)).map((p) => ({ ...p, text: text.get(p.id)! }));
  const dups = nearDuplicates(pages);
  const issues = dups.map((d) => ({ page_id: d.page_id, code: "near_duplicate", severity: "warning",
    details: { similar_to: d.similar_to, similarity: `${Math.round(d.similarity * 100)}%`, unique_words: d.unique_words } }));
  const { data, error } = await ctx.db.rpc("record_findings", { p_codes: [...NEAR_DUPLICATE_CODES], p_page_ids: pages.map((p) => p.id), p_issues: issues });
  if (error) throw new Error(`record_findings: ${error.message}`);
  const r = data as { opened: number; resolved: number };
  return { near_duplicates: dups.length, near_duplicates_opened: r.opened, near_duplicates_resolved: r.resolved };
}

/**
 * Fetches old URLs (not in the sitemap) that still had Search Console impressions in the last 28 days, records where
 * each one ends up and any problem (not redirected, error, chain, temporary redirect). Checked longest ago first.
 */
async function checkOldUrls(ctx: TaskContext, site: URL, max: number, concurrency: number): Promise<Record<string, number>> {
  if (max === 0) return {};
  const [candRes, liveRes] = await Promise.all([
    ctx.db.rpc("old_url_candidates", { p_days: 28, p_limit: max }),
    ctx.db.from("seo_pages").select("url").eq("in_sitemap", true).is("removed_at", null).limit(10000),
  ]);
  for (const [name, r] of Object.entries({ old_url_candidates: candRes, seo_pages: liveRes })) if (r.error) throw new Error(`${name}: ${r.error.message}`);
  // live pages by a key that ignores trailing slashes, case and percent-encoding, to the URL as the inventory stores it
  const liveUrl = new Map(((liveRes.data ?? []) as { url: string }[]).map((p) => [urlKey(p.url), p.url]));
  const live = new Set(liveUrl.keys());
  const queue = ((candRes.data ?? []) as { page_id: string; url: string; impressions: number; clicks: number }[])
    .map((c): OldUrl => ({ id: c.page_id, url: c.url, impressions: Number(c.impressions), clicks: Number(c.clicks) }));
  const rows: { page_id: string; final_url: string | null; issues: unknown[] }[] = [];
  const worker = async () => {
    for (let u = queue.shift(); u && !ctx.signal.aborted; u = queue.shift()) {
      try {
        const { info } = await fetchOwnPage(u.url, site.hostname, { fetchImpl: ctx.fetch, signal: ctx.signal });
        // the final URL as the inventory stores it, so the database links the old URL to its live page
        const final = info.redirectChain.length && !info.offsiteRedirect ? liveUrl.get(urlKey(info.finalUrl)) ?? info.finalUrl : null;
        rows.push({ page_id: u.id, final_url: final, issues: classifyOldUrl(u, info, live) });
      } catch (e) {
        if (ctx.signal.aborted) break;
        rows.push({ page_id: u.id, final_url: null, issues: classifyOldUrl(u, null, live, (e as Error).message) });
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  const { data, error } = await ctx.db.rpc("record_old_url_checks", { p_rows: rows, p_days: 28 });
  if (error) throw new Error(`record_old_url_checks: ${error.message}`);
  const r = data as { opened: number; resolved: number; resolved_stale: number };
  return { old_urls_checked: rows.length, old_url_issues_opened: r.opened, old_url_issues_resolved: r.resolved + r.resolved_stale };
}

/**
 * Re-checks just these pages now (their title, H1, text, links and issues), without the site-wide steps of a full
 * audit. Used once a change is verified live, so the dashboard's lists show the new page instead of waiting for the
 * weekend audit. At most `max` pages, three at a time.
 */
export async function recheckPages(ctx: TaskContext, pageIds: string[], max = 40): Promise<{ audited: number; failed: number; errors: string[] }> {
  const ids = [...new Set(pageIds)].slice(0, max);
  const out = { audited: 0, failed: 0, errors: [] as string[] };
  if (!ids.length) return out;
  const settings = await loadSettings(ctx.db, ctx.siteId);
  const site = new URL(settings.site_url);
  const bilingual = !settings.locales || settings.locales.length > 1;
  const { data, error } = await ctx.db.from("seo_pages").select("id, url, locale, page_type").in("id", ids).eq("in_sitemap", true).is("removed_at", null);
  if (error) throw new Error(`Could not list pages: ${error.message}`);
  const queue = [...((data ?? []) as PageRow[])];
  const worker = async () => {
    for (let p = queue.shift(); p && !ctx.signal.aborted; p = queue.shift()) {
      try { const r = await auditOne(ctx, p, site, bilingual); out.audited++; if (r.failed) out.failed++; }
      catch (e) { if (!ctx.signal.aborted) out.errors.push(`${p.url}: ${(e as Error).message}`); }
    }
  };
  await Promise.all(Array.from({ length: 3 }, worker));
  return out;
}

async function auditOne(ctx: TaskContext, p: PageRow, site: URL, bilingual: boolean) {
  let issues: Issue[], audit: Record<string, unknown>, links: unknown[] | null = null, content: unknown = null, failed = false;
  try {
    const { info, html } = await fetchOwnPage(p.url, site.hostname, { fetchImpl: ctx.fetch, signal: ctx.signal });
    if (info.offsiteRedirect) {
      failed = true;
      issues = [{ code: "redirect_offsite", severity: "critical", details: { to: info.offsiteRedirect } }];
      audit = { http_status: info.status, final_url: info.finalUrl, redirect_chain: info.redirectChain, error: "redirects to another site" };
    } else if (info.status >= 400 || !html) {
      failed = info.status >= 400;
      issues = info.status >= 400 ? [{ code: "http_error", severity: "critical", details: { status: info.status } }] : [];
      audit = { http_status: info.status, final_url: info.finalUrl, redirect_chain: info.redirectChain, response_ms: info.responseMs, html_bytes: info.bytes,
        error: html ? null : info.status < 400 ? "not an HTML page" : null };
    } else {
      const r = analyzePage(html, p, info, site.origin, { bilingual });
      ({ audit, links, content, issues } = r);
    }
  } catch (e) {
    if (ctx.signal.aborted) throw e;
    failed = true;
    issues = [{ code: "fetch_failed", severity: "critical", details: { message: (e as Error).message } }];
    audit = { error: (e as Error).message };
  }
  if (ctx.dryRun) return { failed, opened: issues.length, resolved: 0 };
  const { data, error } = await ctx.db.rpc("record_page_audit", { p_page_id: p.id, p_audit: audit, p_issues: issues, p_links: links, p_content: content });
  if (error) throw new Error(`record_page_audit: ${error.message}`);
  const r = data as { opened: number; resolved: number };
  return { failed, opened: r.opened, resolved: r.resolved };
}

type Texts = { files: Record<string, string>; ar: string };
/** The website's text files from GitHub, or null when the GitHub App is not set up (suggestions are then not checked). */
async function loadWebsiteTexts(ctx: TaskContext): Promise<Texts | null> {
  // only a website whose internal links the dashboard can edit (Top Tier); plain test clients count as Top Tier
  const site = await runnerSite(ctx.db, ctx.siteId).catch(() => null);
  const profile = site ? profileFor(site.github_repo) : ctx.siteId === COMPANY_ID ? TOP_TIER_PROFILE : null;
  if (!profile || !supports(profile, "internal_link")) return null;
  try { return await websiteTexts(await websiteRepo(ctx.env, ctx.fetch, ctx.signal, profile)); }
  catch (e) { ctx.log("link_suggestions_unchecked", { reason: (e as Error).message }); return null; }
}

interface SuggestPageInfo { id: string; locale: string; path: string; url: string; alternate_page_id: string | null; text: string }

/**
 * Keeps the suggestions a pull request could really add: the phrase sits in text the website shows with links
 * (not in a card, menu or button, and not already a link). Without this, approved changes fail with
 * "None of the links could be placed". `max` limits the result after filtering.
 */
export function keepPlaceable(rows: Suggestion[], pages: Map<string, SuggestPageInfo>, texts: Texts, max: number): Suggestion[] {
  const changes: LinkChange[] = [];
  const byId = new Map<string, Suggestion>();
  rows.forEach((r, i) => {
    const s = pages.get(r.source_page_id), t = pages.get(r.target_page_id);
    if (!s || !t) return;
    const href = t.locale === "en" ? t.path : pages.get(t.alternate_page_id ?? "")?.path ?? t.path;
    const id = String(i);
    byId.set(id, r);
    changes.push({ suggestion_id: id, source_page_id: s.id, source_path: s.path, source_url: s.url, locale: s.locale === "ar" ? "ar" : "en",
      target_page_id: t.id, target_path: t.path, link_href: href, anchor: r.anchor_text, context: r.context });
  });
  const textByUrl = new Map([...pages.values()].map((p) => [p.url, p.text]));
  // Checked one by one: in a batch, two suggestions for the same paragraph would block each other.
  const ok: Suggestion[] = [];
  for (const c of changes) {
    if (ok.length >= max) break;
    if (placeable([c], texts, (u) => textByUrl.get(u)).applied.length) ok.push(byId.get(c.suggestion_id)!);
  }
  return ok;
}

async function refreshSuggestions(ctx: TaskContext, loadTexts: (ctx: TaskContext) => Promise<Texts | null>): Promise<number> {
  const to = addDays(isoDate(ctx.now()), -2), from = addDays(to, -89);
  const [pagesRes, contentRes, linksRes, scoresRes, kwRes] = await Promise.all([
    ctx.db.from("seo_pages").select("id, locale, path, url, alternate_page_id").eq("in_sitemap", true).is("removed_at", null).limit(5000),
    ctx.db.from("page_content").select("page_id, text").limit(5000),
    ctx.db.from("page_links").select("source_page_id, target_page_id, target_url").limit(100000),
    ctx.db.rpc("page_search_totals", { p_from: from, p_to: to }),
    ctx.db.from("seo_keywords").select("normalized, target_page_id, tracked, search_volume").not("target_page_id", "is", null),
  ]);
  const named = { seo_pages: pagesRes, page_content: contentRes, page_links: linksRes, page_search_totals: scoresRes, seo_keywords: kwRes };
  for (const [name, r] of Object.entries(named)) if (r.error) throw new Error(`${name}: ${r.error.message}`);
  const text = new Map((contentRes.data ?? []).map((c: { page_id: string; text: string }) => [c.page_id, c.text]));
  const scores = (scoresRes.data ?? []) as { page_id: string; impressions: number; top_query: string | null }[];
  const impressions = new Map(scores.map((s) => [s.page_id, Number(s.impressions)]));
  const pages = (pagesRes.data ?? []).filter((p: { id: string }) => text.has(p.id))
    .map((p: { id: string; locale: string }) => ({ id: p.id, locale: p.locale, text: text.get(p.id)!, impressions: impressions.get(p.id) ?? 0 }));
  // A link counts as existing by its matched page, or by address when the target joined the sitemap after the crawl.
  const idByUrl = new Map((pagesRes.data ?? []).map((p: { id: string; url: string }) => [p.url, p.id]));
  const existing = new Set((linksRes.data ?? []).map((l: { source_page_id: string; target_page_id: string | null; target_url: string }) =>
    `${l.source_page_id}>${l.target_page_id ?? idByUrl.get(l.target_url) ?? ""}`));
  const targets: SuggestTarget[] = [
    ...(kwRes.data ?? []).map((k: { normalized: string; target_page_id: string; tracked: boolean; search_volume: number | null }) => ({
      page_id: k.target_page_id, phrase: k.normalized, reason: "target keyword of this page", weight: 3 + (k.tracked ? 1 : 0) + Math.log10(1 + (k.search_volume ?? 0)) })),
    ...scores.filter((s) => s.top_query).map((s) => ({
      page_id: s.page_id, phrase: s.top_query!, reason: "top Search Console query of this page", weight: 1 + Math.log10(1 + Number(s.impressions)) })),
  ];
  const candidates = buildSuggestions(pages, targets, existing, { perTarget: 6, max: 800 });
  const texts = await loadTexts(ctx);
  const info = new Map((pagesRes.data ?? []).map((p: Omit<SuggestPageInfo, "text">) => [p.id, { ...p, text: text.get(p.id) ?? "" }]));
  const rows = texts ? keepPlaceable(candidates, info, texts, 300) : candidates.slice(0, 300);
  if (texts) ctx.log("link_suggestions_checked", { candidates: candidates.length, placeable: rows.length });
  const { data, error } = await ctx.db.rpc("replace_link_suggestions", { p_rows: rows });
  if (error) throw new Error(`replace_link_suggestions: ${error.message}`);
  return Number(data ?? 0);
}
