import { describe, expect, it } from "vitest";
import { firstThenRest, idsParam } from "@/lib/runner/jobs/common";
import { classifyFixes, crPageIds } from "@/lib/seo/fixes";
import { isRefreshModule, REFRESH_MODULES } from "@/lib/seo/refresh";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const C = "33333333-3333-4333-8333-333333333333";
const cr = (o: Partial<Parameters<typeof classifyFixes>[0][number]>) => ({
  id: "cr", title: "t", kind: "meta", status: "pending_approval", page_id: null, verified_at: null, changes: [], ...o,
});

describe("crPageIds", () => {
  it("takes both language versions of a title change and the linking pages of a link change", () => {
    expect(crPageIds(cr({ kind: "meta", page_id: A, changes: [{ page_id: A }, { page_id: B }] })).sort()).toEqual([A, B].sort());
    expect(crPageIds(cr({ kind: "internal_link", changes: [{ source_page_id: A, target_page_id: C }, { source_page_id: A, target_page_id: B }] }))).toEqual([A]);
  });
});

describe("classifyFixes", () => {
  const audited = (m: Record<string, string | null>) => new Map(Object.entries(m));

  it("hides pages whose change is in progress, without asking for a re-check before it is merged", () => {
    const r = classifyFixes([cr({ id: "x", page_id: A, status: "pr_opened" })], audited({}));
    expect(r.hidden.get(A)?.label).toBe("in a pull request");
    expect(r.recheck).toEqual([]);
  });

  it("asks to re-check merged and live pages, and lists a live page again once it was audited after going live", () => {
    const live = cr({ id: "v", page_id: A, status: "verified", verified_at: "2026-12-01T10:00:00Z" });
    const before = classifyFixes([live], audited({ [A]: "2026-11-30T10:00:00Z" }));
    expect(before.hidden.get(A)?.label).toBe("live, not re-checked yet");
    expect(before.recheck).toEqual([A]);
    const after = classifyFixes([live], audited({ [A]: "2026-12-02T10:00:00Z" }));
    expect(after.hidden.has(A)).toBe(false);
    expect(after.recheck).toEqual([]);
    expect(classifyFixes([cr({ page_id: B, status: "merged" })], audited({})).recheck).toEqual([B]);
  });

  it("prefers an in-progress change over a live one when explaining why a page is hidden", () => {
    const r = classifyFixes([
      cr({ id: "v", page_id: A, status: "verified", verified_at: "2026-12-01T10:00:00Z" }),
      cr({ id: "p", page_id: A, status: "pending_approval" }),
      cr({ id: "v2", page_id: A, status: "verified", verified_at: "2026-12-01T10:00:00Z" }),
    ], audited({}));
    expect(r.hidden.get(A)?.crId).toBe("p");
  });

  it("hides link targets until the linking pages are re-checked", () => {
    const link = cr({ id: "l", kind: "internal_link", status: "verified", verified_at: "2026-12-01T10:00:00Z", changes: [{ source_page_id: A, target_page_id: C }] });
    expect(classifyFixes([link], audited({ [A]: null })).linkTargets.has(C)).toBe(true);
    expect(classifyFixes([link], audited({ [A]: "2026-12-03T00:00:00Z" })).linkTargets.has(C)).toBe(false);
  });
});

describe("job params for a refresh", () => {
  it("keeps only unique page ids, so a crafted request cannot inject filters", () => {
    expect(idsParam({ page_ids: [A, A, "x' or 1=1", 5, B] })).toEqual([A, B]);
    expect(idsParam({ page_ids: "nope" })).toEqual([]);
    expect(idsParam({})).toEqual([]);
  });

  it("checks the prioritised pages first, then the oldest, without duplicates", () => {
    const rows = firstThenRest([{ id: B }], [{ id: A }, { id: B }, { id: C }], 2);
    expect(rows.map((r) => r.id)).toEqual([B, A]);
  });

  it("knows every Optimisation page", () => {
    expect(Object.keys(REFRESH_MODULES).sort()).toEqual(["ai", "cannibalization", "content", "indexing", "links", "opportunities", "technical"]);
    expect(isRefreshModule("content")).toBe(true);
    expect(isRefreshModule("toString")).toBe(false);
    expect(isRefreshModule(null)).toBe(false);
  });
});
