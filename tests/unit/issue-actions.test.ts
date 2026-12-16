import { beforeEach, describe, expect, it, vi } from "vitest";
import { ISSUE_INFO } from "@/lib/audit/analyze";
import { ISSUE_DRAFT_CHECKS, issueEditable, issueFixHelp, issueFixKind } from "@/lib/audit/issue-actions";
import { CONTENT_CHECKS } from "@/lib/content-checks";

describe("what can be done about each audit issue", () => {
  it("sorts every issue into edit (meta / content), 301 or code", () => {
    expect(["title_too_long", "meta_too_long", "meta_missing"].map(issueFixKind)).toEqual(["meta", "meta", "meta"]);
    expect(["google_canonical_other", "near_duplicate", "thin_content"].map(issueFixKind)).toEqual(["content", "content", "content"]);
    expect(["old_url_not_redirected", "old_url_error", "old_url_impressions"].map(issueFixKind)).toEqual(["redirect", "redirect", "none"]);
    // a missing H1 cannot be added by the website's H1 override, which only replaces an existing H1
    expect(["h1_missing", "h1_multiple", "noindex", "schema_missing", "images_missing_alt"].map(issueFixKind)).toEqual(["code", "code", "code", "code", "code"]);
    expect(Object.keys(ISSUE_INFO).filter(issueEditable).sort()).toEqual(Object.keys(ISSUE_DRAFT_CHECKS).sort());
  });

  it("asks the AI draft to fix checks it knows", () => {
    for (const check of Object.values(ISSUE_DRAFT_CHECKS)) expect(CONTENT_CHECKS[check], check).toBeDefined();
    expect(ISSUE_DRAFT_CHECKS.google_canonical_other).toBe("duplicate_content");
    expect(issueFixHelp("near_duplicate", true)).toMatch(/^Fix with AI/);
    expect(issueFixHelp("near_duplicate", false)).toMatch(/^Edit by hand/);
    expect(issueFixHelp("noindex", true)).toMatch(/website code/);
  });
});

// ------------------------------------------------------------------ the Fix with AI action

const PAGE = "11111111-1111-4111-8111-111111111111";
let redirected: string | null = null;
let draftChecks: string[] = [];
let page: Record<string, unknown> | null;
const chain = (data: unknown) => { const c: Record<string, unknown> = {}; for (const m of ["select", "eq", "in", "order", "limit"]) c[m] = () => c; c.maybeSingle = async () => ({ data, error: null }); return c; };
const supabase = {
  from: (t: string) => chain(t === "seo_pages" ? page : t === "page_content" ? { text: "some text", headings: [] } : null),
  rpc: async () => ({ data: t0, error: null }),
};
const t0 = { gsc_last: "2026-12-01" };
const admin = { from: () => ({ insert: () => ({ select: () => ({ single: async () => ({ data: { id: "d1" }, error: null }) }) }) }) };
vi.mock("@/lib/auth", () => ({ requireRole: async () => ({ supabase, user: { id: "u1", email: "e@x.test" }, error: null }), requireUser: async () => ({}) }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({ redirect: (u: string) => { redirected = u; } }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => admin }));
vi.mock("@/lib/site", () => ({ currentSiteId: async () => "00000000-0000-0000-0000-000000000001", publishingBlocked: async () => null, SITE_COOKIE: "site" }));
vi.mock("@/lib/seo/content-score", () => ({ pageContentScore: async () => ({ failed: [] }) }));
vi.mock("@/lib/ai/claude", () => ({ claudeClient: () => ({}), AiConfigError: class extends Error {}, BudgetExceededError: class extends Error {} }));
vi.mock("@/lib/ai/drafts", () => ({
  writeDraft: async (_c: unknown, _d: unknown, _a: unknown, input: { failedChecks: string[] }) => {
    draftChecks = input.failedChecks;
    return { draft: { focus_query: "q", rationale: "r", en: {}, ar: {} }, cost: 0.01, model: "m" };
  },
  writeFinalCopy: async () => ({}),
}));

const form = (issue: string) => { const f = new FormData(); f.set("page_id", PAGE); f.set("issue", issue); return f; };

describe("Fix with AI from the technical audit", () => {
  beforeEach(() => { redirected = null; draftChecks = []; page = { id: PAGE, url: "https://x/a", path: "/a", locale: "ar", page_type: "service", alternate_page_id: "p2" }; });

  it("rewrites the page copy for a Google-canonical page and opens the form for both languages", async () => {
    const { draftMetaFix } = await import("@/app/actions/ai");
    await draftMetaFix(null, form("google_canonical_other"));
    expect(draftChecks).toEqual(["duplicate_content"]);
    expect(redirected).toBe(`/approvals?new=${PAGE}&draft=d1`);
  });

  it("changes only the language with a title problem", async () => {
    const { draftMetaFix } = await import("@/app/actions/ai");
    await draftMetaFix(null, form("title_too_long"));
    expect(draftChecks).toEqual(["title_length"]);
    expect(redirected).toBe(`/approvals?new=${PAGE}&draft=d1&lang=ar`);
  });

  it("refuses issues that are not page text, and pages without the other language", async () => {
    const { draftMetaFix } = await import("@/app/actions/ai");
    expect(await draftMetaFix(null, form("noindex"))).toEqual({ ok: false, message: "Invalid request." });
    page = { ...page, alternate_page_id: null };
    expect((await draftMetaFix(null, form("thin_content")))?.message).toMatch(/no linked English version/);
    expect(redirected).toBeNull();
  });
});
