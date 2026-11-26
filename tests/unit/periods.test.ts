import { describe, expect, it } from "vitest";
import { change, ctr, fmtPct } from "@/lib/format";
import { channelValue, localeParam, parseFilters, periodRange } from "@/lib/periods";
import { niceTicks, rankTicks } from "@/components/charts/line-chart";
import { integrationStatus } from "@/lib/env";

describe("report filters", () => {
  it("parses filters with safe defaults", () => {
    expect(parseFilters({})).toEqual({ period: "28d", locale: "all", channel: "organic" });
    expect(parseFilters({ period: "3m", lang: "ar", channel: "all" })).toEqual({ period: "3m", locale: "ar", channel: "all" });
    expect(parseFilters({ period: "'; drop table", lang: ["en", "ar"] })).toEqual({ period: "28d", locale: "en", channel: "organic" });
  });

  it("anchors periods on the newest day with data", () => {
    expect(periodRange("7d", "2026-11-23")).toEqual({ from: "2026-11-17", to: "2026-11-23" });
    expect(periodRange("28d", "2026-11-23")).toEqual({ from: "2026-10-27", to: "2026-11-23" });
    expect(periodRange("3m", "2026-11-23")).toEqual({ from: "2026-08-24", to: "2026-11-23" });
    expect(periodRange("16m", "2026-11-23")).toEqual({ from: "2025-07-24", to: "2026-11-23" });
    expect(localeParam("all")).toBeNull();
    expect(channelValue("organic")).toBe("Organic Search");
    expect(channelValue("all")).toBeNull();
  });
});

describe("formatting and chart axis", () => {
  it("computes change and CTR without dividing by zero", () => {
    expect(change(120, 100)).toBeCloseTo(0.2);
    expect(change(5, 0)).toBeNull();
    expect(change(5, null)).toBeNull();
    expect(ctr(0, 0)).toBeNull();
    expect(fmtPct(0.0345)).toBe("3.5%");
  });

  it("produces round axis ticks that cover the maximum", () => {
    expect(niceTicks(0)).toEqual([0, 1]);
    expect(niceTicks(97)).toEqual([0, 25, 50, 75, 100]);
    expect(niceTicks(1234)).toEqual([0, 500, 1000, 1500]);
    const t = niceTicks(7);
    expect(t[t.length - 1]).toBeGreaterThanOrEqual(7);
  });
});

describe("integration status", () => {
  it("counts Google as connected after a successful sync even without the key in the web app", () => {
    expect(integrationStatus([]).find((i) => i.key === "google")?.configured).toBe(false);
    expect(integrationStatus(["gsc_sync"]).find((i) => i.key === "google")?.configured).toBe(true);
    expect(integrationStatus(["gsc_sync"]).find((i) => i.key === "moz")?.configured).toBe(false);
  });
});

describe("ranking chart ticks", () => {
  it("starts at 1 without a cramped second tick", () => {
    expect(rankTicks(niceTicks(8))).toEqual([1, 4, 6, 8]);
    expect(rankTicks(niceTicks(4))).toEqual([1, 2, 3, 4]);
    expect(rankTicks(niceTicks(18))).toEqual([1, 5, 10, 15, 20]);
  });
});
