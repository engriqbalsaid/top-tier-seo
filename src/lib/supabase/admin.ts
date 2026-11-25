import "server-only";
import { createClient } from "@supabase/supabase-js";

/**
 * Service-role client. It BYPASSES Row Level Security, so it is only used by server-side jobs
 * (the scheduled runner and authenticated cron/API routes), never with data from an unchecked request.
 */
export function createAdminClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are not configured");
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}
