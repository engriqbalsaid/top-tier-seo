import { describe, expect, it } from "vitest";
import {
  GENERIC_CTR, bandFor, buildCtrCurve, buildOpportunities, classifyIntent, classifyRelevance, filterOpportunities,
  opportunitiesCsv, parseOppFilters, priorityScore, recommendActions, type OpportunityRow,
} from "@/lib/seo/opportunities";

const row = (o: Partial<OpportunityRow>): OpportunityRow => ({
  query_id: "q1", query: "ac repair dubai", locale: "en", clicks: 0, impressions: 500, avg_position: 7,
  page_id: "p1", path: "/services/ac-repair", url: "https://toptiertechservices.com/services/ac-repair", page_type: "service", page_count: 1,
  in_title: true, in_h1: true, in_text: true, search_volume: null, difficulty: null,
  status: "new", status_note: null, status_updated_at: null, ...o,
});

describe("bands", () => {
  it("puts page-1 queries with no clicks in A and leaves page-1 queries with clicks out", () => {
    expect(bandFor(3, 0)).toBe("A");
    expect(bandFor(10.4, 0)).toBe("A");
    expect(bandFor(3, 4)).toBeNull();
    expect(bandFor(10.6, 4)).toBe("B");
    expect(bandFor(20.5, 0)).toBe("B");
    expect(bandFor(21, 0)).toBe("C");
    expect(bandFor(50, 0)).toBe("C");
    expect(bandFor(51, 0)).toBe("D");
    expect(bandFor(null, 0)).toBeNull();
  });
});

describe("intent guess", () => {
  it.each([
    ["ac repair dubai", "transactional"],
    ["how much does villa painting cost", "transactional"],
    ["how to clean ac filter", "informational"],
    ["why is my water heater leaking", "informational"],
    ["best ac company dubai", "commercial"],
    ["top tier technical services", "navigational"],
    ["صيانة مكيفات دبي", "transactional"],
    ["كيف انظف المكيف", "informational"],
    ["villa dubai", "unclear"],
  ])("%s → %s", (q, intent) => expect(classifyIntent(q)).toBe(intent));
});

describe("business relevance", () => {
  it("rates job searches low, service pages high, and informational searches on service pages medium", () => {
    expect(classifyRelevance("ac technician jobs dubai", "service", "transactional").relevance).toBe("low");
    expect(classifyRelevance("ac repair dubai", "service", "transactional").relevance).toBe("high");
    expect(classifyRelevance("how to clean ac", "service", "informational").relevance).toBe("medium");
    expect(classifyRelevance("ac repair cost", "blog", "transactional").relevance).toBe("medium");
    expect(classifyRelevance("ac repair", "static", "transactional").relevance).toBe("low");
  });
});

describe("priority score", () => {
  it("rises with impressions, closeness to page 1 and relevance, within 0–100", () => {
    const hi = priorityScore(10_000, 3, "high", "transactional");
    expect(hi).toBe(100);
    expect(priorityScore(1000, 12, "high", "transactional")).toBeGreaterThan(priorityScore(1000, 35, "high", "transactional"));
    expect(priorityScore(1000, 12, "high", "transactional")).toBeGreaterThan(priorityScore(1000, 12, "low", "transactional"));
    expect(priorityScore(10, 12, "high", "transactional")).toBeLessThan(priorityScore(1000, 12, "high", "transactional"));
    expect(priorityScore(0, 90, "low", "unclear")).toBeGreaterThanOrEqual(0);
  });
});

