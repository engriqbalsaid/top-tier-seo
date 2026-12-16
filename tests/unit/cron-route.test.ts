// POST /api/cron/run: which websites a scheduled job starts for.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const SECRET = "s".repeat(40);
const TOP = { id: "00000000-0000-0000-0000-000000000001", slug: "top-tier", name: "Top Tier", short_name: null, brand_names: null, publishing_enabled: true, github_repo: "engriqbalsaid/top-tier" };
const RAPID = { id: "00000000-0000-0000-0000-000000000002", slug: "rapid-plumbers-dubai", name: "Rapid Plumbers Dubai", short_name: null, brand_names: null, publishing_enabled: false, github_repo: "engriqbalsaid/rapid-plumbers-dubai" };
const AC = { id: "00000000-0000-0000-0000-000000000003", slug: "ac-experts-dubai", name: "AC Experts Dubai", short_name: null, brand_names: null, publishing_enabled: false, github_repo: "engriqbalsaid/ac-experts-dubai" };

let enabled: Record<string, boolean> = {};
const started: { siteIds: string[]; task: string }[] = [];

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: (siteId: string) => ({
    from: (table: string) => ({
      select: () => ({
        order: () => ({ order: async () => ({ data: [TOP, RAPID, AC], error: null }) }),
        eq: () => ({ maybeSingle: async () => ({ data: table === "scheduled_tasks" ? { enabled: !!enabled[siteId] } : null, error: null }) }),
      }),
    }),
  }),
}));
vi.mock("@/lib/run-in-app", () => ({
  cronAuthorized: (h: string | null) => h === `Bearer ${SECRET}`,
  RUNNABLE_TASKS: ["gsc_sync", "change_requests"],
  runTaskForSitesInBackground: (siteIds: string[], task: string) => { started.push({ siteIds, task }); },
}));
const { POST } = await import("@/app/api/cron/run/route");

const call = (query: string) => POST(new NextRequest(`https://seo.example.com/api/cron/run?${query}`, { method: "POST", headers: { authorization: `Bearer ${SECRET}` } }));

describe("cron endpoint sites", () => {
  beforeEach(() => { enabled = {}; started.length = 0; });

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

  it("still needs the secret", async () => {
    const res = await POST(new NextRequest("https://seo.example.com/api/cron/run?task=gsc_sync", { method: "POST" }));
    expect(res.status).toBe(401);
  });
});
