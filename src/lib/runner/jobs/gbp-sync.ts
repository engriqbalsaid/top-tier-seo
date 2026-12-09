import { COMPANY_ID } from "@/lib/constants";
import { fetchMetrics, fetchPosts, fetchReviews, gbpTokenProvider, listLocations, missingGbpEnv, pickLocation, type GbpClient } from "@/lib/google/gbp";
import { addDays, chunkRange, isoDate } from "@/lib/seo/dates";
import type { TaskHandler } from "../tasks";
import { ingestInBatches, numParam, recordUsage } from "./common";

/**
 * Imports the Google Business Profile: the profile's name, address and phone, daily actions and views (Google
 * keeps 18 months; the first run backfills them, later runs refresh the last `refresh_days`), every review with its
 * reply, and the posts. Reviews and posts are separate steps: if one fails the others still count.
 */
export const gbpSync: TaskHandler = async (ctx) => {
  const missing = missingGbpEnv(ctx.env);
  if (missing.length) return { status: "skipped", summary: `Business Profile access is not configured: set ${missing.join(", ")} (docs/GOOGLE.md)` };
  const { data: settings, error: sErr } = await ctx.db.from("seo_settings").select("site_url, gbp_location_id").eq("company_id", COMPANY_ID).maybeSingle();
  if (sErr) throw new Error(`Could not read settings: ${sErr.message}`);
  const s = (settings ?? {}) as { site_url?: string | null; gbp_location_id?: string | null };

  let requests = 0;
  const client: GbpClient = { token: gbpTokenProvider(ctx.env, ctx.fetch), fetchImpl: ctx.fetch, signal: ctx.signal, onRequest: () => { requests++; } };
  const counts: Record<string, unknown> = {};
  const errors: { step: string; message: string }[] = [];
  const step = async (name: string, fn: () => Promise<void>) => {
    if (ctx.signal.aborted) return;
    try { await fn(); } catch (e) {
      if (ctx.signal.aborted) return;
      errors.push({ step: name, message: (e as Error).message });
      ctx.log("gbp_step_failed", { step: name, message: (e as Error).message });
    }
  };

  try {
    const loc = pickLocation(await listLocations(client), s.gbp_location_id ?? null, s.site_url ?? null);
    counts.location = loc.title;
    let average: number | null = null, total: number | null = null;

    await step("metrics", async () => {
      const end = addDays(isoDate(ctx.now()), -1);
      const { data: range } = await ctx.db.rpc("gbp_metrics_range");
      const last = (range as { last?: string | null } | null)?.last ?? null;
      const backfill = numParam(ctx.params, "history_days", 540, 30, 540);
      const start = last ? addDays(end, -(numParam(ctx.params, "refresh_days", 14, 3, 60) - 1)) : addDays(end, -(backfill - 1));
      let rows = 0;
      for (const r of chunkRange(start, end, 180)) {
        if (ctx.signal.aborted) break;
        const m = await fetchMetrics(client, loc.location_name, r.start, r.end);
        rows += ctx.dryRun ? m.length : await ingestInBatches(ctx.db, "ingest_gbp_metrics", m, (b) => ({ p_rows: b }));
      }
      counts.metric_rows = rows;
      counts.metrics_from = start;
    });

    await step("reviews", async () => {
      const r = await fetchReviews(client, loc);
      average = r.average; total = r.total;
      counts.reviews = r.rows.length;
      if (ctx.dryRun) return;
      const { error } = await ctx.db.rpc("ingest_gbp_reviews", { p_rows: r.rows, p_complete: r.complete });
      if (error) throw new Error(`ingest_gbp_reviews failed: ${error.message}`);
    });

    await step("posts", async () => {
      const p = await fetchPosts(client, loc);
      counts.posts = p.rows.length;
      if (ctx.dryRun) return;
      const { error } = await ctx.db.rpc("ingest_gbp_posts", { p_rows: p.rows, p_complete: p.complete });
      if (error) throw new Error(`ingest_gbp_posts failed: ${error.message}`);
    });

    if (!ctx.dryRun) {
      const { error } = await ctx.db.rpc("record_gbp_profile", { p: { ...loc, average_rating: average, total_reviews: total } });
      if (error) throw new Error(`record_gbp_profile failed: ${error.message}`);
    }
  } finally {
    await recordUsage(ctx.db, "google_gbp", "business_profile", requests);
  }

  const stopped = ctx.signal.aborted;
  return {
    status: stopped ? "partial" : errors.length === 3 ? "failed" : "succeeded",
    counts: { ...counts, requests, failed_steps: errors.length },
    errors,
    summary: `Business Profile "${counts.location ?? ""}": ${counts.metric_rows ?? 0} daily values, ${counts.reviews ?? "no"} reviews, ${counts.posts ?? "no"} posts`
      + (errors.length ? `; failed: ${errors.map((e) => e.step).join(", ")}` : ""),
  };
};
