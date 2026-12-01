// Sets the target page (the page that should rank) for keywords that have none, from the evidence already in the
// database, strongest first:
//   1. Search Console: the page Google showed most for this exact query (last 90 days)
//   2. Rank tracking: the page of ours Google ranked for it in the latest check
//   3. Text match: the page whose address, title and H1 contain the keyword's words, only when one page clearly wins
// Only keywords without a target page are changed, so a target chosen by a person is never overwritten.
// Runner-safe (used by the rank_tracking job and a server action).
import type { SupabaseClient } from "@supabase/supabase-js";

export interface PageLite { id: string; path: string; locale: string; page_type: string; title: string | null; h1: string | null }
export type TargetMethod = "search_console" | "rank_tracking" | "text_match";

const STOP = new Set([
  "a", "an", "the", "in", "on", "at", "of", "for", "to", "and", "or", "with", "from", "by", "is", "are", "my", "me", "near",
  "best", "top", "how", "what", "why", "when", "can", "do", "does", "i", "you", "your", "it", "uae",
  "في", "من", "على", "الى", "إلى", "و", "عن", "مع", "أفضل", "افضل", "كيف", "ما", "هل", "الإمارات", "الامارات",
]);
const WEAK = new Set(["dubai", "دبي", "service", "services", "company", "خدمات", "خدمة", "شركة"]);
// Route words in addresses (/services/, /areas/, /blog/, Arabic equivalents): not part of what a page is about.
const ROUTE = new Set(["area", "blog", "ar", "مناطق", "مدونة"]);
const EXTRA_WORD_PENALTY = 0.15;
// When two pages match about equally, the more general kind of page wins.
const KIND_RANK: Record<string, number> = { service: 3, sub_service: 3, home: 3, service_area: 2, area: 2, project: 1, static: 1, other: 1, blog: 0, blog_index: 0 };   // per address word the keyword does not have: a more specific page than the search

// Arabic words with the same meaning in search queries and page addresses ("repair", "maintenance" spellings).
const AR_SAME: Record<string, string> = { "تصليح": "اصلاح", "صلاح": "اصلاح" };

/** Arabic: unify alef forms, drop the definite article "ال" on longer words. */
function arabicFold(t: string): string {
  if (!/[\u0600-\u06FF]/.test(t)) return t;
  let w = t.replace(/[أإآ]/g, "ا").replace(/ى/g, "ي");
  if (w.length > 4 && w.startsWith("ال")) w = w.slice(2);
  return AR_SAME[w] ?? w;
}

/** Lower-case word tokens (any script), without filler words; English plural "s" and "-ing" folded; Arabic normalised. */
export function tokens(text: string): string[] {
  return (text.toLowerCase().normalize("NFKC").match(/[\p{L}\p{N}]+/gu) ?? [])
    .map(arabicFold)
    .map((t) => (t.length > 4 && /[a-z]s$/.test(t) && !t.endsWith("ss") ? t.slice(0, -1) : t))
    .map((t) => (t.length > 5 && /[a-z]ing$/.test(t) ? t.slice(0, -3) : t))     // leaking → leak, cooling → cool
    .filter((t) => t.length > 1 && !STOP.has(t));
}

const decode = (p: string) => { try { return decodeURI(p); } catch { return p; } };

/** The page that clearly best matches the keyword's words, or null when no page is a clear winner. */
export function textMatch(keyword: string, locale: string, pages: PageLite[]): { page_id: string; coverage: number } | null {
  const kw = [...new Set(tokens(keyword))];
  if (!kw.length) return null;
  const weight = (t: string) => (WEAK.has(t) ? 0.2 : 1);
  const total = kw.reduce((s, t) => s + weight(t), 0);
  const scored = pages.filter((p) => p.locale === locale && p.page_type !== "blog_index").map((p) => {
    const pathT = new Set(tokens(decode(p.path).replace(/[/-]/g, " ")));
    const textT = new Set(tokens(`${p.title ?? ""} ${p.h1 ?? ""}`));
    let got = 0, score = 0;
    for (const t of kw) {
      const inPath = pathT.has(t), inText = textT.has(t);
      if (inPath || inText) got += weight(t);
      score += weight(t) * ((inPath ? 1 : 0) + (inText ? 0.8 : 0));
    }
    // a service page beats a blog post that mentions the same words; a page with extra address words (an area, a
    // narrower service) is more specific than the search; shorter paths break remaining ties
    const extra = [...pathT].filter((t) => !kw.includes(t) && !WEAK.has(t) && !ROUTE.has(t)).length;
    const bonus = (p.page_type === "service" || p.page_type === "sub_service" ? 0.3 : 0) - extra * EXTRA_WORD_PENALTY - decode(p.path).length / 1000;
    return { page_id: p.id, coverage: got / total, score: score + bonus, kind: KIND_RANK[p.page_type] ?? 1 };
  }).filter((s) => s.coverage > 0).sort((a, b) => b.score - a.score);
  const [best, second] = scored;
  if (!best || best.coverage < 0.6) return null;
  // ambiguous: two pages of the same kind match about equally (a service page still beats an area page or a blog post)
  if (second && second.score > best.score / 1.25 && second.coverage >= best.coverage && best.kind <= second.kind) return null;
  return { page_id: best.page_id, coverage: best.coverage };
}

