"use server";

import { revalidatePath } from "next/cache";
import { requireRole } from "@/lib/auth";
import { periodRange } from "@/lib/periods";
import { pageFixes } from "@/lib/seo/fixes";
import { OPEN_STATUSES } from "@/lib/seo/opportunities";
import { loadOpportunities } from "@/lib/seo/opportunities-data";
import { REFRESH_EXTRA_PAGES, REFRESH_MAX_PAGES, REFRESH_MODULES, isRefreshModule, type RefreshModule } from "@/lib/seo/refresh";
import type { ActionState } from "./types";
import { currentSiteId } from "@/lib/site";

const PATHS: Record<RefreshModule, string> = {
  content: "/content", opportunities: "/opportunities", links: "/internal-links", cannibalization: "/cannibalization", technical: "/technical", indexing: "/indexing", ai: "/ai-search",
};

/**
 * Refresh button on the Optimisation pages: re-checks the pages that matter for that page first (pages whose fix went
 * live, pages with open problems), in the background, with the same jobs as the schedule. Fixed pages then drop out of
 * the lists and pages that newly need work appear. Nothing on the website is changed.
 */
export async function refreshOptimisation(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const mod = formData.get("module");
  if (!isRefreshModule(mod)) return { ok: false, message: "Unknown page." };
  const db = ctx.supabase;

  const { data: running } = await db.from("research_runs").select("mode").eq("status", "running").in("mode", [...REFRESH_MODULES[mod].tasks])
    .gte("started_at", new Date(Date.now() - 35 * 60_000).toISOString());
  if (running?.length) return { ok: false, message: "A refresh is already running. This page updates when it finishes." };

  const ids: string[] = [];
  const add = (list: (string | null | undefined)[]) => { for (const id of list) if (id && !ids.includes(id)) ids.push(id); };
  if (mod === "content" || mod === "opportunities" || mod === "technical" || mod === "cannibalization") add((await pageFixes(db, ["meta", "internal_link"])).recheck);
  if (mod === "links") add((await pageFixes(db, ["internal_link"])).recheck);

  if (mod === "content") {
    const { data: range } = await db.rpc("google_data_range");
    const last = (range as { gsc_last: string | null } | null)?.gsc_last;
    if (last) {
      const r = periodRange("3m", last);
      const { data } = await db.rpc("content_scores", { p_from: r.from, p_to: r.to });
      const rows = ((data ?? []) as { page_id: string; score: number; impressions: number }[])
        .sort((a, b) => Number(b.impressions) * (100 - b.score) - Number(a.impressions) * (100 - a.score));
      add(rows.slice(0, 60).map((r) => r.page_id));
    }
  } else if (mod === "opportunities") {
    // the pages of open searches, those automation is working on first, then by priority
    const { list } = await loadOpportunities(db, "3m");
    const rank = (s: string) => (s === "in_progress" ? 0 : 1);
    add(list.filter((o) => OPEN_STATUSES.includes(o.status)).sort((a, b) => rank(a.status) - rank(b.status) || b.priority - a.priority).map((o) => o.page_id));
  } else if (mod === "links") {
    const { data } = await db.from("internal_link_suggestions").select("source_page_id").in("status", ["planned", "done"]).limit(500);
    add(((data ?? []) as { source_page_id: string }[]).map((s) => s.source_page_id));
  } else if (mod === "cannibalization") {
    const { data } = await db.from("cannibalization_fixes").select("primary_page_id").order("created_at", { ascending: false }).limit(100);
    add(((data ?? []) as { primary_page_id: string }[]).map((f) => f.primary_page_id));
  } else if (mod === "technical") {
    const { data } = await db.from("audit_issues").select("page_id").is("resolved_at", null).limit(2000);
    add(((data ?? []) as { page_id: string | null }[]).map((i) => i.page_id));
  } else if (mod === "indexing") {
    const { data } = await db.from("seo_pages").select("id").eq("in_sitemap", true).is("removed_at", null).neq("index_verdict", "PASS").limit(500);
    add(((data ?? []) as { id: string }[]).map((p) => p.id));
  }

  const pageIds = ids.slice(0, REFRESH_MAX_PAGES);
  const max = Math.min(pageIds.length + REFRESH_EXTRA_PAGES, REFRESH_MAX_PAGES + REFRESH_EXTRA_PAGES);
  const { runTaskInBackground } = await import("@/lib/run-in-app");
  for (const task of REFRESH_MODULES[mod].tasks) {
    const params = task === "technical_audit" ? { page_ids: pageIds, max_pages: max }
      : task === "index_inspection" ? { page_ids: pageIds, max_inspections: max }
      : task === "ai_visibility" ? { questions: false } : {};
    runTaskInBackground(await currentSiteId(), task, "manual", params);
  }
  await db.rpc("log_activity", { p_module: "optimisation", p_action: "optimisation.refresh", p_entity_type: "page", p_entity_id: null,
    p_details: { page: PATHS[mod], tasks: REFRESH_MODULES[mod].tasks, prioritised_pages: pageIds.length } });
  revalidatePath(PATHS[mod]);
  return { ok: true, message: mod === "ai" ? "Re-checking AI readiness…" : `Re-checking ${pageIds.length ? `${pageIds.length} priority page(s)` : "pages"}…` };
}
