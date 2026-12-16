import "server-only";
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

/** Every website, in menu order (memoised per request). Reads through the signed-in session. */
export const listSites = cache(async (): Promise<Site[]> => {
  const { createClient } = await import("@/lib/supabase/server");
  const supabase = await createClient();
  const { data } = await supabase.from("companies").select(SITE_COLUMNS).order("sort_order").returns<Site[]>();
  return data ?? [];
});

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
export async function publishingBlocked(): Promise<string | null> {
  const site = await currentSite();
  if (site?.publishing_enabled) return null;
  return `Publishing changes to ${site?.name ?? "this website"} from the dashboard is not set up yet, so changes and AI page drafts cannot be made for it here.`;
}
