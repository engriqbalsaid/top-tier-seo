import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { toArabicPath, toEnglishPath, toInternalServicePath, toPublicServicePath } from "@/i18n/slugs";
import { isRetiredSubService, isServiceOfferedInArea, removedPageTarget } from "@/lib/service-area-rules";

// Agents that ask for Markdown (Accept: text/markdown) get the Markdown homepage
// instead of HTML; browsers never send text/markdown, so they are unaffected.
function wantsMarkdown(request: NextRequest): boolean {
  const accept = request.headers.get("accept") ?? "";
  return accept.split(",").some((part) => {
    const [type, ...params] = part.trim().toLowerCase().split(";");
    if (type.trim() !== "text/markdown") return false;
    const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    return !q || Number(q.slice(2)) > 0;
  });
}

// RFC 8288 Link header advertising the machine-readable versions of the site.
function homeLinks(markdownPath: string): string {
  return [
    `<${markdownPath}>; rel="alternate"; type="text/markdown"`,
    `</llms.txt>; rel="describedby"; type="text/plain"`,
    `</.well-known/mcp/server-card.json>; rel="service-desc"; type="application/json"`,
    `</sitemap.xml>; rel="sitemap"; type="application/xml"`,
  ].join(", ");
}

// The homepage (English "/" or Arabic "/ar"): Markdown for agents that ask for
// it, otherwise the normal page, both with the Link header.
function homepage(request: NextRequest, locale: "en" | "ar"): NextResponse {
  const markdownPath = locale === "ar" ? "/index.ar.md" : "/index.md";
  const url = request.nextUrl.clone();
  if (wantsMarkdown(request)) {
    url.pathname = `/api/markdown/${locale}`;
  } else {
    url.pathname = locale === "ar" ? "/ar" : "/en";
  }
  const response = NextResponse.rewrite(url);
  response.headers.set("Link", homeLinks(markdownPath));
  return response;
}

// The one host the site is served on. Requests to the bare domain are redirected in the same
// hop as any path change, so an old URL on the bare domain still needs only one redirect.
const CANONICAL_HOST = "www.toptiertechservices.com";
const BARE_HOST = "toptiertechservices.com";

// Old URLs that match no rule below but still appear in Search Console (misspelt or
// renamed slugs). Decoded paths; each points at the live page that replaced it.
const legacyPaths: Record<string, string> = {
  "/blog/split-ac-leaking-indoor-unit": "/blog/split-ac-leaking-water-indoor-unit",
  "/ar/المدونة/سخان-المياه-يتسرب-من-الأسفل": "/ar/المدونة/سخان-المياه-يتسرب-من-الاسفل",
  "/ar/اعمال-البلاط/تستبدال-واصلاط-البلاط/خدمات": "/ar/استبدال-واصلاح-البلاط/خدمات",
};

const decodePath = (path: string) => {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
};

// Where an old or non-canonical path lives now (encoded), or null when the path is already
// the page's own URL. Every old URL maps straight to its final URL, so each needs one 301.
export function redirectTarget(pathname: string): string | null {
  const legacy = legacyPaths[decodePath(pathname)];
  if (legacy) return encodeURI(legacy);

  if (pathname === "/" || pathname === "/ar" || pathname === "/ar/") return null;

  if (pathname.startsWith("/ar/")) {
    const rest = toInternalServicePath(pathname.slice(3) || "/");
    const decoded = decodePath(rest);
    const english = toEnglishPath(rest);
    // Removed service + area pages and retired sub-services, in any Arabic URL form,
    // go to the matching Arabic location page.
    const [, section, service, area] = english.split("/");
    if (section === "services" && service && area && (!isServiceOfferedInArea(service, area) || isRetiredSubService(service, area))) {
      return encodeURI(`/ar${toArabicPath(removedPageTarget(service, area))}`);
    }
    // English (or mixed) slugs under /ar: the Arabic URL.
    const arabic = toArabicPath(english);
    if (decoded !== arabic) return encodeURI(`/ar${arabic === "/" ? "" : arabic}`) || "/ar";
    return null;
  }

  if (pathname === "/en" || pathname.startsWith("/en/")) return toPublicServicePath(pathname.slice(3) || "/");

  // Removed service + area pages and retired sub-services, in any URL form
  // (/areas/x-services-deira, /services/x-deira-dubai, /services/x-dubai/deira): the page
  // that matches the location (a sibling service page in that area, else the area page).
  const internalPath = toInternalServicePath(pathname);
  const [, section, service, area] = internalPath.split("/");
  if (section === "services" && service && area && (!isServiceOfferedInArea(service, area) || isRetiredSubService(service, area))) {
    const target = removedPageTarget(service, area);
    return target.startsWith("/areas/") ? target : toPublicServicePath(target);
  }

  // Old service URLs (/services/villa-maintenance/...) move to the -dubai URLs, and
  // service + area pages to /areas/<service>-services-<area>. Pages with a standalone URL
  // (see publicPathAliases in src/i18n/slugs.ts) also move from their earlier -dubai URL.
  const publicPath = toPublicServicePath(internalPath);
  return publicPath !== pathname ? publicPath : null;
}

// English lives at the root URLs (unchanged, so existing rankings stay put);
// Arabic lives under /ar with Arabic slugs. Both are served by the app/[lang]
// route tree, which routes by the English slugs:
//   /about            -> rewritten to /en/about
//   /services/x-dubai -> rewritten to /en/services/x (English service URLs end in -dubai)
//   /services/x       -> 301 to /services/x-dubai (the old URL)
//   /ar/من-نحن        -> rewritten to /ar/about
//   /en/...           -> 301 to the clean English URL
//   /ar/about         -> 301 to the Arabic URL (one canonical URL per page)
// All redirects are 301 and land on the final URL in one hop, including from the bare domain.
export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const target = redirectTarget(pathname);
  const host = (request.headers.get("host") ?? "").toLowerCase();

  if (host === BARE_HOST || host === `${BARE_HOST}:443`) {
    const url = request.nextUrl.clone();
    url.protocol = "https:";
    url.host = CANONICAL_HOST;
    url.port = "";
    url.pathname = target ?? pathname;
    return NextResponse.redirect(url, 301);
  }
  if (target) {
    const url = request.nextUrl.clone();
    url.pathname = target;
    return NextResponse.redirect(url, 301);
  }

  if (pathname === "/") return homepage(request, "en");
  if (pathname === "/ar" || pathname === "/ar/") return homepage(request, "ar");

  if (pathname.startsWith("/ar/")) {
    const rest = toInternalServicePath(pathname.slice(3) || "/");
    const english = toEnglishPath(rest);
    if (english === decodePath(rest)) return NextResponse.next();
    const url = request.nextUrl.clone();
    url.pathname = `/ar${english}`;
    return NextResponse.rewrite(url);
  }

  const url = request.nextUrl.clone();
  url.pathname = `/en${toInternalServicePath(pathname)}`;
  return NextResponse.rewrite(url);
}

export const config = {
  // Skip API routes, Next internals and anything with a file extension
  // (sitemap.xml, robots.txt, llms.txt, images, icons).
  matcher: ["/((?!api|_next|.*\\..*).*)"],
};
