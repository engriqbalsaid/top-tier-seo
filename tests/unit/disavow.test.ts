import { describe, expect, it } from "vitest";
import { citationAddSchema, citationUpdateSchema, domainReviewSchema } from "@/lib/schemas";
import { disavowFile, reasonLabel, TOXIC_REASONS } from "@/lib/seo/disavow";

describe("disavow.txt", () => {
  it("writes one domain: line per domain with the reason, and a header", () => {
    const txt = disavowFile([
      { domain: "spammy.com", reasons: ["spam_score", "spam_tld"], manual: false },
      { domain: "old-spam.xyz", reasons: [], manual: true },
      { domain: "bad domain\ninjected", reasons: [], manual: true },
    ], { site: "https://www.toptiertechservices.com/", date: "2026-12-09" });
    const lines = txt.trim().split("\n");
    expect(lines[0]).toBe("# Disavow file for https://www.toptiertechservices.com/, generated 2026-12-09 by the Top Tier SEO dashboard.");
    expect(lines.filter((l) => l.startsWith("domain:"))).toEqual(["domain:spammy.com", "domain:old-spam.xyz"]);
    expect(txt).toContain("# Moz spam score ≥ 30%; Spam-prone TLD\ndomain:spammy.com");
    expect(txt).toContain("# marked disavow\ndomain:old-spam.xyz");
    expect(txt).toContain("# 2 domain(s).");
    // every non-comment line is a valid disavow directive
    expect(lines.every((l) => l === "" || l.startsWith("#") || /^domain:[a-z0-9.-]+$/.test(l))).toBe(true);
  });

  it("labels every rule the database uses", () => {
    expect(Object.keys(TOXIC_REASONS)).toEqual(["spam_score", "spam_tld", "seo_in_name", "link_farm", "pbn_pattern"]);
    expect(reasonLabel("unknown_rule")).toBe("unknown_rule");
  });
});

describe("backlink and citation forms", () => {
  it("validates decisions and citations", () => {
    expect(domainReviewSchema.parse({ domain: " Spammy.COM ", decision: "disavow", note: "" })).toEqual({ domain: "spammy.com", decision: "disavow", note: null });
    expect(domainReviewSchema.safeParse({ domain: "spammy.com", decision: "delete" }).success).toBe(false);
    expect(domainReviewSchema.parse({ domain: "spammy.com", decision: "keep" })).toEqual({ domain: "spammy.com", decision: "keep" });   // the buttons send no note
    expect(domainReviewSchema.safeParse({ domain: "not a domain", decision: "keep" }).success).toBe(false);
    expect(citationUpdateSchema.parse({ id: "6f1c2c1e-8a4b-4c33-9a7e-2f1d3b4c5d6e", status: "live", listing_url: "", notes: " ok " }))
      .toMatchObject({ status: "live", listing_url: null, notes: "ok" });
    expect(citationUpdateSchema.safeParse({ id: "6f1c2c1e-8a4b-4c33-9a7e-2f1d3b4c5d6e", status: "live", listing_url: "javascript:alert(1)" }).success).toBe(false);
    expect(citationAddSchema.safeParse({ name: "Supplier page", url: "http://x.com", category: "partner" }).success).toBe(false);
    expect(citationAddSchema.parse({ name: "Supplier page", url: "https://x.com/installers", category: "partner" })).toMatchObject({ category: "partner" });
  });
});
