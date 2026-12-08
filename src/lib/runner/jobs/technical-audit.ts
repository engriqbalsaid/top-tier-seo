import { analyzePage, type Issue } from "@/lib/audit/analyze";
import { fetchOwnPage } from "@/lib/audit/fetch-page";
import { buildSuggestions, type SuggestTarget } from "@/lib/audit/suggest";
import { addDays, isoDate } from "@/lib/seo/dates";
import type { Locale } from "@/lib/seo/urls";
import type { TaskContext, TaskHandler } from "../tasks";
import { firstThenRest, idsParam, loadSettings, numParam } from "./common";

interface PageRow { id: string; url: string; locale: Locale; page_type: string }

/**
 * Crawls the pages audited longest ago (default 200 per run, 3 at a time), records each page's checks, text,
 * internal links and issues, then refreshes internal-link suggestions. Runs repeatedly at weekends, so the whole
 * site is covered over a few runs and every page is re-checked weekly.
 */
export const technicalAudit: TaskHandler = async (ctx) => {
  const settings = await loadSettings(ctx.db);
  const site = new URL(settings.site_url);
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
        const r = await auditOne(ctx, p, site);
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

  let suggestions: number | null = null;
  if (!ctx.signal.aborted && !ctx.dryRun) {
    try { suggestions = await refreshSuggestions(ctx); } catch (e) { errors.push({ page: "(link suggestions)", message: (e as Error).message }); }
  }
  return {
    status: ctx.signal.aborted ? "partial" : errors.length && !audited ? "failed" : errors.length ? "partial" : "succeeded",
    counts: { audited, unreachable: failed, issues_opened: opened, issues_resolved: resolved, link_suggestions: suggestions },
    errors: errors.slice(0, 10),
    summary: `Audited ${audited} page(s): ${opened} new issue(s), ${resolved} resolved${failed ? `, ${failed} unreachable` : ""}` +
      (suggestions != null ? `; ${suggestions} link suggestion(s)` : ""),
  };
};

async function auditOne(ctx: TaskContext, p: PageRow, site: URL) {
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
      const r = analyzePage(html, p, info, site.origin);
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

async function refreshSuggestions(ctx: TaskContext): Promise<number> {
  const to = addDays(isoDate(ctx.now()), -2), from = addDays(to, -89);
  const [pagesRes, contentRes, linksRes, scoresRes, kwRes] = await Promise.all([
    ctx.db.from("seo_pages").select("id, locale").eq("in_sitemap", true).is("removed_at", null).limit(5000),
    ctx.db.from("page_content").select("page_id, text").limit(5000),
    ctx.db.from("page_links").select("source_page_id, target_page_id").not("target_page_id", "is", null).limit(100000),
    ctx.db.rpc("content_scores", { p_from: from, p_to: to }),
    ctx.db.from("seo_keywords").select("normalized, target_page_id, tracked, search_volume").not("target_page_id", "is", null),
  ]);
  for (const r of [pagesRes, contentRes, linksRes, scoresRes, kwRes]) if (r.error) throw new Error(r.error.message);
  const text = new Map((contentRes.data ?? []).map((c: { page_id: string; text: string }) => [c.page_id, c.text]));
  const scores = (scoresRes.data ?? []) as { page_id: string; impressions: number; top_query: string | null }[];
  const impressions = new Map(scores.map((s) => [s.page_id, Number(s.impressions)]));
  const pages = (pagesRes.data ?? []).filter((p: { id: string }) => text.has(p.id))
    .map((p: { id: string; locale: string }) => ({ id: p.id, locale: p.locale, text: text.get(p.id)!, impressions: impressions.get(p.id) ?? 0 }));
  const existing = new Set((linksRes.data ?? []).map((l: { source_page_id: string; target_page_id: string }) => `${l.source_page_id}>${l.target_page_id}`));
  const targets: SuggestTarget[] = [
    ...(kwRes.data ?? []).map((k: { normalized: string; target_page_id: string; tracked: boolean; search_volume: number | null }) => ({
      page_id: k.target_page_id, phrase: k.normalized, reason: "target keyword of this page", weight: 3 + (k.tracked ? 1 : 0) + Math.log10(1 + (k.search_volume ?? 0)) })),
    ...scores.filter((s) => s.top_query).map((s) => ({
      page_id: s.page_id, phrase: s.top_query!, reason: "top Search Console query of this page", weight: 1 + Math.log10(1 + Number(s.impressions)) })),
  ];
  const rows = buildSuggestions(pages, targets, existing);
  const { data, error } = await ctx.db.rpc("replace_link_suggestions", { p_rows: rows });
  if (error) throw new Error(`replace_link_suggestions: ${error.message}`);
  return Number(data ?? 0);
}
