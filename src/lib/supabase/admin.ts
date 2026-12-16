import "server-only";
import { createSiteServiceClient, type SiteClient } from "@/lib/site-scope";

/**
 * Service-role client for one website. The service role BYPASSES Row Level Security, so the client limits every
 * query to the site itself (see src/lib/site-scope.ts). Only used by server-side jobs and by server actions after
 * their own role check, never with data from an unchecked request.
 */
export function createAdminClient(siteId: string): SiteClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are not configured");
  return createSiteServiceClient(url, key, siteId);
}
