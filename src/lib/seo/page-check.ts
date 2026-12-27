// Page check: scores one page as it is live right now, with the same checks, thresholds and weights as the
// database's content_scores (supabase/migrations/20270928000001_content_scores_faster.sql), so the two scores
// can be compared. Checks that need the whole site (duplicates, cannibalization, links from other pages, clicks)
// come from the dashboard's last audit and Search Console data. Pure: no network, no database.

/** Points each failed check takes off 100 (content_scores). */
export const CHECK_WEIGHTS: Record<string, number> = {
  duplicate_content: 20, focus_not_in_title: 15, thin_content: 15, low_ctr: 12, cannibalized: 10, striking_queries_missing: 10,
  focus_not_in_h1: 10, few_internal_links: 10, title_length: 8, meta_length: 6, focus_not_in_meta: 5, no_faq_schema: 5, no_language_pair: 4,
};

const SKIP = new Set(["the", "and", "for", "from", "with", "near", "me", "my", "in", "on", "at", "of", "to", "a", "an", "is", "are", "or", "by",
  "best", "top", "how", "what", "why", "does", "do", "can", "dubai", "uae",
  "في", "من", "على", "عن", "مع", "او", "و", "دبي", "الامارات", "افضل"]);

/** seo_text_norm: lower case, Arabic alef and yeh forms unified. */
export const normText = (s: string | null | undefined) => (s ?? "").toLowerCase().replace(/ى/g, "ي").replace(/[أإآ]/g, "ا");

/** The words of a search that seo_terms_present checks: no small words or "Dubai", plurals and ال trimmed. */
export function searchTerms(phrase: string): string[] {
  return normText(phrase).split(/[\s\p{P}\p{S}]+/u)
    .map((w) => (/^ال/.test(w) && w.length > 4 ? w.slice(2) : w))
    .filter((w) => w.length >= 2 && !SKIP.has(w))
    .map((w) => (/^[a-z]{4,}s$/.test(w) && !/ss$/.test(w) ? w.slice(0, -1) : w));
}

/** The search's words that are not in the text (empty: all present, like seo_words_present). */
export function missingTerms(text: string | null | undefined, phrase: string): string[] {
  const t = normText(text);
  return [...new Set(searchTerms(phrase).filter((w) => !t.includes(w)))];
}

/** Words a page needs before it is "thin" (content_scores). */
export const minWords = (pageType: string) => (["service", "sub_service", "blog"].includes(pageType) ? 600 : pageType === "service_area" ? 400 : 250);

export interface LiveFacts {
  title: string | null; meta: string | null; h1: string[]; text: string; wordCount: number; schemaTypes: string[];
  /** hreflang links to the page's other language (null: not checked) */
  hasOtherLanguage: boolean | null;
}

export interface SearchRow { query: string; clicks: number; impressions: number; avg_position: number | null }

export interface StoredFacts {
  /** the dashboard knows this page (it is in the sitemap and was audited) */
  known: boolean;
  /** the tracked keyword aimed at this page, if any (content_scores uses it before the top search) */
  keyword: string | null;
  queries: SearchRow[];
  inbound: number | null;
  duplicate: boolean;
  uniqueWords: number | null;
  cannibalized: boolean;
  hasPair: boolean | null;
}

export interface Check {
  code: string; ok: boolean; weight: number;
  /** "live": worked out from the page as it is now; "stored": from the dashboard's data (changes after the next audit or import) */
  source: "live" | "stored";
  detail: string;
}

/** The focus search: the one asked for, else the tracked keyword, else the search with the most impressions. */
export function focusOf(stored: StoredFacts, asked?: string | null): { focus: string | null; from: "asked" | "keyword" | "search" | null } {
  if (asked?.trim()) return { focus: asked.trim().toLowerCase(), from: "asked" };
  if (stored.keyword) return { focus: stored.keyword, from: "keyword" };
  const top = [...stored.queries].sort((a, b) => b.impressions - a.impressions || a.query.localeCompare(b.query))[0];
  return top ? { focus: top.query.toLowerCase(), from: "search" } : { focus: null, from: null };
}

/** Searches at positions 4-20 (10+ impressions) with words missing from the live text, best first. */
export function strikingMissing(text: string, queries: SearchRow[]) {
  return queries
    .filter((q) => q.avg_position != null && q.avg_position >= 4 && q.avg_position <= 20 && q.impressions >= 10)
    .map((q) => ({ ...q, missing: missingTerms(text, q.query) }))
    .filter((q) => q.missing.length > 0)
    .sort((a, b) => b.impressions - a.impressions);
}

/**
 * Scores the live page. `bilingual`: the website has English and Arabic pages (English-only websites skip the
 * language pair check).
 */
