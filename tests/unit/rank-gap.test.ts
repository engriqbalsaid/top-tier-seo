import { describe, expect, it } from "vitest";
import { rankGap } from "@/lib/seo/rank-gap";
import { localPackPosition, parseLocalPack } from "@/lib/serp/serper";

describe("Search Console vs the Dubai rank check", () => {
  const base = { checked: true, depth: 30, gscImpressions: 50 };

  it("compares only with a check and enough Search Console impressions", () => {
    expect(rankGap({ ...base, checked: false, rank: 5, gscPosition: 30 })).toBeNull();
    expect(rankGap({ ...base, rank: 5, gscPosition: null })).toBeNull();
    expect(rankGap({ ...base, rank: 5, gscPosition: 30, gscImpressions: 9 })).toBeNull();
  });

  it("flags differences of 10 places or more, in either direction", () => {
    expect(rankGap({ ...base, rank: 6, gscPosition: 8.4 })).toMatchObject({ diff: -2.4, big: false, kind: null });
    expect(rankGap({ ...base, rank: 22, gscPosition: 6.2 })).toMatchObject({ diff: 15.8, big: true, kind: "tracker_lower" });
    expect(rankGap({ ...base, rank: 3, gscPosition: 14 })).toMatchObject({ diff: -11, big: true, kind: "tracker_higher" });
    expect(rankGap({ ...base, rank: 3, gscPosition: 14 })!.text).toMatch(/Dubai check #3 is 11 places higher than Search Console's average #14\.0/);
  });

  it("flags a keyword Search Console ranks well that the check did not find, but not one ranked near the edge", () => {
    expect(rankGap({ ...base, rank: null, gscPosition: 7.5 })).toMatchObject({ diff: null, big: true, kind: "not_found_by_tracker" });
    expect(rankGap({ ...base, rank: null, gscPosition: 24 })).toBeNull();
  });
});

describe("map pack", () => {
  it("reads Serper's places (or localResults) in order, and null when Google shows no pack", () => {
    expect(parseLocalPack({ organic: [] })).toBeNull();
    expect(parseLocalPack({ places: [] })).toBeNull();
    expect(parseLocalPack({ places: [{ title: "B", position: 2, cid: 5 }, { title: "A", position: 1 }, { nope: 1 }] }))
      .toEqual([{ position: 1, title: "A", cid: null, website: null }, { position: 2, title: "B", cid: "5", website: null }]);
    expect(parseLocalPack({ localResults: [{ title: "X" }] })).toEqual([{ position: 1, title: "X", cid: null, website: null }]);
  });

  it("finds the business by CID, website or name (English or Arabic), and not by a loose partial name", () => {
    const pack = [
      { position: 1, title: "Cool Air", cid: "9", website: null },
      { position: 2, title: "توب تير للخدمات الفنية", cid: null, website: null },
      { position: 3, title: "Some Shop", cid: null, website: "https://www.toptiertechservices.com/?utm_source=gmb" },
    ];
    const me = { domain: "toptiertechservices.com" };
    expect(localPackPosition(pack, me)).toBe(3);
    expect(localPackPosition(pack, { ...me, cid: "9" })).toBe(1);
    expect(localPackPosition(pack, { domain: "x.com", name: "توب تير" })).toBe(2);
    expect(localPackPosition(pack, { domain: "x.com", name: "Air" })).toBeNull();   // too short to match safely
    expect(localPackPosition([{ position: 1, title: "Services", cid: null, website: null }], { domain: "x.com", name: "Top Tier Technical Services" })).toBeNull();
    expect(localPackPosition([{ position: 1, title: "Coolair Dubai", cid: null, website: null }], { domain: "x.com", name: "Cool" })).toBeNull();
    expect(localPackPosition(null, me)).toBeNull();
  });
});
