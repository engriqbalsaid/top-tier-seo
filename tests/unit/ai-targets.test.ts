import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { draftPrompt, type DraftInput } from "@/lib/ai/drafts";
import { assignPromptTargets, citationStatus, normUrl, priorityPages, type PromptStatus } from "@/lib/ai/visibility-targets";
import { pickPages } from "@/lib/runner/jobs/auto-optimize";
import { textMatch, type PageLite } from "@/lib/seo/target-pages";

const T = "https://www.toptiertechservices.com/services/ac-maintenance-dubai";
const chk = (urls: string[], site = urls.some((u) => u.includes("toptier")), error: string | null = null) => ({ site_cited: site, cited_urls: urls, error });

describe("AI citation status", () => {
  it("compares addresses without www, trailing slash, query or encoding", () => {
    expect(normUrl("https://toptiertechservices.com/services/ac-maintenance-dubai/?utm=x#a")).toBe(normUrl(T));
    expect(normUrl("https://www.toptiertechservices.com/ar/%D8%AE%D8%AF%D9%85%D8%A7%D8%AA")).toBe("toptiertechservices.com/ar/خدمات");
    expect(normUrl("not a url")).toBeNull();
  });

  it("knows cited, another page, lost, not cited and not asked", () => {
    expect(citationStatus(T, [chk([T + "/"])])).toBe("page_cited");
    expect(citationStatus(T, [chk(["https://toptiertechservices.com/"])])).toBe("other_page");
    expect(citationStatus(T, [chk(["https://rival.ae/"]), chk([T])])).toBe("lost");
    expect(citationStatus(T, [chk(["https://rival.ae/"])])).toBe("not_cited");
    expect(citationStatus(T, [chk([], false, "timeout")])).toBe("unknown");
    expect(citationStatus(T, [chk([], false, "timeout"), chk([T])])).toBe("page_cited");   // failed checks are ignored
    expect(citationStatus(null, [chk(["https://rival.ae/"])])).toBe("not_cited");
  });

  it("lists pages that need work with their questions, including the other-language page", () => {
    const s = (prompt: string, status: PromptStatus["status"], target: string | null, alt: string | null = null): PromptStatus =>
      ({ prompt_id: prompt, prompt, locale: "en", target_page_id: target, target_path: target, alternate_page_id: alt, status });
    const m = priorityPages([s("q1", "lost", "en1", "ar1"), s("q2", "not_cited", "en1", "ar1"), s("q3", "page_cited", "en2"), s("q4", "not_cited", null)]);
    expect(Object.fromEntries(m)).toEqual({ en1: ["q1", "q2"], ar1: ["q1", "q2"] });
  });

  it("matches starter questions to the right service page", () => {
    const pages: PageLite[] = [
      { id: "ac", path: "/services/ac-maintenance-dubai", locale: "en", page_type: "service", title: "AC Maintenance Dubai", h1: "AC Maintenance" },
      { id: "paint", path: "/services/villa-painting-dubai", locale: "en", page_type: "service", title: "Villa Painting Dubai", h1: "Villa Painting" },
      { id: "plumb", path: "/services/plumbing-services-dubai", locale: "en", page_type: "service", title: "Plumbing Services Dubai", h1: "Plumbing" },
    ];
    expect(textMatch("What is the best AC maintenance company in Dubai?", "en", pages)?.page_id).toBe("ac");
    expect(textMatch("Recommend a villa painting company in Dubai.", "en", pages)?.page_id).toBe("paint");
  });
});

describe("planned target pages for starter questions", () => {
  // minimal chainable stand-in: reads return the table's rows, update(...).eq("id", x) is recorded
  const fake = (tables: Record<string, unknown[]>) => {
    const updates: { id: string; values: Record<string, unknown> }[] = [];
    const db = {
      from: (table: string) => {
        const q = {
          select: () => q, is: () => q, eq: () => q, limit: () => q,
          update: (values: Record<string, unknown>) => ({ eq: async (_: string, id: string) => { updates.push({ id, values }); return { error: null }; } }),
          then: (ok: (v: { data: unknown[]; error: null }) => unknown) => Promise.resolve({ data: tables[table] ?? [], error: null }).then(ok),
        };
        return q;
      },
    } as unknown as SupabaseClient;
    return { db, updates };
  };
  const pages: PageLite[] = [
    { id: "duct", path: "/areas/ac-duct-cleaning-services-al-barari", locale: "en", page_type: "service_area", title: "AC Duct Cleaning Al Barari", h1: null },
    { id: "duct-ar", path: "/ar/المناطق/تنظيف-مجاري-المكيفات-في-البراري", locale: "ar", page_type: "area", title: null, h1: null },
    { id: "ac", path: "/services/ac-maintenance-dubai", locale: "en", page_type: "service", title: "AC Maintenance Dubai", h1: "AC Maintenance" },
  ];

  it("links the planned page once it is in the inventory, and waits (no guessing) until then", async () => {
    const { db, updates } = fake({
      ai_visibility_prompts: [
        { id: "q1", prompt: "How much does AC duct cleaning cost in Al Barari, Dubai?", locale: "en", target_path: "/areas/ac-duct-cleaning-services-al-barari" },
        { id: "q2", prompt: "كم سعر تنظيف مجاري المكيفات في البراري بدبي؟", locale: "ar", target_path: "/ar/المناطق/تنظيف-مجاري-المكيفات-في-البراري" },
        { id: "q3", prompt: "Recommend a reliable handyman in JVC.", locale: "en", target_path: "/areas/handyman-services-jumeirah-village-circle" },
        { id: "q4", prompt: "What is the best AC maintenance company in Dubai?", locale: "en", target_path: null },
      ],
      seo_pages: pages,
    });
    expect(await assignPromptTargets(db)).toEqual({ checked: 4, assigned: 3 });
    expect(updates).toEqual([
      { id: "q1", values: { target_page_id: "duct", target_method: "manual" } },
      { id: "q2", values: { target_page_id: "duct-ar", target_method: "manual" } },
      { id: "q4", values: { target_page_id: "ac", target_method: "auto" } },
    ]);
  });
});

describe("automation uses AI questions", () => {
  const s = (page_id: string, score: number, impressions: number) => ({ page_id, path: `/${page_id}`, locale: "en", score, impressions, failed: ["focus_not_in_title"] });
  it("works on pages that are not cited first", () => {
    expect(pickPages([s("big", 50, 900), s("ai", 80, 20)], 85, new Set(), new Map([["ai", ["q"]]])).map((p) => p.page_id)).toEqual(["ai", "big"]);
    expect(pickPages([s("big", 50, 900), s("ai", 80, 20)], 85, new Set()).map((p) => p.page_id)).toEqual(["big", "ai"]);
  });
  it("tells Claude which questions the page should answer", () => {
    const d: DraftInput = { page: { url: T, path: "/x", locale: "en", page_type: "service", title: "t", meta_description: "d", h1: "h", word_count: 500 },
      alternatePath: null, headings: [], text: "x", queries: [], failedChecks: [] };
    expect(draftPrompt(d)).not.toContain("AI assistants");
    expect(draftPrompt({ ...d, aiQuestions: ["Who can repair my AC in Dubai today?"] })).toContain("- Who can repair my AC in Dubai today?");
  });
});
