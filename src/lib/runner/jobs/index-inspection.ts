import { SCOPES, serviceAccountFromEnv, tokenProvider } from "@/lib/google/auth";
import { inspectUrl } from "@/lib/google/gsc";
import { parseSitemap, sitemapEntries, type SitemapUrl } from "@/lib/seo/sitemap";
import { toPageRef } from "@/lib/seo/urls";
import type { TaskContext, TaskHandler } from "../tasks";
import { firstThenRest, idsParam, loadSettings, numParam, recordUsage } from "./common";

const MAX_SITEMAP_BYTES = 20 * 1024 * 1024;
const USER_AGENT = "TopTierSEO-Dashboard/1.0 (+https://seo.toptiertechservices.com)";

/** Downloads text from the site's own host only (no redirects to other hosts), with a size cap. */
async function fetchOwnHost(ctx: TaskContext, url: string, siteHost: string): Promise<string> {
  const u = new URL(url);
  if (u.protocol !== "https:" || u.hostname !== siteHost) throw new Error(`Refusing to fetch ${url}: not on ${siteHost}`);
  const res = await ctx.fetch(u, {
    headers: { "user-agent": USER_AGENT, accept: "application/xml,text/xml;q=0.9,*/*;q=0.1" },
    redirect: "manual",
    signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(30_000)]),
  });
  if (res.status !== 200) throw new Error(`${url} returned HTTP ${res.status}`);
  const text = await res.text();
  if (text.length > MAX_SITEMAP_BYTES) throw new Error(`${url} is larger than 20 MB`);
  return text;
}

/**
 * True when the URL Google chose as canonical is one of our own old URLs that now sends a single permanent
 * redirect (301/308) straight to this page: Google has not yet moved to the new address, which is not duplicate
 * content. Checked live, on the site's own host only; any error counts as false (the finding stays a duplicate).
 */
export async function oldUrlRedirectsHere(ctx: Pick<TaskContext, "fetch" | "signal">, chosen: string | undefined, pageUrl: string, siteOrigin: string): Promise<boolean> {
  if (!chosen) return false;
  const from = toPageRef(chosen, siteOrigin), page = toPageRef(pageUrl, siteOrigin);
  if (!from || !page || from.url === page.url || !/^https?:$/.test(new URL(chosen).protocol)) return false;
  try {
    const res = await ctx.fetch(chosen, {
      headers: { "user-agent": USER_AGENT }, redirect: "manual",
      signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(15_000)]),
    });
    await res.body?.cancel().catch(() => undefined);
    const location = res.headers.get("location");
    if (![301, 308].includes(res.status) || !location) return false;
    return toPageRef(new URL(location, chosen).href, siteOrigin)?.url === page.url;
  } catch {
    return false;
  }
}

/** Follows a sitemap index one level deep (child sitemaps must be on the same host). */
export async function readSitemaps(ctx: TaskContext, rootUrl: string, siteHost: string): Promise<{ urls: SitemapUrl[]; sitemaps: string[] }> {
  const root = parseSitemap(await fetchOwnHost(ctx, rootUrl, siteHost));
  if (root.kind === "urlset") return { urls: root.urls, sitemaps: [rootUrl] };
  const urls: SitemapUrl[] = [];
  const children = root.sitemaps.slice(0, 50);
  for (const child of children) {
    const parsed = parseSitemap(await fetchOwnHost(ctx, child, siteHost));
    if (parsed.kind === "urlset") urls.push(...parsed.urls);
  }
  return { urls, sitemaps: [rootUrl, ...children] };
}

/** Imports the website's sitemap into the page inventory (EN/AR pairs, added and removed pages). */
export async function importSitemap(ctx: TaskContext, site: URL): Promise<Record<string, number>> {
  const { urls, sitemaps } = await readSitemaps(ctx, new URL("/sitemap.xml", site.origin).href, site.hostname);
  const entries = sitemapEntries(urls, site.origin);
  if (ctx.dryRun) return { sitemap_urls: entries.length };
  const { data, error } = await ctx.db.rpc("ingest_sitemap", { p_entries: entries, p_sitemap_urls: sitemaps });
  if (error) throw new Error(error.message);
  const r = data as { added: number; removed: number };
  ctx.log("sitemap_imported", { urls: entries.length, added: r.added, removed: r.removed });
  return { sitemap_urls: entries.length, sitemap_added: r.added, sitemap_removed: r.removed };
}

