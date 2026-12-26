// Helpers for fixing cannibalization: find a phrase on a competing page that can link to the main page.
import { contextsAround } from "@/lib/changes/links";

/** At most this many competing pages get an AI-refocused title per fix (about a minute each). */
export const MAX_REFOCUS = 2;

const SMALL = new Set(["the", "and", "for", "from", "with", "in", "on", "at", "of", "to", "a", "an", "is", "or", "by", "near", "me",
  "al", "el", "dubai", "uae", "في", "من", "على", "عن", "مع", "دبي"]);
const words = (s: string) => s.split(/[\s\p{P}]+/u).filter(Boolean);

/** Words that say nothing about which page a search wants ("best", "services"): an anchor may leave them out. */
const GENERIC = new Set(["service", "company", "best", "cheap", "price", "cost", "top", "professional", "expert", "local",
  "خدمات", "خدمة", "شركة", "افضل", "أفضل", "سعر", "اسعار", "أسعار"]);

/** One form per word: lower case, English plurals and Arabic "ال" (with و/ب/ل/ف before it) taken off. */
const stem = (w: string) => {
  const l = w.toLowerCase();
  if (/[\u0600-\u06FF]/.test(l)) return l.replace(/^[وبلف]?ال(?=..)/, "");
  return l.length > 3 && l.endsWith("s") && !l.endsWith("ss") ? l.slice(0, -1) : l;
};
const meaningful = (s: string) => words(s).filter((w) => w.length >= 2 && !SMALL.has(w.toLowerCase())).map(stem);

export interface LinkTarget { path: string; title?: string | null; h1?: string | null }

/** The words a target page is about: its address, title and H1. */
function targetWords(t: LinkTarget): Set<string> {
  let path = t.path;
  try { path = decodeURI(t.path); } catch { /* keep as is */ }
  return new Set(meaningful(`${path.replace(/[/-]+/g, " ")} ${t.title ?? ""} ${t.h1 ?? ""}`));
}

/**
 * Whether a link with these words fits the page it points to, so automation never links "AC repair" to a duct cleaning
 * page or "in Al Barari" to an Al Barsha page:
 * - every meaningful word of the anchor is in the target's address, title or H1;
 * - with a search, the anchor keeps each of the search's words that the target is about ("water tank" alone is not
 *   "water tank cleaning", and an area page's link names the area). Generic words like "best" or "services" may go.
 */
export function anchorFits(anchor: string, target: LinkTarget, query?: string): boolean {
  const about = targetWords(target);
  const own = meaningful(anchor);
  if (!own.length || !own.every((w) => about.has(w))) return false;
  if (!query) return true;
  const kept = new Set(own);
  return meaningful(query).filter((w) => about.has(w) && !GENERIC.has(w)).every((w) => kept.has(w));
}

/**
 * The longest run of the query's words (2+ words, not only small words like "in" or "Dubai") that appears word-for-word
 * on the page, with the text around it. Null when the page never uses the phrase: no link is guessed then. With a
 * target page, only a phrase that fits it (`anchorFits`) is used.
 */
export function findAnchor(text: string, query: string, target?: LinkTarget): { anchor: string; context: string } | null {
  const ws = words(query.trim());
  for (let len = ws.length; len >= 2; len--) {
    for (let i = 0; i + len <= ws.length; i++) {
      const part = ws.slice(i, i + len);
      if (part.filter((w) => !SMALL.has(w.toLowerCase())).length < Math.min(2, len)) continue;
      const phrase = part.join(" ");
      if (target && !anchorFits(phrase, target, query)) continue;
      const ctx = contextsAround(text, phrase, 90, 1)[0];
      if (ctx) {
        const plain = ctx.replace(/^…|…$/g, "");
        const at = plain.toLowerCase().indexOf(phrase.toLowerCase());
        return { anchor: at >= 0 ? plain.slice(at, at + phrase.length) : phrase, context: ctx };
      }
    }
  }
  return null;
}

/** True when each meaningful word of the query appears in the text (like the database's seo_words_present). */
export function hasQueryWords(text: string | null, query: string): boolean {
  const hay = (text ?? "").toLowerCase();
  const ws = words(query.toLowerCase()).filter((w) => w.length >= 2 && !SMALL.has(w));
  return ws.length > 0 && ws.every((w) => hay.includes(w));
}
