"use client";

import { useActionState, useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { refreshOptimisation } from "@/app/actions/refresh";
import { Button } from "@/components/ui";

/**
 * Starts a refresh and keeps the page's data updating until the background run has finished, so fixed pages drop
 * out and new ones appear without reloading.
 */
export function RefreshButton({ module, running, title }: { module: string; running: boolean; title: string }) {
  const router = useRouter();
  const [state, action, pending] = useActionState(refreshOptimisation, null);
  const lastState = useRef(state);
  const sawRun = useRef(false);

  useEffect(() => {
    if (state !== lastState.current) { lastState.current = state; sawRun.current = false; }
    if (running) {
      sawRun.current = true;
      const id = setInterval(() => router.refresh(), 20_000);
      return () => clearInterval(id);
    }
    // Just clicked: the run starts after the response, so check again shortly until it shows up (at most 2 minutes).
    if (!state?.ok || sawRun.current) return;
    const until = Date.now() + 120_000;
    const id = setInterval(() => { if (Date.now() > until) clearInterval(id); else router.refresh(); }, 5_000);
    return () => clearInterval(id);
  }, [state, running, router]);

  const busy = pending || running;
  return (
    <form action={action} className="flex flex-col items-end gap-1">
      <input type="hidden" name="module" value={module} />
      <Button type="submit" variant="secondary" disabled={busy} title={title}>
        <svg aria-hidden viewBox="0 0 20 20" className={`size-4 ${busy ? "animate-spin" : ""}`} fill="none" stroke="currentColor" strokeWidth="1.8">
          <path d="M16.5 10a6.5 6.5 0 1 1-1.9-4.6M16.5 3.5v3.5H13" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        {pending ? "Starting…" : running ? "Refreshing…" : "Refresh"}
      </Button>
      {state?.message && !running && <p role="status" className={`text-xs ${state.ok ? "text-success" : "text-error"}`}>{state.message}</p>}
    </form>
  );
}
