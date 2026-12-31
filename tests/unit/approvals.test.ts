import { createVerify, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { applyOverrides, checkLive, metaProblems, metaWarnings, overrideKey, pullRequestText, shownTitleLength, TITLE_IDEAL, type MetaChange } from "@/lib/changes/meta";
import { appJwt, githubConfigFromEnv, GitHubConfigError, websiteRepo } from "@/lib/github/app";
import { changeRequests } from "@/lib/runner/jobs/change-requests";
import { runTool } from "@/lib/ai/tools";
import type { TaskContext } from "@/lib/runner/tasks";
import { TOP_SITE } from "./site-fixture";

const SITE = "https://www.toptiertechservices.com";
const AR_PATH = "/ar/صيانة-واصلاح-المكيفات/خدمات";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const ENV = { GITHUB_APP_ID: "12345", GITHUB_APP_PRIVATE_KEY_B64: Buffer.from(PEM).toString("base64"), GITHUB_APP_INSTALLATION_ID: "777", APP_URL: "https://seo.toptiertechservices.com" };

const changes = (): MetaChange[] => [
  { page_id: "p-en", path: "/services/ac-maintenance-repair-dubai", url: `${SITE}/services/ac-maintenance-repair-dubai`, locale: "en",
    current: { title: "AC Maintenance in Dubai", description: "Old description" },
    proposed: { title: "AC Repair Dubai | Same-Day Visits", description: "AC maintenance and repair in Dubai for villas and apartments: certified technicians and clear prices." } },
  { page_id: "p-ar", path: AR_PATH, url: `${SITE}${encodeURI(AR_PATH)}`, locale: "ar",
    current: { title: "صيانة المكيفات", description: "" },
    proposed: { title: "إصلاح المكيفات في دبي | زيارة في نفس اليوم", description: "صيانة وإصلاح المكيفات في دبي للفلل والشقق مع فنيين معتمدين وزيارات في نفس اليوم وأسعار واضحة." } },
];

// ------------------------------------------------------------------ pure logic

describe("title/description changes", () => {
  it("accept a valid English + Arabic pair", () => {
    expect(metaProblems(changes())).toEqual([]);
    expect(metaWarnings(changes())).toEqual([]);
  });

  it("count the brand suffix the website adds when checking title length", () => {
    expect(TITLE_IDEAL).toBe(49);
    // " | Top Tier" (11) and " | توب تير" (10) are added unless the title already names the brand
    expect(shownTitleLength("Industrial Painting Dubai | Warehouses & Steel", "en")).toBe(57);
    expect(shownTitleLength("تسرب المياه من السقف في دبي: ماذا تفعل ومن يدفع؟", "ar")).toBe(58);
    expect(shownTitleLength("Technical Services in Dubai | Top Tier Technical Services", "en")).toBe(57);

    const c = changes();
    c[0].proposed.title = "x".repeat(54);
    expect(metaWarnings(c)).toEqual([]);
    // When the suffix would take a title past 60, the website shows the title as written (as it does on the live site)
    c[0].proposed.title = "Swimming Pool Maintenance in Jumeirah Village Circle | JVC";
    expect(shownTitleLength(c[0].proposed.title, "en")).toBe(58);
    c[1].proposed.title = "تسرب المياه من السقف في دبي: ماذا تفعل ومن يتحمل التكلفة؟";
    expect(shownTitleLength(c[1].proposed.title, "ar")).toBe(57);
    expect(metaWarnings(c)).toEqual([]);
    // 62 characters: Google cuts it off, so the change is rejected (the website's check rejects it too)
    c[0].proposed.title = "Commercial Property Maintenance Services Dubai | AMC & Repairs";
    expect(metaProblems(c).join(" ")).toMatch(/English title must be 10-60/);
  });

  it("reject a single language, bad lengths, non-Arabic Arabic, markup and no-ops", () => {
    expect(metaProblems([changes()[0]]).join(" ")).toMatch(/English page and its Arabic page together/);
    const c = changes();
    c[0].proposed.title = "Short"; c[1].proposed.title = "AC repair in Dubai"; c[1].proposed.description = "AC maintenance and repair in Dubai, in English by mistake <b>";
    const p = metaProblems(c).join(" ");
    expect(p).toMatch(/English title must be 10-60/);
    expect(p).toMatch(/must be written in Arabic/);
    expect(p).toMatch(/must not contain < or >/);
    // one language may stay as it is; both unchanged is a no-op
    const enOnly = changes(); enOnly[1].current = { ...enOnly[1].proposed };   // the Arabic page keeps what it shows now
    expect(metaProblems(enOnly)).toEqual([]);
    const same = changes(); same.forEach((c) => { c.proposed = { ...c.current }; });
    expect(metaProblems(same)).toContain("Nothing changes: write the new English or Arabic text.");
  });

  it("edit only the two keys of the overrides file, sorted, keeping other entries", () => {
    const before = JSON.stringify({ "/about": { title: "About Top Tier in Dubai", description: "x".repeat(60), ref: "old" } }, null, 2);
    const after = JSON.parse(applyOverrides(before, changes(), "cr-1"));
    expect(Object.keys(after)).toEqual(["/about", AR_PATH, "/services/ac-maintenance-repair-dubai"].sort());
    expect(after[AR_PATH]).toEqual({ title: changes()[1].proposed.title, description: changes()[1].proposed.description, ref: "cr-1" });
    expect(after["/about"].ref).toBe("old");
    expect(applyOverrides("{}", changes(), "cr-1").endsWith("}\n")).toBe(true);
    expect(() => applyOverrides("[]", changes(), "x")).toThrow(/not a JSON object/);
    expect(overrideKey("/ar/%D8%AE%D8%AF%D9%85%D8%A7%D8%AA/")).toBe("/ar/خدمات");
  });

  it("describe the pull request with a before/after table and a seo/ branch", () => {
    const t = pullRequestText({ id: "0d3c7a2e-1111-4111-8111-111111111111", title: "Title and description: /services/x", reason: "Low CTR | at position 4", changes: changes() }, ENV.APP_URL);
    expect(t.branch).toBe("seo/cr-0d3c7a2e");
    expect(t.title).toBe("SEO: title and description for /services/ac-maintenance-repair-dubai");
    expect(t.body).toContain("| EN | Title | AC Maintenance in Dubai | AC Repair Dubai \\| Same-Day Visits |");
    expect(t.body).toContain("> Low CTR | at position 4");
    expect(t.body).toContain("https://seo.toptiertechservices.com/approvals?cr=0d3c7a2e");
  });

  it("verify the live page, allowing the site's title suffix", () => {
    const c = changes()[0];
    const html = (t: string, d: string) => `<html><head><title>${t}</title><meta name="description" content="${d}"></head></html>`;
    expect(checkLive(html("AC Repair Dubai | Same-Day Visits | Top Tier", c.proposed.description), c).ok).toBe(true);
    expect(checkLive(html("AC Maintenance in Dubai | Top Tier", c.proposed.description), c).ok).toBe(false);
    expect(checkLive(html("AC Repair Dubai | Same-Day Visits &amp; more", "old"), c)).toMatchObject({ ok: false, title: "AC Repair Dubai | Same-Day Visits & more" });
  });
});

// ------------------------------------------------------------------ GitHub App

interface Call { url: string; method: string; body: unknown; auth: string | null }
function fakeFetch(handler: (url: string, method: string, body: unknown) => Response | null) {
  const calls: Call[] = [];
  const f = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url, method, body, auth: new Headers(init.headers).get("authorization") });
    const r = handler(url, method, body);
    if (!r) throw new Error(`unexpected ${method} ${url}`);
    return r;
  }) as typeof fetch;
  return { f, calls };
}
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
const GH = "https://api.github.com/repos/engriqbalsaid/top-tier";

