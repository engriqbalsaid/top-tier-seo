// Internal-link suggestions: for each target page and the phrase it should rank for (its target keyword or its
// top Search Console query), find other pages in the same language whose text already contains that phrase but
// which do not link to the target yet. The phrase becomes the suggested anchor text.

export interface SuggestPage { id: string; locale: string; text: string; impressions: number }
export interface SuggestTarget { page_id: string; phrase: string; reason: string; weight: number }
export interface Suggestion { source_page_id: string; target_page_id: string; anchor_text: string; context: string; reason: string; score: number }

/** Where `phrase` appears in `text` as whole words ("room painting" is not in "showroom painting"), or -1. */
export function wholePhraseIndex(text: string, phrase: string): number {
  const hay = text.toLowerCase(), needle = phrase.toLowerCase();
  const word = /[\p{L}\p{N}]/u;
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + 1)) {
    const before = text[i - 1], after = text[i + needle.length];
    if (!(before && word.test(before)) && !(after && word.test(after))) return i;
  }
  return -1;
}

/** The sentence (or nearby text) around the first whole-word occurrence of `phrase`, for showing where the link would go. */
export function contextAround(text: string, phrase: string, radius = 90): string | null {
  const i = wholePhraseIndex(text, phrase);
  if (i < 0) return null;
  const start = Math.max(0, i - radius), end = Math.min(text.length, i + phrase.length + radius);
  return `${start > 0 ? "…" : ""}${text.slice(start, end).trim()}${end < text.length ? "…" : ""}`;
}

export function buildSuggestions(pages: SuggestPage[], targets: SuggestTarget[], existing: Set<string>, o = { perTarget: 3, max: 300 }): Suggestion[] {
  const byId = new Map(pages.map((p) => [p.id, p]));
  const out: Suggestion[] = [];
  const seen = new Set<string>();
  for (const t of [...targets].sort((a, b) => b.weight - a.weight)) {
    const target = byId.get(t.page_id);
    const phrase = t.phrase.trim();
    if (!target || phrase.split(/\s+/).length < 2 || phrase.length < 6) continue; // single words make poor anchors
    const candidates = pages
      .filter((s) => s.id !== target.id && s.locale === target.locale && !existing.has(`${s.id}>${target.id}`))
      .map((s) => ({ s, context: contextAround(s.text, phrase) }))
      .filter((x): x is { s: SuggestPage; context: string } => !!x.context)
      .sort((a, b) => b.s.impressions - a.s.impressions)
      .slice(0, o.perTarget);
    for (const { s, context } of candidates) {
      const key = `${s.id}>${target.id}>${phrase.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ source_page_id: s.id, target_page_id: target.id, anchor_text: phrase, context, reason: t.reason,
        score: Math.round((t.weight + Math.log10(1 + s.impressions)) * 100) / 100 });
      if (out.length >= o.max) return out;
    }
  }
  return out;
}
