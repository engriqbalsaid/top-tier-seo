// Internal-link change requests: find the exact paragraph on the website where an approved suggestion's anchor
// appears, wrap the anchor in the website's own link markup `[[anchor|/path]]`, and keep the Arabic translation.
// The wording never changes. Nothing is guessed: if the paragraph cannot be found exactly once, the link is
// reported for a person to add instead of being inserted somewhere uncertain.
// Pure functions (runner-safe, unit-tested against real website files).
import * as cheerio from "cheerio";

export interface LinkChange {
  suggestion_id: string;
  source_page_id: string;
  source_path: string;      // public path of the page that gets the link
  source_url: string;
  locale: "en" | "ar";
  target_page_id: string;
  target_path: string;      // public path of the linked page, in the source page's language
  link_href: string;        // English public path used in the markup; the website localises it for Arabic pages
  anchor: string;           // the phrase as suggested (may differ in letter case from the page)
  context: string;          // text around the anchor on the crawled page
}

export const AR_FILE = "src/i18n/ar.json";

// ------------------------------------------------------------------ the website's translation key

/** The website's cyrb53 string hash (src/i18n/hash.ts): Arabic translations are keyed by hashText(englishText). */
export function hashText(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

// ------------------------------------------------------------------ text helpers

const LINK = /\[\[(.+?)\|(.+?)\]\]/g;
/** What visitors see: `[[label|/href]]` becomes `label`. */
export const stripMarkup = (s: string) => s.replace(LINK, (_m, label: string) => label);
const norm = (s: string) => s.replace(/\s+/g, " ").trim();
const fold = (s: string) => s.toLowerCase().replace(/[ىأإآ]/g, (c) => (c === "ى" ? "ي" : "ا"));

/** Ranges of `[[...]]` markup in a raw string, so an anchor inside an existing link is never linked again. */
function markupRanges(raw: string): [number, number][] {
  const out: [number, number][] = [];
  for (const m of raw.matchAll(LINK)) out.push([m.index!, m.index! + m[0].length]);
  return out;
}

/** First occurrence (case-insensitive) of the anchor in raw text that is not inside existing link markup. */
export function anchorPosition(raw: string, anchor: string): number {
  const ranges = markupRanges(raw);
  const hay = fold(raw), needle = fold(anchor);
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + 1)) {
    if (!ranges.some(([a, b]) => i >= a && i < b)) {
      // whole words only
      const before = raw[i - 1], after = raw[i + anchor.length];
      if ((!before || !/[\p{L}\p{N}]/u.test(before)) && (!after || !/[\p{L}\p{N}]/u.test(after))) return i;
    }
  }
  return -1;
}

/**
 * How well a candidate string matches the crawled context around the anchor: the number of characters that agree
 * immediately before and after the anchor (compared without markup, spacing or letter case).
 */
export function contextScore(visible: string, anchor: string, context: string): number {
  const ctx = fold(norm(context.replace(/^…|…$/g, ""))), text = fold(norm(visible)), a = fold(norm(anchor));
  const ci = ctx.indexOf(a), ti = text.indexOf(a);
  if (ci < 0 || ti < 0) return -1;
  let left = 0;
  while (left < ci && left < ti && ctx[ci - 1 - left] === text[ti - 1 - left]) left++;
  let right = 0;
  const ce = ci + a.length, te = ti + a.length;
  while (ce + right < ctx.length && te + right < text.length && ctx[ce + right] === text[te + right]) right++;
  return left + right;
}

/** The text around EVERY occurrence of a phrase (whole words, in page order), for trying later places on a page. */
export function contextsAround(text: string, phrase: string, radius = 90, max = 12): string[] {
  const out: string[] = [];
  const hay = fold(text), needle = fold(phrase);
  for (let i = hay.indexOf(needle); i >= 0 && out.length < max; i = hay.indexOf(needle, i + 1)) {
    const before = text[i - 1], after = text[i + phrase.length];
    if ((before && /[\p{L}\p{N}]/u.test(before)) || (after && /[\p{L}\p{N}]/u.test(after))) continue;
    const start = Math.max(0, i - radius), end = Math.min(text.length, i + phrase.length + radius);
    out.push(`${start > 0 ? "…" : ""}${text.slice(start, end).trim()}${end < text.length ? "…" : ""}`);
  }
  return out;
}

export const MIN_CONTEXT_MATCH = 25;   // characters of surrounding text that must agree to be sure it is the right paragraph

// ------------------------------------------------------------------ English pages: string literals in data files

