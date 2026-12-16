// What the dashboard can publish to each website, by its GitHub repository (companies.github_repo). Only the
// repositories listed here can be written to, and only with the features listed for them. Runner-safe.

/** Things the dashboard can change on a website (each through a pull request a person approves). */
export type PublishFeature =
  | "meta"            // title and meta description
  | "h1"              // the page's visible H1, with a meta change
  | "page_copy"       // body copy (intro, sections, FAQs) on service and sub-service pages
  | "internal_link"   // internal links in the website's texts
  | "consolidate"     // old URL consolidation (redirects)
  | "cannibalization" // fixing pages that compete for the same search
  | "ai_drafts"       // AI page drafts (copy written for the bilingual site)
  | "automation";     // the nightly automation (Settings → Automation)

export interface PublishProfile {
  /** owner/name on GitHub; the GitHub App token is limited to this one repository. */
  repo: string;
  /** The overrides file the change requests edit. */
  overridesFile: string;
  /** English and Arabic pages change together (Top Tier); otherwise one English page per change. */
  bilingual: boolean;
  /** Added by the website to titles that do not name the brand ("" = titles are used as written). */
  brandSuffix: { en: string; ar: string };
  /** Words that mean the title already names the brand (no suffix is then added). */
  brand: RegExp;
  features: readonly PublishFeature[];
}

export const TOP_TIER_PROFILE: PublishProfile = {
  repo: "engriqbalsaid/top-tier",
  overridesFile: "src/i18n/seo-overrides.json",
  bilingual: true,
  brandSuffix: { en: " | Top Tier", ar: " | توب تير" },
  brand: /top tier|توب تير/i,
  features: ["meta", "h1", "page_copy", "internal_link", "consolidate", "cannibalization", "ai_drafts", "automation"],
};

/** English-only websites with lib/seo-overrides.json (title and description only, used exactly as written). */
const englishOnly = (repo: string, brand: RegExp): PublishProfile => ({
  repo, overridesFile: "lib/seo-overrides.json", bilingual: false, brandSuffix: { en: "", ar: "" }, brand, features: ["meta"],
});

export const PUBLISH_PROFILES: readonly PublishProfile[] = [
  TOP_TIER_PROFILE,
  englishOnly("engriqbalsaid/rapid-plumbers-dubai", /rapid plumbers/i),
  englishOnly("engriqbalsaid/ac-experts-dubai", /ac experts/i),
];

export function profileFor(repo: string | null | undefined): PublishProfile | null {
  return PUBLISH_PROFILES.find((p) => p.repo === repo) ?? null;
}

export function supports(profile: PublishProfile | null, feature: PublishFeature): boolean {
  return !!profile?.features.includes(feature);
}

/** The repository's owner and name, for the GitHub API. */
export function repoParts(profile: PublishProfile): { owner: string; name: string } {
  const [owner, name] = profile.repo.split("/");
  return { owner, name };
}
