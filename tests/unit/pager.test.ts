import { describe, expect, it } from "vitest";
import { pageNumbers, pageRange, pageSlice, parsePage } from "@/components/pager";

describe("pagination", () => {
  it("reads ?page= safely", () => {
    expect(parsePage({})).toBe(1);
    expect(parsePage({ page: "3" })).toBe(3);
    for (const bad of ["0", "-2", "abc", "2.5", ""]) expect(parsePage({ page: bad })).toBe(1);
    expect(parsePage({ page: ["4", "5"] })).toBe(4);
  });
  it("slices rows and clamps to the last page", () => {
    const rows = Array.from({ length: 752 }, (_, i) => i);
    expect(pageSlice(rows, 1)).toMatchObject({ page: 1, pages: 16 });
    expect(pageSlice(rows, 2).rows[0]).toBe(50);
    expect(pageSlice(rows, 99)).toMatchObject({ page: 16, rows: rows.slice(750) });
    expect(pageSlice([], 3)).toEqual({ rows: [], page: 1, pages: 1 });
  });
  it("gives inclusive database ranges", () => {
    expect(pageRange(1)).toEqual({ from: 0, to: 49 });
    expect(pageRange(3, 20)).toEqual({ from: 40, to: 59 });
  });
  it("shows first, last and nearby page numbers with gaps", () => {
    expect(pageNumbers(1, 3)).toEqual([1, 2, 3]);
    expect(pageNumbers(8, 16)).toEqual([1, null, 6, 7, 8, 9, 10, null, 16]);
    expect(pageNumbers(1, 16)).toEqual([1, 2, 3, null, 16]);
  });
});
