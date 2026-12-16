import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SupabaseClient } from "@supabase/supabase-js";
import { ConfigError, loadConfig, parseArgs } from "@/lib/runner/config";
import { runTask } from "@/lib/runner/run";
import type { TaskHandler } from "@/lib/runner/tasks";

describe("runner arguments and config", () => {
  it("parses the supported command lines", () => {
    expect(parseArgs(["--task", "gsc_sync"])).toEqual({ mode: "task", task: "gsc_sync", dryRun: false, force: false, site: null });
    expect(parseArgs(["--task", "gsc_sync", "--site", "rapid-plumbers-dubai"]).site).toBe("rapid-plumbers-dubai");
    expect(parseArgs(["--task", "gsc_sync", "--dry-run", "--force"])).toMatchObject({ dryRun: true, force: true });
    expect(parseArgs(["--db-test"]).mode).toBe("db-test");
    expect(parseArgs(["--print-deploy-info"]).mode).toBe("info");
  });

  it("rejects bad arguments", () => {
    expect(() => parseArgs([])).toThrow(ConfigError);
    expect(() => parseArgs(["--task"])).toThrow(/task key/);
    expect(() => parseArgs(["--task", "rm -rf"])).toThrow(ConfigError);
    expect(() => parseArgs(["--mode", "deploy"])).toThrow(/Unknown --mode/);
    expect(() => parseArgs(["--what"])).toThrow(/Unknown argument/);
    expect(() => parseArgs(["--task", "gsc_sync", "--site"])).toThrow(/site slug/);
    expect(() => parseArgs(["--task", "gsc_sync", "--site", "Top Tier"])).toThrow(ConfigError);
  });

  it("validates the environment and caps the time limit below Hostinger's 30 minutes", () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
    expect(() => loadConfig({ SUPABASE_URL: "http://evil.example.com", SUPABASE_SERVICE_ROLE_KEY: "x".repeat(40) })).toThrow(/SUPABASE_URL/);
    const c = loadConfig({ NEXT_PUBLIC_SUPABASE_URL: "https://abcd1234.supabase.co/", SUPABASE_SERVICE_ROLE_KEY: "x".repeat(40), RUNNER_MAX_MINUTES: "60" });
    expect(c).toEqual({ supabaseUrl: "https://abcd1234.supabase.co", serviceRoleKey: "x".repeat(40), maxMinutes: 28 });
  });
});

/** Just enough of the Supabase client for runTask. */
function fakeDb(task: { task_key: string; module: string; enabled: boolean } | null, opts: { locked?: boolean } = {}) {
  const calls: { fn: string; args: Record<string, unknown> }[] = [];
  const db = {
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: task, error: null }) }) }) }),
    rpc: async (fn: string, args: Record<string, unknown>) => {
      calls.push({ fn, args });
      if (fn === "start_run") return { data: opts.locked ? null : "run-1", error: null };
      return { data: null, error: null };
    },
  } as unknown as SupabaseClient;
  return { db, calls };
}

const log = () => {};
const base = { dryRun: false, force: false, maxMinutes: 25, log };

describe("runTask", () => {
  it("does nothing for a disabled task", async () => {
    const { db, calls } = fakeDb({ task_key: "gsc_sync", module: "search_console", enabled: false });
    const r = await runTask(db, { ...base, taskKey: "gsc_sync", handlers: {} });
    expect(r.status).toBe("disabled");
    expect(calls).toEqual([]);
  });

  it("reports an unknown task", async () => {
    const { db } = fakeDb(null);
    expect((await runTask(db, { ...base, taskKey: "nope", handlers: {} })).status).toBe("unknown_task");
  });

  it("exits quietly when another run of the module holds the lock", async () => {
    const { db, calls } = fakeDb({ task_key: "gsc_sync", module: "search_console", enabled: true }, { locked: true });
    const r = await runTask(db, { ...base, taskKey: "gsc_sync", handlers: {} });
    expect(r.status).toBe("locked");
    expect(calls.map((c) => c.fn)).toEqual(["start_run"]);
  });

  it("records a task without an implementation as skipped", async () => {
    const { db, calls } = fakeDb({ task_key: "gsc_sync", module: "search_console", enabled: true });
    const r = await runTask(db, { ...base, taskKey: "gsc_sync", handlers: {} });
    expect(r.status).toBe("skipped");
    expect(calls[1]).toMatchObject({ fn: "finish_run", args: { p_id: "run-1", p_status: "skipped" } });
  });

  it("runs the handler and records its result", async () => {
    const { db, calls } = fakeDb({ task_key: "gsc_sync", module: "search_console", enabled: true });
    const handler: TaskHandler = async () => ({ status: "succeeded", counts: { rows: 42 }, summary: "imported", costUsd: 0 });
    const r = await runTask(db, { ...base, taskKey: "gsc_sync", handlers: { gsc_sync: handler } });
    expect(r).toEqual({ status: "succeeded", runId: "run-1", summary: "imported" });
    expect(calls[0].args).toMatchObject({ p_module: "search_console", p_mode: "gsc_sync", p_trigger: "cron", p_dry_run: false });
    expect(calls[1].args).toMatchObject({ p_status: "succeeded", p_counts: { rows: 42 } });
  });

  it("records a thrown error as failed instead of crashing", async () => {
    const { db, calls } = fakeDb({ task_key: "gsc_sync", module: "search_console", enabled: true });
    const r = await runTask(db, { ...base, taskKey: "gsc_sync", handlers: { gsc_sync: async () => { throw new Error("quota exceeded"); } } });
    expect(r.status).toBe("failed");
    expect(calls[1].args).toMatchObject({ p_status: "failed", p_errors: [{ message: "quota exceeded" }] });
  });

  it("marks a run that hit the time limit as partial", async () => {
    const { db } = fakeDb({ task_key: "technical_audit", module: "technical_audit", enabled: true });
    const handler: TaskHandler = ({ signal }) => new Promise((resolve) => {
      signal.addEventListener("abort", () => resolve({ status: "succeeded", summary: "crawled 120 pages" }));
    });
    const r = await runTask(db, { ...base, maxMinutes: 0.0005, taskKey: "technical_audit", handlers: { technical_audit: handler } });
    expect(r.status).toBe("partial");
    expect(r.summary).toMatch(/time limit/);
  });

  it("allows a dry run of a disabled task", async () => {
    const { db, calls } = fakeDb({ task_key: "gsc_sync", module: "search_console", enabled: false });
    await runTask(db, { ...base, dryRun: true, taskKey: "gsc_sync", handlers: {} });
    expect(calls[0].args).toMatchObject({ p_dry_run: true });
  });
});

describe("runner bundle", () => {
  it("is up to date with its sources (run `npm run build:runner` and commit)", () => {
    const root = path.resolve(import.meta.dirname, "../..");
    const tmp = mkdtempSync(path.join(os.tmpdir(), "runner-"));
    const out = path.join(tmp, "seo-runner.mjs");
    execFileSync(process.execPath, ["scripts/build-runner.mjs", out], { cwd: root, stdio: "ignore" });
    expect(readFileSync(out, "utf8") === readFileSync(path.join(root, "scripts/seo-runner.mjs"), "utf8")).toBe(true);
  });
});
