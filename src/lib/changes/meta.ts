// Title / meta description change requests: validation, the edit to the website's src/i18n/seo-overrides.json,
// the pull request text and the live check. Pure functions (runner-safe, unit-tested).
import * as cheerio from "cheerio";

export const OVERRIDES_FILE = "src/i18n/seo-overrides.json";
// Limits enforced by the website's `npm run i18n:check`. The site adds " | Top Tier" to every title.
export const TITLE_MIN = 10, TITLE_MAX = 70, TITLE_IDEAL = 58;
export const DESC_MIN = 50, DESC_MAX = 170;
export const H1_MIN = 10, H1_MAX = 90;

/** h1 is optional: a change can leave the page's visible heading as it is. */
export interface MetaText { title: string; description: string; h1?: string }
export interface MetaChange {
  page_id: string;
  path: string;            // public path, as in seo_pages
  url: string;
  locale: "en" | "ar";
  current: MetaText;
  proposed: MetaText;
}

/** Key used in seo-overrides.json: the decoded public path without a trailing slash or query. */
export function overrideKey(path: string): string {
  let base = path.replace(/[?#].*$/, "");
  try { base = decodeURI(base); } catch { /* keep as is */ }
  return base.length > 1 ? base.replace(/\/$/, "") : base;
}

/** Problems that would stop the change (the website's check would fail, or a language is missing). */
export function metaProblems(changes: MetaChange[]): string[] {
  const out: string[] = [];
  const locales = new Set(changes.map((c) => c.locale));
  if (!locales.has("en") || !locales.has("ar") || changes.length !== 2) {
    out.push("A change needs the English page and its Arabic page together (link the pages' language versions first).");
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
    if (t === c.current.title.trim() && d === c.current.description.trim() && (h === undefined || h === (c.current.h1 ?? "").trim())) out.push(`${lang}: nothing changes.`);
  }
  if (changes.some((c) => c.proposed.h1 !== undefined) && !changes.every((c) => c.proposed.h1 !== undefined)) {
    out.push("An H1 change needs the English and the Arabic H1 together.");
  }
  return out;
}

/** Soft warnings shown to the reviewer (the change can still be approved). */
export function metaWarnings(changes: MetaChange[]): string[] {
  return changes.flatMap((c) => {
    const lang = c.locale === "ar" ? "Arabic" : "English";
    const w: string[] = [];
    if (c.proposed.title.trim().length > TITLE_IDEAL) w.push(`${lang} title is over ${TITLE_IDEAL} characters; with " | Top Tier" Google may cut it off.`);
    if (c.proposed.description.trim().length > 160) w.push(`${lang} description is over 160 characters; Google may cut it off.`);
    return w;
  });
}

type OverrideTable = Record<string, Record<string, string>>;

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

/** The new seo-overrides.json text: existing entries kept, these pages set, keys sorted, one line per page. */
export function applyOverrides(currentText: string | null, changes: MetaChange[], ref: string): string {
  const table: OverrideTable = currentText?.trim() ? parseOverrides(currentText) : {};
  for (const c of changes) {
    // an H1 set by an earlier change stays unless this change sets a new one
    const h1 = c.proposed.h1?.trim() ?? table[overrideKey(c.path)]?.h1;
    table[overrideKey(c.path)] = { title: c.proposed.title.trim(), description: c.proposed.description.trim(), ...(h1 ? { h1 } : {}), ref };
  }
  return serializeOverrides(table);
}

const mdCell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");

export function pullRequestText(cr: { id: string; title: string; reason: string; changes: MetaChange[]; approvedBy?: string | null }, appUrl?: string) {
  const en = cr.changes.find((c) => c.locale === "en");
  const withH1 = cr.changes.some((c) => c.proposed.h1 !== undefined);
  const title = `SEO: title, description${withH1 ? " and H1" : ""} for ${en?.path ?? cr.changes[0].path}`.replace(", description for", " and description for").slice(0, 120);
  const rows = cr.changes.flatMap((c) => [
    `| ${c.locale.toUpperCase()} | Title | ${mdCell(c.current.title || "–")} | ${mdCell(c.proposed.title)} |`,
    `| ${c.locale.toUpperCase()} | Description | ${mdCell(c.current.description || "–")} | ${mdCell(c.proposed.description)} |`,
    ...(c.proposed.h1 !== undefined ? [`| ${c.locale.toUpperCase()} | H1 | ${mdCell(c.current.h1 || "–")} | ${mdCell(c.proposed.h1)} |`] : []),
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
    `Only \`${OVERRIDES_FILE}\` changes (English and Arabic together). Nothing is live until this pull request is merged;`,
    "after the deploy the dashboard checks both pages and marks the change verified.",
    appUrl ? `\nChange request: ${appUrl.replace(/\/$/, "")}/approvals?cr=${cr.id}` : "",
  ].filter((l) => l !== "").join("\n");
  return { title, body, branch: `seo/cr-${cr.id.slice(0, 8)}`, commitMessage: `${title}\n\nChange request ${cr.id}` };
}

/** What a live page shows, and whether it matches the proposal. */
export function checkLive(html: string, c: MetaChange): { title: string; description: string; h1: string; ok: boolean } {
  const $ = cheerio.load(html);
  const title = $("head title").first().text().trim();
  const description = ($('head meta[name="description"]').attr("content") ?? "").trim();
  const h1 = $("h1").first().text().replace(/\s+/g, " ").trim();
  const ok = title.startsWith(c.proposed.title.trim()) && description === c.proposed.description.trim() &&
    (c.proposed.h1 === undefined || h1 === c.proposed.h1.trim());
  return { title, description, h1, ok };
}
