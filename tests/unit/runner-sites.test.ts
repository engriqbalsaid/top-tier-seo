// The scheduled jobs work through every website: site selection, the publishing guard, brand names and exit codes.
import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { exitCode, runTaskForSites, type SiteOutcome } from "@/lib/runner/run-sites";
import { runTask } from "@/lib/runner/run";
import { brandNames, canPublish, pickSites, publishProfile, type RunnerSite } from "@/lib/runner/sites";
import type { TaskHandler } from "@/lib/runner/tasks";

const TOP: RunnerSite = { id: "00000000-0000-0000-0000-000000000001", slug: "top-tier", name: "Top Tier Technical Services LLC", short_name: "Top Tier",
  brand_names: ["Top Tier Technical Services", "Top Tier", "توب تير"], publishing_enabled: true, github_repo: "engriqbalsaid/top-tier" };
const RAPID: RunnerSite = { id: "00000000-0000-0000-0000-000000000002", slug: "rapid-plumbers-dubai", name: "Rapid Plumbers Dubai", short_name: "Rapid Plumbers",
  brand_names: ["Rapid Plumbers Dubai", "Rapid Plumbers"], publishing_enabled: false, github_repo: "engriqbalsaid/rapid-plumbers-dubai" };
const AC: RunnerSite = { id: "00000000-0000-0000-0000-000000000003", slug: "ac-experts-dubai", name: "AC Experts Dubai", short_name: "AC Experts",
  brand_names: [], publishing_enabled: false, github_repo: "engriqbalsaid/ac-experts-dubai" };
const SITES = [TOP, RAPID, AC];

/** A site-limited client with its own task row and companies row; records rpc calls. */
function siteDb(site: RunnerSite, task: { task_key: string; module: string; enabled: boolean } | null, calls: string[]) {
  return {
    siteId: site.id,
    from: (table: string) => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: table === "companies" ? site : task, error: null }) }) }),
    }),
    rpc: async (fn: string) => {
      calls.push(`${site.slug}:${fn}`);
      return { data: fn === "start_run" ? `run-${site.slug}` : null, error: null };
    },
  } as unknown as SupabaseClient;
}
const base = { dryRun: false, force: false, maxMinutes: 25, log: () => {} };
const ok: TaskHandler = async (ctx) => ({ status: "succeeded", summary: `done for ${ctx.siteId}` });

describe("choosing the websites", () => {
  it("runs for every site by default, or one site by slug or id", () => {
    expect(pickSites(SITES, null)).toEqual(SITES);
    expect(pickSites(SITES, "all")).toEqual(SITES);
    expect(pickSites(SITES, "rapid-plumbers-dubai")).toEqual([RAPID]);
    expect(pickSites(SITES, AC.id)).toEqual([AC]);
    expect(() => pickSites(SITES, "nope")).toThrow(/Unknown site "nope". Use one of: all, top-tier, rapid-plumbers-dubai, ac-experts-dubai/);
  });

  it("publishes only where publishing is on, to a repository the dashboard has a publishing profile for", () => {
    expect(canPublish(TOP)).toBe(true);
    expect(canPublish(RAPID)).toBe(false);
    expect(canPublish({ ...TOP, publishing_enabled: false })).toBe(false);
    expect(canPublish({ ...TOP, github_repo: "someone/else" })).toBe(false);
    expect(canPublish(null)).toBe(false);
    // once switched on, the English-only websites take title and description changes, but not the automation
    const rapidOn = { ...RAPID, publishing_enabled: true };
    expect(canPublish(rapidOn)).toBe(true);
    expect(canPublish(rapidOn, "automation")).toBe(false);
    expect(canPublish(TOP, "automation")).toBe(true);
    expect(publishProfile(rapidOn)?.overridesFile).toBe("lib/seo-overrides.json");
    expect(publishProfile(TOP)?.overridesFile).toBe("src/i18n/seo-overrides.json");
  });

  it("uses each site's own brand names for AI answers, else its name", () => {
    expect(brandNames(TOP)).toEqual(["Top Tier Technical Services", "Top Tier", "توب تير"]);
    expect(brandNames(RAPID)).toEqual(["Rapid Plumbers Dubai", "Rapid Plumbers"]);
    expect(brandNames(AC)).toEqual(["AC Experts Dubai", "AC Experts"]);
    expect(brandNames(null)).toEqual([]);
  });
});

