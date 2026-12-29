// Brand mentions from Firehose (by Ahrefs): pages Ahrefs' crawler finds that newly mention one of our websites.
// Pure functions shared by the runner job (src/lib/runner/jobs/brand-mentions.ts) and the dashboard; no server-only
// imports. API: https://docs.firehose.com (base https://api.firehose.com, rules on a tap, SSE match stream).

export const FIREHOSE_BASE = "https://api.firehose.com";
/** Our rules carry this tag plus the website's id, so the job finds and updates its own rules and leaves others alone. */
export const RULE_TAG_PREFIX = "top-tier-seo-portal:";
/** The tap the job uses when FIREHOSE_API_KEY is a management key (fhm_…). */
export const PORTAL_TAP_NAME = "Top Tier SEO portal";

export interface MentionSite { id: string; short_name: string; domain: string; brand_names: string[] }

export const ruleTag = (siteId: string) => `${RULE_TAG_PREFIX}${siteId}`;
export const siteIdOfTag = (tag: unknown) =>
  typeof tag === "string" && tag.startsWith(RULE_TAG_PREFIX) ? tag.slice(RULE_TAG_PREFIX.length) : null;

/**
 * The names worth searching for: distinctive brand names (three words or more, or one long word such as
 * "rapidplumbersdubai") and the domain. Short generic names like "Top Tier" or "AC Experts" would match thousands of
 * unrelated pages, and every match is billed, so they are left out.
 */
export function mentionTerms(site: MentionSite): string[] {
  const terms = new Map<string, string>();
  const add = (t: string) => { const v = t.trim().replace(/\s+/g, " "); if (v) terms.set(v.toLowerCase(), v); };
  for (const name of site.brand_names ?? []) {
    const words = name.trim().split(/\s+/);
    if (words.length >= 3 || (words.length === 1 && words[0].length >= 12)) add(name);
  }
  if (site.domain) add(site.domain.toLowerCase());
  return [...terms.values()];
}

const phrase = (t: string) => `"${t.replace(/[\\"]/g, "\\$&")}"`;
const escapeDomain = (d: string) => d.replace(/[^a-z0-9.-]/g, "");

/**
 * The Lucene rule for one website: newly added page text or the title mentions one of its names, on any website
 * except its own. The default field is `added` (text inserted since the last crawl), so a page is matched when the
 * mention appears, not on every recrawl.
 */
export function mentionRule(site: MentionSite): string | null {
  const terms = mentionTerms(site);
  if (!terms.length) return null;
  const any = terms.flatMap((t) => [phrase(t), `title:${phrase(t)}`]).join(" OR ");
  return `(${any}) AND NOT domain:*${escapeDomain(site.domain.toLowerCase())}`;
}

// ----------------------------------------------------------------- SSE

export interface SseEvent { event: string; data: string; id: string | null }

/** Incremental Server-Sent Events parser: feed() text as it arrives, get the complete events back. */
export class SseParser {
  private buffer = "";
  private event = "";
  private data: string[] = [];
  private id: string | null = null;
  /** The id of the last event received (resend it as Last-Event-ID to resume). */
  lastId: string | null = null;

  feed(chunk: string): SseEvent[] {
    this.buffer += chunk;
    const out: SseEvent[] = [];
    let nl: number;
    while ((nl = this.buffer.search(/\r\n|\r|\n/)) >= 0) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + (this.buffer.startsWith("\r\n", nl) ? 2 : 1));
      if (line === "") {
        if (this.event || this.data.length) {
          if (this.id !== null) this.lastId = this.id;
          out.push({ event: this.event || "message", data: this.data.join("\n"), id: this.id });
        }
        this.event = ""; this.data = []; this.id = null;
        continue;
      }
      if (line.startsWith(":")) continue;                       // comment / keep-alive
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
      if (field === "event") this.event = value;
      else if (field === "data") this.data.push(value);
      else if (field === "id" && !value.includes("\0")) this.id = value;
    }
    return out;
  }
}

// ----------------------------------------------------------------- matches

