// Page change requests (title, meta description, H1 and, on service and sub-service pages, body copy: intro,
// extra sections and FAQs): validation, the edit to the website's src/i18n/seo-overrides.json, the pull request text
// and the live check. Pure functions (runner-safe, unit-tested).
import * as cheerio from "cheerio";
import { supports, TOP_TIER_PROFILE, type PublishProfile } from "./profiles";

/** Top Tier's overrides file; other websites have their own (PublishProfile.overridesFile). */
export const OVERRIDES_FILE = TOP_TIER_PROFILE.overridesFile;
// Limits enforced by the website's `npm run i18n:check` (TITLE_MAX in its src/i18n/seo-overrides.ts). Google shows
// about 60 characters of a title, so the site adds " | Top Tier" (" | توب تير" in Arabic) only when the title does not
// already name the brand and the result still fits in 60 (MAX_TITLE in its src/i18n/metadata.ts); otherwise it shows the
// title as written. The Technical audit flags titles longer than TITLE_SHOWN_MAX as shown on the page. TITLE_IDEAL is
// the longest English title that still gets the suffix.
export const TITLE_MIN = 10, TITLE_MAX = 60, TITLE_SHOWN_MAX = 60;
/** The longest English title that still fits once the website adds its brand suffix. */
export const titleIdeal = (profile: PublishProfile = TOP_TIER_PROFILE) => TITLE_SHOWN_MAX - profile.brandSuffix.en.length;
export const TITLE_IDEAL = titleIdeal();

/** True when the title already names the brand; the website then shows it as it is, without the suffix. */
export function titleHasBrand(title: string, profile: PublishProfile = TOP_TIER_PROFILE): boolean {
  return profile.brand.test(title);
}

/** Length of the title as the website shows it in the <title> tag: the brand suffix is added unless the title names the
 * brand or the suffix would take it past TITLE_SHOWN_MAX (the website then shows the title as written). */
export function shownTitleLength(title: string, locale: string, profile: PublishProfile = TOP_TIER_PROFILE): number {
  const t = title.trim();
  if (titleHasBrand(t, profile)) return t.length;
  const withSuffix = t.length + profile.brandSuffix[locale === "ar" ? "ar" : "en"].length;
  return withSuffix > TITLE_SHOWN_MAX ? t.length : withSuffix;
}
export const DESC_MIN = 50, DESC_MAX = 170;
export const H1_MIN = 10, H1_MAX = 90;

// Body copy limits, the same as the website's check (src/i18n/seo-overrides.ts).
export const INTRO_MAX_PARAGRAPHS = 3, SECTIONS_MAX = 4, SECTION_PARAGRAPHS_MAX = 4, FAQS_MAX = 6;
export const PARAGRAPH_MIN = 80, PARAGRAPH_MAX = 1200;
export const HEADING_MIN = 5, HEADING_MAX = 90, QUESTION_MIN = 10, QUESTION_MAX = 160, ANSWER_MIN = 40, ANSWER_MAX = 700;
/** Page types whose body copy the website lets the dashboard change. */
export const BODY_PAGE_TYPES = ["service", "sub_service"] as const;
// Plain text only: no HTML or link markup, and no unfilled [placeholders] or "..." left from a draft.
const FORBIDDEN = /[<>{}[\]]|\.\.\.|…/;
// Titles, descriptions and H1s: no [placeholders] or "..." left from a draft.
const UNFILLED = /\[[^\]]*\]|\.\.\.|…/;
const ARABIC = /[؀-ۿ]/;

export interface BodySection { heading: string; paragraphs: string[] }
export interface BodyFaq { question: string; answer: string }
/**
 * h1 and the body parts are optional: a change can leave them as they are. On the website the intro replaces the
 * page's opening paragraph(s), sections are added after the page's own sections, and FAQs come before its own FAQs.
 */
export interface MetaText {
  title: string; description: string; h1?: string;
  intro?: string[]; sections?: BodySection[]; faqs?: BodyFaq[];
}
export const BODY_PARTS = ["intro", "sections", "faqs"] as const;
export interface MetaChange {
  page_id: string;
  path: string;            // public path, as in seo_pages
  url: string;
  locale: "en" | "ar";
  page_type?: string;      // set on changes created since body copy was added
  current: MetaText;
  proposed: MetaText;
}

export const hasBody = (t: MetaText) => BODY_PARTS.some((p) => t[p] !== undefined);

/** Headings and questions compared the way the website does (letters and digits only). */
const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

