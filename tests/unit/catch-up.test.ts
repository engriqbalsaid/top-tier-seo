import { describe, expect, it } from "vitest";
import { lastDailyDue, missedDailyRuns } from "@/lib/runner/catch-up";

describe("catching up missed daily jobs", () => {
  it("finds a daily schedule's latest due time, in UTC", () => {
    expect(lastDailyDue("0 20 * * *", new Date("2026-12-27T09:30:00Z"))?.toISOString()).toBe("2026-12-26T20:00:00.000Z");
    expect(lastDailyDue("0 20 * * *", new Date("2026-12-27T20:00:00Z"))?.toISOString()).toBe("2026-12-27T20:00:00.000Z");
    expect(lastDailyDue("30 1 * * *", new Date("2026-12-27T09:30:00Z"))?.toISOString()).toBe("2026-12-27T01:30:00.000Z");
    expect(lastDailyDue("*/15 * * * *", new Date())).toBeNull();
    expect(lastDailyDue("0 */2 * * 6,0", new Date())).toBeNull();
    expect(lastDailyDue("0 25 * * *", new Date())).toBeNull();
  });

  it("lists enabled daily jobs that missed their run, after a grace period and only for 18 hours", () => {
    const row = (task_key: string, last_run_at: string | null, enabled = true, schedule = "0 20 * * *") => ({ task_key, enabled, schedule, last_run_at });
    const at = (iso: string) => missedDailyRuns([row("auto_optimize", "2026-12-25T20:00:41Z"), row("gsc_sync", "2026-12-25T07:20:00Z", true, "30 1 * * *")], new Date(iso)).map((m) => m.task_key);
    expect(at("2026-12-26T20:10:00Z")).toEqual([]);                                 // auto_optimize may still be running; gsc_sync too late
    expect(at("2026-12-26T20:30:00Z")).toEqual(["auto_optimize"]);
    expect(at("2026-12-27T13:59:00Z")).toEqual(["gsc_sync", "auto_optimize"]);      // Search Console first
    expect(at("2026-12-27T14:01:00Z")).toEqual(["gsc_sync"]);                       // too late: tonight's run is next
    const now = new Date("2026-12-27T09:30:00Z");
    expect(missedDailyRuns([row("auto_optimize", "2026-12-26T20:20:00Z")], now)).toEqual([]);        // ran
    expect(missedDailyRuns([row("auto_optimize", "2026-12-25T20:00:00Z", false)], now)).toEqual([]); // switched off
    expect(missedDailyRuns([row("auto_optimize", null)], now)).toEqual([]);                          // never run: not started from here
    expect(missedDailyRuns([row("report_daily", "2026-12-25T17:00:00Z", true, "0 17 * * *")], now)).toEqual([]);
  });
});
