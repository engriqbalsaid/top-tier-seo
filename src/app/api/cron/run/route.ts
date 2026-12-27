import { NextResponse, type NextRequest } from "next/server";
import { COMPANY_ID } from "@/lib/constants";
import { cronAuthorized, RUNNABLE_TASKS, runTaskForSitesInBackground } from "@/lib/run-in-app";
import { canPublish, listRunnerSites, pickSites, PUBLISHING_TASKS, TASK_FEATURE, type RunnerSite } from "@/lib/runner/sites";
import { missedDailyRuns, type ScheduledRow } from "@/lib/runner/catch-up";

export const dynamic = "force-dynamic";

/**
 * Starts a scheduled job: POST /api/cron/run?task=gsc_sync with "Authorization: Bearer <CRON_SECRET>".
 * Without `site` (or with site=all) the job runs for every website where it is enabled, one after the other;
 * site=<slug> (e.g. rapid-plumbers-dubai) runs it for that website only.
 * Answers 202 at once; the job continues in the background and its result appears in Settings.
 * Only enabled jobs run from here (use "Run now" in Settings to run a disabled one once).
 * The every-15-minutes call (task=change_requests) also starts, once, any enabled daily job whose cron call never
 * arrived (see src/lib/runner/catch-up.ts).
 */
export async function POST(req: NextRequest) {
  if (!cronAuthorized(req.headers.get("authorization"), process.env.CRON_SECRET)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const task = req.nextUrl.searchParams.get("task") ?? "";
  if (!RUNNABLE_TASKS.includes(task)) {
    return NextResponse.json({ error: `Unknown task. Use one of: ${RUNNABLE_TASKS.join(", ")}` }, { status: 400 });
  }
  const { createAdminClient } = await import("@/lib/supabase/admin");
  let all, sites;
  try {
    // companies is shared by every site, so any site's client can list them
    all = await listRunnerSites(createAdminClient(COMPANY_ID));
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
  try {
    sites = pickSites(all, req.nextUrl.searchParams.get("site"));
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 400 });
  }
  const enabled: typeof sites = [];
  for (const site of sites) {
    if (PUBLISHING_TASKS.has(task) && !canPublish(site, TASK_FEATURE[task])) continue;
    const { data } = await createAdminClient(site.id).from("scheduled_tasks").select("enabled").eq("task_key", task).maybeSingle();
    if (data?.enabled) enabled.push(site);
  }
  const caughtUp = task === "change_requests" ? await catchUp(all, createAdminClient) : [];
  if (!enabled.length) return NextResponse.json({ status: "disabled", task, message: "Enable the job in Settings first", ...(caughtUp.length ? { caught_up: caughtUp } : {}) }, { status: 409 });
  runTaskForSitesInBackground(enabled.map((s) => s.id), task, "api");
  return NextResponse.json({ status: "started", task, sites: enabled.map((s) => s.slug), ...(caughtUp.length ? { caught_up: caughtUp } : {}) }, { status: 202 });
}

/** Starts each website's missed daily runs (at most one per job and day); never fails the call. */
async function catchUp(sites: RunnerSite[], admin: (siteId: string) => ReturnType<typeof import("@/lib/supabase/admin").createAdminClient>) {
  const started: string[] = [];
  const now = new Date();
  for (const site of sites) {
    try {
      const db = admin(site.id);
      const { data } = await db.from("scheduled_tasks").select("task_key, enabled, schedule, last_run_at").eq("enabled", true);
      for (const m of missedDailyRuns((data ?? []) as ScheduledRow[], now)) {
        if (PUBLISHING_TASKS.has(m.task_key) && !canPublish(site, TASK_FEATURE[m.task_key])) continue;
        if (!RUNNABLE_TASKS.includes(m.task_key)) continue;
        // a run that started (and failed or is still going) counts: a failed run waits for its next scheduled time
        const { data: run } = await db.from("research_runs").select("id").eq("mode", m.task_key).gte("started_at", m.due.toISOString()).limit(1);
        if (run?.length) continue;
        runTaskForSitesInBackground([site.id], m.task_key, "api");
        started.push(`${site.slug}:${m.task_key}`);
      }
    } catch { /* catching up is best effort: the call's own job still runs */ }
  }
  return started;
}
