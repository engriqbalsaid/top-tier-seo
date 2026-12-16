import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { failureStreak, maybeAlert } from "@/lib/runner/alerts";
import { classifyFailure, groupFailures, redact } from "@/lib/runner/failures";
import { runTask } from "@/lib/runner/run";
import type { TaskHandler, TaskResult } from "@/lib/runner/tasks";

const run = (status: string, message: string, mode = "gsc_sync") => ({ mode, status, summary: "Run failed", errors: [{ message }] });

describe("classifyFailure", () => {
  it("names the reason in plain terms and says whether retrying can help", () => {
    expect(classifyFailure(run("failed", "Google 503: backend error"))).toMatchObject({ kind: "network", transient: true });
    expect(classifyFailure(run("failed", "fetch failed"))).toMatchObject({ kind: "network", transient: true });
    expect(classifyFailure(run("failed", "Serper 429: too many requests"))).toMatchObject({ kind: "quota", transient: true });
    expect(classifyFailure(run("failed", "Monthly AI budget reached"))).toMatchObject({ kind: "quota", transient: false });
    expect(classifyFailure(run("failed", "GOOGLE_SERVICE_ACCOUNT_JSON is missing"))).toMatchObject({ kind: "credentials", transient: false });
    expect(classifyFailure(run("failed", "Google 403: User does not have sufficient permission for site"))).toMatchObject({ kind: "credentials" });
    expect(classifyFailure(run("failed", "Google API 403: My Business Account Management API has not been used in project 1056426836327 before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/mybusinessaccountmanagement.googleapis.com/overview?project=1056426836327 then retry."))).toMatchObject({ kind: "api_disabled", transient: false });
    expect(classifyFailure(run("failed", "function public.url_cluster_pages(integer) does not exist"))).toMatchObject({ kind: "setup" });
    expect(classifyFailure({ mode: "technical_audit", status: "timeout", summary: "Run did not finish and was closed automatically", errors: [] }))
      .toMatchObject({ kind: "timeout", message: "Run did not finish and was closed automatically" });
    expect(classifyFailure(run("failed", "Cannot read properties of undefined"))).toMatchObject({ kind: "error", transient: false });
    expect(classifyFailure(run("failed", "anything", "google_ads_keywords")).kind).toBe("retired");
  });

  it("never shows keys or tokens", () => {
    expect(redact("Authorization: Bearer ya29.a0AfH6SMBx-secret")).toBe("Authorization: Bearer [redacted]");
    expect(redact("url?key=AIzaSyD-abc123&x=1")).toBe("url?key=[redacted]&x=1");
    expect(redact("token re_123456789abcdefghijklmnop leaked")).not.toContain("re_123456789");
    expect(redact("/services/ac-cleaning-services-jumeirah-dubai-villa-maintenance")).toBe("/services/ac-cleaning-services-jumeirah-dubai-villa-maintenance");
    expect(redact("run 2c2b87e7-ae6c-4284-9e2a-3b7b401ea51a")).toBe("run 2c2b87e7-ae6c-4284-9e2a-3b7b401ea51a");
  });
});

describe("groupFailures", () => {
  it("groups by job and reason, newest first, and notes when the job has worked since", () => {
    const f = (id: string, at: string, mode: string, message: string, status = "failed") => ({ id, started_at: at, ...run(status, message, mode) });
    const groups = groupFailures([
      f("1", "2027-05-01T01:30:00Z", "gsc_sync", "fetch failed"),
      f("2", "2027-05-02T01:30:00Z", "gsc_sync", "Google 503"),
      f("3", "2027-05-02T03:00:00Z", "change_requests", "GITHUB_APP_PRIVATE_KEY is missing"),
      f("4", "2027-05-03T03:00:00Z", "change_requests", "GITHUB_APP_PRIVATE_KEY is missing"),
    ], new Map([["gsc_sync", "2027-05-03T01:30:00Z"]]));
    expect(groups.map((g) => [g.task, g.kind, g.count, g.last_at.slice(0, 10), !!g.ok_since])).toEqual([
      ["change_requests", "credentials", 2, "2027-05-03", false],
      ["gsc_sync", "network", 2, "2027-05-02", true],
    ]);
  });
});

