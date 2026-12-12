import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { loadAllComparisons, type KeywordComparisonRow, type MeasuredRow } from "@/lib/seo/keyword-compare";
import { filterOutranked, outrankedRows, outrankedState, outrankedTotals, sortOutranked } from "@/lib/seo/outranked";

const page = (url: string, position: number, o: Partial<MeasuredRow> = {}): MeasuredRow => ({
  url, own: false, position, domain: new URL(url).hostname, measured: true, fetched_at: "2027-08-02T03:30:00Z", http_status: 200, error: null,
  blocked_by_robots: false, title: "AC Cleaning Dubai", meta_description: null, h1: "AC Cleaning", headings: [], word_count: 900, faq_count: 0,
  schema_types: [], images_total: 3, images_missing_alt: 0, internal_links: 10, external_links: 1, modified_on: null, text_excerpt: null, ...o,
});
const cmp = (keyword_id: string, position: number, above: MeasuredRow[], o: Partial<KeywordComparisonRow> = {}): KeywordComparisonRow => ({
  keyword_id, keyword: `kw ${keyword_id}`, locale: "en", checked_on: "2027-08-03",
  ours: page("https://www.toptiertechservices.com/services/x", position, { own: true }), above, gaps: [], pending: 0, ...o,
});
const A = page("https://a.ae/ac", 1), B = page("https://b.ae/ac", 2), C = page("https://c.ae/ac", 3, { measured: false, fetched_at: null, word_count: null });

describe("outranked keyword state", () => {
  it("needs both our page and a page above measured", () => {
    expect(outrankedState(cmp("1", 5, [C]), undefined)).toBe("not_measured");
    expect(outrankedState(cmp("1", 5, [A], { ours: page("https://www.toptiertechservices.com/x", 5, { own: true, measured: false }) }), undefined)).toBe("not_measured");
    expect(outrankedState(cmp("1", 5, [A, C]), undefined)).toBe("needs");
  });

  it("knows when suggestions were written for other pages than those above us now", () => {
    const a = { keyword_id: "1", summary: "s", created_at: "2027-08-01T00:00:00Z", compared_urls: ["https://www.toptiertechservices.com/services/x", A.url] };
    expect(outrankedState(cmp("1", 5, [A, C]), a)).toBe("suggested");
    expect(outrankedState(cmp("1", 5, [A, B]), a)).toBe("changed");
  });
});

describe("outranked rows", () => {
  const rows = outrankedRows(
    [cmp("1", 12, [A, B], { gaps: [{ code: "no_faq", text: "FAQ" }] }), cmp("2", 4, [A], { locale: "ar" }), cmp("3", 8, [C], { pending: 2 })],
    [{ keyword_id: "1", summary: "Add prices", created_at: "2027-08-02T10:00:00Z", compared_urls: [A.url, B.url] }],
    [{ keyword_id: "1", title: "Add a prices table", status: "open", impact: 3 }, { keyword_id: "1", title: "Add FAQs", status: "open", impact: 5 },
      { keyword_id: "1", title: "x", status: "done", impact: 1 }, { keyword_id: "2", title: "y", status: "accepted", impact: 2 }],
    new Map([["1", 320], ["2", null]]),
  );

  it("joins the analysis, suggestions and volume to each keyword", () => {
    const one = rows.find((r) => r.keyword_id === "1")!;
    expect(one).toMatchObject({ state: "suggested", volume: 320, measured_above: 2, accepted: 0, done: 1, analysis: { summary: "Add prices" } });
    expect(one.open.map((o) => o.title)).toEqual(["Add FAQs", "Add a prices table"]);   // most impact first
    expect(rows.find((r) => r.keyword_id === "2")).toMatchObject({ state: "needs", volume: null, accepted: 1 });
    expect(rows.find((r) => r.keyword_id === "3")!.state).toBe("not_measured");
  });

  it("filters by language and by what is left to do", () => {
    expect(filterOutranked(rows, "ar", "all").map((r) => r.keyword_id)).toEqual(["2"]);
    expect(filterOutranked(rows, "all", "todo").map((r) => r.keyword_id)).toEqual(["2"]);
    expect(filterOutranked(rows, "all", "suggested").map((r) => r.keyword_id)).toEqual(["1"]);
    expect(filterOutranked(rows, "en", "not_measured").map((r) => r.keyword_id)).toEqual(["3"]);
  });

  it("sorts by a column, missing volumes last, ties by position", () => {
    expect(sortOutranked(rows, "position", "asc").map((r) => r.keyword_id)).toEqual(["2", "3", "1"]);
    expect(sortOutranked(rows, "volume", "desc").map((r) => r.keyword_id)).toEqual(["1", "2", "3"]);
    expect(sortOutranked(rows, "volume", "asc").map((r) => r.keyword_id)).toEqual(["1", "2", "3"]);
    expect(sortOutranked(rows, "above", "desc").map((r) => r.keyword_id)).toEqual(["1", "2", "3"]);
  });

  it("totals the stat cards", () => {
    expect(outrankedTotals(rows)).toEqual({ keywords: 3, measured: 2, with_gaps: 1, todo: 1, open_suggestions: 2, page_one: 2 });
  });
});

describe("loading every comparison", () => {
  const target = (keyword_id: string, position: number, url: string, own = false) =>
    ({ keyword_id, keyword: `kw ${keyword_id}`, locale: "en", checked_on: "2027-08-03", position, url, domain: new URL(url).hostname, own });
  const fake = (targets: unknown[] | null, rpcError: string | null = null) => {
    const inCalls: string[][] = [];
    const db = {
      rpc: async (_: string, args: Record<string, unknown>) => {
        expect(args).toEqual({ p_days: 28, p_top: 3, p_near: 2 });
        return { data: targets, error: rpcError ? { message: rpcError } : null };
      },
      from: () => ({ select: (cols: string) => ({ in: async (_: string, urls: string[]) => {
        expect(cols).not.toContain("text_excerpt");
        inCalls.push(urls);
        return { data: urls.filter((u) => !u.includes("unmeasured")).map((url) => ({ url, word_count: 800, headings: [], schema_types: [], fetched_at: "2027-08-02" })), error: null };
      } }) }),
    };
    return { db: db as unknown as SupabaseClient, inCalls };
  };

  it("groups the targets by keyword and reads each URL once, in batches", async () => {
    const many = Array.from({ length: 50 }, (_, i) => target("k2", i + 1, `https://s${i}.ae/x`));
    const { db, inCalls } = fake([
      target("k1", 1, "https://a.ae/x"), target("k1", 2, "https://unmeasured.ae/x"), target("k1", 6, "https://www.toptiertechservices.com/a", true),
      ...many, target("k2", 60, "https://www.toptiertechservices.com/b", true), target("k2", 2, "https://a.ae/x"),
    ]);
    const { rows, error } = await loadAllComparisons(db, "2027-08-04");
    expect(error).toBeNull();
    expect(rows.map((r) => [r.keyword_id, r.ours.position, r.above.length])).toEqual([["k1", 6, 2], ["k2", 60, 51]]);
    expect(rows[0].above.find((a) => a.url.includes("unmeasured"))!.measured).toBe(false);
    expect(inCalls.every((b) => b.length <= 40)).toBe(true);
    expect(inCalls.flat().length).toBe(new Set(inCalls.flat()).size);   // https://a.ae/x read once
  });

  it("reports a missing comparison function instead of failing", async () => {
    const { db } = fake(null, "Could not find the function public.competitor_compare_targets");
    expect(await loadAllComparisons(db, "2027-08-04")).toEqual({ rows: [], error: "Could not find the function public.competitor_compare_targets" });
  });
});
