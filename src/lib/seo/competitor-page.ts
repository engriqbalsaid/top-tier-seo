// Fetching and measuring one page of another website (a page that ranks above ours), and our own ranking page the
// same way so the two compare fairly. Only public http(s) pages on named hosts are fetched; robots.txt is checked by
// the caller. The text is used only to compare topics: it is untrusted data and is never copied to the website.
import * as cheerio from "cheerio";
import { analyzePage, type FetchInfo } from "@/lib/audit/analyze";
import { bareDomain } from "@/lib/moz/client";

export const CRAWLER_AGENT = "TopTierSEO-Audit/1.0 (+https://seo.toptiertechservices.com)";
const MAX_BYTES = 2 * 1024 * 1024;

/** Hosts we never fetch: IP addresses, localhost and internal names (the URLs come from Google, but be safe). */
export function isPublicHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, "");
  if (!h.includes(".") || h.startsWith("[") || /^[\d.]+$/.test(h) || /^[0-9a-f:]+$/.test(h)) return false;
  return !/(^|\.)(localhost|local|internal|intranet|lan|home|corp|localdomain|arpa)$/.test(h);
}

export interface FetchedPage { status: number; finalUrl: string; html: string | null; responseMs: number; bytes: number }

/** Fetches a page, following up to 5 redirects (each to a public http(s) host). HTML only; at most 2 MB. */
export async function fetchExternalPage(url: string, o: { fetchImpl: typeof fetch; signal: AbortSignal; timeoutMs?: number }): Promise<FetchedPage> {
  let current = url;
  for (let hop = 0; hop <= 5; hop++) {
    const u = new URL(current);
    if (!/^https?:$/.test(u.protocol) || !isPublicHost(u.hostname)) throw new Error(`Not a public web address: ${u.hostname}`);
    const started = Date.now();
    const res = await o.fetchImpl(u, {
      redirect: "manual",
      headers: { "user-agent": CRAWLER_AGENT, accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5", "accept-language": "en,ar;q=0.8" },
      signal: AbortSignal.any([o.signal, AbortSignal.timeout(o.timeoutMs ?? 20_000)]),
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      current = new URL(res.headers.get("location")!, current).href;
      continue;
    }
    const isHtml = (res.headers.get("content-type") ?? "").includes("html");
    const buf = isHtml && res.status < 400 ? Buffer.from(await res.arrayBuffer()) : Buffer.alloc(0);
    return { status: res.status, finalUrl: current, html: buf.length ? buf.subarray(0, MAX_BYTES).toString("utf8") : null,
      responseMs: Date.now() - started, bytes: buf.length };
  }
  throw new Error("Too many redirects");
}

export interface MeasuredPage {
  title: string | null; meta_description: string | null; h1: string | null; headings: { level: number; text: string }[];
  word_count: number; faq_count: number; schema_types: string[]; images_total: number; images_missing_alt: number;
  internal_links: number; external_links: number; modified_on: string | null; text_excerpt: string;
}

const isoDay = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) || d.getUTCFullYear() < 2000 ? null : d.toISOString().slice(0, 10);
};

/** Measures one page: the same title / headings / text extraction as our technical audit, plus FAQs, links and dates. */
export function measurePage(html: string, finalUrl: string, locale: "en" | "ar"): MeasuredPage {
  const origin = new URL(finalUrl).origin;
  const info: FetchInfo = { status: 200, finalUrl, redirectChain: [], responseMs: 0, bytes: html.length, xRobotsTag: null, offsiteRedirect: null };
  const a = analyzePage(html, { url: finalUrl, locale, page_type: "service" }, info, origin);
  const $ = cheerio.load(html);

  // FAQs: questions in FAQPage structured data; otherwise headings or <summary> lines that ask a question
  let schemaQuestions = 0, modified: string | null = null;
  const walk = (v: unknown) => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!v || typeof v !== "object") return;
    const o = v as Record<string, unknown>;
    const t = o["@type"];
    if (t === "Question" || (Array.isArray(t) && t.includes("Question"))) schemaQuestions++;
    modified ??= isoDay(o.dateModified);
    for (const k of ["@graph", "mainEntity", "hasPart"]) if (o[k]) walk(o[k]);
  };
  $('script[type="application/ld+json"]').each((_, el) => { try { walk(JSON.parse($(el).text())); } catch { /* counted by the audit */ } });
  const asked = $("h2, h3, h4, summary, dt").map((_, el) => $(el).text().replace(/\s+/g, " ").trim()).get()
    .filter((t) => /[?؟]$/.test(t) && t.length <= 200).length;
  modified ??= isoDay($('meta[property="article:modified_time"]').attr("content")) ?? isoDay($('meta[property="og:updated_time"]').attr("content"));

  const host = bareDomain(new URL(finalUrl).hostname);
  const external = new Set<string>();
  $("a[href]").each((_, el) => {
    try {
      const u = new URL($(el).attr("href") ?? "", finalUrl);
      if (/^https?:$/.test(u.protocol) && bareDomain(u.hostname) !== host) external.add(bareDomain(u.hostname));
    } catch { /* ignore bad links */ }
  });

  return {
    title: a.audit.title?.slice(0, 300) ?? null,
    meta_description: a.audit.meta_description?.slice(0, 500) ?? null,
    h1: a.audit.h1[0]?.slice(0, 300) ?? null,
    headings: a.content.headings.map((h) => ({ level: h.level, text: h.text.slice(0, 200) })),
    word_count: a.audit.word_count,
    faq_count: Math.max(schemaQuestions, asked),
    schema_types: a.audit.schema_types.slice(0, 30),
    images_total: a.audit.images_total,
    images_missing_alt: a.audit.images_missing_alt,
    internal_links: a.audit.internal_links_out,
    external_links: external.size,
    modified_on: modified,
    text_excerpt: a.content.text.slice(0, 8000),
  };
}
