import { describe, expect, it } from "vitest";
import type { FetchInfo } from "@/lib/audit/analyze";
import { classifyOldUrl, nearDuplicates, urlKey, words } from "@/lib/audit/findings";

const SITE = "https://www.toptiertechservices.com";
const info = (o: Partial<FetchInfo> = {}): FetchInfo =>
  ({ status: 200, finalUrl: `${SITE}/areas/ac-cleaning-services-jumeirah`, redirectChain: [], redirectStatuses: [], responseMs: 100, bytes: 1000, xRobotsTag: null, offsiteRedirect: null, ...o });
const old = { id: "o1", url: `${SITE}/services/ac-cleaning-jumeirah-dubai`, impressions: 40, clicks: 1 };
const live = new Set([urlKey(`${SITE}/areas/ac-cleaning-services-jumeirah`)]);

// Distinct filler so that only the passages we choose are shared between pages.
const filler = (seed: string, n: number) => Array.from({ length: n }, (_, i) => `${seed}${i}`).join(" ");

describe("words", () => {
  it("keeps letters and digits in any script and drops Arabic diacritics", () => {
    expect(words("AC Cleaning, 24/7 — تَنْظِيف المكيفات!")).toEqual(["ac", "cleaning", "24", "7", "تنظيف", "المكيفات"]);
  });
});

describe("nearDuplicates", () => {
  const shared = filler("same", 200);
  it("reports both pages of a pair above the threshold, in the same language only", () => {
    const pages = [
      { id: "a", locale: "en", path: "/areas/a", text: `${shared} ${filler("a", 5)}` },
      { id: "b", locale: "en", path: "/areas/b", text: `${shared} ${filler("b", 5)}` },
      { id: "c", locale: "en", path: "/areas/c", text: filler("c", 200) },
      { id: "d", locale: "ar", path: "/ar/d", text: shared },                    // same words, other language
    ];
    const r = nearDuplicates(pages);
    expect(r.map((d) => [d.page_id, d.similar_to])).toEqual([["a", "/areas/b"], ["b", "/areas/a"]]);
    expect(r[0].similarity).toBeGreaterThan(0.9);
    // its 5 own words, plus the 4 shared words in the passages that run into them
    expect(r[0].unique_words).toBe(9);
  });

  it("ignores pages that only share template text found on many pages", () => {
    const template = filler("menu", 30);
    const pages = Array.from({ length: 60 }, (_, i) => ({ id: `p${i}`, locale: "en", path: `/p${i}`, text: `${template} ${filler(`own${i}x`, 3)}` }));
    expect(nearDuplicates(pages)).toEqual([]);
  });

  it("keeps pages below the threshold", () => {
    const half = filler("half", 100);
    const pages = [
      { id: "a", locale: "en", path: "/a", text: `${half} ${filler("a", 100)}` },
      { id: "b", locale: "en", path: "/b", text: `${half} ${filler("b", 100)}` },
    ];
    expect(nearDuplicates(pages)).toEqual([]);
  });
});

describe("classifyOldUrl", () => {
  it("a single permanent redirect to a sitemap page is info", () => {
    expect(classifyOldUrl(old, info({ redirectChain: [old.url], redirectStatuses: [301], finalUrl: `${SITE}/areas/ac-cleaning-services-jumeirah/` }), live)).toEqual([
      { code: "old_url_impressions", severity: "info", details: { impressions: 40, clicks: 1, to: `${SITE}/areas/ac-cleaning-services-jumeirah/` } },
    ]);
  });

  it("a redirect to a page outside the sitemap is a warning", () => {
    const [i] = classifyOldUrl(old, info({ redirectChain: [old.url], redirectStatuses: [301], finalUrl: `${SITE}/other` }), live);
    expect(i).toMatchObject({ code: "old_url_impressions", severity: "warning", details: { target_in_sitemap: false } });
  });

  it("flags chains and temporary redirects", () => {
    const r = classifyOldUrl(old, info({ redirectChain: [old.url, `${SITE}/services/x`], redirectStatuses: [301, 302] }), live);
    expect(r.map((i) => i.code)).toEqual(["old_url_redirect_chain", "old_url_temporary_redirect"]);
    expect(r[0].details).toMatchObject({ hops: 2, chain: [old.url, `${SITE}/services/x`, `${SITE}/areas/ac-cleaning-services-jumeirah`] });
  });

  it("flags URLs that still load, errors, off-site redirects and fetch failures", () => {
    expect(classifyOldUrl(old, info(), live)[0]).toMatchObject({ code: "old_url_not_redirected", severity: "warning", details: { status: 200 } });
    expect(classifyOldUrl(old, info({ status: 404 }), live)[0]).toMatchObject({ code: "old_url_error", details: { status: 404 } });
    expect(classifyOldUrl(old, info({ status: 0, offsiteRedirect: "https://example.com/" }), live)[0]).toMatchObject({ code: "old_url_error", details: { to: "https://example.com/" } });
    expect(classifyOldUrl(old, null, live, "timeout")[0]).toMatchObject({ code: "old_url_error", details: { error: "timeout", impressions: 40 } });
  });
});
