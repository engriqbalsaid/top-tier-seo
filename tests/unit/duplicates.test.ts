import { describe, expect, it } from "vitest";
import { pickPages } from "@/lib/runner/jobs/auto-optimize";
import { duplicatePairs, mergeAdvice, mergePlans, urlWords, type DupPage } from "@/lib/seo/duplicates";

const SITE = "https://www.toptiertechservices.com";
const page = (id: string, path: string, o: Partial<DupPage> = {}): DupPage => ({
  id, path, url: SITE + encodeURI(path), locale: /^\/ar(\/|$)/.test(path) ? "ar" : "en", in_sitemap: true,
  redirect_target_id: null, near_duplicate_of: [], google_canonical: null, ...o,
});

describe("urlWords", () => {
  it("keeps only the words that say what a page is about", () => {
    expect(urlWords("/areas/ac-cleaning-services-jumeirah")).toEqual(["ac", "cleaning", "jumeirah"]);
    expect(urlWords("/services/ac-cleaning-jumeirah-dubai")).toEqual(["ac", "cleaning", "jumeirah"]);
    expect(urlWords("/ar/المناطق/تنظيف-المكيفات-في-جميرا")).toEqual(urlWords("/ar/خدمات/تنظيف-المكيفات/جميرا"));
    expect(urlWords(encodeURI("/ar/خدمات/تنظيف-المكيفات"))).toEqual(["المكيفات", "تنظيف"].sort());
    expect(urlWords("/blog/ac-cleaning")).not.toEqual(urlWords("/services/ac-cleaning"));
  });
});

describe("duplicatePairs", () => {
  it("finds pages that are the same under different URLs, with the evidence", () => {
    const pages = [
      page("live", "/areas/ac-cleaning-services-jumeirah"),
      page("old", "/services/ac-cleaning/jumeirah", { in_sitemap: false, redirect_target_id: "live" }),
      page("twin", "/areas/villa-painting-jumeirah", { near_duplicate_of: ["/areas/ac-cleaning-services-jumeirah"] }),
      page("canon", "/services/ac-maintenance-dubai", { google_canonical: `${SITE}/areas/ac-cleaning-services-jumeirah/` }),
      page("other", "/services/plumbing-dubai"),
      page("ar", "/ar/المناطق/تنظيف-المكيفات-في-جميرا"),
    ];
    expect(duplicatePairs(pages)).toEqual([
      { a: "live", b: "old", reasons: ["same_destination", "same_url_words"] },
      { a: "live", b: "twin", reasons: ["near_duplicate"] },
      { a: "live", b: "canon", reasons: ["google_canonical"] },
    ]);
  });

  it("leaves genuinely different pages, other languages and home pages alone", () => {
    expect(duplicatePairs([page("a", "/services/ac-repair-dubai"), page("b", "/blog/ac-repair-cost")])).toEqual([]);
    expect(duplicatePairs([page("a", "/"), page("b", "/services")])).toEqual([]);
    expect(duplicatePairs([page("a", "/services/ac-cleaning"), page("b", "/ar/services/ac-cleaning")])).toEqual([]);
  });
});

describe("mergePlans", () => {
  it("keeps the live page old URLs end on and says what to do with each duplicate", () => {
    const pages = [
      page("old", "/services/ac-cleaning/jumeirah", { in_sitemap: false, redirect_target_id: "live" }),
      page("chain", "/services/ac-cleaning-dubai/jumeirah", { in_sitemap: false, redirect_target_id: "elsewhere" }),
      page("live", "/areas/ac-cleaning-services-jumeirah"),
      page("twin", "/services/ac-cleaning-jumeirah-dubai"),
    ];
    const plans = mergePlans(pages, duplicatePairs(pages), new Map([["old", 300], ["live", 100], ["twin", 200], ["chain", 5]]));
    expect(plans).toHaveLength(1);
    expect(plans[0].keep.path).toBe("/areas/ac-cleaning-services-jumeirah");
    expect(plans[0].steps.map((s) => [s.path, s.action])).toEqual([
      ["/services/ac-cleaning/jumeirah", "already_redirects"],
      ["/services/ac-cleaning-jumeirah-dubai", "merge_live"],
      ["/services/ac-cleaning-dubai/jumeirah", "redirect_old_url"],
    ]);
    expect(mergeAdvice(plans[0].steps[1], plans[0].keep.path)).toMatch(/301 it to \/areas\/ac-cleaning-services-jumeirah/);
  });
});

describe("automation and duplicates", () => {
  it("does not rewrite the title of a duplicate page", () => {
    const s = (id: string, failed: string[]) => ({ page_id: id, path: `/${id}`, locale: "en", score: 40, impressions: 500, failed });
    expect(pickPages([s("dup", ["focus_not_in_title", "duplicate_content"]), s("ok", ["focus_not_in_title", "cannibalized"])], 70, new Set())
      .map((p) => p.page_id)).toEqual(["ok"]);
  });
});
