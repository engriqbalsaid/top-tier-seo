import type { SupabaseClient } from "@supabase/supabase-js";

/** One row of public.content_scores. */
export interface ContentScore {
  page_id: string; path: string; url: string; locale: string; page_type: string; score: number; clicks: number; impressions: number;
  avg_position: number | null; top_query: string | null; failed: string[]; striking_missing: number;
}

/**
 * The content score of one page (null when it is not scored: not in the sitemap or not audited yet). Asks the
 * database for that page only, which is much faster than scoring every page and picking one.
 */
export async function pageContentScore(db: SupabaseClient, pageId: string, from: string, to: string): Promise<ContentScore | null> {
  const one = await db.rpc("content_scores", { p_from: from, p_to: to, p_page_id: pageId });
  if (!one.error) return ((one.data ?? []) as ContentScore[])[0] ?? null;
  // until migration 20270803000001 is applied, content_scores has no page argument: score every page and pick this one
  const all = await db.rpc("content_scores", { p_from: from, p_to: to });
  return ((all.data ?? []) as ContentScore[]).find((s) => s.page_id === pageId) ?? null;
}
