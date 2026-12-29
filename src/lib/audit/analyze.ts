// Turns one crawled HTML page into audit fields, internal links, visible text and page-level issues.
// Pure (no network), so every rule is unit-tested. Site-wide checks (duplicates, orphans, hreflang reciprocity,
// broken internal links) are computed in the database across pages.
import { createHash } from "node:crypto";
import * as cheerio from "cheerio";
import { toPageRef, type Locale } from "@/lib/seo/urls";

export type Severity = "critical" | "warning" | "info";
export interface Issue { code: string; severity: Severity; details?: Record<string, unknown> }
export interface PageLink { target_url: string; anchor_text: string; nofollow: boolean }

export interface FetchInfo {
  status: number;
  finalUrl: string;
  redirectChain: string[];        // URLs visited before the final one
  redirectStatuses?: number[];    // HTTP status of each redirect in redirectChain (301, 308, 302…)
  responseMs: number;
  bytes: number;
  xRobotsTag: string | null;
  offsiteRedirect: string | null; // a redirect to another host (not followed)
}

export interface PageMeta { url: string; locale: Locale; page_type: string }

/** Plain-language explanation and fix for each issue code (shown on the Technical audit page). */
export const ISSUE_INFO: Record<string, { title: string; fix: string }> = {
  fetch_failed: { title: "Page could not be fetched", fix: "Check the page loads; the server may be down, slow or blocking the crawler." },
  http_error: { title: "Page returns an error (4xx/5xx)", fix: "Restore the page or redirect it, and remove it from the sitemap." },
  redirect_offsite: { title: "Redirects to another website", fix: "Sitemap URLs should not leave the site; fix the redirect or remove the URL from the sitemap." },
  redirected: { title: "Sitemap URL redirects", fix: "List the final URL in the sitemap and update internal links to it." },
  redirect_chain: { title: "Redirect chain (more than one hop)", fix: "Point the first URL straight to the final one." },
  noindex: { title: "Page blocks indexing (noindex)", fix: "Remove noindex if the page should appear in Google, or remove it from the sitemap." },
  canonical_missing: { title: "No canonical tag", fix: "Add <link rel=\"canonical\"> pointing to the page's own URL." },
  canonical_other: { title: "Canonical points to another URL", fix: "Make sure this is intended; otherwise point the canonical to the page itself." },
  title_missing: { title: "Missing title", fix: "Add a unique title of 30–60 characters with the main service and Dubai." },
  title_too_long: { title: "Title longer than 65 characters", fix: "Shorten it so Google does not cut it off; keep the keyword near the start." },
  title_too_short: { title: "Title shorter than 20 characters", fix: "Describe the service and location in the title." },
  meta_missing: { title: "Missing meta description", fix: "Add a 120–160 character description with a clear call to action." },
  meta_too_long: { title: "Meta description longer than 165 characters", fix: "Shorten it to about 155 characters." },
  meta_too_short: { title: "Meta description shorter than 70 characters", fix: "Expand it with the benefit and a call to action." },
  h1_missing: { title: "No H1 heading", fix: "Add one H1 that names the page's main topic." },
  h1_multiple: { title: "More than one H1", fix: "Keep one H1; use H2/H3 for sections." },
  hreflang_missing: { title: "No hreflang link to the other language", fix: "Add hreflang alternates (en-AE / ar-AE / x-default) linking the English and Arabic versions." },
  hreflang_xdefault_missing: { title: "No x-default hreflang", fix: "Add hreflang=\"x-default\" pointing to the English page." },
  lang_mismatch: { title: "HTML language or direction does not match the page", fix: "Arabic pages need lang=\"ar\" and dir=\"rtl\"; English pages lang=\"en\"." },
  thin_content: { title: "Very little text (under 250 words)", fix: "Add useful, specific content: what is included, prices, areas served, FAQs." },
  near_duplicate: { title: "Near-duplicate of another page", fix: "Most of the text is the same as another page in the same language (5-word passages compared). Rewrite it with facts specific to this page, or merge the two pages and redirect one." },
  google_canonical_other: { title: "Google chose a different canonical", fix: "Search Console's URL Inspection says Google treats this page as a duplicate or picked another URL as canonical. Make the content clearly distinct, link to the page internally, or redirect it to the page Google chose." },
  google_prefers_old_url: { title: "Google still prefers this page's old URL (redirects correctly)", fix: "Nothing to fix on the site: the URL Google chose is this page's old address, and it sends one permanent redirect here. Google moves to the new URL as it recrawls the old one. Search Console > Pages > \"Duplicate, Google chose different canonical than user\" > Validate fix, and URL Inspection > Request indexing for the new URL, speed this up." },
  old_url_impressions: { title: "Old URL still shown in Google (redirects correctly)", fix: "Nothing to fix on the site: the old URL redirects in one permanent hop. Google moves the impressions to the new page as it recrawls; Search Console > Pages > Validate fix can speed this up." },
  old_url_not_redirected: { title: "Old URL still shown in Google and not redirected", fix: "This URL is not in the sitemap but still loads (HTTP 200), so it competes with the current page. Add a 301 redirect to the current page." },
  old_url_error: { title: "Old URL still shown in Google returns an error", fix: "Searchers land on an error page. Add a 301 redirect to the closest current page." },
  old_url_redirect_chain: { title: "Old URL redirects through more than one hop", fix: "Point the old URL straight to the final page with a single 301." },
  old_url_temporary_redirect: { title: "Old URL uses a temporary redirect (302/307)", fix: "Use a permanent 301 so Google moves the URL's signals to the new page." },
  images_missing_alt: { title: "Images without alt text", fix: "Describe each meaningful image in its alt attribute (in the page's language)." },
  raw_link_markup: { title: "Link markup visible as text", fix: "Visitors see \"[[text|/path]]\" instead of a link: the website shows this text without link support. Render it with renderRichText or remove the markup." },
  schema_invalid: { title: "Structured data (JSON-LD) cannot be read", fix: "Fix the JSON syntax; test with Google's Rich Results Test." },
  schema_missing: { title: "No structured data", fix: "Add LocalBusiness / Service / FAQPage JSON-LD as appropriate." },
  slow_response: { title: "Slow server response (over 1.5 s)", fix: "Check caching and hosting; slow responses hurt crawling and Core Web Vitals." },
  large_html: { title: "Very large HTML (over 600 KB)", fix: "Reduce inline data and markup; large pages load slowly on mobile." },
};

