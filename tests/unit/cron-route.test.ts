// POST /api/cron/run: which websites a scheduled job starts for.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const SECRET = "s".repeat(40);
const TOP = { id: "00000000-0000-0000-0000-000000000001", slug: "top-tier", name: "Top Tier", short_name: null, brand_names: null, publishing_enabled: true, github_repo: "engriqbalsaid/top-tier" };
const RAPID = { id: "00000000-0000-0000-0000-000000000002", slug: "rapid-plumbers-dubai", name: "Rapid Plumbers Dubai", short_name: null, brand_names: null, publishing_enabled: false, github_repo: "engriqbalsaid/rapid-plumbers-dubai" };
const AC = { id: "00000000-0000-0000-0000-000000000003", slug: "ac-experts-dubai", name: "AC Experts Dubai", short_name: null, brand_names: null, publishing_enabled: false, github_repo: "engriqbalsaid/ac-experts-dubai" };

let enabled: Record<string, boolean> = {};
// catch-up: each site's enabled daily jobs, and the runs started since their due time
let schedules: Record<string, { task_key: string; enabled: boolean; schedule: string; last_run_at: string | null }[]> = {};
let runsSince: Record<string, string[]> = {};
const started: { siteIds: string[]; task: string }[] = [];

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: (siteId: string) => ({
    from: (table: string) => ({
      select: () => {
        let mode = "";
        const c: Record<string, unknown> = {
          order: () => ({ order: async () => ({ data: [TOP, RAPID, AC], error: null }) }),
          maybeSingle: async () => ({ data: table === "scheduled_tasks" ? { enabled: !!enabled[siteId] } : null, error: null }),
          eq: (k: string, v: unknown) => { if (k === "mode") mode = String(v); return c; },
          gte: () => c,
          limit: async () => ({ data: (runsSince[siteId] ?? []).includes(mode) ? [{ id: "r" }] : [], error: null }),
          then: (res: (v: unknown) => unknown) => Promise.resolve({ data: table === "scheduled_tasks" ? schedules[siteId] ?? [] : [], error: null }).then(res),
        };
        return c;
      },
    }),
  }),
}));
vi.mock("@/lib/run-in-app", () => ({
  cronAuthorized: (h: string | null) => h === `Bearer ${SECRET}`,
  RUNNABLE_TASKS: ["gsc_sync", "change_requests", "auto_optimize", "report_daily"],
  runTaskForSitesInBackground: (siteIds: string[], task: string) => { started.push({ siteIds, task }); },
}));
const { POST } = await import("@/app/api/cron/run/route");

const call = (query: string) => POST(new NextRequest(`https://seo.example.com/api/cron/run?${query}`, { method: "POST", headers: { authorization: `Bearer ${SECRET}` } }));

describe("cron endpoint sites", () => {
  beforeEach(() => { enabled = {}; schedules = {}; runsSince = {}; started.length = 0; vi.useRealTimers(); });

  it("runs the job for every site where it is enabled, one after the other", async () => {
    enabled = { [TOP.id]: true, [AC.id]: true };
    const res = await call("task=gsc_sync");
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ status: "started", task: "gsc_sync", sites: ["top-tier", "ac-experts-dubai"] });
    expect(started).toEqual([{ siteIds: [TOP.id, AC.id], task: "gsc_sync" }]);
  });

  it("runs one site with site=<slug>", async () => {
    enabled = { [TOP.id]: true, [RAPID.id]: true };
    const res = await call("task=gsc_sync&site=rapid-plumbers-dubai");
    expect(await res.json()).toMatchObject({ sites: ["rapid-plumbers-dubai"] });
    expect(started[0].siteIds).toEqual([RAPID.id]);
  });

  it("refuses an unknown site and a job enabled nowhere", async () => {
    const bad = await call("task=gsc_sync&site=nope");
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toMatch(/Unknown site/);
    expect((await call("task=gsc_sync")).status).toBe(409);
    expect(started).toEqual([]);
  });

  it("never starts publishing jobs for sites without publishing, even when switched on", async () => {
    enabled = { [TOP.id]: true, [RAPID.id]: true, [AC.id]: true };
    expect(await (await call("task=change_requests")).json()).toMatchObject({ sites: ["top-tier"] });
    expect((await call("task=change_requests&site=ac-experts-dubai")).status).toBe(409);
  });

  it("starts a missed nightly run once, from the every-15-minutes call", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-27T09:30:00Z"));
    enabled = { [TOP.id]: true };
    schedules = {
      [TOP.id]: [
        { task_key: "auto_optimize", enabled: true, schedule: "0 20 * * *", last_run_at: "2026-12-25T20:00:41Z" },   // 26 Dec 20:00 missed
        { task_key: "gsc_sync", enabled: true, schedule: "30 1 * * *", last_run_at: "2026-12-27T01:31:00Z" },        // ran today
        { task_key: "report_daily", enabled: true, schedule: "0 17 * * *", last_run_at: "2026-12-25T17:00:00Z" },    // never caught up
      ],
      [AC.id]: [{ task_key: "gsc_sync", enabled: true, schedule: "30 1 * * *", last_run_at: "2026-12-25T01:30:00Z" }],
    };
    const res = await call("task=change_requests");
    expect(await res.json()).toMatchObject({ status: "started", sites: ["top-tier"], caught_up: ["top-tier:auto_optimize", "ac-experts-dubai:gsc_sync"] });
    expect(started.map((s) => s.task)).toEqual(["auto_optimize", "gsc_sync", "change_requests"]);

    // a run already started since the due time (still going, or failed): not started again
    started.length = 0;
    runsSince = { [TOP.id]: ["auto_optimize"], [AC.id]: ["gsc_sync"] };
    expect(await (await call("task=change_requests")).json()).not.toHaveProperty("caught_up");
    expect(started.map((s) => s.task)).toEqual(["change_requests"]);

    // other jobs' calls never catch up
    started.length = 0; runsSince = {};
    enabled = { [TOP.id]: true };
    await call("task=gsc_sync");
    expect(started.map((s) => s.task)).toEqual(["gsc_sync"]);
  });

  it("still needs the secret", async () => {
    const res = await POST(new NextRequest("https://seo.example.com/api/cron/run?task=gsc_sync", { method: "POST" }));
    expect(res.status).toBe(401);
  });
});
