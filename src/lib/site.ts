import "server-only";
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