function bodyProblems(lang: string, ar: boolean, t: MetaText): string[] {
  const out: string[] = [];
  const text = (where: string, s: string, min: number, max: number) => {
    const v = (s ?? "").trim();
    if (v.length < min || v.length > max) out.push(`${lang} ${where} must be ${min}-${max} characters (now ${v.length}).`);
    if (FORBIDDEN.test(v)) out.push(`${lang} ${where} still has a [placeholder], "..." or < > { }: fill it in or leave that part out.`);
    if (ar && v && !ARABIC.test(v)) out.push(`${lang} ${where} must be written in Arabic.`);
  };
  if (t.intro !== undefined) {
    if (t.intro.length < 1 || t.intro.length > INTRO_MAX_PARAGRAPHS) out.push(`${lang} intro must have 1-${INTRO_MAX_PARAGRAPHS} paragraphs.`);
    t.intro.forEach((p, i) => text(`intro paragraph ${i + 1}`, p, PARAGRAPH_MIN, PARAGRAPH_MAX));
  }
  if (t.sections !== undefined) {
    if (t.sections.length < 1 || t.sections.length > SECTIONS_MAX) out.push(`${lang}: add 1-${SECTIONS_MAX} sections (now ${t.sections.length}).`);
    t.sections.forEach((s, i) => {
      text(`section ${i + 1} heading`, s.heading, HEADING_MIN, HEADING_MAX);
      if (s.paragraphs.length < 1 || s.paragraphs.length > SECTION_PARAGRAPHS_MAX) out.push(`${lang} section ${i + 1} must have 1-${SECTION_PARAGRAPHS_MAX} paragraphs.`);
      s.paragraphs.forEach((p, j) => text(`section ${i + 1} paragraph ${j + 1}`, p, PARAGRAPH_MIN, PARAGRAPH_MAX));
    });
    const h = t.sections.map((s) => norm(s.heading));
    if (new Set(h).size !== h.length) out.push(`${lang} section headings must be different.`);
  }
  if (t.faqs !== undefined) {
    if (t.faqs.length < 1 || t.faqs.length > FAQS_MAX) out.push(`${lang}: add 1-${FAQS_MAX} FAQs (now ${t.faqs.length}).`);
    t.faqs.forEach((f, i) => {
      text(`FAQ ${i + 1} question`, f.question, QUESTION_MIN, QUESTION_MAX);
      text(`FAQ ${i + 1} answer`, f.answer, ANSWER_MIN, ANSWER_MAX);
      if (!/[?؟]$/.test(f.question.trim())) out.push(`${lang} FAQ ${i + 1} question must end with a question mark.`);
    });
    const q = t.faqs.map((f) => norm(f.question));
    if (new Set(q).size !== q.length) out.push(`${lang} FAQ questions must be different.`);
  }
  return out;
}

