// Runs one scheduled job for several websites, one after the other. Each site has its own task settings, lock and
// run history; a site where the job is disabled is passed over quickly. Runner-safe: no server-only imports.
import type { SupabaseClient } from "@supabase/supabase-js";
import type { LogFn } from "./log";
import { runTask, type RunOutcome } from "./run";
import type { RunnerSite } from "./sites";

type RunOptions = Omit<Parameters<typeof runTask>[1], "log">;

export interface SiteOutcome extends RunOutcome { site: string }

export async function runTaskForSites(sites: RunnerSite[], clientFor: (siteId: string) => SupabaseClient,
  o: RunOptions & { log: LogFn }): Promise<SiteOutcome[]> {
  const out: SiteOutcome[] = [];
  for (const site of sites) {
    const log: LogFn = (event, data = {}) => o.log(event, { site: site.slug, ...data });
    try {
      out.push({ site: site.slug, ...(await runTask(clientFor(site.id), { ...o, log })) });
    } catch (e) {
      log("run_error", { task: o.taskKey, message: (e as Error).message });
      out.push({ site: site.slug, status: "failed", runId: null, summary: (e as Error).message });
    }
  }
  return out;
}

/**
 * The runner's exit code over every site: 1 if any run failed, else 3 if any was partial / locked / timed out,
 * else 2 if the task is unknown everywhere, else 0. A task missing for some sites only is not an error.
 */
export function exitCode(outcomes: SiteOutcome[]): number {
  const s = outcomes.map((o) => o.status);
  if (s.some((x) => x === "failed")) return 1;
  if (s.some((x) => x === "partial" || x === "locked" || x === "timeout")) return 3;
  if (s.length && s.every((x) => x === "unknown_task")) return 2;
  return 0;
}
