import { NextResponse, type NextRequest } from "next/server";
import { cronAuthorized, RUNNABLE_TASKS, runTaskInBackground } from "@/lib/run-in-app";

export const dynamic = "force-dynamic";

/**
 * Starts a scheduled job: POST /api/cron/run?task=gsc_sync with "Authorization: Bearer <CRON_SECRET>".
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
  const { data } = await createAdminClient().from("scheduled_tasks").select("enabled").eq("task_key", task).maybeSingle();
  if (!data?.enabled) return NextResponse.json({ status: "disabled", task, message: "Enable the job in Settings first" }, { status: 409 });
  runTaskInBackground(task, "api");
  return NextResponse.json({ status: "started", task }, { status: 202 });
}
