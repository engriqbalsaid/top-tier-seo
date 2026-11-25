import { XMLParser } from "fast-xml-parser";
import { classifyPath, toPageRef, type Locale, type PageType } from "./urls";

export interface SitemapUrl { loc: string; alternates: { hreflang: string; href: string }[] }
export type ParsedSitemap = { kind: "index"; sitemaps: string[] } | { kind: "urlset"; urls: SitemapUrl[] };

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "",
  removeNSPrefix: true,
  isArray: (name) => ["url", "sitemap", "link"].includes(name),
  processEntities: true,
});

/** Parses a sitemap or sitemap index (with xhtml:link hreflang alternates). */
export function parseSitemap(xml: string): ParsedSitemap {
  const doc = parser.parse(xml) as {
    sitemapindex?: { sitemap?: { loc?: string }[] };
    urlset?: { url?: { loc?: string; link?: { rel?: string; hreflang?: string; href?: string }[] }[] };
  };
  if (doc.sitemapindex) {
    return { kind: "index", sitemaps: (doc.sitemapindex.sitemap ?? []).map((s) => String(s.loc ?? "").trim()).filter(Boolean) };
  }
  if (doc.urlset) {
    return {
      kind: "urlset",
      urls: (doc.urlset.url ?? []).filter((u) => u.loc).map((u) => ({
        loc: String(u.loc).trim(),
        alternates: (u.link ?? [])
          .filter((l) => l.rel === "alternate" && l.hreflang && l.href)
          .map((l) => ({ hreflang: String(l.hreflang), href: String(l.href).trim() })),
      })),
    };
  }
  throw new Error("Not a sitemap: expected <urlset> or <sitemapindex>");
}

export interface SitemapEntry {
  url: string;
  path: string;
  locale: Locale;
  page_type: PageType;
  alternate_url: string | null;
}

/**
 * Turns sitemap URLs into page inventory entries. The English counterpart of each page (from hreflang)
 * decides the page type of both languages, since English paths classify exactly.
 */
export function sitemapEntries(urls: SitemapUrl[], siteOrigin: string): SitemapEntry[] {
  const out = new Map<string, SitemapEntry>();
  for (const u of urls) {
    const ref = toPageRef(u.loc, siteOrigin);
    if (!ref) continue;
    const other = ref.locale === "en" ? "ar" : "en";
    const altRaw = u.alternates.find((a) => a.hreflang.toLowerCase().startsWith(other))?.href;
    const alt = altRaw ? toPageRef(altRaw, siteOrigin) : null;
    const englishPath = ref.locale === "en" ? ref.path : alt?.path;
    out.set(ref.url, {
      ...ref,
      page_type: classifyPath(englishPath ?? ref.path),
      alternate_url: alt && alt.url !== ref.url ? alt.url : null,
    });
  }
  return [...out.values()];
}