/** Key used in seo-overrides.json: the decoded public path without a trailing slash or query. */
export function overrideKey(path: string): string {
  let base = path.replace(/[?#].*$/, "");
  try { base = decodeURI(base); } catch { /* keep as is */ }
  return base.length > 1 ? base.replace(/\/$/, "") : base;
}

/**
 * Problems that would stop the change (the website's check would fail, or a page is missing). Either language may stay
 * as it is, and the H1 may change on one page only; page copy changes on both pages together (translate-copy.ts fills in
 * a language left empty).
 */
export function metaProblems(changes: MetaChange[], profile: PublishProfile = TOP_TIER_PROFILE): string[] {
  const out: string[] = [];
  const locales = new Set(changes.map((c) => c.locale));
  if (profile.bilingual && (!locales.has("en") || !locales.has("ar") || changes.length !== 2)) {
    out.push("A change needs the English page and its Arabic page together (link the pages' language versions first).");
  }
  if (!profile.bilingual) {
    if (changes.length !== 1 || changes[0].locale !== "en") out.push("A change on this website is for one English page.");
    if (!supports(profile, "h1") && changes.some((c) => c.proposed.h1 !== undefined)) out.push("This website takes title and description changes only (no H1).");
    if (!supports(profile, "page_copy") && changes.some((c) => hasBody(c.proposed))) out.push("This website takes title and description changes only (no page copy).");
  }
  for (const c of changes) {
    const lang = c.locale === "ar" ? "Arabic" : "English";
    const t = c.proposed.title.trim(), d = c.proposed.description.trim();
    if (t.length < TITLE_MIN || t.length > TITLE_MAX) out.push(`${lang} title must be ${TITLE_MIN}-${TITLE_MAX} characters (now ${t.length}).`);
    if (d.length < DESC_MIN || d.length > DESC_MAX) out.push(`${lang} description must be ${DESC_MIN}-${DESC_MAX} characters (now ${d.length}).`);
    if (c.locale === "ar" && !/[؀-ۿ]/.test(t + d)) out.push("The Arabic title and description must be written in Arabic.");
    if (/[<>]/.test(t + d)) out.push(`${lang} text must not contain < or >.`);
    const h = c.proposed.h1?.trim();
    if (h !== undefined && (h.length < H1_MIN || h.length > H1_MAX)) out.push(`${lang} H1 must be ${H1_MIN}-${H1_MAX} characters (now ${h.length}).`);
    if (h !== undefined && c.locale === "ar" && !/[؀-ۿ]/.test(h)) out.push("The Arabic H1 must be written in Arabic.");
    if (h !== undefined && /[<>]/.test(h)) out.push(`${lang} H1 must not contain < or >.`);
    if (UNFILLED.test(t + " " + d + " " + (h ?? ""))) out.push(`${lang} title, description or H1 still has a [placeholder] or "...": fill it in.`);
    const body = hasBody(c.proposed);
    if (body && !(BODY_PAGE_TYPES as readonly string[]).includes(c.page_type ?? "")) {
      out.push(`${lang}: body copy (intro, sections, FAQs) can only be changed on service and sub-service pages.`);
    }
    if (body) out.push(...bodyProblems(lang, c.locale === "ar", c.proposed));
  }
  // One language may stay as it is (empty fields keep what that page shows now), but something must change.
  const unchanged = (c: MetaChange) => !hasBody(c.proposed) && c.proposed.title.trim() === c.current.title.trim()
    && c.proposed.description.trim() === c.current.description.trim()
    && (c.proposed.h1 === undefined || c.proposed.h1.trim() === (c.current.h1 ?? "").trim());
  if (changes.length && changes.every(unchanged)) out.push(profile.bilingual ? "Nothing changes: write the new English or Arabic text." : "Nothing changes: write the new title or description.");
  const [a, b] = [changes.find((c) => c.locale === "en")?.proposed, changes.find((c) => c.locale === "ar")?.proposed];
  if (a && b) {
    for (const part of BODY_PARTS) {
      const x = a[part], y = b[part];
      const name = part === "faqs" ? "FAQs" : part;
      if ((x === undefined) !== (y === undefined)) out.push(`The ${name} must change on the English and the Arabic page together.`);
      else if (part !== "intro" && x && y && x.length !== y.length) out.push(`The English and Arabic pages need the same number of ${name}.`);
    }
  }
  return out;
}

/** Sentences of 40+ characters in body copy (the website rejects a sentence repeated on another page). */
function bodySentences(e: OverrideEntry): string[] {
  const all = [...(e.intro ?? []), ...(e.sections ?? []).flatMap((s) => s.paragraphs ?? []), ...(e.faqs ?? []).map((f) => f.answer)];
  return all.flatMap((p) => String(p).split(/(?<=[.!?؟。])\s+/)).map(norm).filter((x) => x.length >= 40);
}

/** Body-copy sentences on these pages that another page of the overrides file already uses (the website's check fails). */
export function repeatedSentences(table: OverrideTable, paths: string[]): string[] {
  const mine = new Set(paths.map(overrideKey));
  const elsewhere = new Map<string, string>();
  for (const [key, e] of Object.entries(table)) if (!mine.has(key)) for (const x of bodySentences(e)) elsewhere.set(x, key);
  const out: string[] = [];
  for (const key of mine) {
    for (const x of new Set(bodySentences(table[key] ?? {}))) {
      const other = elsewhere.get(x);
      if (other) out.push(`${key} repeats a sentence from ${other} ("${x.slice(0, 60)}"). Each page needs its own wording.`);
    }
  }
  return out;
}

/** Soft warnings shown to the reviewer (the change can still be approved). */
export function metaWarnings(changes: MetaChange[], profile: PublishProfile = TOP_TIER_PROFILE): string[] {
  return changes.flatMap((c) => {
    const lang = c.locale === "ar" ? "Arabic" : "English";
    const w: string[] = [];
    const shown = shownTitleLength(c.proposed.title, c.locale, profile);
    const suffix = profile.brandSuffix[c.locale === "ar" ? "ar" : "en"].trim();
    if (shown > TITLE_SHOWN_MAX) {
      w.push(`${lang} title shows as ${shown} characters${titleHasBrand(c.proposed.title, profile) || !suffix ? "" : ` with "${suffix}" added`}; keep it to ${TITLE_SHOWN_MAX} or fewer so Google does not cut it off (the Technical audit flags it).`);
    }
    if (c.proposed.description.trim().length > 160) w.push(`${lang} description is over 160 characters; Google may cut it off.`);
    return w;
  });
}

export interface OverrideEntry {
  title?: string; description?: string; h1?: string;
  intro?: string[]; sections?: BodySection[]; faqs?: BodyFaq[]; ref?: string;
}
export type OverrideTable = Record<string, OverrideEntry>;

/**
 * Reads seo-overrides.json. When an earlier merge dropped the "}," that closes an entry (in the old multi-line format,
 * a conflict between two pages added next to each other left that line outside the conflict, so keeping both sides
 * on GitHub dropped one), that one known defect is
 * repaired, the same way the website's scripts/repair-seo-overrides.mjs does, so the next pull request rewrites a
 * valid file. Anything else that is wrong still throws.
 */
export function parseOverrides(text: string): OverrideTable {
  const asTable = (source: string): OverrideTable => {
    const parsed = JSON.parse(source);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${OVERRIDES_FILE} is not a JSON object`);
    return parsed;
  };
  try {
    return asTable(text);
  } catch (e) {
    const out: string[] = [];
    for (const line of text.split("\n")) {
      const previous = out[out.length - 1] ?? "";
      if (/^ {2}"[^"]*": \{\s*$/.test(line) && /^ {4}"[^"]*": .*[^,{]\s*$/.test(previous)) out.push("  },");
      out.push(line);
    }
    try { return asTable(out.join("\n")); } catch { throw e; }
  }
}

/**
 * One line per page, keys sorted, with the comma at the start of each line after the first:
 *
 *   {
 *     "/": {"title":"..."}
 *   , "/ar": {"title":"..."}
 *   }
 *
 * Two pull requests that add pages next to each other still conflict, but each side of the conflict is whole
 * entries with their own commas, so resolving it on GitHub by keeping both sides gives valid JSON, wherever the pages
 * sort (the first key is the home page "/", which nothing sorts before). In the old multi-line format the closing
 * "}," sat outside the conflict and was lost, which broke the website's file in December 2026. The dashboard also
 * rebuilds conflicted branches itself (rebuild-conflicts.ts).
 */
export function serializeOverrides(table: OverrideTable): string {
  const keys = Object.keys(table).sort();
  if (keys.length === 0) return "{}\n";
  const lines = keys.map((k, i) => `${i === 0 ? "  " : ", "}${JSON.stringify(k)}: ${JSON.stringify(table[k])}`);
  return `{\n${lines.join("\n")}\n}\n`;
}

/** Body copy trimmed, empty paragraphs dropped (only the parts this change sets). */
export function cleanBody(t: MetaText): Pick<MetaText, "intro" | "sections" | "faqs"> {
  const paras = (ps: string[]) => ps.map((p) => p.trim()).filter(Boolean);
  return {
    ...(t.intro !== undefined ? { intro: paras(t.intro) } : {}),
    ...(t.sections !== undefined ? { sections: t.sections.map((x) => ({ heading: x.heading.trim(), paragraphs: paras(x.paragraphs) })) } : {}),
    ...(t.faqs !== undefined ? { faqs: t.faqs.map((f) => ({ question: f.question.trim(), answer: f.answer.trim() })) } : {}),
  };
}

/** The new seo-overrides.json text: existing entries kept, these pages set, keys sorted, one line per page. */
export function applyOverrides(currentText: string | null, changes: MetaChange[], ref: string): string {
  const table: OverrideTable = currentText?.trim() ? parseOverrides(currentText) : {};
  for (const c of changes) {
    const key = overrideKey(c.path), old = table[key] ?? {};
    // an H1 or body copy set by an earlier change stays unless this change sets new ones
    const h1 = c.proposed.h1?.trim() ?? old.h1;
    const body = cleanBody(c.proposed);
    const entry: OverrideEntry = { title: c.proposed.title.trim(), description: c.proposed.description.trim(), ...(h1 ? { h1 } : {}) };
    for (const part of BODY_PARTS) {
      const v = body[part] ?? old[part];
      if (v !== undefined) (entry as Record<string, unknown>)[part] = v;
    }
    table[key] = { ...entry, ref };
  }
  return serializeOverrides(table);
}

const mdCell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");

export function pullRequestText(cr: { id: string; title: string; reason: string; changes: MetaChange[]; approvedBy?: string | null }, appUrl?: string,
  profile: PublishProfile = TOP_TIER_PROFILE) {
  const en = cr.changes.find((c) => c.locale === "en");
  const withH1 = cr.changes.some((c) => c.proposed.h1 !== undefined);
  const withBody = cr.changes.some((c) => hasBody(c.proposed));
  const parts = ["title", "description", ...(withH1 ? ["H1"] : []), ...(withBody ? ["page copy"] : [])];
  const what = `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
  const title = `SEO: ${what} for ${en?.path ?? cr.changes[0].path}`.slice(0, 120);
  const short = (s: string) => mdCell(s.length > 160 ? `${s.slice(0, 157).trimEnd()}…` : s);
  const rows = cr.changes.flatMap((c) => [
    `| ${c.locale.toUpperCase()} | Title | ${mdCell(c.current.title || "–")} | ${mdCell(c.proposed.title)} |`,
    `| ${c.locale.toUpperCase()} | Description | ${mdCell(c.current.description || "–")} | ${mdCell(c.proposed.description)} |`,
    ...(c.proposed.h1 !== undefined ? [`| ${c.locale.toUpperCase()} | H1 | ${mdCell(c.current.h1 || "–")} | ${mdCell(c.proposed.h1)} |`] : []),
    ...(c.proposed.intro ?? []).map((p, i) => `| ${c.locale.toUpperCase()} | Intro ¶${i + 1} | ${i === 0 ? "page's own intro" : "–"} | ${short(p)} |`),
    ...(c.proposed.sections ?? []).map((x, i) => `| ${c.locale.toUpperCase()} | New section ${i + 1} | – | **${mdCell(x.heading)}** (${x.paragraphs.length} paragraph${x.paragraphs.length === 1 ? "" : "s"}) |`),
    ...(c.proposed.faqs ?? []).map((f, i) => `| ${c.locale.toUpperCase()} | New FAQ ${i + 1} | – | ${short(f.question)} |`),
  ]);
  const body = [
    `Approved change request **${mdCell(cr.title)}** from the Top Tier SEO dashboard.`,
    "",
    cr.reason ? `> ${cr.reason.replace(/\n/g, "\n> ")}\n` : "",
    "| Lang | Field | Now | Proposed |",
    "|---|---|---|---|",
    ...rows,
    "",
    `Pages: ${cr.changes.map((c) => c.url).join(" · ")}`,
    "",
    withBody ? "Page copy: the intro replaces the page's opening paragraph(s); new sections go after the page's own sections; new FAQs go before its own FAQs (and into the FAQ schema). The full text is in the diff.\n" : "",
    profile.bilingual
      ? `Only \`${profile.overridesFile}\` changes (English and Arabic together). Nothing is live until this pull request is merged;`
      : `Only \`${profile.overridesFile}\` changes. Nothing is live until this pull request is merged;`,
    profile.bilingual ? "after the deploy the dashboard checks both pages and marks the change verified." : "after the deploy the dashboard checks the page and marks the change verified.",
    appUrl ? `\nChange request: ${appUrl.replace(/\/$/, "")}/approvals?cr=${cr.id}` : "",
  ].filter((l) => l !== "").join("\n");
  return { title, body, branch: `seo/cr-${cr.id.slice(0, 8)}`, commitMessage: `${title}\n\nChange request ${cr.id}` };
}

/** What a live page shows, and whether it matches the proposal. */
export function checkLive(html: string, c: MetaChange): { title: string; description: string; h1: string; ok: boolean; missing?: string[] } {
  const $ = cheerio.load(html);
  const title = $("head title").first().text().trim();
  const description = ($('head meta[name="description"]').attr("content") ?? "").trim();
  const h1 = $("h1").first().text().replace(/\s+/g, " ").trim();
  // body copy: every intro paragraph, section heading and FAQ question appears in the visible page
  $("script, style, noscript, template").remove();
  const page = norm($("body").text());
  const body = cleanBody(c.proposed);
  const missing = [
    ...(body.intro ?? []).map((p, i) => [`intro paragraph ${i + 1}`, p]),
    ...(body.sections ?? []).map((x) => [`section "${x.heading}"`, x.heading]),
    ...(body.faqs ?? []).map((f) => [`FAQ "${f.question}"`, f.question]),
  ].filter(([, text]) => !page.includes(norm(text))).map(([what]) => what);
  const ok = title.startsWith(c.proposed.title.trim()) && description === c.proposed.description.trim() &&
    (c.proposed.h1 === undefined || h1 === c.proposed.h1.trim()) && missing.length === 0;
  return { title, description, h1, ok, ...(hasBody(c.proposed) ? { missing } : {}) };
}
