import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

vi.mock("next/server", () => ({ after: (fn: () => unknown) => fn() }));
const { cronAuthorized, RUNNABLE_TASKS } = await import("@/lib/run-in-app");
const { runTask } = await import("@/lib/runner/run");

const SECRET = "s".repeat(40);

describe("cron endpoint authorisation", () => {
  it("accepts only the exact bearer secret", () => {
    expect(cronAuthorized(`Bearer ${SECRET}`, SECRET)).toBe(true);
    expect(cronAuthorized(`bearer ${SECRET}`, SECRET)).toBe(true);
    expect(cronAuthorized(`Bearer ${SECRET}x`, SECRET)).toBe(false);
    expect(cronAuthorized(SECRET, SECRET)).toBe(false);
    expect(cronAuthorized(null, SECRET)).toBe(false);
  });

  it("refuses everything when the secret is missing or too short", () => {
    expect(cronAuthorized("Bearer short", "short")).toBe(false);
    expect(cronAuthorized("Bearer ", undefined)).toBe(false);
  });

  it("lists only jobs that are implemented", () => {
    expect(RUNNABLE_TASKS).toEqual(expect.arrayContaining(["gsc_sync", "ga4_sync", "index_inspection", "moz_weekly", "rank_tracking"]));
    expect(RUNNABLE_TASKS).toEqual(expect.arrayContaining(["technical_audit", "pagespeed", "report_daily", "report_weekly"]));
    expect(RUNNABLE_TASKS).not.toContain("not_a_job");
  });
});

describe("run trigger", () => {
  it("records how a run was started", async () => {
    const calls: { fn: string; args: Record<string, unknown> }[] = [];
    const db = {
      from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { task_key: "x", module: "m", enabled: false, params: {} }, error: null }) }) }) }),
      rpc: async (fn: string, args: Record<string, unknown>) => { calls.push({ fn, args }); return { data: fn === "start_run" ? "r1" : null, error: null }; },
    } as unknown as SupabaseClient;
    await runTask(db, { taskKey: "x", dryRun: false, force: true, maxMinutes: 1, log: () => {}, handlers: {}, trigger: "manual" });
    expect(calls[0].args).toMatchObject({ p_trigger: "manual" });
  });
});