describe("GitHub App client", () => {
  it("signs a short-lived RS256 app token", () => {
    const jwt = appJwt(githubConfigFromEnv(ENV), 1_000_000);
    const [h, p, s] = jwt.split(".");
    expect(JSON.parse(Buffer.from(p, "base64url").toString())).toEqual({ iat: 999_940, exp: 1_000_540, iss: "12345" });
    expect(createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicKey, Buffer.from(s, "base64url"))).toBe(true);
    expect(() => githubConfigFromEnv({})).toThrow(GitHubConfigError);
  });

  it("asks for a token limited to the website repo and refuses to write to main", async () => {
    const { f, calls } = fakeFetch((url) => url.endsWith("/access_tokens") ? json({ token: "inst-token" }) : null);
    const repo = await websiteRepo(ENV, f);
    expect(calls[0].url).toBe("https://api.github.com/app/installations/777/access_tokens");
    expect(calls[0].body).toEqual({ repositories: ["top-tier"], permissions: { contents: "write", pull_requests: "write" } });
    expect(calls[0].auth).toMatch(/^Bearer ey/);
    await expect(repo.writeFile("x", "main", "t", "m", null)).rejects.toThrow(/main branch/);
    await expect(repo.createBranch("main", "sha")).rejects.toThrow(/main branch/);
  });
});

