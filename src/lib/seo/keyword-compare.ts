// One keyword's comparison: our ranking page and the pages above it (from the latest daily check), with what the
// weekly competitor_pages job measured on each, and the rule-based gaps. Used by the keyword page and the AI actions.
import type { SupabaseClient } from "@supabase/supabase-js";
import { compareWithAbove, type ComparedPage, type Gap } from "./serp-compare";

export interface MeasuredRow extends ComparedPage {
  url: string; own: boolean; fetched_at: string | null; http_status: number | null; error: string | null; blocked_by_robots: boolean;
  meta_description: string | null; faq_count: number | null; internal_links: number | null; external_links: number | null;
  images_missing_alt: number | null; text_excerpt: string | null; measured: boolean;
}

export interface KeywordComparison {
  keyword: string; locale: "en" | "ar"; checked_on: string;
  ours: MeasuredRow; above: MeasuredRow[]; gaps: Gap[];
  /** pages listed but not measured yet (the weekly job has not reached them) */
  pending: number;
}

/** How many keywords one "Get suggestions" click on the Outranked keywords page may compare (one AI call each). */
export const MAX_SUGGESTION_KEYWORDS = 3;

const COLS = "url, own, fetched_at, http_status, error, blocked_by_robots, title, meta_description, h1, headings, word_count, faq_count, schema_types, images_total, images_missing_alt, internal_links, external_links, modified_on, text_excerpt";
/** The same without the page text, for lists of many keywords. */
const LIST_COLS = COLS.replace(", text_excerpt", "");

type Target = { keyword_id: string; keyword: string; locale: "en" | "ar"; checked_on: string; position: number; url: string; domain: string; own: boolean };

/** Our page and the pages above it for one keyword's targets, with the measurements found for their URLs. */
function buildComparison(targets: Target[], measured: Map<string, Record<string, unknown>>, today: string): KeywordComparison | null {
  const own = targets.find((x) => x.own);
  if (!own) return null;
  const row = (x: Target): MeasuredRow => {
    const r = measured.get(x.url) as Partial<MeasuredRow> | undefined;
    const ok = !!r && r.word_count != null;
    return {
      url: x.url, own: x.own, position: x.position, domain: x.domain, measured: ok,
      fetched_at: r?.fetched_at ?? null, http_status: r?.http_status ?? null, error: r?.error ?? null, blocked_by_robots: !!r?.blocked_by_robots,
      title: r?.title ?? null, meta_description: r?.meta_description ?? null, h1: r?.h1 ?? null, headings: (r?.headings ?? []) as ComparedPage["headings"],
      word_count: r?.word_count ?? null, faq_count: r?.faq_count ?? null, schema_types: r?.schema_types ?? [], images_total: r?.images_total ?? null,
      images_missing_alt: r?.images_missing_alt ?? null, internal_links: r?.internal_links ?? null, external_links: r?.external_links ?? null,
      modified_on: r?.modified_on ?? null, text_excerpt: r?.text_excerpt ?? null,
    };
  };
  const ours = row(own);
  const above = targets.filter((x) => !x.own).map(row);
  return {
    keyword: own.keyword, locale: own.locale, checked_on: own.checked_on, ours, above,
    gaps: ours.measured ? compareWithAbove(own.keyword, ours, above.filter((a) => a.measured), today) : [],
    pending: [ours, ...above].filter((p) => !p.fetched_at).length,
  };
}

/** What the weekly job measured on these URLs (in batches, so the request URL stays short). */
async function measuredPages(db: SupabaseClient, urls: string[], cols: string): Promise<Map<string, Record<string, unknown>>> {
  const unique = [...new Set(urls)];
  const batches: string[][] = [];
  for (let i = 0; i < unique.length; i += 40) batches.push(unique.slice(i, i + 40));
  const results = await Promise.all(batches.map((b) => db.from("competitor_pages").select(cols).in("url", b)));
  const failed = results.find((r) => r.error);
  if (failed?.error) throw new Error(failed.error.message);
  return new Map(results.flatMap((r) => (r.data ?? []) as unknown as Record<string, unknown>[]).map((r) => [r.url as string, r]));
}

export async function loadKeywordComparison(db: SupabaseClient, keywordId: string, today: string): Promise<KeywordComparison | null> {
  const { data: t } = await db.rpc("competitor_compare_targets", { p_days: 28, p_top: 3, p_near: 2, p_keyword_id: keywordId });
  const targets = (t ?? []) as Target[];
  if (!targets.some((x) => x.own)) return null;
  const measured = await measuredPages(db, targets.map((x) => x.url), COLS).catch(() => new Map<string, Record<string, unknown>>());
  return buildComparison(targets, measured, today);
}

export type KeywordComparisonRow = KeywordComparison & { keyword_id: string };

/**
 * Every tracked keyword where a site ranks above our page in its latest daily check (last 28 days), compared the same
 * way as on the keyword page. `error` is set when the comparison tables are not in the database yet.
 */
export async function loadAllComparisons(db: SupabaseClient, today: string): Promise<{ rows: KeywordComparisonRow[]; error: string | null }> {
  const { data: t, error } = await db.rpc("competitor_compare_targets", { p_days: 28, p_top: 3, p_near: 2 });
  if (error) return { rows: [], error: error.message };
  const targets = (t ?? []) as Target[];
  const byKeyword = new Map<string, Target[]>();
  for (const x of targets) byKeyword.set(x.keyword_id, [...(byKeyword.get(x.keyword_id) ?? []), x]);
  let measured: Map<string, Record<string, unknown>>;
  try { measured = await measuredPages(db, targets.map((x) => x.url), LIST_COLS); } catch (e) { return { rows: [], error: (e as Error).message }; }
  const rows: KeywordComparisonRow[] = [];
  for (const [keyword_id, list] of byKeyword) {
    const c = buildComparison(list, measured, today);
    if (c) rows.push({ ...c, keyword_id });
  }
  return { rows, error: null };
}
