// Publishing title and description changes to the English-only websites (Rapid Plumbers Dubai, AC Experts Dubai):
// one English page per change, written to the site's own lib/seo-overrides.json on its own repository.
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { metaProblems, metaWarnings, pullRequestText, shownTitleLength, type MetaChange } from "@/lib/changes/meta";
import { profileFor, PUBLISH_PROFILES, supports, TOP_TIER_PROFILE } from "@/lib/changes/profiles";
import { GitHubConfigError, websiteRepo } from "@/lib/github/app";
import { changeRequests } from "@/lib/runner/jobs/change-requests";
import type { TaskContext } from "@/lib/runner/tasks";

const RAPID_ID = "00000000-0000-0000-0000-000000000002";
const SITE = "https://rapidplumbersdubai.com";
const RAPID = profileFor("engriqbalsaid/rapid-plumbers-dubai")!;
const AC = profileFor("engriqbalsaid/ac-experts-dubai")!;
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const ENV = { GITHUB_APP_ID: "12345", GITHUB_APP_PRIVATE_KEY_B64: Buffer.from(privateKey.export({ type: "pkcs1", format: "pem" }).toString()).toString("base64"),
  GITHUB_APP_INSTALLATION_ID: "777", APP_URL: "https://seo.example.com" };
const GH = "https://api.github.com/repos/engriqbalsaid/rapid-plumbers-dubai";

const change = (o: Partial<MetaChange> = {}): MetaChange => ({
  page_id: "p1", path: "/services/leak-detection", url: `${SITE}/services/leak-detection`, locale: "en", page_type: "service",
  current: { title: "Leak Detection in Dubai", description: "Old description" },
  proposed: { title: "Leak Detection Dubai | Thermal Camera, Same Day", description: "Leak detection in Dubai with thermal cameras and acoustic tools: we find hidden leaks without breaking walls." },
  ...o,
});

describe("publishing profiles", () => {
  it("lists the three repositories, with Top Tier keeping every kind of change", () => {
    expect(PUBLISH_PROFILES.map((p) => p.repo)).toEqual(["engriqbalsaid/top-tier", "engriqbalsaid/rapid-plumbers-dubai", "engriqbalsaid/ac-experts-dubai"]);
    expect(profileFor("engriqbalsaid/top-tier")).toBe(TOP_TIER_PROFILE);
    expect(profileFor("someone/else")).toBeNull();
    expect(profileFor(null)).toBeNull();
    for (const p of [RAPID, AC]) {
      expect(p).toMatchObject({ overridesFile: "lib/seo-overrides.json", bilingual: false, brandSuffix: { en: "", ar: "" }, features: ["meta"] });
      expect(supports(p, "internal_link")).toBe(false);
    }
    expect(supports(TOP_TIER_PROFILE, "internal_link")).toBe(true);
  });
});

describe("English-only title and description changes", () => {
  it("accept one English page", () => {
    expect(metaProblems([change()], RAPID)).toEqual([]);
  });

  it("refuse an Arabic page, two pages, an H1 or page copy", () => {
    expect(metaProblems([change({ locale: "ar" })], RAPID).join(" ")).toMatch(/one English page/);
    expect(metaProblems([change(), change({ page_id: "p2" })], RAPID).join(" ")).toMatch(/one English page/);
    expect(metaProblems([change({ proposed: { ...change().proposed, h1: "Leak detection in Dubai" } })], RAPID).join(" ")).toMatch(/no H1/);
    expect(metaProblems([change({ proposed: { ...change().proposed, faqs: [{ question: "Do you break walls to find leaks?", answer: "No. We use thermal cameras and acoustic tools first." }] } })], RAPID).join(" "))
      .toMatch(/no page copy/);
    // and the bilingual rule does not apply here
    expect(metaProblems([change()], RAPID).join(" ")).not.toMatch(/Arabic/);
  });

  it("say what is wrong with lengths and no-op changes", () => {
    expect(metaProblems([change({ proposed: { title: "Short", description: "Too short" } })], RAPID).join(" ")).toMatch(/title must be 10-70.*description must be 50-170/);
    const same = change({ proposed: { ...change().current, description: "Old description that is long enough to pass the length check." },
      current: { title: "Leak Detection in Dubai", description: "Old description that is long enough to pass the length check." } });
    expect(metaProblems([same], RAPID)).toEqual(["Nothing changes: write the new title or description."]);
  });

  it("count titles as written (the website adds no brand suffix)", () => {
    expect(shownTitleLength("Leak Detection Dubai", "en", RAPID)).toBe(20);
    expect(shownTitleLength("Leak Detection Dubai", "en")).toBe(20 + " | Top Tier".length);
    const long = change({ proposed: { ...change().proposed, title: "Leak Detection in Dubai With Thermal Cameras and Acoustic Tools Today" } });
    expect(metaWarnings([long], RAPID)[0]).toMatch(/^English title shows as 69 characters; keep it to 6\d/);
  });

  it("describe the pull request with the site's own file and one page", () => {
    const t = pullRequestText({ id: "0d3c7a2e-1111-4111-8111-111111111111", title: "Title and description: /services/leak-detection", reason: "Low CTR", changes: [change()] },
      "https://seo.example.com", RAPID);
    expect(t.title).toBe("SEO: title and description for /services/leak-detection");
    expect(t.body).toContain("Only `lib/seo-overrides.json` changes. Nothing is live");
    expect(t.body).toContain("checks the page and marks the change verified");
    expect(t.body).not.toMatch(/Arabic/);
    expect(t.branch).toBe("seo/cr-0d3c7a2e");
  });
});