describe("the publishing guard", () => {
  const cr = { task_key: "change_requests", module: "changes", enabled: true };

  it("does not start jobs that change the live website for a site without publishing", async () => {
    for (const site of [RAPID, AC]) {
      const calls: string[] = [];
      let ran = false;
      const r = await runTask(siteDb(site, cr, calls), { ...base, force: true, taskKey: "change_requests",
        handlers: { change_requests: async () => { ran = true; return { status: "succeeded" }; } } });
      expect(r).toMatchObject({ status: "disabled", summary: "Publishing changes is not set up for this website yet" });
      expect(ran).toBe(false);
      expect(calls).toEqual([]);
    }
  });

  it("does not run the automation on an English-only website even with publishing on", async () => {
    const calls: string[] = [];
    const r = await runTask(siteDb({ ...RAPID, publishing_enabled: true }, { task_key: "auto_optimize", module: "automation", enabled: true }, calls),
      { ...base, taskKey: "auto_optimize", handlers: { auto_optimize: ok } });
    expect(r).toMatchObject({ status: "disabled", summary: "This job is not available for this website" });
    expect(calls).toEqual([]);
  });

  it("runs them for Top Tier, and runs every other job for every site", async () => {
    const calls: string[] = [];
    expect((await runTask(siteDb(TOP, cr, calls), { ...base, taskKey: "change_requests", handlers: { change_requests: ok } })).status).toBe("succeeded");
    const gsc = { task_key: "gsc_sync", module: "search_console", enabled: true };
    expect((await runTask(siteDb(RAPID, gsc, calls), { ...base, taskKey: "gsc_sync", handlers: { gsc_sync: ok } })).summary).toBe(`done for ${RAPID.id}`);
    expect(calls).toEqual(["top-tier:start_run", "top-tier:finish_run", "rapid-plumbers-dubai:start_run", "rapid-plumbers-dubai:finish_run"]);
  });
});

describe("running a job for several sites", () => {
  it("runs each site in turn with its own client, skipping sites where the job is off, and labels the log", async () => {
    const calls: string[] = [];
    const events: Record<string, unknown>[] = [];
    const enabled: Record<string, boolean> = { [TOP.id]: true, [RAPID.id]: false, [AC.id]: true };
    const out = await runTaskForSites(SITES, (id) => siteDb(SITES.find((s) => s.id === id)!, { task_key: "gsc_sync", module: "search_console", enabled: enabled[id] }, calls),
      { ...base, taskKey: "gsc_sync", handlers: { gsc_sync: ok }, log: (event, data) => events.push({ event, ...data }) });
    expect(out.map((o) => [o.site, o.status])).toEqual([["top-tier", "succeeded"], ["rapid-plumbers-dubai", "disabled"], ["ac-experts-dubai", "succeeded"]]);
    expect(calls).toEqual(["top-tier:start_run", "top-tier:finish_run", "ac-experts-dubai:start_run", "ac-experts-dubai:finish_run"]);
    expect(events.find((e) => e.event === "task_disabled")).toMatchObject({ site: "rapid-plumbers-dubai" });
  });

  it("keeps going when one site's run throws", async () => {
    const calls: string[] = [];
    const broken = { siteId: RAPID.id, from: () => { throw new Error("network down"); } } as unknown as SupabaseClient;
    const out = await runTaskForSites(SITES, (id) => id === RAPID.id ? broken : siteDb(SITES.find((s) => s.id === id)!, { task_key: "gsc_sync", module: "search_console", enabled: true }, calls),
      { ...base, taskKey: "gsc_sync", handlers: { gsc_sync: ok } });
    expect(out.map((o) => o.status)).toEqual(["succeeded", "failed", "succeeded"]);
    expect(out[1].summary).toBe("network down");
  });

  it("gives one exit code for all sites", () => {
    const o = (...s: SiteOutcome["status"][]) => s.map((status, i) => ({ site: `s${i}`, status, runId: null, summary: "" }));
    expect(exitCode(o("succeeded", "disabled", "skipped"))).toBe(0);
    expect(exitCode(o("succeeded", "unknown_task"))).toBe(0);
    expect(exitCode(o("unknown_task", "unknown_task"))).toBe(2);
    expect(exitCode(o("succeeded", "locked"))).toBe(3);
    expect(exitCode(o("partial", "failed"))).toBe(1);
    expect(exitCode([])).toBe(0);
  });
});
