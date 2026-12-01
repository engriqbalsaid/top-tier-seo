import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { assignTargetPages, textMatch, tokens, type PageLite } from "@/lib/seo/target-pages";

const pages: PageLite[] = [
  { id: "villa", path: "/services/villa-maintenance-dubai", locale: "en", page_type: "service", title: "Villa Maintenance in Dubai", h1: "Villa Maintenance Dubai" },
  { id: "villa-palm", path: "/areas/villa-maintenance-palm-jumeirah", locale: "en", page_type: "service_area", title: "Villa Maintenance in Palm Jumeirah", h1: null },
  { id: "apartment", path: "/services/apartment-maintenance-dubai", locale: "en", page_type: "service", title: "Apartment Maintenance Dubai", h1: null },
  { id: "heater", path: "/services/water-heater-repair-dubai", locale: "en", page_type: "sub_service", title: "Water Heater Repair Dubai | Leaks & No Hot Water", h1: "Water Heater Repair" },
  { id: "heater-blog", path: "/blog/water-heater-problems", locale: "en", page_type: "blog", title: "Common water heater problems", h1: null },
  { id: "electrical", path: "/services/electrical-dubai", locale: "en", page_type: "service", title: "Electrician in Dubai", h1: null },
  { id: "rewiring-a", path: "/services/house-rewiring-dubai", locale: "en", page_type: "sub_service", title: "House Rewiring Dubai", h1: null },
  { id: "rewiring-b", path: "/services/office-rewiring-dubai", locale: "en", page_type: "sub_service", title: "Office Rewiring Dubai", h1: null },
  { id: "heater-ar", path: "/ar/إصلاح-السخانات/خدمات", locale: "ar", page_type: "sub_service", title: "تصليح سخانات المياه في دبي", h1: null },
];

describe("text matching", () => {
  it("tokenises English and Arabic, dropping filler words and plural s", () => {
    expect(tokens("Best villa maintenance services near me in Dubai")).toEqual(["villa", "maintenance", "service", "dubai"]);
    expect(tokens("water heater leaking, leaks")).toEqual(["water", "heater", "leak", "leak"]);
    expect(tokens("تصليح سخانات في دبي")).toEqual(["اصلاح", "سخانات", "دبي"]);
    expect(tokens("إصلاح السخانات")).toEqual(["اصلاح", "سخانات"]);
  });

  it("finds the clear page", () => {
    expect(textMatch("villa maintenance dubai", "en", pages)?.page_id).toBe("villa");
    expect(textMatch("villa maintenance in dubai", "en", pages)?.page_id).toBe("villa");
    expect(textMatch("villa maintenance palm jumeirah", "en", pages)?.page_id).toBe("villa-palm");
    expect(textMatch("apartment maintenance dubai", "en", pages)?.page_id).toBe("apartment");
    expect(textMatch("تصليح سخانات دبي", "ar", pages)?.page_id).toBe("heater-ar");
  });

  it("prefers the service page over a blog post with the same words", () => {
    expect(textMatch("water heater leaking", "en", pages)?.page_id).toBe("heater");
  });

  it("leaves ambiguous or unmatched keywords alone", () => {
    expect(textMatch("enterprise home rewiring", "en", pages)).toBeNull();           // "enterprise", "home" match nothing → coverage too low
    expect(textMatch("rewiring dubai", "en", pages)).toBeNull();                      // house vs office: no clear winner
    expect(textMatch("commercial property maintenance services", "en", pages)).toBeNull();
    expect(textMatch("villa maintenance dubai", "ar", pages)).toBeNull();              // never crosses languages
  });
});

// ------------------------------------------------------------------ assigning

function fakeDb(o: { keywords: Record<string, unknown>[]; queries?: Record<string, unknown>[]; qp?: Record<string, unknown>[]; ranks?: Record<string, unknown>[]; manual?: string[] }) {
  const updates: { page: string; ids: string[] }[] = [];
  const chain = (table: string) => {
    const f: Record<string, unknown> = {};
    let update: Record<string, unknown> | null = null;
    const c: Record<string, unknown> = {};
    for (const m of ["select", "eq", "gte", "not", "order", "limit", "is"]) c[m] = () => c;
    c.in = (k: string, v: unknown[]) => { f[k] = v; return c; };
    c.update = (p: Record<string, unknown>) => { update = p; return c; };
    c.then = (res: (v: unknown) => unknown) => {
      let data: unknown = null;
      if (update) {
        const ids = (f.id as string[]).filter((id) => !(o.manual ?? []).includes(id));      // set by a person meanwhile
        updates.push({ page: update.target_page_id as string, ids });
        data = ids.map((id) => ({ id }));
      } else if (table === "seo_keywords") data = o.keywords;
      else if (table === "seo_pages") data = pages;
      else if (table === "gsc_queries") data = (o.queries ?? []).filter((q) => (f.query as string[]).includes(q.query as string));
      else if (table === "gsc_daily_query_page") data = (o.qp ?? []).filter((r) => (f.query_id as string[]).includes(r.query_id as string));
      else if (table === "keyword_rank_history") data = (o.ranks ?? []).filter((r) => (f.keyword_id as string[]).includes(r.keyword_id as string));
      return Promise.resolve({ data, error: null }).then(res);
    };
    return c;
  };
  return { db: { from: chain } as unknown as SupabaseClient, updates };
}

describe("assigning target pages", () => {
  it("uses Search Console first, then rank tracking, then page text, and skips what was set by hand", async () => {
    const { db, updates } = fakeDb({
      keywords: [
        { id: "k1", keyword: "water heater leaking from bottom", normalized: "water heater leaking from bottom", locale: "en" },
        { id: "k2", keyword: "split ac not cooling but fan is running", normalized: "split ac not cooling but fan is running", locale: "en" },
        { id: "k3", keyword: "villa maintenance dubai", normalized: "villa maintenance dubai", locale: "en" },
        { id: "k4", keyword: "commercial property maintenance services", normalized: "commercial property maintenance services", locale: "en" },
        { id: "k5", keyword: "apartment maintenance dubai", normalized: "apartment maintenance dubai", locale: "en" },
      ],
      // Google showed the blog post most for k1: Search Console wins over text matching
      queries: [{ id: "q1", query: "water heater leaking from bottom", locale: "en" }],
      qp: [{ query_id: "q1", page_id: "heater-blog", impressions: 40 }, { query_id: "q1", page_id: "heater", impressions: 12 }, { query_id: "q1", page_id: "heater-blog", impressions: 5 }],
      ranks: [{ keyword_id: "k2", page_id: "electrical", checked_on: "2026-12-01" }],
      manual: ["k5"],
    });
    const r = await assignTargetPages(db, new Date("2026-12-02T00:00:00Z"));
    expect(r).toMatchObject({ checked: 5, assigned: 3, by: { search_console: 1, rank_tracking: 1, text_match: 1 }, unmatched: ["commercial property maintenance services"] });
    expect(updates).toContainEqual({ page: "heater-blog", ids: ["k1"] });
    expect(updates).toContainEqual({ page: "electrical", ids: ["k2"] });
    expect(updates).toContainEqual({ page: "villa", ids: ["k3"] });
    expect(updates).toContainEqual({ page: "apartment", ids: [] });                       // k5 was set by a person: untouched
  });
});