const sameUrl = (a: string, b: string) => a.replace(/\/$/, "") === b.replace(/\/$/, "");

/** Technical-audit issues a new title or meta description fixes, and the content check each one maps to. */
export const META_ISSUE_CHECKS: Record<string, string> = {
  title_missing: "title_length", title_too_long: "title_length", title_too_short: "title_length",
  meta_missing: "meta_length", meta_too_long: "meta_length", meta_too_short: "meta_length",
};

function schemaTypes(raw: string[]): { types: string[]; invalid: number } {
  const types = new Set<string>();
  let invalid = 0;
  const walk = (v: unknown) => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      const t = o["@type"];
      if (typeof t === "string") types.add(t);
      if (Array.isArray(t)) t.forEach((x) => typeof x === "string" && types.add(x));
      if (o["@graph"]) walk(o["@graph"]);
    }
  };
  for (const r of raw) {
    try { walk(JSON.parse(r)); } catch { invalid++; }
  }
  return { types: [...types].sort(), invalid };
}

/** `bilingual`: the website is published in English and Arabic, so each page should link its other-language version. */
export function analyzePage(html: string, page: PageMeta, fetch: FetchInfo, siteOrigin: string, o: { bilingual?: boolean } = {}) {
  const $ = cheerio.load(html);
  const issues: Issue[] = [];
  const add = (code: string, severity: Severity, details?: Record<string, unknown>) => issues.push({ code, severity, details });

  // ---------------------------------------------------------------- head
  const title = $("head > title").first().text().trim() || null;
  const meta = $('meta[name="description"]').attr("content")?.trim() || null;
  const robotsMeta = ($('meta[name="robots"]').attr("content") ?? "").toLowerCase();
  const robots = [robotsMeta, (fetch.xRobotsTag ?? "").toLowerCase()].filter(Boolean).join(", ") || null;
  const canonicalRaw = $('link[rel="canonical"]').attr("href");
  const canonical = canonicalRaw ? toPageRef(new URL(canonicalRaw, fetch.finalUrl).href, siteOrigin)?.url ?? new URL(canonicalRaw, fetch.finalUrl).href : null;
  const hreflang: Record<string, string> = {};
  $('link[rel="alternate"][hreflang]').each((_, el) => {
    const h = $(el).attr("hreflang"), href = $(el).attr("href");
    if (h && href) {
      try { hreflang[h] = toPageRef(new URL(href, fetch.finalUrl).href, siteOrigin)?.url ?? href; } catch { /* ignore bad href */ }
    }
  });
  const htmlLang = ($("html").attr("lang") ?? "").toLowerCase() || null;
  const htmlDir = ($("html").attr("dir") ?? "").toLowerCase() || null;
  const schema = schemaTypes($('script[type="application/ld+json"]').map((_, el) => $(el).text()).get());

  // ---------------------------------------------------------------- body
  const images = $("body img");
  // alt="" correctly marks a decorative image, so only images with no alt attribute at all count as missing
  const imagesMissingAlt = images.filter((_, el) => $(el).attr("alt") === undefined).length;
  const h1 = $("h1").map((_, el) => $(el).text().replace(/\s+/g, " ").trim()).get().filter(Boolean);
  const headings = $("h2, h3").map((_, el) => ({ level: Number(el.tagName.slice(1)), text: $(el).text().replace(/\s+/g, " ").trim() })).get()
    .filter((h) => h.text).slice(0, 80);

  const links = new Map<string, PageLink>();
  $("a[href]").each((_, el) => {
    const href = $(el).attr("href") ?? "";
    if (!href || href.startsWith("#") || /^(mailto|tel|javascript|whatsapp):/i.test(href)) return;
    let abs: string;
    try { abs = new URL(href, fetch.finalUrl).href; } catch { return; }
    const ref = toPageRef(abs.split("#")[0], siteOrigin);
    if (!ref || links.has(ref.url)) return;
    links.set(ref.url, {
      target_url: ref.url,
      anchor_text: ($(el).text() || $(el).attr("aria-label") || $(el).find("img").attr("alt") || "").replace(/\s+/g, " ").trim().slice(0, 300),
      nofollow: /\bnofollow\b/i.test($(el).attr("rel") ?? ""),
    });
  });

  const main = $("main").length ? $("main").first().clone() : $("body").clone();
  main.find("script, style, noscript, svg, template, iframe, header, nav, footer").remove();
  // put a space between elements so "<h1>A</h1><p>B</p>" reads "A B", not "AB"
  const text = cheerio.load(`<div>${(main.html() ?? "").replace(/></g, "> <")}</div>`).text().replace(/\s+/g, " ").trim();
  // The website's link markup must never reach visitors as text.
  const rawMarkup = text.match(/\[\[[^\]]{1,120}\|[^\]]{1,200}\]\]/g);
  if (rawMarkup) add("raw_link_markup", "warning", { count: rawMarkup.length, sample: rawMarkup[0].slice(0, 160) });
  const wordCount = text ? text.split(" ").filter((w) => /[\p{L}\p{N}]/u.test(w)).length : 0;

  // ---------------------------------------------------------------- rules
  if (fetch.redirectChain.length > 0) add("redirected", "warning", { from: page.url, to: fetch.finalUrl });
  if (fetch.redirectChain.length > 1) add("redirect_chain", "warning", { hops: fetch.redirectChain.length, chain: [...fetch.redirectChain, fetch.finalUrl] });
  const indexable = !/\bnoindex\b/.test(robots ?? "");
  if (!indexable) add("noindex", "critical", { robots });
  if (!canonical) add("canonical_missing", "warning");
  else if (!sameUrl(canonical, toPageRef(fetch.finalUrl, siteOrigin)?.url ?? fetch.finalUrl)) add("canonical_other", "warning", { canonical });
  if (!title) add("title_missing", "critical");
  else if (title.length > 65) add("title_too_long", "info", { length: title.length });
  else if (title.length < 20) add("title_too_short", "info", { length: title.length });
  if (!meta) add("meta_missing", "warning");
  else if (meta.length > 165) add("meta_too_long", "info", { length: meta.length });
  else if (meta.length < 70) add("meta_too_short", "info", { length: meta.length });
  if (h1.length === 0) add("h1_missing", "warning");
  else if (h1.length > 1) add("h1_multiple", "info", { count: h1.length });
  const other = page.locale === "en" ? "ar" : "en";
  if (o.bilingual !== false) {
    if (!Object.keys(hreflang).some((k) => k.toLowerCase().startsWith(other))) add("hreflang_missing", "warning");
    else if (!hreflang["x-default"]) add("hreflang_xdefault_missing", "info");
  }
  if (page.locale === "ar" ? !(htmlLang?.startsWith("ar") && htmlDir === "rtl") : !htmlLang?.startsWith("en")) {
    add("lang_mismatch", "warning", { lang: htmlLang, dir: htmlDir });
  }
  if (wordCount < 250 && page.page_type !== "home") add("thin_content", "warning", { words: wordCount });
  if (imagesMissingAlt > 0) add("images_missing_alt", "info", { count: imagesMissingAlt, of: images.length });
  if (schema.invalid > 0) add("schema_invalid", "warning", { blocks: schema.invalid });
  else if (schema.types.length === 0) add("schema_missing", "info");
  if (fetch.responseMs > 1500) add("slow_response", "info", { ms: fetch.responseMs });
  if (fetch.bytes > 600_000) add("large_html", "info", { kb: Math.round(fetch.bytes / 1024) });

  return {
    audit: {
      http_status: fetch.status, final_url: fetch.finalUrl, redirect_chain: fetch.redirectChain, response_ms: fetch.responseMs,
      html_bytes: fetch.bytes, indexable, robots, canonical_url: canonical, title, meta_description: meta, h1, word_count: wordCount,
      html_lang: htmlLang, html_dir: htmlDir, hreflang, schema_types: schema.types, images_total: images.length,
      images_missing_alt: imagesMissingAlt, internal_links_out: links.size,
      content_hash: createHash("sha1").update(text).digest("hex"),
    },
    links: [...links.values()],
    content: { text: text.slice(0, 30_000), headings },
    issues,
  };
}