/** The parts of the Supabase client runTask and maybeAlert use: tables answer with fixed rows; writes are recorded. */
function fakeDb(rows: Record<string, unknown[]>, task = { task_key: "gsc_sync", module: "search_console", enabled: true, params: {} }) {
  const rpcs: { fn: string; args: Record<string, unknown> }[] = [];
  const inserts: { table: string; row: unknown }[] = [];
  const from = (table: string) => {
    const data = table === "scheduled_tasks" ? task : rows[table] ?? [];
    const c: Record<string, unknown> = {};
    for (const m of ["select", "eq", "neq", "gte", "order", "limit", "in", "is"]) c[m] = () => c;
    c.maybeSingle = async () => ({ data: Array.isArray(data) ? data[0] ?? null : data, error: null });
    c.insert = async (row: unknown) => { inserts.push({ table, row }); return { error: null }; };
    c.then = (res: (v: unknown) => unknown) => res({ data, error: null });
    return c;
  };
  const db = { from, rpc: async (fn: string, args: Record<string, unknown>) => { rpcs.push({ fn, args }); return { data: fn === "start_run" ? "run-9" : null, error: null }; } };
  return { db: db as unknown as SupabaseClient, rpcs, inserts };
}
const base = { dryRun: false, force: false, maxMinutes: 25, log: () => {}, env: {} };

describe("retries", () => {
  it("retries a temporary failure with growing waits and records every attempt", async () => {
    const { db, rpcs } = fakeDb({});
    const results: TaskResult[] = [
      { status: "failed", errors: [{ step: "pages", message: "Google 503: backend error" }], summary: "Run failed" },
      { status: "failed", errors: [{ message: "fetch failed" }], summary: "Run failed" },
      { status: "succeeded", summary: "imported 120 rows" },
    ];
    const handler: TaskHandler = async () => results.shift()!;
    const waits: number[] = [];
    const r = await runTask(db, { ...base, taskKey: "gsc_sync", handlers: { gsc_sync: handler }, sleep: async (ms) => { waits.push(ms); } });
    expect(r.status).toBe("succeeded");
    expect(waits).toEqual([30_000, 120_000]);
    const finish = rpcs.find((c) => c.fn === "finish_run")!.args;
    expect(finish).toMatchObject({ p_status: "succeeded", p_counts: { attempts: 3 }, p_summary: "imported 120 rows (worked after 3 attempts)" });
    expect(finish.p_errors).toEqual([{ step: "pages", message: "Google 503: backend error", attempt: 1 }, { message: "fetch failed", attempt: 2 }]);
  });

  it("does not retry a missing key, nor jobs that spend money or open pull requests", async () => {
    let calls = 0;
    const fail = (message: string): TaskHandler => async () => { calls++; return { status: "failed", errors: [{ message }] }; };
    await runTask(fakeDb({}).db, { ...base, taskKey: "gsc_sync", handlers: { gsc_sync: fail("GOOGLE_SERVICE_ACCOUNT_JSON is missing") }, sleep: async () => {} });
    expect(calls).toBe(1);
    calls = 0;
    const t = { task_key: "auto_optimize", module: "automation", enabled: true, params: {} };
    await runTask(fakeDb({ companies: [{ publishing_enabled: true, github_repo: "engriqbalsaid/top-tier" }] }, t).db, { ...base, taskKey: "auto_optimize", handlers: { auto_optimize: fail("fetch failed") }, sleep: async () => {} });
    expect(calls).toBe(1);
  });

  it("can be turned off per job with max_retries = 0", async () => {
    let calls = 0;
    const t = { task_key: "gsc_sync", module: "search_console", enabled: true, params: { max_retries: 0 } };
    await runTask(fakeDb({}, t).db, { ...base, taskKey: "gsc_sync", handlers: { gsc_sync: async () => { calls++; return { status: "failed", errors: [{ message: "fetch failed" }] }; } }, sleep: async () => {} });
    expect(calls).toBe(1);
  });
});

