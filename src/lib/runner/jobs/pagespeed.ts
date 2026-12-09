import { runPagespeed } from "@/lib/google/pagespeed";
import { addDays, isoDate } from "@/lib/seo/dates";
import type { TaskHandler } from "../tasks";
import { numParam } from "./common";

interface Target { page_id: string; url: string; impressions: number; tested_at: string | null }

/**
 * Weekly PageSpeed (mobile) for the live pages with the most Search Console impressions (default the top 50, over the
 * last 28 days of final data). Each test takes 20-60 seconds, so a few run at the same time, and the pages tested
 * longest ago go first: if the time limit stops a run, the next one carries on with the rest.
 * Real-user (CrUX) data and the lab test are recorded separately (see src/lib/google/pagespeed.ts).
 */
export const pagespeed: TaskHandler = async (ctx) => {
  const apiKey = ctx.env.PAGESPEED_API_KEY?.trim() || undefined;
  const max = numParam(ctx.params, "max_pages", 50, 1, 200);
  const concurrency = numParam(ctx.params, "concurrency", apiKey ? 4 : 1, 1, 8);   // without a key Google allows very little
  const { data: range } = await ctx.db.rpc("google_data_range");
  const last = (range as { gsc_last?: string | null } | null)?.gsc_last ?? addDays(isoDate(ctx.now()), -3);
  const { data, error } = await ctx.db.rpc("pagespeed_targets", { p_from: addDays(last, -27), p_to: last, p_limit: max });
  if (error) throw new Error(`pagespeed_targets: ${error.message}`);
  const targets = (data ?? []) as Target[];
  if (!targets.length) return { status: "skipped", summary: "No pages yet: run index_inspection first" };
  // never tested first, then the oldest results
  const queue = [...targets].sort((a, b) => (a.tested_at ?? "").localeCompare(b.tested_at ?? ""));

  let tested = 0, field = 0, origin = 0;
  const errors: { page: string; message: string }[] = [];
  let stop = false;
  const worker = async () => {
    while (!stop && !ctx.signal.aborted) {
      const p = queue.shift();
      if (!p) return;
      try {
        const r = await runPagespeed(p.url, { apiKey, fetchImpl: ctx.fetch, signal: ctx.signal });
        if (!ctx.dryRun) {
          const { error: e } = await ctx.db.rpc("record_pagespeed", { p_page_id: p.page_id, p_result: { ...r, impressions: Number(p.impressions) } });
          if (e) throw new Error(e.message);
        }
        tested++;
        if (r.field?.scope === "url") field++; else if (r.field?.scope === "origin") origin++;
      } catch (e) {
        if (ctx.signal.aborted) return;
        errors.push({ page: p.url, message: (e as Error).message });
        if (errors.length >= 3 && tested === 0) stop = true;   // likely a key or quota problem
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
  await ctx.db.rpc("record_api_usage", { p_provider: "google_psi", p_operation: "runPagespeed", p_requests: tested + errors.length, p_units: 0, p_cost_usd: 0 });
  const left = targets.length - tested - errors.length;
  return {
    status: ctx.signal.aborted ? "partial" : errors.length && !tested ? "failed" : errors.length ? "partial" : "succeeded",
    counts: { pages: targets.length, tested, page_field_data: field, site_field_data_only: origin, lab_only: tested - field - origin, failed: errors.length, not_reached: Math.max(left, 0) },
    errors,
    summary: `Tested ${tested} of the top ${targets.length} page(s) by impressions (mobile): ${field} with real-user data for the page, ${origin} with site-wide real-user data only, ${tested - field - origin} lab only` +
      (apiKey ? "" : "; no PAGESPEED_API_KEY, so Google's low anonymous limit applies and pages are tested one at a time"),
  };
};