// ------------------------------------------------------------------ the publishing job

interface Op { table: string; op: string; payload: unknown; filters: [string, unknown][] }
function fakeDb(crs: Record<string, unknown>[], pages: Record<string, unknown>[] = []) {
  const ops: Op[] = [];
  const rpcs: { fn: string; args: Record<string, unknown> }[] = [];
  const chain = (table: string) => {
    const filters: [string, unknown][] = [];
    let op = "select", payload: unknown = null;
    const data = table === "change_requests" ? crs : table === "seo_settings" ? { site_url: `${SITE}/`, gsc_site_url: null, ga4_property_id: null }
      : table === "seo_pages" ? pages : null;
    const c: Record<string, unknown> = {};
    for (const m of ["select", "in", "order", "limit", "is"]) c[m] = () => c;
    c.eq = (k: string, v: unknown) => { filters.push([k, v]); return c; };
    c.update = (p: unknown) => { op = "update"; payload = p; return c; };
    c.insert = (p: unknown) => { op = "insert"; payload = p; return c; };
    c.maybeSingle = async () => ({ data, error: null });
    c.then = (res: (v: unknown) => unknown) => { if (op !== "select") ops.push({ table, op, payload, filters }); return Promise.resolve({ data: op === "select" ? data : null, error: null }).then(res); };
    return c;
  };
  const rpc = async (fn: string, args: Record<string, unknown>) => { rpcs.push({ fn, args }); return { data: fn === "record_page_audit" ? { opened: 0, resolved: 0 } : null, error: null }; };
  return { db: { from: chain, rpc } as unknown as SupabaseClient, ops, rpcs };
}
const ctx = (db: SupabaseClient, f: typeof fetch, extra: Partial<TaskContext> = {}): TaskContext => ({
  db, siteId: "00000000-0000-0000-0000-000000000001", runId: "run", dryRun: false, signal: new AbortController().signal, cursor: {}, log: () => {}, params: {}, env: ENV, fetch: f,
  now: () => new Date("2026-12-01T10:00:00Z"), ...extra });
const cr = (o: Record<string, unknown>) => ({ id: "0d3c7a2e-1111-4111-8111-111111111111", title: "Title and description: /services/ac", reason: "CTR", changes: changes(),
  pr_number: null, branch: null, merged_at: null, approved_by: "u1", ...o });
const b64 = (s: string) => Buffer.from(s).toString("base64");