describe("failure alerts", () => {
  const failed = (id: string, message = "GOOGLE_SERVICE_ACCOUNT_JSON is missing") => ({ id, mode: "gsc_sync", status: "failed", started_at: `2027-05-0${id}T01:30:00Z`, summary: "Run failed", errors: [{ message }] });
  const settings = { failure_alerts_enabled: true, failure_alert_after: 3, report_recipients: ["owner@example.com"] };
  const env = { RESEND_API_KEY: "re_test", NOTIFY_EMAIL_FROM: "seo@example.com", APP_URL: "https://seo.example.com" };
  const fetchSpy = () => {
    const sent: { to: string[]; subject: string; html: string }[] = [];
    const f = (async (_url: string, init: RequestInit) => { sent.push(JSON.parse(String(init.body))); return new Response("{}", { status: 200 }); }) as unknown as typeof fetch;
    return { f, sent };
  };

  it("counts only failures in a row", () => {
    expect(failureStreak([{ status: "failed" }, { status: "timeout" }, { status: "succeeded" }, { status: "failed" }])).toBe(2);
  });

  it("emails the recipients once the job has failed the set number of times in a row, with the reason and fix", async () => {
    const { db, inserts } = fakeDb({ seo_settings: [settings], research_runs: [failed("3"), failed("2"), failed("1")], job_alerts: [] });
    const { f, sent } = fetchSpy();
    expect(await maybeAlert({ db, siteId: "00000000-0000-0000-0000-000000000001", env, fetch: f, log: () => {} }, "gsc_sync", "run-3")).toBe("sent");
    expect(sent[0].to).toEqual(["owner@example.com"]);
    expect(sent[0].html).toContain("failed 3 times in a row");
    expect(sent[0].html).toContain("Missing or rejected credentials");
    expect(sent[0].html).toContain("https://seo.example.com/settings#failures");
    expect(inserts).toEqual([{ table: "job_alerts", row: { task_key: "gsc_sync", run_id: "run-3", failures: 3, reason: "credentials", emailed: true, recipients: 1, note: null } }]);
  });

  it("stays quiet when the streak is shorter, an alert went out today, or alerts are off", async () => {
    const { f, sent } = fetchSpy();
    const deps = (rows: Record<string, unknown[]>) => ({ db: fakeDb(rows).db, siteId: "00000000-0000-0000-0000-000000000001", env, fetch: f, log: () => {} });
    expect(await maybeAlert(deps({ seo_settings: [settings], research_runs: [failed("3"), { ...failed("2"), status: "succeeded" }, failed("1")] }), "gsc_sync", "r")).toBe("none");
    expect(await maybeAlert(deps({ seo_settings: [settings], research_runs: [failed("3"), failed("2"), failed("1")], job_alerts: [{ id: "a" }] }), "gsc_sync", "r")).toBe("none");
    expect(await maybeAlert(deps({ seo_settings: [{ ...settings, failure_alerts_enabled: false }], research_runs: [failed("3"), failed("2"), failed("1")] }), "gsc_sync", "r")).toBe("none");
    expect(sent).toEqual([]);
  });

  it("records the alert with the reason it was not emailed when email is not set up", async () => {
    const { db, inserts } = fakeDb({ seo_settings: [settings], research_runs: [failed("3"), failed("2"), failed("1")], job_alerts: [] });
    expect(await maybeAlert({ db, siteId: "00000000-0000-0000-0000-000000000001", env: {}, fetch: fetchSpy().f, log: () => {} }, "gsc_sync", "run-3")).toBe("recorded");
    expect(inserts[0].row).toMatchObject({ emailed: false, note: expect.stringMatching(/Resend is not configured/) });
  });
});