// ------------------------------------------------------------------ GitHub and the publishing job

function fakeFetch(handler: (url: string, method: string) => Response | null) {
  const calls: { url: string; method: string; body: unknown }[] = [];
  const f = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init.method ?? "GET";
    calls.push({ url, method, body: init.body ? JSON.parse(String(init.body)) : null });
    const r = handler(url, method);
    if (!r) throw new Error(`unexpected ${method} ${url}`);
    return r;
  }) as typeof fetch;
  return { f, calls };
}
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
const b64 = (s: string) => Buffer.from(s).toString("base64");

describe("GitHub App client for another website", () => {
  it("asks for a token limited to that one repository and works there", async () => {
    const { f, calls } = fakeFetch((url) => url.endsWith("/access_tokens") ? json({ token: "t" }) : url === `${GH}/git/ref/heads/main` ? json({ object: { sha: "s" } }) : null);
    const repo = await websiteRepo(ENV, f, undefined, RAPID);
    expect(calls[0].body).toEqual({ repositories: ["rapid-plumbers-dubai"], permissions: { contents: "write", pull_requests: "write" } });
    expect(await repo.branchSha("main")).toBe("s");
    await expect(repo.writeFile("x", "main", "t", "m", null)).rejects.toThrow(/main branch/);
  });

  it("refuses a repository without a publishing profile", async () => {
    const { f } = fakeFetch(() => json({ token: "t" }));
    await expect(websiteRepo(ENV, f, undefined, { ...RAPID, repo: "someone/else" })).rejects.toThrow(GitHubConfigError);
  });
});

function fakeDb(crs: Record<string, unknown>[], company: Record<string, unknown> | null) {
  const ops: { table: string; op: string; payload: unknown }[] = [];
  const chain = (table: string) => {
    let op = "select", payload: unknown = null;
    const data = table === "change_requests" ? crs : table === "seo_settings" ? { site_url: `${SITE}/`, gsc_site_url: null, ga4_property_id: null }
      : table === "companies" ? company : null;
    const c: Record<string, unknown> = {};
    for (const m of ["select", "in", "order", "limit", "eq"]) c[m] = () => c;
    c.update = (p: unknown) => { op = "update"; payload = p; return c; };
    c.insert = (p: unknown) => { op = "insert"; payload = p; return c; };
    c.maybeSingle = async () => ({ data, error: null });
    c.then = (res: (v: unknown) => unknown) => { if (op !== "select") ops.push({ table, op, payload }); return Promise.resolve({ data: op === "select" ? data : null, error: null }).then(res); };
    return c;
  };
  return { db: { from: chain, rpc: async () => ({ data: null, error: null }) } as unknown as SupabaseClient, ops };
}
const ctx = (db: SupabaseClient, f: typeof fetch): TaskContext => ({
  db, siteId: RAPID_ID, runId: "run", dryRun: false, signal: new AbortController().signal, cursor: {}, log: () => {}, params: {}, env: ENV, fetch: f,
  now: () => new Date("2026-12-01T10:00:00Z") });
const COMPANY = { id: RAPID_ID, slug: "rapid-plumbers-dubai", name: "Rapid Plumbers Dubai", short_name: "Rapid Plumbers", brand_names: [],
  publishing_enabled: true, github_repo: "engriqbalsaid/rapid-plumbers-dubai" };
