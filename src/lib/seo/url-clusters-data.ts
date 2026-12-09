// Loads the duplicate-pattern clusters. Works with the session client (pages, RLS applies) and the service-role client
// (automation); no server-only imports, so the runner can use it.
import type { SupabaseClient } from "@supabase/supabase-js";
import { buildClusters, type ClusterInput } from "./url-clusters";

export async function loadClusters(db: SupabaseClient, days = 28) {
  const { data, error } = await db.rpc("url_cluster_pages", { p_days: days });
  if (error) throw new Error(`url_cluster_pages: ${error.message}`);
  const input = (data ?? { members: [], targets: [] }) as ClusterInput;
  return { ...buildClusters(input), input };
}
