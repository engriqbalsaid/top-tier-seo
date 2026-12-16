import { SCOPES, serviceAccountFromEnv, tokenProvider } from "@/lib/google/auth";
import { submitSitemap } from "@/lib/google/gsc";
import { GoogleApiError } from "@/lib/google/http";
import { classifyIndexState, INDEXNOW_BATCH, INDEXNOW_ENDPOINT, indexNowStatusMessage, validIndexNowKey } from "@/lib/seo/index-submit";
import type { TaskHandler } from "../tasks";
import { runnerSite } from "../sites";
import { loadSettings, numParam, recordUsage } from "./common";

interface PageRow { id: string; url: string; index_verdict: string | null; index_coverage_state: string | null }
interface Submission { page_id: string | null; url: string; channel: "google_sitemap" | "indexnow"; status: "sent" | "failed"; http_status: number | null; message: string | null }

/**
 * Submits pages that Google has not indexed, using only channels allowed for ordinary pages:
 *  1. Search Console sitemaps.submit for the site's sitemap, so Google re-reads it;
 *  2. IndexNow for every unindexed page that a crawl can help (not sent in the last `resubmit_days` days).
 * Pages whose problem needs a fix on the website (noindex, redirect, 404, canonical...) are not submitted;
 * the Sitemap & indexing page lists them with the fix. Google's Indexing API is not used (job/livestream pages only).
 */
/** Each website has its own IndexNow key (the file it serves): INDEXNOW_KEY for Top Tier, INDEXNOW_KEY_<SLUG> for the others. */
export function indexNowKeyVar(slug: string | null | undefined): string {
  return slug && slug !== "top-tier" ? `INDEXNOW_KEY_${slug.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}` : "INDEXNOW_KEY";
}

