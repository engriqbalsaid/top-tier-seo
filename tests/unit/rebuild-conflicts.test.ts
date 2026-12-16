import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { AUTOMATION_USER } from "@/lib/automation/constants";
import { changeRequests } from "@/lib/runner/jobs/change-requests";
import type { TaskContext } from "@/lib/runner/tasks";

const SITE = "https://www.toptiertechservices.com";
const KEY = Buffer.from(generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString()).toString("base64");
const GH_ENV = { GITHUB_APP_ID: "1", GITHUB_APP_INSTALLATION_ID: "2", GITHUB_APP_PRIVATE_KEY_B64: KEY };
const GH = "https://api.github.com/repos/engriqbalsaid/top-tier";
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");

const CHANGE = { page_id: "p1", path: "/services/tiling-dubai", url: `${SITE}/services/tiling-dubai`, locale: "en",
  current: { title: "Old", description: "Old description" }, proposed: { title: "Tiling Works Dubai | Top Tier", description: "Floor and wall tiling in Dubai." } };
// main moved on: another merged change added an entry next to ours, which is what makes the open pull request conflict
const MAIN = JSON.stringify({ "/services/painting-dubai": { title: "Painting", description: "Painting in Dubai.", ref: "other" } }, null, 2) + "\n";

function crDb(o: { mode?: string; createdBy?: string; lastCheck?: Record<string, unknown> | null; branch?: string } = {}) {
  const ops: { table: string; payload: unknown }[] = [];
  const cr = { id: "c1", kind: "meta", status: "pr_opened", title: "Auto: tiling title", reason: "", changes: [CHANGE], pr_number: 170, branch: o.branch ?? "seo/cr-c1",
    merged_at: null, approved_by: null, last_check: o.lastCheck ?? null, created_by: o.createdBy ?? AUTOMATION_USER };
  const chain = (table: string) => {
    let op = "select", payload: unknown = null;
    const c: Record<string, unknown> = {};
    for (const m of ["select", "in", "order", "limit", "eq"]) c[m] = () => c;
    c.update = (p: unknown) => { op = "update"; payload = p; return c; };
    c.insert = (p: unknown) => { op = "insert"; payload = p; return c; };
    const data = table === "change_requests" ? [cr] : table === "seo_settings" ? { site_url: `${SITE}/`, gsc_site_url: null, ga4_property_id: null, automation_mode: o.mode ?? "auto" } : null;
    c.maybeSingle = async () => ({ data, error: null });
    c.then = (res: (v: unknown) => unknown) => { if (op !== "select") ops.push({ table, payload }); return Promise.resolve({ data: op === "select" ? data : null, error: null }).then(res); };
    return c;
  };
  return { db: { from: chain, rpc: async () => ({ data: null, error: null }) } as unknown as SupabaseClient, ops };
}

type Commit = { sha: string; parents: unknown[]; author: { login: string; type: string } | null; commit: { message: string } };
const BOT: Commit = { sha: "a1", parents: [{}], author: { login: "top-tier-seo[bot]", type: "Bot" }, commit: { message: "SEO: tiling" } };
const MERGE_BY_PERSON: Commit = { sha: "a2", parents: [{}, {}], author: { login: "engriqbalsaid", type: "User" }, commit: { message: "Merge branch 'main' into seo/cr-c1" } };
const EDIT_BY_PERSON: Commit = { sha: "a3", parents: [{}], author: { login: "engriqbalsaid", type: "User" }, commit: { message: "Update seo-overrides.json" } };

function gh(o: { mergeable?: boolean | null; commits?: Commit[]; headText?: string } = {}) {
  const calls: { method: string; url: string; body?: Record<string, unknown> }[] = [];
  let branchText = "{}", branchBlob = "blob-conflicted";   // the branch's file, as conflicted
  const f = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input), method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body });
    if (url.endsWith("/access_tokens")) return json({ token: "t" });
    if (url === `${GH}/pulls/170` && method === "GET") return json({ number: 170, html_url: "x", state: "open", merged: false, merged_at: null,
      mergeable: o.mergeable === undefined ? false : o.mergeable, created_at: "2026-12-08T08:00:00Z", head: { ref: "seo/cr-c1", sha: "head1" } });
    if (url === `${GH}/git/ref/heads/main`) return json({ object: { sha: "main2222222" } });
    if (url === `${GH}/compare/main...seo/cr-c1`) return json({ commits: o.commits ?? [BOT] });
    if (url === `${GH}/contents/src/i18n/seo-overrides.json?ref=head1` && o.headText !== undefined) return json({ content: b64(o.headText), encoding: "base64", sha: "blob-head", size: 1 });
    if (url === `${GH}/contents/src/i18n/seo-overrides.json?ref=main`) return json({ content: b64(MAIN), encoding: "base64", sha: "blob-main", size: 1 });
    if (url === `${GH}/contents/src/i18n/seo-overrides.json?ref=seo%2Fcr-c1`) return json({ content: b64(branchText), encoding: "base64", sha: branchBlob, size: 1 });
    if (url === `${GH}/git/refs/heads/seo/cr-c1` && method === "PATCH") { branchText = MAIN; branchBlob = "blob-main"; return json({}); }
    if (url === `${GH}/contents/src/i18n/seo-overrides.json` && method === "PUT") return json({});
    throw new Error(`unexpected ${method} ${url}`);
  }) as typeof fetch;
  return { f, calls };
}
const ctx = (db: SupabaseClient, f: typeof fetch): TaskContext => ({ db, siteId: "00000000-0000-0000-0000-000000000001", runId: "r", dryRun: false, signal: new AbortController().signal, cursor: {}, log: () => {},
  params: {}, env: GH_ENV, fetch: f, now: () => new Date("2026-12-08T09:00:00Z") });