export interface FirehoseDocument {
  url?: string; title?: string; publish_time?: string; language?: string; domain_rating?: number;
  page_category?: string[]; page_types?: string[]; markdown?: string;
  diff?: { chunks?: { typ?: string; text?: string }[] };
}
export interface FirehoseUpdate { tap_id?: string; query_id?: string; matched_at?: string; document?: FirehoseDocument }

export interface MentionRow {
  company_id: string; url: string; domain: string; title: string | null; snippet: string | null; language: string | null;
  domain_rating: number | null; page_category: string[]; published_at: string | null; matched_at: string; links_to_site: boolean | null;
}

const clip = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 1).trimEnd()}…`);
const validDate = (s: unknown) => (typeof s === "string" && !Number.isNaN(Date.parse(s)) ? new Date(s).toISOString() : null);

/** About 300 characters of the added text around the first mention (the page title when the text has none). */
export function mentionSnippet(doc: FirehoseDocument, terms: string[]): string | null {
  const lower = terms.map((t) => t.toLowerCase());
  for (const c of doc.diff?.chunks ?? []) {
    if (c.typ && c.typ !== "ins") continue;
    const text = (c.text ?? "").replace(/\s+/g, " ").trim();
    const i = lower.map((t) => text.toLowerCase().indexOf(t)).filter((n) => n >= 0).sort((a, b) => a - b)[0];
    if (i === undefined) continue;
    const start = Math.max(0, i - 140);
    return clip(`${start > 0 ? "…" : ""}${text.slice(start, i + 160).trim()}`, 320);
  }
  return null;
}

/** Whether the page links to the website: true / false from the page's Markdown, null when it was not sent. */
export function linksToSite(doc: FirehoseDocument, domain: string): boolean | null {
  if (typeof doc.markdown !== "string" || !doc.markdown) return null;
  const host = domain.toLowerCase().replace(/[.]/g, "\\.");
  return new RegExp(`\\]\\(\\s*<?https?://([a-z0-9-]+\\.)*${host}(?=[/:?#)>\\s]|$)`, "i").test(doc.markdown)
    || new RegExp(`href=["']https?://([a-z0-9-]+\\.)*${host}(?=[/:?#"'])`, "i").test(doc.markdown);
}

/** One match → a mention row for its website, or null (no usable URL, or the website's own page). */
export function mentionFromUpdate(u: FirehoseUpdate, site: MentionSite, now: Date): MentionRow | null {
  const doc = u.document ?? {};
  let url: URL;
  try { url = new URL(String(doc.url ?? "")); } catch { return null; }
  if (!/^https?:$/.test(url.protocol)) return null;
  const domain = url.hostname.toLowerCase().replace(/^www\./, "");
  const own = site.domain.toLowerCase();
  if (domain === own || domain.endsWith(`.${own}`)) return null;
  const dr = Number(doc.domain_rating);
  return {
    company_id: site.id,
    url: clip(url.href, 2000),
    domain: clip(domain, 255),
    title: doc.title ? clip(doc.title.replace(/\s+/g, " ").trim(), 300) : null,
    snippet: mentionSnippet(doc, mentionTerms(site)),
    language: typeof doc.language === "string" ? doc.language.slice(0, 20) : null,
    domain_rating: Number.isFinite(dr) && dr >= 0 && dr <= 100 ? Math.round(dr) : null,
    page_category: Array.isArray(doc.page_category) ? doc.page_category.filter((c) => typeof c === "string").slice(0, 10).map((c) => c.slice(0, 100)) : [],
    published_at: validDate(doc.publish_time),
    matched_at: validDate(u.matched_at) ?? now.toISOString(),
    links_to_site: linksToSite(doc, site.domain),
  };
}

/** Lists in API responses: a bare array or {data: [...]} / {<key>: [...]}. */
export function listOf<T>(body: unknown, key: string): T[] {
  if (Array.isArray(body)) return body as T[];
  const o = (body ?? {}) as Record<string, unknown>;
  for (const k of ["data", key, "items", "results"]) if (Array.isArray(o[k])) return o[k] as T[];
  return [];
}