export const indexSubmit: TaskHandler = async (ctx) => {
  const settings = await loadSettings(ctx.db, ctx.siteId);
  const site = new URL(settings.site_url);
  const errors: { step: string; message: string }[] = [];
  const records: Submission[] = [];

  const { data: pageData, error } = await ctx.db.from("seo_pages").select("id, url, index_verdict, index_coverage_state")
    .eq("in_sitemap", true).is("removed_at", null).not("index_verdict", "is", null).neq("index_verdict", "PASS").limit(10_000);
  if (error) throw new Error(`Could not list pages: ${error.message}`);
  const pages = (pageData ?? []) as PageRow[];
  const submittable = pages.filter((p) => classifyIndexState(p.index_coverage_state, p.index_verdict).action === "submit");

  const days = numParam(ctx.params, "resubmit_days", 7, 0, 90);
  const since = new Date(ctx.now().getTime() - days * 86_400_000).toISOString();
  const { data: recent } = await ctx.db.from("index_submissions").select("page_id")
    .eq("channel", "indexnow").eq("status", "sent").gte("submitted_at", since);
  const recentIds = new Set(((recent ?? []) as { page_id: string | null }[]).map((r) => r.page_id));
  const toSend = submittable.filter((p) => !recentIds.has(p.id) && new URL(p.url).hostname === site.hostname);
  const counts: Record<string, unknown> = {
    not_indexed: pages.length, needs_fix: pages.length - submittable.length, to_submit: toSend.length,
    skipped_recently_sent: submittable.length - toSend.length,
  };

  // 1. Google: resubmit the sitemap
  const { data: snap } = await ctx.db.from("sitemap_snapshots").select("sitemap_urls").order("fetched_at", { ascending: false }).limit(1).maybeSingle();
  const sitemap = (snap?.sitemap_urls as string[] | undefined)?.[0] ?? new URL("/sitemap.xml", site.origin).href;
  if (!settings.gsc_site_url) {
    errors.push({ step: "google_sitemap", message: "Search Console property is not set in Settings" });
  } else if (!ctx.dryRun) {
    let requests = 0;
    try {
      await submitSitemap({
        siteUrl: settings.gsc_site_url, token: tokenProvider(serviceAccountFromEnv(ctx.env), SCOPES.searchConsoleWrite, ctx.fetch),
        fetchImpl: ctx.fetch, signal: ctx.signal, onRequest: () => { requests++; },
      }, sitemap);
      records.push({ page_id: null, url: sitemap, channel: "google_sitemap", status: "sent", http_status: 200, message: "Sitemap resubmitted" });
      counts.sitemap_resubmitted = sitemap;
    } catch (e) {
      const status = e instanceof GoogleApiError ? e.status : null;
      const hint = status === 403 ? " Give the service account Full (or Owner) permission in Search Console → Settings → Users and permissions." : "";
      errors.push({ step: "google_sitemap", message: `${(e as Error).message}${hint}` });
      records.push({ page_id: null, url: sitemap, channel: "google_sitemap", status: "failed", http_status: status, message: (e as Error).message.slice(0, 300) });
    } finally {
      await recordUsage(ctx.db, "google_gsc", "sitemap_submit", requests);
    }
  }

  // 2. IndexNow: the key file must be live on the website
  const keyVar = indexNowKeyVar((await runnerSite(ctx.db, ctx.siteId).catch(() => null))?.slug);
  const key = ctx.env[keyVar]?.trim();
  if (!toSend.length) {
    counts.indexnow_sent = 0;
  } else if (!validIndexNowKey(key)) {
    errors.push({ step: "indexnow", message: `${keyVar} is not set (8-128 letters, digits or dashes)` });
  } else {
    const keyLocation = new URL(`/${key}.txt`, site.origin).href;
    let keyOk = false;
    try {
      const res = await ctx.fetch(keyLocation, { redirect: "manual", signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(20_000)]) });
      keyOk = res.status === 200 && (await res.text()).trim() === key;
      if (!keyOk) errors.push({ step: "indexnow", message: `The key file ${keyLocation} is missing or does not contain ${keyVar} (HTTP ${res.status})` });
    } catch (e) {
      errors.push({ step: "indexnow", message: `Could not read ${keyLocation}: ${(e as Error).message}` });
    }
    if (keyOk && !ctx.dryRun) {
      let sent = 0, requests = 0;
      for (let i = 0; i < toSend.length && !ctx.signal.aborted; i += INDEXNOW_BATCH) {
        const batch = toSend.slice(i, i + INDEXNOW_BATCH);
        let status: number | null = null, message: string;
        try {
          requests++;
          const res = await ctx.fetch(INDEXNOW_ENDPOINT, {
            method: "POST", headers: { "content-type": "application/json; charset=utf-8" },
            body: JSON.stringify({ host: site.hostname, key, keyLocation, urlList: batch.map((p) => p.url) }),
            signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(60_000)]),
          });
          status = res.status;
          message = indexNowStatusMessage(res.status);
        } catch (e) {
          message = (e as Error).message;
        }
        const ok = status === 200 || status === 202;
        if (ok) sent += batch.length;
        else errors.push({ step: "indexnow", message: `IndexNow: ${message}` });
        for (const p of batch) records.push({ page_id: p.id, url: p.url, channel: "indexnow", status: ok ? "sent" : "failed", http_status: status, message });
      }
      counts.indexnow_sent = sent;
      await recordUsage(ctx.db, "indexnow", "submit", requests);
    }
  }

  if (ctx.dryRun) {
    return { status: "succeeded", counts, errors, summary: `Dry run: would resubmit ${sitemap} and send ${toSend.length} page(s) to IndexNow; ${counts.needs_fix} need a fix first` };
  }

  for (let i = 0; i < records.length; i += 1000) {
    const { error: insErr } = await ctx.db.from("index_submissions").insert(records.slice(i, i + 1000).map((r) => ({ ...r, run_id: ctx.runId })));
    if (insErr) errors.push({ step: "record", message: `Could not record submissions: ${insErr.message}` });
  }
  await ctx.db.from("activity_logs").insert({ actor_type: "system", module: "indexing", action: "indexing.submitted", entity_type: "index_submission",
    details: { sitemap: counts.sitemap_resubmitted ?? null, indexnow_sent: counts.indexnow_sent ?? 0, needs_fix: counts.needs_fix } });

  const worked = counts.sitemap_resubmitted !== undefined || Number(counts.indexnow_sent ?? 0) > 0;
  const summary = [
    counts.sitemap_resubmitted ? "Sitemap resubmitted to Google" : "Sitemap not resubmitted",
    `${counts.indexnow_sent ?? 0} of ${pages.length} unindexed page(s) sent to IndexNow`,
    `${counts.needs_fix} need a fix first`,
    Number(counts.skipped_recently_sent) ? `${counts.skipped_recently_sent} sent in the last ${days} days` : null,
  ].filter(Boolean).join("; ");
  return { status: errors.length === 0 ? "succeeded" : worked ? "partial" : "failed", counts, errors, summary };
};
