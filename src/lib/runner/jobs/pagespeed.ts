import { runPagespeed } from "@/lib/google/pagespeed";
import { addDays, isoDate } from "@/lib/seo/dates";
import type { TaskHandler } from "../tasks";
import { numParam } from "./common";

/**
 * Weekly PageSpeed (mobile) for the pages that matter most: both home pages, the pages with the most search
 * impressions, then pages never tested. Each test takes 20-60 seconds, so the list is capped (default 15).
 */
export const pagespeed: TaskHandler = async (ctx) => {
  const apiKey = ctx.env.PAGESPEED_API_KEY?.trim() || undefined;
  const max = numParam(ctx.params, "max_pages", 15, 1, 100);
  const to = addDays(isoDate(ctx.now()), -2), from = addDays(to, -27);
  const [{ data: homes }, { data: top }, { data: untested }] = await Promise.all([
    ctx.db.from("seo_pages").select("id, url").eq("page_type", "home").eq("in_sitemap", true),
    ctx.db.rpc("gsc_top_pages", { p_from: from, p_to: to, p_locale: null, p_limit: max }),
    ctx.db.from("seo_pages").select("id, url").eq("in_sitemap", true).is("removed_at", null).is("psi_tested_at", null).limit(max),
  ]);
  const list: { id: string; url: string }[] = [];
  for (const p of [...(homes ?? []), ...((top ?? []) as { page_id: string; url: string }[]).map((t) => ({ id: t.page_id, url: t.url })), ...(untested ?? [])]) {
    if (list.length >= max) break;
    if (!list.some((x) => x.id === p.id)) list.push(p);
  }
  if (!list.length) return { status: "skipped", summary: "No pages yet: run index_inspection first" };

  let tested = 0;
  const errors: { page: string; message: string }[] = [];
  for (const p of list) {
    if (ctx.signal.aborted) break;
    try {
      const r = await runPagespeed(p.url, { apiKey, fetchImpl: ctx.fetch, signal: ctx.signal });
      if (!ctx.dryRun) {
        const { error } = await ctx.db.rpc("record_pagespeed", { p_page_id: p.id, p_result: r });
        if (error) throw new Error(error.message);
      }
      tested++;
    } catch (e) {
      if (ctx.signal.aborted) break;
      errors.push({ page: p.url, message: (e as Error).message });
      if (errors.length >= 3 && tested === 0) break; // likely a key or quota problem
    }
  }
  await ctx.db.rpc("record_api_usage", { p_provider: "google_psi", p_operation: "runPagespeed", p_requests: tested + errors.length, p_units: 0, p_cost_usd: 0 });
  return {
    status: ctx.signal.aborted ? "partial" : errors.length && !tested ? "failed" : errors.length ? "partial" : "succeeded",
    counts: { tested, failed: errors.length }, errors,
    summary: `Tested ${tested} page(s) with PageSpeed (mobile)${apiKey ? "" : "; no PAGESPEED_API_KEY, so Google's low anonymous limit applies"}`,
  };
};