const cr = (o: Record<string, unknown>) => ({ id: "0d3c7a2e-1111-4111-8111-111111111111", kind: "meta", title: "Title and description: /services/leak-detection",
  reason: "CTR", changes: [change()], pr_number: null, branch: null, merged_at: null, approved_by: "u1", ...o });

describe("change_requests job on an English-only website", () => {
  it("opens the pull request on the site's own repository, editing only lib/seo-overrides.json", async () => {
    const { db, ops } = fakeDb([cr({ status: "approved" })], COMPANY);
    const existing = "{}\n";
    const { f, calls } = fakeFetch((url, method) => {
      if (url.endsWith("/access_tokens")) return json({ token: "t" });
      if (url === `${GH}/git/ref/heads/main`) return json({ object: { sha: "main-sha" } });
      if (url === `${GH}/git/ref/heads/seo%2Fcr-0d3c7a2e`) return json({ message: "Not Found" }, 404);
      if (url === `${GH}/contents/lib/seo-overrides.json?ref=main`) return json({ content: b64(existing), encoding: "base64", sha: "blob-main" });
      if (url === `${GH}/git/refs` && method === "POST") return json({ ref: "refs/heads/seo/cr-0d3c7a2e" }, 201);
      if (url === `${GH}/contents/lib/seo-overrides.json?ref=seo%2Fcr-0d3c7a2e`) return json({ content: b64(existing), encoding: "base64", sha: "blob-branch" });
      if (url === `${GH}/contents/lib/seo-overrides.json` && method === "PUT") return json({ content: {} });
      if (url.startsWith(`${GH}/pulls?state=open`)) return json([]);
      if (url === `${GH}/pulls` && method === "POST") return json({ number: 23, html_url: "https://github.com/engriqbalsaid/rapid-plumbers-dubai/pull/23", state: "open", merged: false, merged_at: null, head: { ref: "seo/cr-0d3c7a2e" } }, 201);
      return null;
    });
    const r = await changeRequests(ctx(db, f));
    expect(r).toMatchObject({ status: "succeeded", counts: { opened: 1 } });
    expect(calls[0].body).toMatchObject({ repositories: ["rapid-plumbers-dubai"] });
    expect(calls.every((c) => !c.url.includes("/repos/engriqbalsaid/top-tier"))).toBe(true);
    const put = calls.find((c) => c.method === "PUT")!.body as { content: string };
    expect(JSON.parse(Buffer.from(put.content, "base64").toString())).toEqual({
      "/services/leak-detection": { title: change().proposed.title, description: change().proposed.description, ref: "0d3c7a2e-1111-4111-8111-111111111111" },
    });
    expect(ops.find((o) => o.table === "change_requests")!.payload).toMatchObject({ status: "pr_opened", pr_number: 23 });
  });

  it("fails other kinds of change without touching GitHub", async () => {
    const { db, ops } = fakeDb([cr({ status: "approved", kind: "internal_link", changes: [] })], COMPANY);
    const { f, calls } = fakeFetch(() => null);
    await changeRequests(ctx(db, f));
    expect(calls).toEqual([]);
    expect(ops.find((o) => o.table === "change_requests")!.payload).toMatchObject({ status: "failed", error: "This kind of change cannot be published to this website from the dashboard." });
  });

  it("does nothing while publishing to the website is off", async () => {
    const { db, ops } = fakeDb([cr({ status: "approved" })], { ...COMPANY, publishing_enabled: false });
    const { f, calls } = fakeFetch(() => null);
    expect(await changeRequests(ctx(db, f))).toMatchObject({ status: "skipped", summary: "Publishing changes is not set up for this website yet" });
    expect(calls).toEqual([]);
    expect(ops).toEqual([]);
  });

  it("verifies the one live page", async () => {
    const { db, ops } = fakeDb([cr({ status: "merged", merged_at: "2026-12-01T09:00:00Z", pr_number: 23 })], COMPANY);
    const html = `<html><head><title>${change().proposed.title}</title><meta name="description" content="${change().proposed.description}"></head><body><h1>Leak detection</h1></body></html>`;
    const { f } = fakeFetch((url) => url.startsWith(`${SITE}/services/leak-detection`) ? new Response(html, { status: 200 }) : null);
    expect(await changeRequests(ctx(db, f))).toMatchObject({ counts: { verified: 1 } });
    expect(ops.find((o) => o.table === "change_requests")!.payload).toMatchObject({ status: "verified", status_note: "The page shows the change" });
  });
});