export interface LiteralHit { file: string; start: number; end: number; raw: string; value: string; score: number; field: string | null }

/**
 * The property a string literal belongs to: the key before it, or the key of the array it sits in
 * (`intro: ["…", "…"]` → "intro"). Used to tell text the website renders with links from plain text.
 */
export function fieldOf(src: string, start: number): string | null {
  let depth = 0;
  for (let i = start - 2; i >= 0; i--) {
    const ch = src[i];
    if (ch === '"') { i--; while (i >= 0 && !(src[i] === '"' && src[i - 1] !== "\\")) i--; continue; }   // skip an earlier literal
    if (ch === "]" || ch === "}" || ch === ")") depth++;
    else if (ch === "[") { if (depth > 0) depth--; }
    else if (ch === "{" || ch === "(") { if (depth === 0) return null; depth--; }
    else if (ch === ":" && depth === 0) { const m = src.slice(0, i).match(/([A-Za-z_$][\w$]*)\s*$/); return m ? m[1] : null; }
  }
  return null;
}

export const MIN_LINKS_FOR_RICH_FIELD = 2;

/** Files rendered by one template share their evidence (all sub-service files use the same page). */
export const fileGroup = (path: string) => (path.startsWith("src/lib/sub-services/") ? "src/lib/sub-services/*" : path);

/**
 * Fields the website already shows WITH link support, per file (group): a field holding at least two `[[…]]` links
 * in the same file today. Evidence must come from the same file because one field name can be drawn by different
 * components (a blog FAQ "answer" is plain text while a service FAQ "answer" supports links). A link is only ever
 * added in such a field, so the markup cannot show up as plain text on a page.
 */
const richCache = new WeakMap<Record<string, string>, Set<string>>();
export function richFields(files: Record<string, string>): Set<string> {
  const cached = richCache.get(files);
  if (cached) return cached;
  const result = computeRichFields(files);
  richCache.set(files, result);
  return result;
}
function computeRichFields(files: Record<string, string>): Set<string> {
  const n = new Map<string, number>();
  for (const [path, src] of Object.entries(files)) {
    for (const l of stringLiterals(src)) {
      if (!l.raw.includes("[[")) continue;
      const f = fieldOf(src, l.start);
      if (f) { const key = `${fileGroup(path)}#${f}`; n.set(key, (n.get(key) ?? 0) + 1); }
    }
  }
  return new Set([...n].filter(([, c]) => c >= MIN_LINKS_FOR_RICH_FIELD).map(([k]) => k));
}
export const isRich = (rich: Set<string>, file: string, field: string | null) => !!field && rich.has(`${fileGroup(file)}#${field}`);

/** Double-quoted string literals in a TypeScript file, with their decoded value. */
type Literal = { start: number; end: number; raw: string; value: string };
// Parsing a large data file is slow, and the same files are checked for every link: keep the last results.
const literalCache = new Map<string, Literal[]>();
export function stringLiterals(source: string): Literal[] {
  const cached = literalCache.get(source);
  if (cached) return cached;
  const out = parseLiterals(source);
  if (literalCache.size > 500) literalCache.clear();
  literalCache.set(source, out);
  return out;
}
function parseLiterals(source: string): Literal[] {
  const out = [];
  const re = /"((?:[^"\\\n]|\\.)*)"/g;
  for (const m of source.matchAll(re)) {
    if (!/[\p{L}]{3}/u.test(m[1])) continue;
    let value: string;
    try { value = JSON.parse(`"${m[1]}"`); } catch { continue; }
    out.push({ start: m.index! + 1, end: m.index! + 1 + m[1].length, raw: m[1], value });
  }
  return out;
}

