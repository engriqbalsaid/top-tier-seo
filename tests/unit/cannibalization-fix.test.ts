import { describe, expect, it } from "vitest";
import { findAnchor, hasQueryWords } from "@/lib/seo/cannibalization";

describe("findAnchor", () => {
  const text = "We offer regular AC maintenance for villas across Jumeirah. Our team also handles duct cleaning and gas top-ups.";
  it("uses the whole query when the page has it", () => {
    expect(findAnchor("Book AC maintenance Dubai today with our certified team.", "ac maintenance dubai")?.anchor).toBe("AC maintenance Dubai");
  });
  it("falls back to the longest meaningful run of the query, keeping the page's letter case", () => {
    const a = findAnchor(text, "ac maintenance dubai");
    expect(a?.anchor).toBe("AC maintenance");
    expect(a?.context).toContain("regular AC maintenance for villas");
  });
  it("never links only small words or a single word, and returns null when nothing fits", () => {
    expect(findAnchor("Best services in Dubai.", "plumber in dubai")).toBeNull();
    expect(findAnchor(text, "ac")).toBeNull();
    expect(findAnchor(text, "water heater repair")).toBeNull();
  });
  it("matches whole words only", () => {
    expect(findAnchor("We do preac maintenancework.", "ac maintenance")).toBeNull();
  });
  it("works for Arabic", () => {
    expect(findAnchor("نقدم صيانة مكيفات للفلل في جميرا.", "صيانة مكيفات دبي")?.anchor).toBe("صيانة مكيفات");
  });
});

describe("hasQueryWords", () => {
  it("ignores Dubai and small words", () => {
    expect(hasQueryWords("AC Maintenance Services | Top Tier", "ac maintenance dubai")).toBe(true);
    expect(hasQueryWords("Villa Painting", "ac maintenance dubai")).toBe(false);
    expect(hasQueryWords(null, "ac maintenance")).toBe(false);
  });
});

describe("refocus prompt", () => {
  it("tells Claude which page now owns the search and not to target it", async () => {
    const { draftPrompt } = await import("@/lib/ai/drafts");
    const base = { page: { url: "https://x/areas/b", path: "/areas/b", locale: "en", page_type: "service_area", title: "t", meta_description: "d", h1: "h", word_count: 500 },
      alternatePath: "/ar/b", headings: [], text: "text", queries: [], failedChecks: [] };
    expect(draftPrompt(base)).not.toContain("CANNIBALIZATION");
    const p = draftPrompt({ ...base, refocus: { query: "ac maintenance dubai", primaryPath: "/services/a" } });
    expect(p).toContain('competes with /services/a for the search "ac maintenance dubai"');
    expect(p).toContain('Do NOT use "ac maintenance dubai"');
  });
});
