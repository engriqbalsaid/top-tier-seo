import { describe, expect, it } from "vitest";
import { anchorFits, findAnchor, hasQueryWords } from "@/lib/seo/cannibalization";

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

describe("anchorFits", () => {
  const barari = { path: "/areas/ac-duct-cleaning-services-al-barari", title: "AC Duct Cleaning in Al Barari | Top Tier", h1: "AC Duct Cleaning in Al Barari" };
  const tank = { path: "/services/underground-water-tank-cleaning-dubai", title: "Underground Water Tank Cleaning in Dubai", h1: null };
  it("rejects words the target page is not about", () => {
    expect(anchorFits("AC repair", barari)).toBe(false);
    expect(anchorFits("in Al Barari", { path: "/areas/swimming-pool-maintenance-services-al-barsha", title: "Pool Maintenance in Al Barsha" })).toBe(false);
  });
  it("with a search, keeps the words that make the target page different", () => {
    expect(anchorFits("water tank", tank, "water tank cleaning")).toBe(false);
    expect(anchorFits("water tank cleaning", tank, "water tank cleaning dubai")).toBe(true);
    expect(anchorFits("AC duct cleaning", barari, "ac duct cleaning al barari")).toBe(false);
    expect(anchorFits("AC duct cleaning in Al Barari", barari, "ac duct cleaning al barari")).toBe(true);
  });
  it("lets generic words and plurals go", () => {
    expect(anchorFits("AC maintenance", { path: "/services/ac-maintenance-repair-dubai", title: "AC Repair & Maintenance in Dubai" }, "best ac maintenance services dubai")).toBe(true);
    expect(anchorFits("AC repairs", { path: "/services/ac-maintenance-repair-dubai" })).toBe(true);
  });
  it("works for Arabic addresses and the article", () => {
    const ar = { path: "/ar/%D8%AE%D8%AF%D9%85%D8%A7%D8%AA/%D8%B5%D9%8A%D8%A7%D9%86%D8%A9-%D8%A7%D9%84%D9%85%D9%83%D9%8A%D9%81%D8%A7%D8%AA", title: null };
    expect(anchorFits("صيانة مكيفات", ar, "صيانة مكيفات دبي")).toBe(true);
    expect(anchorFits("تنظيف خزانات", ar)).toBe(false);
  });
  it("makes findAnchor pick a phrase that fits, or none", () => {
    expect(findAnchor("We offer AC repair, AC duct cleaning and more.", "ac repair al barari", barari)).toBeNull();
    expect(findAnchor("A tank above may leak. Book water tank cleaning yearly.", "water tank cleaning", tank)?.anchor).toBe("water tank cleaning");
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
