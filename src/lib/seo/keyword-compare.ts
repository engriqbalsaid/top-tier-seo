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

const COLS = "url, own, fetched_at, http_status, error, blocked_by_robots, title, meta_description, h1, headings, word_count, faq_count, schema_types, images_total, images_missing_alt, internal_links, external_links, modified_on, text_excerpt";

export async function loadKeywordComparison(db: SupabaseClient, keywordId: string, today: string): Promise<KeywordComparison | null> {
  const { data: t } = await db.rpc("competitor_compare_targets", { p_days: 28, p_top: 3, p_near: 2, p_keyword_id: keywordId });
  const targets = (t ?? []) as { keyword: string; locale: "en" | "ar"; checked_on: string; position: number; url: string; domain: string; own: boolean }[];
  const own = targets.find((x) => x.own);
  if (!own) return null;
  const { data: m } = await db.from("competitor_pages").select(COLS).in("url", targets.map((x) => x.url));
  const measured = new Map(((m ?? []) as Record<string, unknown>[]).map((r) => [r.url as string, r]));
  const row = (x: typeof targets[number]): MeasuredRow => {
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
