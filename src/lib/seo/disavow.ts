// Toxic backlink reasons (the rules live in the database: backlink_toxicity) and the disavow.txt file for Google's
// disavow links tool. The dashboard only builds the file: uploading it is a manual step in Search Console.

export const TOXIC_REASONS: Record<string, { label: string; text: string }> = {
  spam_score: { label: "Moz spam score ≥ 30%", text: "Moz estimates a high share of sites with this profile are penalised or banned" },
  spam_tld: { label: "Spam-prone TLD", text: ".site, .cfd and .shop domains are cheap and widely used for link spam" },
  seo_in_name: { label: "\"seo\"/\"backlink\" in the name", text: "Domains named for SEO or backlinks are usually link sellers" },
  link_farm: { label: "Link farm", text: "100+ links to the site from one weak domain (Domain Authority under 20): site-wide or automated links" },
  pbn_pattern: { label: "Link network (PBN) pattern", text: "Links to 3+ of your competitors with Domain Authority under 10" },
};

export const reasonLabel = (code: string) => TOXIC_REASONS[code]?.label ?? code;

export interface DisavowRow { domain: string; reasons: string[]; manual: boolean }

/** The disavow file: one `domain:` line per domain, with a comment saying why. Domains are validated again here. */
export function disavowFile(rows: DisavowRow[], o: { site: string; date: string }): string {
  const ok = rows.filter((r) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(r.domain));
  const lines = [
    `# Disavow file for ${o.site}, generated ${o.date} by the Top Tier SEO dashboard.`,
    "# Review before uploading: https://search.google.com/search-console/disavow-links",
    "# Google advises disavowing only links that are spammy, artificial or low-quality and that you cannot get removed.",
    `# ${ok.length} domain(s). Rules: Moz spam score >= 30%, .site/.cfd/.shop, "seo"/"backlink" in the name, link farms, link networks; plus domains marked "disavow".`,
    "",
  ];
  for (const r of ok) {
    const why = r.manual ? "marked disavow" : r.reasons.map(reasonLabel).join("; ");
    lines.push(`# ${why}`, `domain:${r.domain}`);
  }
  return lines.join("\n") + "\n";
}
