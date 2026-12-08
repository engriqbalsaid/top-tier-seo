import Link from "next/link";
import { RefreshButton } from "@/components/refresh-button";
import { REFRESH_MODULES, type RefreshModule } from "@/lib/seo/refresh";
import { createClient } from "@/lib/supabase/server";
import { formatDubai } from "@/lib/utils";

type Run = { mode: string; status: string; started_at: string; finished_at: string | null };
/** A "running" row older than the job time limit is a crashed run, not a live one. */
const isLive = (r: Run) => r.status === "running" && Date.parse(r.started_at) > Date.now() - 35 * 60_000;

/**
 * Refresh button for an Optimisation page: re-checks the pages that matter here (fixes that went live first), so fixed
 * pages leave the list and pages that newly need work appear. Shows the last run and keeps the page updating while it runs.
 */
export async function RefreshControl({ module }: { module: RefreshModule }) {
  const supabase = await createClient();
  const tasks = [...REFRESH_MODULES[module].tasks];
  const { data } = await supabase.from("research_runs").select("mode, status, started_at, finished_at")
    .in("mode", tasks).order("started_at", { ascending: false }).limit(tasks.length * 2);
  const runs = (data ?? []) as Run[];
  const running = runs.some(isLive);
  const last = runs.find((r) => r.status !== "running");
  return (
    <div className="flex flex-col items-end gap-1 text-end">
      <RefreshButton module={module} running={running} title={`Re-checks ${REFRESH_MODULES[module].what}.`} />
      <p className="text-xs text-ink-500">
        {running ? "Re-checking now; this page updates by itself."
          : last ? `Last checked ${formatDubai(last.finished_at ?? last.started_at)}${last.status === "succeeded" ? "" : ` (${last.status})`}` : "Not checked yet"}
      </p>
    </div>
  );
}

/**
 * Says which pages are left out of a list because a fix for them is in progress or live but not re-checked yet.
 * `items` are plain strings so the note stays a server component.
 */
export function FixedPagesNote({ items, what = "page" }: { items: { key: string; path: string; label: string }[]; what?: string }) {
  if (!items.length) return null;
  return (
    <details className="mb-4 rounded-lg border border-ink-200 bg-ink-50 px-4 py-2 text-sm text-ink-700">
      <summary className="cursor-pointer">
        {items.length} {what}{items.length === 1 ? "" : "s"} hidden because a fix is already on its way.{" "}
        <span className="text-ink-500">They come back after Refresh only if the live page still needs work.</span>
      </summary>
      <ul className="mt-2 space-y-1">
        {items.slice(0, 50).map((i) => (
          <li key={i.key} className="flex flex-wrap justify-between gap-2"><bdi className="min-w-0 truncate">{i.path}</bdi><span className="text-xs text-ink-500">{i.label}</span></li>
        ))}
      </ul>
      <p className="mt-2 text-xs"><Link href="/approvals" className="text-red-700 hover:underline">Open the Approval center</Link></p>
    </details>
  );
}