/** The one string literal in the website's data files that holds this anchor in this context, or why not. */
export function findEnglishLiteral(files: Record<string, string>, anchor: string, context: string, rich?: Set<string>):
  { hit: LiteralHit } | { problem: string } {
  const hits: LiteralHit[] = [];
  for (const [file, src] of Object.entries(files)) {
    for (const l of stringLiterals(src)) {
      if (anchorPosition(l.raw, anchor) < 0) continue;
      const score = contextScore(stripMarkup(l.value), anchor, context);
      if (score >= MIN_CONTEXT_MATCH) hits.push({ file, ...l, score, field: fieldOf(src, l.start) });
    }
  }
  if (!hits.length) {
    // The phrase may be in the paragraph already, but inside an existing link (so it cannot get another one).
    const linked = Object.values(files).some((src) => stringLiterals(src).some((l) => l.raw.includes("[[")
      && stripMarkup(l.value).toLowerCase().includes(anchor.toLowerCase()) && contextScore(stripMarkup(l.value), anchor, context) >= MIN_CONTEXT_MATCH));
    return { problem: linked ? "the phrase is already a link in that paragraph" : "the paragraph was not found in the website's data files (it may be in a page template)" };
  }
  hits.sort((a, b) => b.score - a.score);
  // The same paragraph used twice (identical text) is fine: both get the link. Different paragraphs that match
  // equally well are not: we cannot tell which one the suggestion meant.
  const best = hits.filter((h) => h.score === hits[0].score);
  if (new Set(best.map((h) => h.value)).size > 1) return { problem: "the anchor appears in several similar paragraphs" };
  if (rich && !best.every((h) => isRich(rich, h.file, h.field))) {
    return { problem: `that text ("${best[0].field ?? "?"}") is shown on the page without link support` };
  }
  return { hit: best[0] };
}

/** Folders whose .tsx files are the website's page templates and components (their text is in t("…") strings). */
export const TEMPLATE_FOLDERS = ["src/app", "src/components"];

export const templateProblem = (file: string) =>
  `the text is in the page template ${file}, not in a data file (the dashboard only edits data files; add it in the template, English and Arabic)`;

/**
 * The template or component that shows this paragraph, when it is not in the data files: the anchor inside a string
 * whose surrounding text matches the suggestion's context (same rule as findEnglishLiteral).
 */
export function findInTemplates(templates: Record<string, string>, anchor: string, context: string): string | null {
  let best: { file: string; score: number } | null = null;
  for (const [file, src] of Object.entries(templates)) {
    for (const l of stringLiterals(src)) {
      if (anchorPosition(l.raw, anchor) < 0) continue;
      const score = contextScore(stripMarkup(l.value), anchor, context);
      if (score >= MIN_CONTEXT_MATCH && (!best || score > best.score)) best = { file, score };
    }
  }
  return best?.file ?? null;
}

/** The template or component that uses the English text with this translations key (an Arabic paragraph's source). */
export function templateForKey(templates: Record<string, string>, key: string): string | null {
  for (const [file, src] of Object.entries(templates)) if (stringLiterals(src).some((l) => hashText(l.value) === key)) return file;
  return null;
}

/** The raw literal with the anchor wrapped in link markup (the page's own letter case is kept). */
export function linkInRaw(raw: string, anchor: string, href: string): string | null {
  const i = anchorPosition(raw, anchor);
  if (i < 0) return null;
  const label = raw.slice(i, i + anchor.length);
  if (/[[\]|]/.test(label) || /[[\]|]/.test(href)) return null;
  return `${raw.slice(0, i)}[[${label}|${href}]]${raw.slice(i + anchor.length)}`;
}

// ------------------------------------------------------------------ ar.json (one entry per line, keys sorted)

