import { describe, expect, it } from "vitest";
import { filterSites, groupSites, siteTotals, type LinkPageRow, type SiteFilters } from "@/lib/seo/competitor-links";
import { brandOf, placementFor, placementType } from "@/lib/seo/link-placement";

describe("where to post", () => {
  it("guesses the kind of site from its address and title", () => {
    const cases: [string, string, string | null, string][] = [
      ["yellowpages.ae", "https://www.yellowpages.ae/company/rival-ac", null, "directory"],
      ["uae-biz.com", "https://uae-biz.com/listing/123-rival", "Rival AC - phone number", "directory"],
      ["trustpilot.com", "https://www.trustpilot.com/review/rival.ae", null, "review"],
      ["gulfnews.com", "https://gulfnews.com/uae/ac-tips-1.123", null, "article"],
      ["homeblog.ae", "https://homeblog.ae/2025/05/best-ac-companies", "10 best AC companies in Dubai", "article"],
      ["reddit.com", "https://www.reddit.com/r/dubai/comments/x", null, "forum"],
      ["expatwoman.com", "https://www.expatwoman.com/forum/ac", null, "forum"],
      ["facebook.com", "https://www.facebook.com/rival", null, "social"],
      ["linkedin.com", "https://www.linkedin.com/pulse/ac-guide", "AC guide", "article"],
      ["partner.ae", "https://partner.ae/our-partners", "Our partners", "other"],
    ];
    for (const [d, u, t, want] of cases) expect([d, placementType(d, u, t)]).toEqual([d, want]);
  });

  it("gives advice and Google searches limited to the site, plus where the competitor is mentioned", () => {
    const p = placementFor("yellowpages.ae", "https://www.yellowpages.ae/company/rival", null, "justlife.com");
    expect(p.type).toBe("directory");
    expect(p.advice).toMatch(/same name, address and phone/);
    expect(p.searches.map((s) => s.label)).toEqual(["Add your business", "Claim a listing", "Contact page", "Other pages mentioning justlife"]);
    for (const s of p.searches) expect(new URL(s.url).origin + new URL(s.url).pathname).toBe("https://www.google.com/search");
    expect(new URL(p.searches[0].url).searchParams.get("q")).toMatch(/^site:yellowpages\.ae "add business"/);
    expect(new URL(p.searches[3].url).searchParams.get("q")).toBe('site:yellowpages.ae "justlife"');
    expect(placementFor("blog.ae", "https://blog.ae/blog/x", null).searches[0].label).toBe("Write for us / guest post");
    // social profiles get advice only
    expect(placementFor("facebook.com", "https://facebook.com/x", null, "rival.ae").searches).toEqual([]);
    expect(brandOf("www.Just-Life.co.uk")).toBe("just-life");
  });
});

const row = (domain: string, competitor: string, extra: Partial<LinkPageRow> = {}): LinkPageRow => ({
  source_domain: domain, source_url: `https://${domain}/directory/listing`, source_title: null, target_url: `https://${competitor}/`, competitor,
  anchor_text: null, nofollow: false, domain_authority: "40.00", page_authority: 20, spam_score: 1, first_seen: "2026-01-01", last_seen: "2026-11-20",
  fetched_on: "2026-11-29", competitors_on_site: 1, status: "new", notes: null, ...extra,
});
const base: SiteFilters = { type: "all", follow: "all", competitor: "", status: "open", site: "" };

describe("competitor backlink sites", () => {
  const sites = groupSites([
    row("dir.ae", "a.ae", { competitors_on_site: 2, nofollow: true }), row("dir.ae", "b.ae", { competitors_on_site: 2, domain_authority: 45 }),
    row("news.ae", "a.ae", { source_url: "https://news.ae/news/best-ac", nofollow: true }),
    row("won.ae", "b.ae", { status: "won" }), row("no.ae", "a.ae", { status: "rejected", domain_authority: null }),
  ]);

  it("groups pages by site, keeping the order, the strongest DA and whether any link is followed", () => {
    expect(sites.map((s) => [s.domain, s.domain_authority, s.competitors, s.follow, s.pages.length, s.placement.type])).toEqual([
      ["dir.ae", 45, ["a.ae", "b.ae"], true, 2, "directory"], ["news.ae", 40, ["a.ae"], false, 1, "article"],
      ["won.ae", 40, ["b.ae"], true, 1, "directory"], ["no.ae", null, ["a.ae"], true, 1, "directory"],
    ]);
    expect(siteTotals(sites)).toEqual({ sites: 4, pages: 5, todo: 2, follow: 3, shared: 1, won: 1 });
  });

  it("filters by status, type, follow, competitor and site", () => {
    const names = (f: Partial<SiteFilters>) => filterSites(sites, { ...base, ...f }).map((s) => s.domain);
    expect(names({})).toEqual(["dir.ae", "news.ae"]);
    expect(names({ status: "all" })).toEqual(["dir.ae", "news.ae", "won.ae", "no.ae"]);
    expect(names({ status: "rejected" })).toEqual(["no.ae"]);
    expect(names({ type: "article" })).toEqual(["news.ae"]);
    expect(names({ follow: "follow" })).toEqual(["dir.ae"]);
    expect(names({ competitor: "b.ae", status: "all" })).toEqual(["dir.ae", "won.ae"]);
    // a site picked from the Link gap shows whatever its status
    expect(names({ site: "won.ae" })).toEqual(["won.ae"]);
  });
});
