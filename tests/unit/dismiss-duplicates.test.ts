import { beforeEach, describe, expect, it, vi } from "vitest";

// A tiny stand-in for the session client: every query resolves to the rows given for its table.
const tables: Record<string, unknown[]> = {};
const inserted: unknown[] = [];
function chain(table: string) {
  const c: Record<string, unknown> = {};
  for (const m of ["select", "in", "is", "eq", "delete"]) c[m] = () => c;
  c.insert = (row: unknown) => { inserted.push(row); return Promise.resolve({ error: null }); };
  c.then = (res: (v: unknown) => unknown) => res({ data: tables[table] ?? [], error: null });
  return c;
}
const QID = "11111111-1111-4111-8111-111111111111";
const supabase = {
  from: (t: string) => chain(t),
  rpc: (name: string) => Promise.resolve(name === "google_data_range" ? { data: { gsc_last: "2027-05-31" }, error: null }
    : name === "cannibalization_candidates" ? { data: [{ query_id: QID, pages: [{ page_id: "a" }, { page_id: "b" }] }], error: null }
    : { data: null, error: null }),
};
vi.mock("@/lib/auth", () => ({ requireRole: async () => ({ supabase, user: { id: "u1" }, error: null }) }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));

const form = (o: Record<string, string>) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) f.set(k, v); return f; };
const page = (id: string, path: string, o: object = {}) => ({ id, path, url: `https://x${path}`, locale: "en", in_sitemap: true, redirect_target_id: null, ...o });

describe("dismissing cannibalization", () => {
  beforeEach(() => { inserted.length = 0; tables.audit_issues = []; });

  it("is refused when the competing pages are duplicates, and recommends a 301 + merge", async () => {
    const { dismissCannibalization } = await import("@/app/actions/seo");
    tables.seo_pages = [page("a", "/areas/ac-cleaning-services-jumeirah"), page("b", "/services/ac-cleaning/jumeirah", { in_sitemap: false, redirect_target_id: "a" })];
    const r = await dismissCannibalization({ ok: false }, form({ query_id: QID, note: "", period: "28d" }));
    expect(r?.ok).toBe(false);
    expect(r?.message).toMatch(/duplicates of each other .*301 redirect/);
    expect(inserted).toEqual([]);
  });

  it("is allowed when the pages are genuinely different", async () => {
    const { dismissCannibalization } = await import("@/app/actions/seo");
    tables.seo_pages = [page("a", "/services/ac-repair-dubai"), page("b", "/blog/ac-repair-cost")];
    const r = await dismissCannibalization({ ok: false }, form({ query_id: QID, note: "blog answers a different question" }));
    expect(r?.ok).toBe(true);
    expect(inserted).toEqual([{ query_id: QID, note: "blog answers a different question", dismissed_by: "u1" }]);
  });
});