const LINE = /^ "([^"]+)": ("(?:[^"\\]|\\.)*")(,?)$/;

/** Arabic text by key, read line by line (so editing keeps the file's exact layout). */
export function arEntries(text: string): Map<string, { line: number; value: string }> {
  const map = new Map<string, { line: number; value: string }>();
  text.split("\n").forEach((l, line) => {
    const m = l.match(LINE);
    if (m) map.set(m[1], { line, value: JSON.parse(m[2]) });
  });
  return map;
}

const encode = (v: string) => JSON.stringify(v);   // ar.json keeps Arabic as is (no \u escapes), like JSON.stringify

/** Sets keys (adding or replacing lines, keeping keys sorted and commas right) and removes others. */
export function editArJson(text: string, set: Record<string, string>, remove: string[] = []): string {
  const lines = text.split("\n");
  const entries: { key: string; value: string }[] = [];
  let first = -1, last = -1;
  lines.forEach((l, i) => {
    const m = l.match(LINE);
    if (m) { if (first < 0) first = i; last = i; entries.push({ key: m[1], value: m[2] }); }
  });
  if (first < 0) throw new Error(`${AR_FILE} has an unexpected format`);
  const byKey = new Map(entries.map((e) => [e.key, e.value]));
  for (const k of remove) byKey.delete(k);
  for (const [k, v] of Object.entries(set)) byKey.set(k, encode(v));
  const keys = [...byKey.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const body = keys.map((k, i) => ` "${k}": ${byKey.get(k)}${i < keys.length - 1 ? "," : ""}`);
  return [...lines.slice(0, first), ...body, ...lines.slice(last + 1)].join("\n");
}

/** The Arabic translation that holds this anchor in this context (Arabic pages are rendered from ar.json). */
export function findArabicEntry(ar: Map<string, { line: number; value: string }>, anchor: string, context: string):
  { key: string; value: string } | { problem: string } {
  const hits: { key: string; value: string; score: number }[] = [];
  for (const [key, { value }] of ar) {
    if (anchorPosition(value, anchor) < 0) continue;
    const score = contextScore(stripMarkup(value), anchor, context);
    if (score >= MIN_CONTEXT_MATCH) hits.push({ key, value, score });
  }
  if (!hits.length) return { problem: "the Arabic paragraph was not found in the translations" };
  hits.sort((a, b) => b.score - a.score);
  const best = hits.filter((h) => h.score === hits[0].score);
  if (new Set(best.map((h) => h.value)).size > 1) return { problem: "the anchor appears in several similar Arabic paragraphs" };
  return best[0];
}

// ------------------------------------------------------------------ validation, pull request text, live check

export function linkProblems(changes: LinkChange[]): string[] {
  const out: string[] = [];
  if (!changes.length || changes.length > 10) out.push("A change needs 1 to 10 links.");
  for (const c of changes) {
    if (c.source_page_id === c.target_page_id) out.push(`${c.source_path}: a page cannot link to itself.`);
    if (!c.link_href.startsWith("/") || /[[\]|\s]/.test(c.link_href)) out.push(`${c.source_path}: the target address is not valid.`);
    if (c.anchor.trim().split(/\s+/).length < 2) out.push(`"${c.anchor}": anchors need at least two words.`);
    if (!c.context?.trim()) out.push(`"${c.anchor}": no page text was saved for this suggestion; run the technical audit again.`);
  }
  return out;
}

const mdCell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");

export function linkPullRequestText(cr: { id: string; title: string; reason: string }, applied: LinkChange[], skipped: { change: LinkChange; problem: string }[], appUrl?: string) {
  const title = `SEO: ${applied.length} internal link${applied.length === 1 ? "" : "s"}`;
  const body = [
    `Approved change request **${mdCell(cr.title)}** from the Top Tier SEO dashboard. Adds internal links with the website's \`[[anchor|/path]]\` markup; **no wording changes**.`,
    "",
    cr.reason ? `> ${cr.reason.replace(/\n/g, "\n> ")}\n` : "",
    "| On page | Anchor | Links to |",
    "|---|---|---|",
    ...applied.map((c) => `| ${c.locale.toUpperCase()} ${mdCell(c.source_path)} | ${mdCell(c.anchor)} | ${mdCell(c.target_path)} |`),
    "",
    "For English pages the paragraph's Arabic translation is carried over to its new key, so the Arabic page keeps its text.",
    ...(skipped.length ? ["", "**Not added automatically** (please add by hand or dismiss in the dashboard):",
      ...skipped.map((s) => `- ${s.change.locale.toUpperCase()} ${mdCell(s.change.source_path)}: "${mdCell(s.change.anchor)}" → ${mdCell(s.change.target_path)} (${s.problem})`)] : []),
    appUrl ? `\nChange request: ${appUrl.replace(/\/$/, "")}/approvals?cr=${cr.id}` : "",
  ].filter((l) => l !== "").join("\n");
  return { title, body, branch: `seo/cr-${cr.id.slice(0, 8)}`, commitMessage: `${title}\n\nChange request ${cr.id}` };
}

const decodePath = (p: string) => { try { return decodeURI(p).replace(/\/$/, "") || "/"; } catch { return p; } };

/** Raw `[[…|/…]]` markup in a page's visible text (it should never be visible). */
export function visibleMarkup(html: string): string[] {
  const $ = cheerio.load(html);
  $("script, style, noscript, template").remove();
  return [...norm($("body").text()).matchAll(/\[\[[^\]]{1,120}\|[^\]]{1,200}\]\]/g)].map((m) => m[0]);
}

/** Whether the live source page links to the target with the anchor text. */
export function checkLiveLink(html: string, c: LinkChange): { ok: boolean; found: string[] } {
  const $ = cheerio.load(html);
  const target = decodePath(c.target_path), anchor = fold(norm(c.anchor));
  const found: string[] = [];
  $("a[href]").each((_, el) => {
    const href = $(el).attr("href") ?? "";
    let path: string;
    try { path = decodePath(new URL(href, c.source_url).pathname); } catch { return; }
    if (path === target) found.push(norm($(el).text()));
  });
  return { ok: found.some((t) => fold(t).includes(anchor)), found };
}
