// Helpers for fixing cannibalization: find a phrase on a competing page that can link to the main page.
import { contextsAround } from "@/lib/changes/links";

/** At most this many competing pages get an AI-refocused title per fix (about a minute each). */
export const MAX_REFOCUS = 2;

const SMALL = new Set(["the", "and", "for", "from", "with", "in", "on", "at", "of", "to", "a", "an", "is", "or", "by", "near", "me",
  "dubai", "uae", "في", "من", "على", "عن", "مع", "دبي"]);
const words = (s: string) => s.split(/[\s\p{P}]+/u).filter(Boolean);

/**
 * The longest run of the query's words (2+ words, not only small words like "in" or "Dubai") that appears word-for-word
 * on the page, with the text around it. Null when the page never uses the phrase: no link is guessed then.
 */
export function findAnchor(text: string, query: string): { anchor: string; context: string } | null {
  const ws = words(query.trim());
  for (let len = ws.length; len >= 2; len--) {
    for (let i = 0; i + len <= ws.length; i++) {
      const part = ws.slice(i, i + len);
      if (part.filter((w) => !SMALL.has(w.toLowerCase())).length < Math.min(2, len)) continue;
      const phrase = part.join(" ");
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