describe("change_requests job", () => {
  it("opens a pull request for an approved change, editing only the overrides file on a new branch", async () => {
    const { db, ops } = fakeDb([cr({ status: "approved" })]);
    const existing = JSON.stringify({ "/about": { title: "About Top Tier in Dubai", description: "x".repeat(60) } }, null, 2) + "\n";
    const { f, calls } = fakeFetch((url, method) => {
      if (url.endsWith("/access_tokens")) return json({ token: "t" });
      if (url === `${GH}/git/ref/heads/main`) return json({ object: { sha: "main-sha" } });
      if (url === `${GH}/git/ref/heads/seo%2Fcr-0d3c7a2e`) return json({ message: "Not Found" }, 404);
      if (url === `${GH}/contents/src/i18n/seo-overrides.json?ref=main`) return json({ content: b64(existing), encoding: "base64", sha: "blob-main" });
      if (url === `${GH}/git/refs` && method === "POST") return json({ ref: "refs/heads/seo/cr-0d3c7a2e" }, 201);
      if (url === `${GH}/contents/src/i18n/seo-overrides.json?ref=seo%2Fcr-0d3c7a2e`) return json({ content: b64(existing), encoding: "base64", sha: "blob-branch" });
      if (url === `${GH}/contents/src/i18n/seo-overrides.json` && method === "PUT") return json({ content: {} });
      if (url.startsWith(`${GH}/pulls?state=open`)) return json([]);
      if (url === `${GH}/pulls` && method === "POST") return json({ number: 150, html_url: "https://github.com/engriqbalsaid/top-tier/pull/150", state: "open", merged: false, merged_at: null, head: { ref: "seo/cr-0d3c7a2e" } }, 201);
      return null;
    });
    const r = await changeRequests(ctx(db, f));
    expect(r).toMatchObject({ status: "succeeded", counts: { opened: 1 } });

    expect(calls.find((c) => c.url === `${GH}/git/refs`)!.body).toEqual({ ref: "refs/heads/seo/cr-0d3c7a2e", sha: "main-sha" });
    const put = calls.find((c) => c.method === "PUT")!;
    const body = put.body as { branch: string; sha: string; content: string; message: string };
    expect(body.branch).toBe("seo/cr-0d3c7a2e");
    expect(body.sha).toBe("blob-branch");
    const written = JSON.parse(Buffer.from(body.content, "base64").toString());
    expect(Object.keys(written).sort()).toEqual(["/about", AR_PATH, "/services/ac-maintenance-repair-dubai"].sort());
    expect(calls.find((c) => c.url === `${GH}/pulls` && c.method === "POST")!.body).toMatchObject({ head: "seo/cr-0d3c7a2e", base: "main" });
    // never touches main, never merges
    expect(calls.some((c) => /\/merge/.test(c.url) || (c.method !== "GET" && /heads\/main/.test(c.url)))).toBe(false);

    const upd = ops.find((o) => o.table === "change_requests")!;
    expect(upd.payload).toMatchObject({ status: "pr_opened", pr_number: 150, branch: "seo/cr-0d3c7a2e" });
    expect(ops.find((o) => o.table === "activity_logs")!.payload).toMatchObject({ actor_type: "system", action: "change_request.pr_opened" });
  });

  it("adds approved page copy, and refuses copy that repeats another page's sentence", async () => {
    const EN = "Our technicians service split, ducted and central air conditioning units in villas and apartments across Dubai every day.";
    const AR = "يقوم فنيونا بصيانة المكيفات المنفصلة والمركزية في الفلل والشقق في جميع أنحاء دبي كل يوم دون استثناء.";
    const withCopy = () => changes().map((c) => ({ ...c, page_type: "service", proposed: { ...c.proposed, intro: [c.locale === "en" ? EN : AR] } }));
    const run = async (other: Record<string, unknown>) => {
      const { db, ops } = fakeDb([cr({ status: "approved", changes: withCopy() })]);
      const existing = JSON.stringify({ "/about": other }) + "\n";
      const { f, calls } = fakeFetch((url, method) => {
        if (url.endsWith("/access_tokens")) return json({ token: "t" });
        if (url === `${GH}/git/ref/heads/main`) return json({ object: { sha: "main-sha" } });
        if (url === `${GH}/git/ref/heads/seo%2Fcr-0d3c7a2e`) return json({ message: "Not Found" }, 404);
        if (url.startsWith(`${GH}/contents/src/i18n/seo-overrides.json?ref=`)) return json({ content: b64(existing), encoding: "base64", sha: "blob" });
        if (url === `${GH}/git/refs` && method === "POST") return json({ ref: "refs/heads/seo/cr-0d3c7a2e" }, 201);
        if (url === `${GH}/contents/src/i18n/seo-overrides.json` && method === "PUT") return json({ content: {} });
        if (url.startsWith(`${GH}/pulls?state=open`)) return json([]);
        if (url === `${GH}/pulls` && method === "POST") return json({ number: 151, html_url: "https://github.com/engriqbalsaid/top-tier/pull/151", state: "open", merged: false, merged_at: null, head: { ref: "seo/cr-0d3c7a2e" } }, 201);
        return null;
      });
      await changeRequests(ctx(db, f));
      return { ops, calls };
    };
    const ok = await run({ title: "About Top Tier in Dubai" });
    const put = ok.calls.find((c) => c.method === "PUT")!.body as { content: string };
    expect(JSON.parse(Buffer.from(put.content, "base64").toString())["/services/ac-maintenance-repair-dubai"].intro).toEqual([EN]);
    expect(ok.calls.find((c) => c.url === `${GH}/pulls` && c.method === "POST")!.body).toMatchObject({ title: expect.stringMatching(/page copy/) });
    const copied = await run({ title: "About Top Tier in Dubai", intro: [EN] });
    expect(copied.calls.some((c) => c.method === "PUT")).toBe(false);
    expect(copied.ops[0].payload).toMatchObject({ status: "failed", error: expect.stringMatching(/repeats a sentence from \/about/) });
  });

  it("fails clearly when the website has no overrides file yet", async () => {
    const { db, ops } = fakeDb([cr({ status: "approved" })]);
    const { f } = fakeFetch((url) => url.endsWith("/access_tokens") ? json({ token: "t" })
      : url.endsWith("/git/ref/heads/main") ? json({ object: { sha: "s" } })
      : url.includes("/contents/") ? json({ message: "Not Found" }, 404) : null);
    await changeRequests(ctx(db, f));
    expect(ops[0].payload).toMatchObject({ status: "failed", error: expect.stringMatching(/merge the "SEO title\/description overrides" pull request/) });
  });

  it("follows the pull request to merged or closed", async () => {
    for (const [pr, expected] of [[{ merged: true, state: "closed", merged_at: "2026-12-01T09:00:00Z" }, "merged"], [{ merged: false, state: "closed", merged_at: null }, "closed"]] as const) {
      const { db, ops } = fakeDb([cr({ status: "pr_opened", pr_number: 150 })]);
      const { f } = fakeFetch((url) => url.endsWith("/access_tokens") ? json({ token: "t" }) : url === `${GH}/pulls/150` ? json({ number: 150, ...pr }) : null);
      await changeRequests(ctx(db, f));
      expect(ops[0].payload).toMatchObject({ status: expected });
    }
    const { db, ops } = fakeDb([cr({ status: "pr_opened", pr_number: 150 })]);
    const { f } = fakeFetch((url) => url.endsWith("/access_tokens") ? json({ token: "t" }) : json({ number: 150, merged: false, state: "open" }));
    expect((await changeRequests(ctx(db, f))).counts).toMatchObject({ waiting: 1 });
    expect(ops).toEqual([]);
  });

  it("verifies both live pages, and fails if not live 48 hours after the merge", async () => {
    const c = changes();
    const page = (i: number, ok: boolean) => new Response(`<html><head><title>${ok ? c[i].proposed.title : c[i].current.title} | Top Tier</title><meta name="description" content="${c[i].proposed.description}"></head></html>`);
    const live = (ok: boolean) => fakeFetch((url) => url.startsWith(`${SITE}/services/`) ? page(0, true) : url.startsWith(`${SITE}/ar/`) ? page(1, ok) : null);

    let t = fakeDb([cr({ status: "merged", merged_at: "2026-12-01T09:00:00Z" })]);
    await changeRequests(ctx(t.db, live(true).f));
    expect(t.ops[0].payload).toMatchObject({ status: "verified" });

    t = fakeDb([cr({ status: "merged", merged_at: "2026-12-01T09:00:00Z" })]);
    const r = await changeRequests(ctx(t.db, live(false).f));
    expect(r.counts).toMatchObject({ waiting: 1 });
    expect(t.ops[0].payload).toMatchObject({ last_check: { results: expect.any(Array) } });
    expect(t.ops[0].payload).not.toHaveProperty("status");

    t = fakeDb([cr({ status: "merged", merged_at: "2026-11-28T09:00:00Z" })]);
    await changeRequests(ctx(t.db, live(false).f));
    expect(t.ops.map((o) => (o.payload as { status?: string }).status)).toContain("failed");
  });

  it("re-checks both pages as soon as the change is verified live, so the dashboard's lists show the new title", async () => {
    const c = changes();
    const page = (i: number) => new Response(`<html><head><title>${c[i].proposed.title} | Top Tier</title><meta name="description" content="${c[i].proposed.description}"></head><body><h1>AC</h1></body></html>`,
      { headers: { "content-type": "text/html" } });
    const { f, calls } = fakeFetch((url) => url.startsWith(`${SITE}/services/`) ? page(0) : url.startsWith(`${SITE}/ar/`) ? page(1) : null);
    const t = fakeDb([cr({ status: "merged", merged_at: "2026-12-01T09:00:00Z" })], [
      { id: "p-en", url: c[0].url, locale: "en", page_type: "service" }, { id: "p-ar", url: c[1].url, locale: "ar", page_type: "service" }]);
    const r = await changeRequests(ctx(t.db, f));
    expect(r.counts).toMatchObject({ verified: 1, rechecked: 2 });
    expect(r.summary).toContain("2 live page(s) re-checked");
    expect(t.rpcs.filter((x) => x.fn === "record_page_audit").map((x) => x.args.p_page_id).sort()).toEqual(["p-ar", "p-en"]);
    // each page fetched twice: once to verify the change, once to re-check it
    expect(calls.filter((x) => x.url.startsWith(`${SITE}/services/`)).length).toBe(2);
  });

  it("stops without changing anything when GitHub is not configured", async () => {
    const { db, ops } = fakeDb([cr({ status: "approved" })]);
    const r = await changeRequests(ctx(db, fakeFetch(() => null).f, { env: {} }));
    expect(r.status).toBe("failed");
    expect(r.errors).toEqual([{ step: "github", message: expect.stringMatching(/GITHUB_APP_ID/) }]);
    expect(ops).toEqual([]);
  });
});

