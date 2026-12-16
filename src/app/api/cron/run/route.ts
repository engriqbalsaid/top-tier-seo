import { NextResponse, type NextRequest } from "next/server";
import { COMPANY_ID } from "@/lib/constants";
import { cronAuthorized, RUNNABLE_TASKS, runTaskForSitesInBackground } from "@/lib/run-in-app";
import { canPublish, listRunnerSites, pickSites, PUBLISHING_TASKS, TASK_FEATURE } from "@/lib/runner/sites";

export const dynamic = "force-dynamic";

/**
 * Starts a scheduled job: POST /api/cron/run?task=gsc_sync with "Authorization: Bearer <CRON_SECRET>".
 * Without `site` (or with site=all) the job runs for every website where it is enabled, one after the other;
 * site=<slug> (e.g. rapid-plumbers-dubai) runs it for that website only.
 * Answers 202 at once; the job continues in the background and its result appears in Settings.
 * Only enabled jobs run from here (use "Run now" in Settings to run a disabled one once).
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
  if (!enabled.length) return NextResponse.json({ status: "disabled", task, message: "Enable the job in Settings first" }, { status: 409 });
  runTaskForSitesInBackground(enabled.map((s) => s.id), task, "api");
  return NextResponse.json({ status: "started", task, sites: enabled.map((s) => s.slug) }, { status: 202 });
}
