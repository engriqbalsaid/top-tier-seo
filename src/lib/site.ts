import "server-only";
import { profileFor, supports, TOP_TIER_PROFILE, type PublishFeature, type PublishProfile } from "@/lib/changes/profiles";
import { cache } from "react";
import { cookies } from "next/headers";
import { COMPANY_ID } from "@/lib/constants";
import { SITE_ID_RE } from "@/lib/site-scope";

/** Cookie holding the website the signed-in user is working on (public.companies.id). */
export const SITE_COOKIE = "site";

/**
 * The website this request works on: the site cookie, or Top Tier when it is missing or malformed.
 * An id that is well-formed but unknown reaches the database, which then shows no site at all (never Top Tier).
 */
export async function currentSiteId(): Promise<string> {
  const value = (await cookies()).get(SITE_COOKIE)?.value?.toLowerCase();
  return value && SITE_ID_RE.test(value) ? value : COMPANY_ID;
}

/** A website managed in the portal (public.companies). */
export interface Site {
  id: string;
  name: string;
  short_name: string;
  slug: string;
  domain: string;
  website: string;
  brand_names: string[];
  github_repo: string | null;
  publishing_enabled: boolean;
}
const SITE_COLUMNS = "id, name, short_name, slug, domain, website, brand_names, github_repo, publishing_enabled";

/**
 * Every website, in menu order, and the database's error if they could not be read (memoised per request).
 * Reads through the signed-in session. The error is the database's own message (no secrets), shown to the user
 * so a missing migration or a stale API schema cache is visible instead of an empty menu.
 */
export const loadSites = cache(async (): Promise<{ sites: Site[]; error: string | null }> => {
  const { createClient } = await import("@/lib/supabase/server");
  const supabase = await createClient();
  const { data, error } = await supabase.from("companies").select(SITE_COLUMNS).order("sort_order").returns<Site[]>();
  if (error) console.error(`Could not read the websites: ${error.message}`);
  return { sites: data ?? [], error: error ? error.message : null };
});

/** Every website, in menu order (memoised per request). */
export const listSites = cache(async (): Promise<Site[]> => (await loadSites()).sites);

/** The website this request works on, or null when the cookie names no known site. */
export const currentSite = cache(async (): Promise<Site | null> => {
  const [id, sites] = await Promise.all([currentSiteId(), listSites()]);
  return sites.find((s) => s.id === id) ?? null;
});

/** The site's settings row values the AI and the pages need (through the session, so RLS applies). */
export const currentSiteProfile = cache(async () => {
  const { createClient } = await import("@/lib/supabase/server");
  const supabase = await createClient();
  const { data } = await supabase.from("seo_settings").select("site_url, locales, business_summary")
    .maybeSingle<{ site_url: string; locales: string[]; business_summary: string | null }>();
  return data;
});

/**
 * Why changes cannot be proposed for the current website, or null when they can. Change requests and AI page drafts
 * are only made for websites the dashboard publishes to (companies.publishing_enabled); the database refuses others too.
 */
export async function publishingBlocked(feature: PublishFeature = "meta"): Promise<string | null> {
  const site = await currentSite();
  const name = site?.name ?? "this website";
  if (!site?.publishing_enabled || !profileFor(site.github_repo)) {
    return `Publishing changes to ${name} from the dashboard is not set up yet, so changes and AI page drafts cannot be made for it here.`;
  }
  if (!supports(profileFor(site.github_repo), feature)) {
    return `${FEATURE_LABEL[feature]} cannot be published to ${name} from the dashboard yet: only title and description changes can.`;
  }
  return null;
}

const FEATURE_LABEL: Record<PublishFeature, string> = {
  meta: "Title and description changes", h1: "H1 changes", page_copy: "Page copy changes", internal_link: "Internal link changes",
  consolidate: "URL consolidation", cannibalization: "Cannibalization fixes", ai_drafts: "AI page drafts", automation: "Automation",
};

/**
 * How the current website takes changes, for showing forms: its publishing profile even while publishing is still off
 * (so the form matches what will be published), Top Tier's when the site has none.
 */
export async function sitePublishProfile(): Promise<PublishProfile> {
  const site = await currentSite();
  return profileFor(site?.github_repo) ?? TOP_TIER_PROFILE;
}

/** The current website's publishing profile (null when publishing to it is not set up). */
export async function currentPublishProfile() {
  const site = await currentSite();
  return site?.publishing_enabled ? profileFor(site.github_repo) : null;
}