/**
 * Daily: imports the sitemap into the page inventory (EN/AR pairs, added/removed pages), then inspects the
 * pages checked longest ago with the URL Inspection API (default 200 per day; Google allows 2,000).
 */
export const indexInspection: TaskHandler = async (ctx) => {
  const settings = await loadSettings(ctx.db, ctx.siteId);
  const site = new URL(settings.site_url);
  const errors: { step: string; message: string }[] = [];
  const counts: Record<string, unknown> = {};

  // 1. sitemap
  try {
    Object.assign(counts, await importSitemap(ctx, site));
  } catch (e) {
    errors.push({ step: "sitemap", message: (e as Error).message });
  }

  // 2. URL inspection
  if (!settings.gsc_site_url) {
    errors.push({ step: "inspection", message: "Search Console property is not set in Settings" });
  } else {
    const max = numParam(ctx.params, "max_inspections", 200, 0, 1900);
    // pages a Refresh button asked for come first, then the pages inspected longest ago
    const ids = idsParam(ctx.params).slice(0, max);
    const base = () => ctx.db.from("seo_pages").select("id, url").eq("in_sitemap", true).is("removed_at", null);
    const [firstRes, restRes] = await Promise.all([
      ids.length ? base().in("id", ids) : Promise.resolve({ data: [], error: null }),
      ids.length >= max ? Promise.resolve({ data: [], error: null }) : base().order("last_inspected_at", { ascending: true, nullsFirst: true }).limit(max),
    ]);
    const error = firstRes.error ?? restRes.error;
    if (error) throw new Error(`Could not list pages: ${error.message}`);
    const pages = firstThenRest((firstRes.data ?? []) as { id: string; url: string }[], (restRes.data ?? []) as { id: string; url: string }[], max);

    let requests = 0, inspected = 0, failures = 0, consecutive = 0, oldUrlCanonicals = 0;
    const client = {
      siteUrl: settings.gsc_site_url, token: tokenProvider(serviceAccountFromEnv(ctx.env), SCOPES.searchConsole, ctx.fetch),
      fetchImpl: ctx.fetch, signal: ctx.signal, onRequest: () => { requests++; },
    };
    const pause = numParam(ctx.params, "pause_ms", 150, 0, 5000); // stays well under 600 requests per minute
    try {
      for (const p of pages ?? []) {
        if (ctx.signal.aborted) break;
        try {
          const result: Record<string, unknown> = { ...(await inspectUrl(client, p.url)) };
          // Google still on our old address for this page (it redirects here): not a duplicate, see google_canonical_issue
          if (await oldUrlRedirectsHere(ctx, result.googleCanonical as string | undefined, p.url, site.origin)) {
            result.googleCanonicalRedirectsHere = true;
            oldUrlCanonicals++;
          }
          if (!ctx.dryRun) {
            const { error: recErr } = await ctx.db.rpc("record_url_inspection", { p_page_id: p.id, p_result: result });
            if (recErr) throw new Error(recErr.message);
          }
          inspected++;
          consecutive = 0;
        } catch (e) {
          if (ctx.signal.aborted) break;
          failures++;
          consecutive++;
          if (failures <= 5) errors.push({ step: "inspection", message: `${p.url}: ${(e as Error).message}` });
          if (consecutive >= 3) { errors.push({ step: "inspection", message: "Stopped after 3 consecutive failures" }); break; }
        }
        if (pause) await new Promise((r) => setTimeout(r, pause));
      }
    } finally {
      await recordUsage(ctx.db, "google_gsc", "url_inspection", requests);
    }
    Object.assign(counts, { inspected, inspection_failures: failures, inspection_queue: pages?.length ?? 0, google_on_old_url: oldUrlCanonicals });
  }

  const summary = [
    counts.sitemap_urls !== undefined ? `Sitemap: ${counts.sitemap_urls} URLs (+${counts.sitemap_added ?? 0} / -${counts.sitemap_removed ?? 0})` : "Sitemap: failed",
    counts.inspected !== undefined ? `inspected ${counts.inspected} page(s)` : null,
    Number(counts.google_on_old_url ?? 0) > 0 ? `${counts.google_on_old_url} still shown by Google under their old URL (redirect OK)` : null,
  ].filter(Boolean).join("; ");
  const anyWork = counts.sitemap_urls !== undefined || Number(counts.inspected ?? 0) > 0;
  return {
    status: ctx.signal.aborted ? "partial" : errors.length === 0 ? "succeeded" : anyWork ? "partial" : "failed",
    counts, errors, summary,
  };
};
