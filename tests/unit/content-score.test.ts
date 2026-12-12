import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { pageContentScore } from "@/lib/seo/content-score";

const row = (page_id: string) => ({ page_id, path: `/${page_id}`, url: "", locale: "en", page_type: "service", score: 80, clicks: 1, impressions: 10,
  avg_position: 5, top_query: null, failed: [], striking_missing: 0 });

/** A client whose content_scores either takes a page (scores just that page) or, like the database before the
 * migration, rejects the page argument and scores every page. */
const fakeDb = (takesPage: boolean) => {
  const calls: Record<string, unknown>[] = [];
  const db = {
    rpc: async (fn: string, args: Record<string, unknown>) => {
      calls.push({ fn, ...args });
      if (fn !== "content_scores") throw new Error(fn);
      if ("p_page_id" in args) return takesPage ? { data: [row(String(args.p_page_id))].filter((r) => r.page_id !== "gone"), error: null }
        : { data: null, error: { code: "PGRST202", message: "not found" } };
      return { data: [row("a"), row("b"), row("c")], error: null };
    },
  };
  return { db: db as unknown as SupabaseClient, calls };
};

describe("pageContentScore", () => {
  it("asks the database for the one page", async () => {
    const { db, calls } = fakeDb(true);
    expect((await pageContentScore(db, "b", "2027-01-01", "2027-03-31"))?.page_id).toBe("b");
    expect(calls).toEqual([{ fn: "content_scores", p_from: "2027-01-01", p_to: "2027-03-31", p_page_id: "b" }]);
    expect(await pageContentScore(db, "gone", "2027-01-01", "2027-03-31")).toBeNull();
  });

  it("falls back to scoring every page when the database is not migrated yet", async () => {
    const { db, calls } = fakeDb(false);
    expect((await pageContentScore(db, "c", "2027-01-01", "2027-03-31"))?.page_id).toBe("c");
    expect(calls).toHaveLength(2);
    expect(await pageContentScore(db, "zzz", "2027-01-01", "2027-03-31")).toBeNull();
  });
});