describe("CTR curve and click estimates", () => {
  it("uses your own CTR where there are enough impressions, generic elsewhere", () => {
    const curve = buildCtrCurve([{ pos: 8, clicks: 30, impressions: 1000 }, { pos: 9, clicks: 1, impressions: 50 }]);
    expect(curve.get(8)).toEqual({ ctr: 0.03, source: "site" });
    expect(curve.get(9)).toEqual({ ctr: GENERIC_CTR[9], source: "generic" });
    expect(curve.size).toBe(21);
  });

  it("estimates extra clicks per 28 days from impressions and the CTR gap, never below zero", () => {
    const curve = buildCtrCurve([{ pos: 8, clicks: 30, impressions: 1000 }]);
    const [b] = buildOpportunities([row({ avg_position: 14, clicks: 0, impressions: 300 })], curve, 84);
    expect(b.band).toBe("B");
    expect(b.targetPosition).toBe(8);
    expect(b.estSource).toBe("site");
    expect(b.estClicks28d).toBe(3);                 // 300 impressions / 84 days × 28 = 100 → 100 × 3%
    const [a] = buildOpportunities([row({ avg_position: 2, clicks: 0, impressions: 280 })], curve, 28);
    expect(a.band).toBe("A");
    expect(a.estClicks28d).toBeCloseTo(280 * GENERIC_CTR[2], 1);
    expect(buildOpportunities([row({ avg_position: 2, clicks: 50, impressions: 100 })], curve, 28)).toEqual([]);
  });
});

describe("recommended actions", () => {
  it("points band A at the snippet and band B at missing on-page words", () => {
    const a = recommendActions(row({ in_title: false }), "A", "high", "transactional");
    expect(a[0]).toMatch(/title and meta description/);
    expect(a.some((x) => /in the title/.test(x))).toBe(true);
    const b = recommendActions(row({ in_h1: false, in_text: false, page_count: 3 }), "B", "high", "transactional");
    expect(b.some((x) => /in the H1/.test(x))).toBe(true);
    expect(b.some((x) => /section that answers/.test(x))).toBe(true);
    expect(b.some((x) => /Cannibalization/.test(x))).toBe(true);
    expect(recommendActions(row({ page_id: null }), "C", "low", "unclear")[0]).toMatch(/No page/);
  });
});

describe("filters and CSV", () => {
  const curve = buildCtrCurve([]);
  const list = buildOpportunities([
    row({ query_id: "1", query: "ac repair dubai", avg_position: 15, impressions: 900 }),
    row({ query_id: "2", query: "how to clean ac", avg_position: 35, impressions: 200, page_type: "blog", path: "/blog/clean-ac" }),
    row({ query_id: "3", query: "صيانة مكيفات", locale: "ar", avg_position: 60, impressions: 50, status: "dismissed" }),
    row({ query_id: "4", query: "=cmd|' /C calc'!A0", avg_position: 5, impressions: 40, path: "/" }),
  ], curve, 28);

  it("defaults to open opportunities sorted by priority and filters by band, language and text", () => {
    const f = parseOppFilters({});
    expect(f).toMatchObject({ band: "all", status: "open", sort: "priority" });
    expect(filterOpportunities(list, f).map((o) => o.query_id)).not.toContain("3");
    expect(filterOpportunities(list, parseOppFilters({ band: "C" })).map((o) => o.query_id)).toEqual(["2"]);
    expect(filterOpportunities(list, parseOppFilters({ lang: "ar", status: "all" })).map((o) => o.query_id)).toEqual(["3"]);
    expect(filterOpportunities(list, parseOppFilters({ q: "REPAIR" })).map((o) => o.query_id)).toEqual(["1"]);
    expect(parseOppFilters({ band: "Z", sort: "drop table" })).toMatchObject({ band: "all", sort: "priority" });
  });

  it("labels the estimate column and neutralises spreadsheet formulas", () => {
    const csv = opportunitiesCsv(list);
    expect(csv.split("\r\n")[0]).toContain("est_extra_clicks_28d_ESTIMATE");
    expect(csv).toContain("'=cmd");
    expect(csv).not.toMatch(/,=cmd/);
  });
});

describe("status form", () => {
  it("accepts a status without a note, rejects unknown statuses", async () => {
    const { growthStatusSchema } = await import("@/lib/schemas");
    const id = "6f1c2b9e-3d4a-4b5c-8d6e-7f8091a2b3c4";
    expect(growthStatusSchema.safeParse({ query_id: id, status: "planned" }).success).toBe(true);
    expect(growthStatusSchema.safeParse({ query_id: id, status: "done", note: "  " }).data?.note).toBeNull();
    expect(growthStatusSchema.safeParse({ query_id: id, status: "maybe" }).success).toBe(false);
  });
});
