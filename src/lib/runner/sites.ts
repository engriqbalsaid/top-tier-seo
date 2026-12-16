// The websites the scheduled jobs work through (public.companies). Runner-safe: no server-only imports.
import type { SupabaseClient } from "@supabase/supabase-js";
import { profileFor, supports, type PublishFeature, type PublishProfile } from "../changes/profiles";

export interface RunnerSite {
  id: string;
  slug: string;
  name: string;
  short_name: string | null;
  brand_names: string[] | null;
  publishing_enabled: boolean;
  github_repo: string | null;
}

const COLUMNS = "id, slug, name, short_name, brand_names, publishing_enabled, github_repo";

/**
 * Jobs that change the live website (they open, update or merge pull requests, or create change requests). They run
 * only for a site whose publishing is set up and whose repository is the one the GitHub App is limited to.
 */
export const PUBLISHING_TASKS = new Set(["change_requests", "auto_optimize"]);

/** Every website, in the dashboard's order. companies is shared, so any site-limited client can read it. */
export async function listRunnerSites(db: SupabaseClient): Promise<RunnerSite[]> {
  const { data, error } = await db.from("companies").select(COLUMNS).order("sort_order").order("name");
  if (error) throw new Error(`Could not read the websites: ${error.message}`);
  return (data ?? []) as RunnerSite[];
}

export async function runnerSite(db: SupabaseClient, siteId: string): Promise<RunnerSite | null> {
  const { data, error } = await db.from("companies").select(COLUMNS).eq("id", siteId).maybeSingle<RunnerSite>();
  if (error) throw new Error(`Could not read the website: ${error.message}`);
  return data ?? null;
}

/** "all" (or nothing) = every site; otherwise one site by slug or id. Throws for an unknown site. */
export function pickSites(sites: RunnerSite[], wanted: string | null | undefined): RunnerSite[] {
  const w = wanted?.trim().toLowerCase();
  if (!w || w === "all") return sites;
  const one = sites.find((s) => s.slug === w || s.id === w);
  if (!one) throw new Error(`Unknown site "${wanted}". Use one of: all, ${sites.map((s) => s.slug).join(", ")}`);
  return [one];
}

/** The site's publishing profile, or null when publishing is off or its repository is not one the dashboard supports. */
export function publishProfile(site: Pick<RunnerSite, "publishing_enabled" | "github_repo"> | null): PublishProfile | null {
  return site?.publishing_enabled ? profileFor(site.github_repo) : null;
}

/** Whether jobs may change this site's live website through the GitHub App (optionally: with this feature). */
export function canPublish(site: Pick<RunnerSite, "publishing_enabled" | "github_repo"> | null, feature: PublishFeature = "meta"): boolean {
  return supports(publishProfile(site), feature);
}

/** The feature each publishing job needs. */
export const TASK_FEATURE: Record<string, PublishFeature> = { change_requests: "meta", auto_optimize: "automation" };

/** The names AI answers may use for the business: companies.brand_names, else the site's name. */
export function brandNames(site: Pick<RunnerSite, "brand_names" | "name" | "short_name"> | null): string[] {
  const names = (site?.brand_names ?? []).map((n) => n.trim()).filter(Boolean);
  if (names.length) return names;
  return [site?.name, site?.short_name].filter((n): n is string => !!n?.trim());
}
