import { describe, expect, it } from "vitest";
import { applyOverrides, checkLive, metaProblems, pullRequestText, type MetaChange } from "@/lib/changes/meta";

const EN_T = "Villa Maintenance Dubai | Annual Contracts", EN_D = "Villa maintenance in Dubai: AC, plumbing, electrical and painting under one annual contract, with same-day visits.";
const AR_T = "صيانة الفلل في دبي | عقود سنوية", AR_D = "صيانة الفلل في دبي: المكيفات والسباكة والكهرباء والدهان ضمن عقد سنوي واحد مع زيارات في نفس اليوم.";
const change = (locale: "en" | "ar", h1?: string): MetaChange => ({
  page_id: locale, path: locale === "en" ? "/services/villa-maintenance-dubai" : "/ar/صيانة-الفلل/خدمات", url: `https://x/${locale}`, locale,
  current: { title: "Old title here", description: "Old description that is long enough to pass the fifty characters.", ...(h1 !== undefined ? { h1: "Old heading" } : {}) },
  proposed: { title: locale === "en" ? EN_T : AR_T, description: locale === "en" ? EN_D : AR_D, ...(h1 !== undefined ? { h1 } : {}) },
});

describe("H1 in title/description changes", () => {
  it("checks the H1's length and language, and needs both languages", () => {
    expect(metaProblems([change("en", "Villa Maintenance in Dubai"), change("ar", "صيانة الفلل في دبي")])).toEqual([]);
    expect(metaProblems([change("en", "Short"), change("ar", "صيانة الفلل في دبي")])).toEqual(["English H1 must be 10-90 characters (now 5)."]);
    expect(metaProblems([change("en", "Villa Maintenance in Dubai"), change("ar", "Villa maintenance Dubai")])).toContain("The Arabic H1 must be written in Arabic.");
    expect(metaProblems([change("en", "Villa Maintenance in Dubai"), change("ar")])).toContain("An H1 change needs the English and the Arabic H1 together.");
    expect(metaProblems([change("en"), change("ar")])).toEqual([]);   // no H1: unchanged behaviour
  });

  it("writes the H1 into seo-overrides.json and keeps an earlier H1 when a later change has none", () => {
    const first = JSON.parse(applyOverrides(null, [change("en", "Villa Maintenance in Dubai"), change("ar", "صيانة الفلل في دبي")], "r1"));
    expect(first["/services/villa-maintenance-dubai"]).toEqual({ title: EN_T, description: EN_D, h1: "Villa Maintenance in Dubai", ref: "r1" });
    const second = JSON.parse(applyOverrides(JSON.stringify(first), [change("en"), change("ar")], "r2"));
    expect(second["/ar/صيانة-الفلل/خدمات"]).toMatchObject({ h1: "صيانة الفلل في دبي", ref: "r2" });
  });

  it("lists the H1 in the pull request and checks it on the live page", () => {
    const pr = pullRequestText({ id: "abcdef12-0000", title: "t", reason: "", changes: [change("en", "Villa Maintenance in Dubai"), change("ar", "صيانة الفلل في دبي")] });
    expect(pr.title).toBe("SEO: title, description and H1 for /services/villa-maintenance-dubai");
    expect(pr.body).toContain("| EN | H1 | Old heading | Villa Maintenance in Dubai |");
    expect(pullRequestText({ id: "abcdef12-0000", title: "t", reason: "", changes: [change("en"), change("ar")] }).title).toBe("SEO: title and description for /services/villa-maintenance-dubai");
    const html = (h1: string) => `<html><head><title>${EN_T} | Top Tier</title><meta name="description" content="${EN_D}"></head><body><h1>
      ${h1}</h1></body></html>`;
    expect(checkLive(html("Villa Maintenance in Dubai"), change("en", "Villa Maintenance in Dubai")).ok).toBe(true);
    expect(checkLive(html("Old heading"), change("en", "Villa Maintenance in Dubai"))).toMatchObject({ ok: false, h1: "Old heading" });
    expect(checkLive(html("Anything"), change("en")).ok).toBe(true);
  });
});