describe("pull requests with conflicts", () => {
  it("are rebuilt on the latest main with the same change, keeping main's entries, and nothing is merged", async () => {
    const { db, ops } = crDb(); const g = gh();
    const r = await changeRequests(ctx(db, g.f));
    expect(r.counts).toMatchObject({ rebuilt: 1, merged: 0, failed: 0 });
    expect(r.summary).toContain("1 rebuilt on the latest main");
    const reset = g.calls.find((c) => c.method === "PATCH")!;
    expect(reset.body).toEqual({ sha: "main2222222", force: true });
    const put = g.calls.find((c) => c.method === "PUT")!;
    expect(put.url).toBe(`${GH}/contents/src/i18n/seo-overrides.json`);
    expect(put.body).toMatchObject({ branch: "seo/cr-c1", sha: "blob-main", message: "Rebuild on latest main: Auto: tiling title" });
    const written = JSON.parse(Buffer.from(String(put.body!.content), "base64").toString("utf8"));
    expect(Object.keys(written)).toEqual(["/services/painting-dubai", "/services/tiling-dubai"]);   // main's entry kept, ours added
    expect(written["/services/tiling-dubai"]).toMatchObject({ title: "Tiling Works Dubai | Top Tier", ref: "c1" });
    expect(g.calls.some((c) => c.url.includes("/merge") || c.url.includes("/heads/main") && c.method !== "GET")).toBe(false);
    const upd = ops.find((o) => o.table === "change_requests")!.payload as Record<string, unknown>;
    expect(upd).toMatchObject({ last_check: { rebuilt: { main_sha: "main2222222", from_head: "head1", count: 1 } }, status_note: expect.stringMatching(/rebuilt on the latest main/) });
    expect(upd).not.toHaveProperty("status");
    expect(ops.find((o) => o.table === "activity_logs")!.payload).toMatchObject({ action: "change_request.rebuilt" });
  });

  it("rebuilds branches that hold a person's merge of main (the hand-resolved conflicts that broke the file)", async () => {
    const { db } = crDb({ mode: "draft", createdBy: "person" }); const g = gh({ commits: [BOT, MERGE_BY_PERSON] });
    expect((await changeRequests(ctx(db, g.f))).counts).toMatchObject({ rebuilt: 1 });
  });

  it("never discards a person's own commit: says what to do, and fails it only in fully automatic mode", async () => {
    let t = crDb({ mode: "draft", createdBy: "person" }); let g = gh({ commits: [BOT, EDIT_BY_PERSON] });
    let r = await changeRequests(ctx(t.db, g.f));
    expect(r.counts).toMatchObject({ rebuilt: 0, waiting: 1, failed: 0 });
    expect(g.calls.some((c) => c.method === "PATCH" || c.method === "PUT")).toBe(false);
    expect(t.ops.find((o) => o.table === "change_requests")!.payload).toEqual({ status_note: expect.stringMatching(/1 commit\(s\) made by engriqbalsaid, so it was not rebuilt/) });

    t = crDb(); g = gh({ commits: [EDIT_BY_PERSON] });
    r = await changeRequests(ctx(t.db, g.f));
    expect(r.counts).toMatchObject({ failed: 1 });
    expect(t.ops.find((o) => o.table === "change_requests")!.payload).toMatchObject({ status: "failed" });
  });

  it("does not rebuild twice on the same main, or when GitHub has not worked out conflicts yet, or branches it did not make", async () => {
    for (const [o, mergeable] of [[{ lastCheck: { rebuilt: { main_sha: "main2222222", count: 1 } } }, false], [{}, null], [{ branch: "feature/x" }, false]] as const) {
      const { db } = crDb({ mode: "draft", createdBy: "person", ...o }); const g = gh({ mergeable });
      const r = await changeRequests(ctx(db, g.f));
      expect(r.counts).toMatchObject({ rebuilt: 0 });
      expect(g.calls.some((c) => c.method === "PATCH" || c.method === "PUT")).toBe(false);
    }
  });

  it("leaves pull requests without conflicts alone", async () => {
    const { db } = crDb({ mode: "draft", createdBy: "person" }); const g = gh({ mergeable: true });
    expect((await changeRequests(ctx(db, g.f))).counts).toMatchObject({ waiting: 1, rebuilt: 0 });
    expect(g.calls.some((c) => c.url.includes("/compare/"))).toBe(false);
  });

  it("rebuilds a pull request without conflicts whose file a merge of main left as invalid JSON", async () => {
    // GitHub's "Update branch" merged main cleanly but dropped the "}," between two entries
    const broken = '{\n  "/a": {\n    "title": "A",\n    "ref": "x"\n  "/b": {\n    "title": "B",\n    "ref": "y"\n  }\n}\n';
    const { db, ops } = crDb({ mode: "draft", createdBy: "person" }); const g = gh({ mergeable: true, commits: [BOT, MERGE_BY_PERSON], headText: broken });
    const r = await changeRequests(ctx(db, g.f));
    expect(r.counts).toMatchObject({ rebuilt: 1, failed: 0 });
    const put = g.calls.find((c) => c.method === "PUT")!;
    expect(() => JSON.parse(Buffer.from(String(put.body!.content), "base64").toString("utf8"))).not.toThrow();
    expect((ops.find((o) => o.table === "change_requests")!.payload as Record<string, unknown>).status_note).toMatch(/had an invalid src\/i18n\/seo-overrides.json .*: rebuilt on the latest main/);
  });

  it("leaves a pull request alone when its file is valid", async () => {
    const { db } = crDb({ mode: "draft", createdBy: "person" }); const g = gh({ mergeable: true, headText: MAIN });
    expect((await changeRequests(ctx(db, g.f))).counts).toMatchObject({ waiting: 1, rebuilt: 0 });
  });
});
