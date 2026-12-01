// Title / meta description change requests: validation, the edit to the website's src/i18n/seo-overrides.json,
// the pull request text and the live check. Pure functions (runner-safe, unit-tested).
import * as cheerio from "cheerio";

export const OVERRIDES_FILE = "src/i18n/seo-overrides.json";
// Limits enforced by the website's `npm run i18n:check`. The site adds " | Top Tier" to every title.
export const TITLE_MIN = 10, TITLE_MAX = 70, TITLE_IDEAL = 58;
export const DESC_MIN = 50, DESC_MAX = 170;

export interface MetaText { title: string; description: string }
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
    if (t === c.current.title.trim() && d === c.current.description.trim()) out.push(`${lang}: nothing changes.`);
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

/** The new seo-overrides.json text: existing entries kept, these pages set, keys sorted, stable formatting. */
export function applyOverrides(currentText: string | null, changes: MetaChange[], ref: string): string {
  let table: Record<string, Record<string, string>> = {};
  if (currentText?.trim()) {
    const parsed = JSON.parse(currentText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${OVERRIDES_FILE} is not a JSON object`);
    table = parsed;
  }
  for (const c of changes) {
    table[overrideKey(c.path)] = { title: c.proposed.title.trim(), description: c.proposed.description.trim(), ref };
  }
  const sorted = Object.fromEntries(Object.keys(table).sort().map((k) => [k, table[k]]));
  return `${JSON.stringify(sorted, null, 2)}\n`;
}

const mdCell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");

export function pullRequestText(cr: { id: string; title: string; reason: string; changes: MetaChange[]; approvedBy?: string | null }, appUrl?: string) {
  const en = cr.changes.find((c) => c.locale === "en");
  const title = `SEO: title and description for ${en?.path ?? cr.changes[0].path}`.slice(0, 120);
  const rows = cr.changes.flatMap((c) => [
    `| ${c.locale.toUpperCase()} | Title | ${mdCell(c.current.title || "–")} | ${mdCell(c.proposed.title)} |`,
    `| ${c.locale.toUpperCase()} | Description | ${mdCell(c.current.description || "–")} | ${mdCell(c.proposed.description)} |`,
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
export function checkLive(html: string, c: MetaChange): { title: string; description: string; ok: boolean } {
  const $ = cheerio.load(html);
  const title = $("head title").first().text().trim();
  const description = ($('head meta[name="description"]').attr("content") ?? "").trim();
  const ok = title.startsWith(c.proposed.title.trim()) && description === c.proposed.description.trim();
  return { title, description, ok };
}