export interface AssignResult { checked: number; assigned: number; by: Record<TargetMethod, number>; unmatched: string[] }

export async function assignTargetPages(db: SupabaseClient, now = new Date()): Promise<AssignResult> {
  const { data: kwData, error } = await db.from("seo_keywords").select("id, keyword, normalized, locale").is("target_page_id", null).limit(2000);
  if (error) throw new Error(`Could not read keywords: ${error.message}`);
  const kws = (kwData ?? []) as { id: string; keyword: string; normalized: string; locale: string }[];
  const result: AssignResult = { checked: kws.length, assigned: 0, by: { search_console: 0, rank_tracking: 0, text_match: 0 }, unmatched: [] };
  if (!kws.length) return result;

  const { data: pageData } = await db.from("seo_pages").select("id, path, locale, page_type, title, h1").is("removed_at", null).eq("in_sitemap", true).limit(5000);
  const pages = (pageData ?? []) as PageLite[];
  const pageById = new Map(pages.map((p) => [p.id, p]));
  const choice = new Map<string, { page_id: string; method: TargetMethod }>();

  // 1. Search Console: most impressions for the exact query, same language, last 90 days
  const since = new Date(now.getTime() - 90 * 86_400_000).toISOString().slice(0, 10);
  const byQuery = new Map(kws.map((k) => [`${k.normalized}|${k.locale}`, k.id]));
  const queries = [...new Set(kws.map((k) => k.normalized))];
  for (let i = 0; i < queries.length; i += 100) {
    const { data: qs } = await db.from("gsc_queries").select("id, query, locale").in("query", queries.slice(i, i + 100));
    const qRows = (qs ?? []) as { id: string; query: string; locale: string }[];
    if (!qRows.length) continue;
    const { data: qp } = await db.from("gsc_daily_query_page").select("query_id, page_id, impressions")
      .in("query_id", qRows.map((q) => q.id)).gte("date", since).limit(50_000);
    const sums = new Map<string, Map<string, number>>();
    for (const r of (qp ?? []) as { query_id: string; page_id: string; impressions: number }[]) {
      const m = sums.get(r.query_id) ?? new Map<string, number>();
      m.set(r.page_id, (m.get(r.page_id) ?? 0) + Number(r.impressions));
      sums.set(r.query_id, m);
    }
    for (const q of qRows) {
      const kwId = byQuery.get(`${q.query.toLowerCase()}|${q.locale}`);
      const m = sums.get(q.id);
      if (!kwId || !m) continue;
      const [best] = [...m.entries()].filter(([pid]) => pageById.get(pid)?.locale === q.locale).sort((a, b) => b[1] - a[1]);
      if (best && best[1] > 0) choice.set(kwId, { page_id: best[0], method: "search_console" });
    }
  }

  // 2. Rank tracking: our page in the latest Google check
  const rest = kws.filter((k) => !choice.has(k.id));
  for (let i = 0; i < rest.length; i += 200) {
    const ids = rest.slice(i, i + 200).map((k) => k.id);
    const { data: ranks } = await db.from("keyword_rank_history").select("keyword_id, page_id, checked_on")
      .in("keyword_id", ids).not("page_id", "is", null).order("checked_on", { ascending: false }).limit(5000);
    for (const r of (ranks ?? []) as { keyword_id: string; page_id: string }[]) {
      if (!choice.has(r.keyword_id) && pageById.has(r.page_id)) choice.set(r.keyword_id, { page_id: r.page_id, method: "rank_tracking" });
    }
  }

  // 3. Text match
  for (const k of kws) {
    if (choice.has(k.id)) continue;
    const m = textMatch(k.keyword, k.locale, pages);
    if (m) choice.set(k.id, { page_id: m.page_id, method: "text_match" });
    else result.unmatched.push(k.keyword);
  }

  // Write, grouped by page; never overwrite a target set in the meantime.
  const byPage = new Map<string, { ids: string[]; methods: TargetMethod[] }>();
  for (const [kwId, c] of choice) {
    const g = byPage.get(c.page_id) ?? { ids: [], methods: [] };
    g.ids.push(kwId); g.methods.push(c.method);
    byPage.set(c.page_id, g);
  }
  for (const [pageId, g] of byPage) {
    const { data, error: e } = await db.from("seo_keywords").update({ target_page_id: pageId }).in("id", g.ids).is("target_page_id", null).select("id");
    if (e) throw new Error(`Could not save target pages: ${e.message}`);
    const saved = new Set(((data ?? []) as { id: string }[]).map((r) => r.id));
    g.ids.forEach((id, i) => { if (saved.has(id)) { result.assigned++; result.by[g.methods[i]]++; } });
  }
  return result;
}
