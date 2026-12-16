import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { assistantSystem, competitorSystem, reportSystem } from "@/lib/ai/prompts";
import { loadSiteBrief, type SiteBrief } from "@/lib/ai/site-brief";
import { TOP_SITE } from "./site-fixture";

const RAPID: SiteBrief = { name: "Rapid Plumbers Dubai", domain: "rapidplumbersdubai.com", summary: "Rapid Plumbers Dubai is a plumbing service in Dubai.",
  bilingual: false, publishing: false };

describe("AI prompts per website", () => {
  it("describe the website the team is working on", () => {
    for (const p of [assistantSystem(RAPID), reportSystem(RAPID), competitorSystem(RAPID)]) {
      expect(p).toContain("Rapid Plumbers Dubai");
      expect(p).toContain(RAPID.summary);
      expect(p).not.toMatch(/Top Tier Technical Services|toptiertechservices/);
    }
    expect(assistantSystem(TOP_SITE)).toContain("Arabic under /ar");
  });

  it("only offer change requests where the dashboard publishes, and Arabic only for the bilingual site", () => {
    expect(assistantSystem(TOP_SITE)).toContain("call draft_change_request");
    expect(assistantSystem(TOP_SITE)).toContain("English and Arabic versions");
    expect(assistantSystem(RAPID)).not.toContain("call draft_change_request");
    expect(assistantSystem(RAPID)).toContain("not set up yet");
    expect(competitorSystem(TOP_SITE)).toContain("the English and the Arabic page together");
    expect(competitorSystem(RAPID)).not.toContain("Arabic page");
  });

  it("are stable per website (prompt caching)", () => {
    expect(assistantSystem(RAPID)).toBe(assistantSystem({ ...RAPID }));
  });
});

describe("loadSiteBrief", () => {
  const db = (settings: Record<string, unknown> | null, company: Record<string, unknown> | null) => ({
    from: (t: string) => {
      const row = t === "seo_settings" ? settings : company;
      const b = { select: () => b, eq: () => b, maybeSingle: async () => ({ data: row, error: null }) };
      return b;
    },
  }) as unknown as SupabaseClient;

  it("reads the site's name, domain, description and languages", async () => {
    const brief = await loadSiteBrief(db(
      { company_id: "c", site_url: "https://acexpertsdubai.com/", locales: ["en"], business_summary: " AC Experts Dubai is an AC service. " },
      { name: "AC Experts Dubai", domain: "acexpertsdubai.com", publishing_enabled: false }));
    expect(brief).toEqual({ name: "AC Experts Dubai", domain: "acexpertsdubai.com", summary: "AC Experts Dubai is an AC service.", bilingual: false, publishing: false });
  });

  it("falls back to the name and address when there is no description", async () => {
    const brief = await loadSiteBrief(db({ company_id: "c", site_url: "https://www.toptiertechservices.com/", locales: ["en", "ar"], business_summary: null },
      { name: "Top Tier Technical Services LLC", domain: "toptiertechservices.com", publishing_enabled: true }));
    expect(brief.summary).toBe("Top Tier Technical Services LLC (https://www.toptiertechservices.com/).");
    expect(brief).toMatchObject({ bilingual: true, publishing: true });
  });

  it("fails clearly without a settings row", async () => {
    await expect(loadSiteBrief(db(null, null))).rejects.toThrow(/settings/);
  });
});
