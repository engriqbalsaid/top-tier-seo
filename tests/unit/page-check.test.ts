import { describe, expect, it } from "vitest";
import { checkPage, focusOf, missingTerms, pageUrl, searchTerms, type LiveFacts, type StoredFacts } from "@/lib/seo/page-check";

const SITE = "https://www.toptiertechservices.com/";
const live = (o: Partial<LiveFacts> = {}): LiveFacts => ({
  title: "Villa Painting Dubai | Interior & Exterior", meta: "Villa painting in Dubai by trained painters: interior and exterior walls, fair prices and a clean, quick finish.",
  h1: ["Villa Painting in Dubai"], text: `${"word ".repeat(650)} villa painting dubai exterior`, wordCount: 655, schemaTypes: ["FAQPage", "Service"], hasOtherLanguage: true, ...o,
});
const stored = (o: Partial<StoredFacts> = {}): StoredFacts => ({
  known: true, keyword: null, queries: [{ query: "villa painting dubai", clicks: 10, impressions: 300, avg_position: 5 }],
  inbound: 5, duplicate: false, uniqueWords: null, cannibalized: false, hasPair: true, ...o,
});

describe("page check", () => {
  it("reads a pasted link, path or bare address as a page of the website, and refuses other websites", () => {
    expect(pageUrl("/services/villa-painting-dubai", SITE)).toEqual({ url: "https://www.toptiertechservices.com/services/villa-painting-dubai" });
    expect(pageUrl("toptiertechservices.com/areas#x", SITE)).toEqual({ url: "https://www.toptiertechservices.com/areas" });
    expect(pageUrl("https://toptiertechservices.com/ar/خدمات", SITE)).toEqual({ url: "https://www.toptiertechservices.com/ar/%D8%AE%D8%AF%D9%85%D8%A7%D8%AA" });
    expect(pageUrl("https://example.com/x", SITE)).toHaveProperty("error");
    expect(pageUrl("  ", SITE)).toHaveProperty("error");
  });

  it("checks the words that matter, like the database", () => {
    expect(searchTerms("Best AC Repairs near me in Dubai")).toEqual(["ac", "repair"]);
    expect(missingTerms("AC repair", "ac repairs dubai")).toEqual([]);
    expect(missingTerms("Villa painting", "villa painters price")).toEqual(["painter", "price"]);
  });

  it("uses the search asked for, else the tracked keyword, else the top search", () => {
    expect(focusOf(stored(), " Villa Painters ")).toEqual({ focus: "villa painters", from: "asked" });
    expect(focusOf(stored({ keyword: "villa painting" }))).toEqual({ focus: "villa painting", from: "keyword" });
    expect(focusOf(stored())).toEqual({ focus: "villa painting dubai", from: "search" });
    expect(focusOf(stored({ known: false, queries: [] }))).toEqual({ focus: null, from: null });
  });

  it("gives 100 when every check passes", () => {
    const r = checkPage("service", live(), stored(), { bilingual: true });
    expect(r.score).toBe(100);
    expect(r.checks.every((c) => c.ok)).toBe(true);
  });

  it("takes off the same points as Content optimisation, biggest first, and says what is missing", () => {
    const r = checkPage("service", live({ title: "Painting Services", h1: ["Our work"], wordCount: 420, schemaTypes: [], hasOtherLanguage: false }),
      stored({ inbound: 1, queries: [{ query: "villa painting dubai", clicks: 0, impressions: 300, avg_position: 5 }, { query: "villa repaint cost", clicks: 0, impressions: 40, avg_position: 12 }] }),
      { bilingual: true });
    const failed = r.checks.filter((c) => !c.ok).map((c) => c.code);
    expect(failed.slice(0, 3)).toEqual(["focus_not_in_title", "thin_content", "low_ctr"]);   // biggest gains first
    expect([...failed].sort()).toEqual(["few_internal_links", "focus_not_in_h1", "focus_not_in_title", "low_ctr", "no_faq_schema", "no_language_pair", "striking_queries_missing", "thin_content", "title_length"]);
    expect(r.score).toBe(100 - (15 + 15 + 12 + 10 + 10 + 10 + 8 + 5 + 4));
    expect(r.checks[0].detail).toBe('"villa painting dubai" (this page\'s top Google search): missing "villa"');
    expect(r.striking.map((q) => [q.query, q.missing])).toEqual([["villa repaint cost", ["repaint", "cost"]]]);
    expect(r.checks.find((c) => c.code === "few_internal_links")?.source).toBe("stored");
  });

  it("leaves out what only the dashboard knows for a page it does not have, and the language pair on English-only websites", () => {
    const r = checkPage("service", live({ hasOtherLanguage: null }), stored({ known: false, queries: [], inbound: null, hasPair: null }), { bilingual: false, focus: "villa painting" });
    expect(r.checks.map((c) => c.code).sort()).toEqual(["focus_not_in_h1", "focus_not_in_meta", "focus_not_in_title", "meta_length", "no_faq_schema", "thin_content", "title_length"]);
    expect(r.score).toBe(100);
  });

  it("counts a near-duplicate page as thin from the last audit", () => {
    const r = checkPage("service", live(), stored({ duplicate: true, uniqueWords: 120 }), { bilingual: true });
    expect(r.checks.filter((c) => !c.ok).map((c) => [c.code, c.source])).toEqual([["duplicate_content", "stored"], ["thin_content", "stored"]]);
    expect(r.score).toBe(65);
  });
});