export function checkPage(pageType: string, live: LiveFacts, stored: StoredFacts, o: { focus?: string | null; bilingual: boolean }) {
  const checks: Check[] = [];
  const add = (code: string, ok: boolean, source: Check["source"], detail: string) => checks.push({ code, ok, weight: CHECK_WEIGHTS[code], source, detail });
  const { focus, from } = focusOf(stored, o.focus);
  const why = from === "asked" ? "the search you entered" : from === "keyword" ? "the tracked keyword for this page" : "this page's top Google search";

  const tl = live.title?.length ?? 0;
  add("title_length", tl >= 20 && tl <= 65, "live", live.title ? `${tl} characters${tl > 65 ? `: ${tl - 60}+ too many, Google cuts it off` : tl < 20 ? ": too short" : ""}` : "no title");
  const ml = live.meta?.length ?? 0;
  add("meta_length", ml >= 70 && ml <= 165, "live", live.meta ? `${ml} characters${ml > 165 ? ": shorten to about 155" : ml < 70 ? ": expand to 120–160" : ""}` : "no meta description");
  if (focus) {
    const h1 = live.h1.join(" ");
    for (const [code, text] of [["focus_not_in_title", live.title], ["focus_not_in_h1", h1], ["focus_not_in_meta", live.meta]] as const) {
      const miss = missingTerms(text, focus);
      add(code, miss.length === 0, "live", miss.length ? `"${focus}" (${why}): missing ${miss.map((w) => `"${w}"`).join(", ")}` : `"${focus}" (${why}) is used`);
    }
  }
  const need = minWords(pageType);
  const thinWords = live.wordCount < need, thinUnique = (stored.uniqueWords ?? 300) < 300;
  add("thin_content", !thinWords && !thinUnique, thinUnique && !thinWords ? "stored" : "live",
    `${live.wordCount} words (this page type needs ${need}+)${stored.uniqueWords != null && stored.uniqueWords < 300 ? `; only ${stored.uniqueWords} words appear on no other page (300+ needed, last audit)` : ""}`);
  if (stored.known) {
    add("duplicate_content", !stored.duplicate, "stored", stored.duplicate ? "the last audit found it mostly the same as another page, or Google treats it as a duplicate" : "no duplicate found in the last audit");
    add("cannibalized", !stored.cannibalized, "stored", stored.cannibalized ? "another of your pages shares this page's Google searches (see Cannibalization)" : "no other page competes for its searches");
  }
  if (["service", "sub_service", "service_area"].includes(pageType)) {
    add("no_faq_schema", live.schemaTypes.includes("FAQPage"), "live", live.schemaTypes.length ? `structured data: ${live.schemaTypes.join(", ")}` : "no structured data");
  }
  if (stored.inbound != null && pageType !== "home") {
    add("few_internal_links", stored.inbound >= 3, "stored", `${stored.inbound} of your pages link here (last audit)`);
  }
  if (o.bilingual) {
    const paired = live.hasOtherLanguage ?? stored.hasPair ?? false;
    add("no_language_pair", paired, live.hasOtherLanguage != null ? "live" : "stored", paired ? "the other language version is linked" : "no link to the other language version");
  }
  const striking = strikingMissing(live.text, stored.queries);
  if (stored.queries.length) {
    add("striking_queries_missing", striking.length === 0, "live", striking.length ? `${striking.length} search(es) at positions 4–20 have words missing from the page` : "every search near page 1 is covered");
  }
  const clicks = stored.queries.reduce((s, q) => s + q.clicks, 0), impressions = stored.queries.reduce((s, q) => s + q.impressions, 0);
  const pos = impressions ? stored.queries.reduce((s, q) => s + (q.avg_position ?? 0) * q.impressions, 0) / impressions : null;
  if (impressions >= 200 && pos != null && pos <= 10) {
    add("low_ctr", clicks / impressions >= 0.02, "stored", `${clicks} clicks from ${impressions} impressions (${((clicks / impressions) * 100).toFixed(1)}%) at position ${pos.toFixed(1)}`);
  }

  const failed = checks.filter((c) => !c.ok).sort((a, b) => b.weight - a.weight);
  const score = Math.max(0, 100 - failed.reduce((s, c) => s + c.weight, 0));
  return { score, focus, focusFrom: from, checks: [...failed, ...checks.filter((c) => c.ok)], striking };
}

/** A pasted link or path as a URL on the website, or an error message. */
export function pageUrl(input: string, siteUrl: string): { url: string } | { error: string } {
  const raw = input.trim();
  if (!raw) return { error: "Paste a link to one of the website's pages." };
  let site: URL;
  try { site = new URL(siteUrl); } catch { return { error: "The website's address is not set in Settings." }; }
  let u: URL;
  try { u = new URL(raw.startsWith("/") ? raw : /^https?:\/\//i.test(raw) ? raw : `https://${raw}`, site.origin); } catch { return { error: "That is not a valid link." }; }
  const bare = (h: string) => h.toLowerCase().replace(/^www\./, "");
  if (bare(u.hostname) !== bare(site.hostname)) return { error: `Only pages of ${site.hostname} can be checked here (switch the website in the menu for another site).` };
  if (!/^https?:$/.test(u.protocol)) return { error: "Only http and https links can be checked." };
  u.hash = "";
  return { url: `${site.origin}${u.pathname}${u.search}` };
}
