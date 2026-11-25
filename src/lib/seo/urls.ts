// URL normalisation and page classification for www.toptiertechservices.com (English at the root,
// Arabic under /ar with Arabic slugs). Pure functions: used by the runner and by tests.

export type Locale = "en" | "ar";
export type PageType = "home" | "service" | "sub_service" | "area" | "service_area" | "blog" | "blog_index" | "project" | "static" | "other";

export interface PageRef {
  url: string;       // canonical form: origin + percent-encoded path (+ query), no #fragment
  path: string;      // decoded path, used for display and to match GA4 landing pages
  locale: Locale;
}

export function safeDecode(s: string): string {
  try { return decodeURIComponent(s); } catch { return s; }
}

/** Decoded path without trailing slash (except "/") and without query string. */
export function normalizePath(path: string): string {
  const p = safeDecode(path.split(/[?#]/)[0] || "/");
  const withSlash = p.startsWith("/") ? p : `/${p}`;
  return withSlash.length > 1 ? withSlash.replace(/\/+$/, "") || "/" : withSlash;
}

export function localeOfPath(decodedPath: string): Locale {
  return decodedPath === "/ar" || decodedPath.startsWith("/ar/") ? "ar" : "en";
}

/**
 * Normalises a URL from Search Console or the sitemap. Returns null for URLs on other hosts
 * (Search Console domain properties can report apex/http variants: those are folded onto the site host).
 */
export function toPageRef(raw: string, siteOrigin: string): PageRef | null {
  let u: URL, site: URL;
  try { u = new URL(raw); site = new URL(siteOrigin); } catch { return null; }
  const bare = (h: string) => h.replace(/^www\./, "");
  if (bare(u.hostname) !== bare(site.hostname)) return null;
  // new URL() percent-encodes non-ASCII paths, so Arabic URLs get one canonical (encoded) form either way.
  const encodedPath = new URL(encodeURI(safeDecode(u.pathname)), site.origin).pathname;
  const url = `${site.origin}${encodedPath}${u.search}`;
  const path = normalizePath(u.pathname);
  return { url, path, locale: localeOfPath(path) };
}

const AR_SECTION: Record<string, PageType> = {
  "خدمات": "service", "المناطق": "area", "المدونة": "blog", "مشاريعنا": "project",
};

/** Page type from a decoded path. English paths are exact; Arabic ones are approximate (use the English pair when known). */
export function classifyPath(path: string): PageType {
  const p = normalizePath(path);
  if (p === "/" || p === "/ar") return "home";
  const segments = p.split("/").filter(Boolean);
  if (segments[0] === "ar") {
    const section = AR_SECTION[segments[1] ?? ""];
    if (!section) return "static";
    if (segments.length === 2) return section === "blog" ? "blog_index" : section === "project" ? "project" : "static";
    return section;
  }
  const [section, slug] = segments;
  switch (section) {
    case "services": return slug ? "service" : "static";
    case "areas":
      if (!slug) return "static";
      // service + area pages join both in one slug: /areas/ac-cleaning-services-jumeirah
      return /-services-/.test(slug) ? "service_area" : "area";
    case "blog": return slug ? "blog" : "blog_index";
    case "projects": return "project";
    default: return "static";
  }
}

/** Language of a search query: Arabic script means Arabic. */
export function queryLocale(q: string): Locale {
  return /[؀-ۿݐ-ݿ]/.test(q) ? "ar" : "en";
}
