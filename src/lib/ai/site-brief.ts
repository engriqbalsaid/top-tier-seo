// The website the AI works for: its name, domain and the business description from Settings.
// No server-only imports: the runner (reports) uses it too.
import { profileFor, supports } from "@/lib/changes/profiles";
import type { SupabaseClient } from "@supabase/supabase-js";

export interface SiteBrief {
  name: string;
  domain: string;
  /** What the business does (seo_settings.business_summary), or a one-line fallback. */
  summary: string;
  /** English and Arabic pages (the website's locales include ar). */
  bilingual: boolean;
  /**
   * The assistant may draft change requests for this website: publishing is on (companies.publishing_enabled) and the
   * site's publishing profile takes AI-drafted changes (Top Tier; the English-only sites take hand-written ones only).
   */
  publishing: boolean;
}

/**
 * Loads the brief of the client's site. Works with the session client (RLS limits it to the current site) and with a
 * site-scoped service client (createSiteServiceClient); both see exactly one settings row.
 */
export async function loadSiteBrief(db: SupabaseClient): Promise<SiteBrief> {
  const { data: s, error } = await db.from("seo_settings").select("company_id, site_url, locales, business_summary")
    .maybeSingle<{ company_id: string; site_url: string; locales: string[] | null; business_summary: string | null }>();
  if (error || !s) throw new Error(`Could not read the website's settings: ${error?.message ?? "no settings row"}`);
  const { data: c } = await db.from("companies").select("name, domain, publishing_enabled, github_repo").eq("id", s.company_id)
    .maybeSingle<{ name: string; domain: string; publishing_enabled: boolean | null; github_repo?: string | null }>();
  const name = c?.name ?? new URL(s.site_url).hostname;
  return {
    name,
    domain: c?.domain ?? new URL(s.site_url).hostname.replace(/^www\./, ""),
    summary: s.business_summary?.trim() || `${name} (${s.site_url}).`,
    bilingual: (s.locales ?? []).includes("ar"),
    publishing: c?.publishing_enabled === true && (c.github_repo === undefined || supports(profileFor(c.github_repo), "ai_drafts")),
  };
}