// ------------------------------------------------------------------ assistant tool

describe("assistant draft_change_request tool", () => {
  it("creates a draft through the user's session only when the text is valid", async () => {
    const inserts: unknown[] = [];
    const pages: Record<string, Record<string, unknown>> = {
      "p-en": { id: "p-en", url: changes()[0].url, path: changes()[0].path, locale: "en", title: "AC Maintenance in Dubai", meta_description: "Old", alternate_page_id: "p-ar" },
      "p-ar": { id: "p-ar", url: changes()[1].url, path: AR_PATH, locale: "ar", title: "صيانة", meta_description: "", alternate_page_id: "p-en" },
    };
    const db = {
      from: (table: string) => {
        const f: Record<string, unknown> = {};
        const c: Record<string, unknown> = {};
        for (const m of ["select", "is"]) c[m] = () => c;
        c.eq = (k: string, v: string) => { f[k] = v; return c; };
        c.maybeSingle = async () => table === "seo_pages" ? { data: f.id ? pages[f.id as string] : Object.values(pages).find((p) => p.path === f.path) ?? null, error: null } : { data: { id: "cr-9" }, error: null };
        c.insert = (p: unknown) => { inserts.push(p); return c; };
        return c;
      },
    } as unknown as SupabaseClient;
    const input = { page_path: "/services/ac-maintenance-repair-dubai", en_title: changes()[0].proposed.title, en_description: changes()[0].proposed.description,
      ar_title: changes()[1].proposed.title, ar_description: changes()[1].proposed.description, reason: "CTR is 1.2% at position 3" };
    const ok = JSON.parse((await runTool("draft_change_request", input, { db, admin: db, userId: "u1", site: TOP_SITE })).content);
    expect(ok).toMatchObject({ saved: true, status: "draft" });
    expect(inserts[0]).toMatchObject({ source: "ai", created_by: "u1", page_id: "p-en" });
    expect(inserts[0]).not.toHaveProperty("status");   // the database makes it a draft

    const bad = JSON.parse((await runTool("draft_change_request", { ...input, ar_title: "AC" }, { db, admin: db, userId: "u1", site: TOP_SITE })).content);
    expect(bad).toMatchObject({ saved: false, problems: expect.any(Array) });
    expect(inserts).toHaveLength(1);
  });
});
