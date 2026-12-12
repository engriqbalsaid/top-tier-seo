import { beforeEach, describe, expect, it, vi } from "vitest";

const K1 = "11111111-1111-4111-8111-111111111111", K2 = "22222222-2222-4222-8222-222222222222";
const K3 = "33333333-3333-4333-8333-333333333333", K4 = "44444444-4444-4444-8444-444444444444";
const calls: string[] = [];
const supabase = {
  from: () => ({ select: () => ({ in: async (_: string, ids: string[]) => ({ data: ids.map((id) => ({ id, keyword: `kw-${id.slice(0, 1)}` })), error: null }) }) }),
  rpc: async (_: string, args: { p_keyword_id: string }) => { calls.push(args.p_keyword_id); return { data: [], error: null }; },
};
let role: { supabase: typeof supabase; user: { id: string; email: string }; error: null } | { error: string };
vi.mock("@/lib/auth", () => ({ requireRole: async () => role, requireUser: async () => role }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({ redirect: () => {} }));

const form = (ids: string[]) => { const f = new FormData(); for (const id of ids) f.append("keyword_id", id); return f; };

describe("Get suggestions for ticked keywords", () => {
  beforeEach(() => { calls.length = 0; role = { supabase, user: { id: "u1", email: "e@x.test" }, error: null }; });

  it("is for editors", async () => {
    const { getCompetitorSuggestionsForMany } = await import("@/app/actions/ai");
    role = { error: "You need the editor role." };
    expect(await getCompetitorSuggestionsForMany(null, form([K1]))).toEqual({ ok: false, message: "You need the editor role." });
  });

  it("needs 1 to 3 valid keywords", async () => {
    const { getCompetitorSuggestionsForMany } = await import("@/app/actions/ai");
    expect((await getCompetitorSuggestionsForMany(null, form([])))?.message).toBe("Tick at least one keyword.");
    expect((await getCompetitorSuggestionsForMany(null, form(["x"])))?.message).toBe("Invalid keyword.");
    expect((await getCompetitorSuggestionsForMany(null, form([K1, K2, K3, K4])))?.message).toMatch(/up to 3 keywords/);
    expect(calls).toEqual([]);
  });

  it("compares each keyword and names the ones it could not", async () => {
    const { getCompetitorSuggestionsForMany } = await import("@/app/actions/ai");
    const r = await getCompetitorSuggestionsForMany(null, form([K1, K2, K1]));
    expect(calls.sort()).toEqual([K1, K2]);   // duplicates ticked once
    expect(r?.ok).toBe(false);
    expect(r?.message).toBe('Not written for "kw-1": Your site is not in the latest stored Google results for this keyword, or no site ranks above it.; "kw-2": Your site is not in the latest stored Google results for this keyword, or no site ranks above it.');
  });
});
