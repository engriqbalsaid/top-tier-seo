import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  addLegacyRedirects, assignChanges, buildClusters, consolidateProblems, consolidationChanges, pagesNeedingConsolidation, planConsolidation,
  replaceLinkTarget, PROXY_FILE, type ClusterMember, type ClusterTarget,
} from "@/lib/seo/url-clusters";
import { openConsolidatePullRequest, verifyConsolidation, type ConsolidateCr } from "@/lib/runner/jobs/consolidate-changes";
import { clusterGuard } from "@/lib/runner/jobs/auto-optimize";
import type { TaskContext } from "@/lib/runner/tasks";

const SITE = "https://www.toptiertechservices.com";
const PROXY = readFileSync(path.resolve(__dirname, "../fixtures/website-proxy.ts.txt"), "utf8");

const target = (id: string, p: string, locale: "en" | "ar", alternate_id: string | null, o: Partial<ClusterTarget> = {}): ClusterTarget =>
  ({ id, url: SITE + encodeURI(p), path: p, locale, page_type: "service_area", live: true, alternate_id, impressions: 100, google_canonical: null, google_duplicate: false, near_duplicate: false, ...o });
const member = (id: string, p: string, target_id: string | null, o: Partial<ClusterMember> = {}): ClusterMember =>
  ({ id, url: SITE + encodeURI(p), path: p, locale: p.startsWith("/ar") ? "ar" : "en", target_id, checked_at: "2027-05-01", impressions: 10, clicks: 0,
     issues: [{ code: "old_url_impressions", severity: "info" }], inbound: 0, linked_from: [], ...o });

const EN = "/areas/ac-maintenance-services-al-barari", AR = "/ar/المناطق/صيانة-المكيفات-في-البراري";
const targets = [
  target("en1", EN, "en", "ar1", { google_duplicate: true, google_canonical: `${SITE}/services/ac-maintenance-dubai` }),
  target("ar1", AR, "ar", "en1"),
  target("en2", "/areas/jumeirah", "en", null, { page_type: "area" }),
];

describe("buildClusters", () => {
  const input = {
    targets,
    members: [
      member("m1", "/services/ac-cleaning/al-barari", "en1", { impressions: 40 }),
      member("m2", "/services/ac-cleaning-dubai/al-barari", "en1", { impressions: 5, issues: [{ code: "old_url_redirect_chain", severity: "warning" }] }),
      member("m3", "/ar/خدمات/تنظيف-المكيفات/البراري", "ar1", { impressions: 8 }),
      member("m4", "/services/ac-cleaning/jumeirah", "en2", { impressions: 20 }),
      member("m5", "/services/old-thing", null, { impressions: 9, issues: [{ code: "old_url_not_redirected", severity: "warning" }] }),
      member("m6", "/services/no-longer-shown", null, { impressions: 0, issues: [] }),
    ],
  };
  const { clusters, unassigned } = buildClusters(input);

  it("groups old URLs by the page they end on, English and Arabic together, problems first", () => {
    expect(clusters.map((c) => [c.id, c.pages.map((p) => p.locale), c.members.map((m) => m.id), c.impressions, c.needsConsolidation])).toEqual([
      ["en1", ["en", "ar"], ["m1", "m3", "m2"], 53, true],
      ["en2", ["en"], ["m4"], 20, false],
    ]);
    expect(clusters[0].members.find((m) => m.id === "m2")?.problems).toEqual(["redirects through more than one hop"]);
    expect(clusters[0].notes).toEqual([`Google picks ${SITE}/services/ac-maintenance-dubai as canonical for ${EN}`]);
  });

  it("lists old URLs without a live destination separately, and skips ones Google no longer shows", () => {
    expect(unassigned.map((m) => [m.id, m.problems])).toEqual([["m5", ["still loads (HTTP 200) instead of redirecting"]]]);
  });

  it("keeps unchecked old URLs apart, and says where a checked one goes when that page is not in the sitemap", () => {
    const r = buildClusters({ targets: [...targets, target("gone", "/services/retired", "en", null, { live: false })], members: [
      member("u1", "/services/electrical-dubai/home-rewiring", null, { checked_at: null, issues: [], impressions: 1569 }),
      member("u2", "/services/never-shown", null, { checked_at: null, issues: [], impressions: 0 }),
      member("c1", "/services/old-retired", "gone", { issues: [{ code: "old_url_impressions", severity: "warning", details: { to: `${SITE}/services/retired`, target_in_sitemap: false } }] }),
      member("c2", "/ar/خدمات/قديم", null, { issues: [{ code: "old_url_impressions", severity: "warning", details: { to: `${SITE}${encodeURI("/ar/خدمات/جديد")}` } }] }),
    ] });
    expect(r.unchecked.map((m) => m.id)).toEqual(["u1"]);
    expect(r.unassigned.map((m) => [m.id, m.problems])).toEqual([
      ["c2", ["redirects to /ar/خدمات/جديد, which is not a page in the sitemap"]],
      ["c1", ["redirects to /services/retired, which is not a page in the sitemap"]],
    ]);
    expect(r.clusters).toEqual([]);
    const err = buildClusters({ targets, members: [member("e1", "/services/x", null, { issues: [{ code: "old_url_error", severity: "warning", details: { status: 404 } }] })] });
    expect(err.unassigned[0].problems).toEqual(["returns HTTP 404"]);
  });

  it("an internal link to an old URL needs consolidating too", () => {
    const r = buildClusters({ targets, members: [member("m4", "/services/ac-cleaning/jumeirah", "en2", { inbound: 2, linked_from: ["/blog/a", "/blog/b"] })] });
    expect(r.clusters[0]).toMatchObject({ needsConsolidation: true });
    expect(r.clusters[0].members[0].problems).toEqual(["linked from 2 page(s) on the website"]);
    expect([...pagesNeedingConsolidation(r.clusters)]).toEqual(["en2"]);
  });

  it("the change: a one-hop 301 for chained or temporary redirects, link updates for linked old URLs", () => {
    const c = buildClusters({ targets, members: [
      member("m2", "/services/ac-cleaning-dubai/al-barari", "en1", { issues: [{ code: "old_url_temporary_redirect", severity: "warning" }], inbound: 1, linked_from: ["/blog/x"] }),
      member("m1", "/services/ac-cleaning/al-barari", "en1"),
    ] }).clusters[0];
    expect(consolidationChanges(c)).toEqual([
      { type: "redirect", page_id: "m2", locale: "en", from_path: "/services/ac-cleaning-dubai/al-barari", from_url: `${SITE}/services/ac-cleaning-dubai/al-barari`, to_path: EN, to_url: SITE + EN, impressions: 10 },
      { type: "link", page_id: "m2", locale: "en", from_path: "/services/ac-cleaning-dubai/al-barari", to_path: EN, linked_from: ["/blog/x"] },
    ]);
  });
});

describe("consolidateProblems", () => {
  const ok = assignChanges(member("m5", "/services/old-thing", null), { id: "en2", path: "/areas/jumeirah", url: `${SITE}/areas/jumeirah`, locale: "en" });
  it("accepts a normal change and rejects loops, home pages, queries and duplicates", () => {
    expect(consolidateProblems(ok)).toEqual([]);
    expect(consolidateProblems([])).toEqual(["The change has no redirects or link updates."]);
    expect(consolidateProblems([{ ...ok[0], to_path: ok[0].from_path }])).toEqual(["/services/old-thing cannot point to itself."]);
    expect(consolidateProblems([{ ...ok[0], from_path: "/" }])).toContain("The home pages cannot be redirected.");
    expect(consolidateProblems([{ ...ok[0], from_path: "/x?utm=1" }])).toEqual(["/x?utm=1: a redirect is for a path, without ? or #."]);
    expect(consolidateProblems([ok[0], ok[0]])).toEqual(["/services/old-thing is redirected twice."]);
  });
});

describe("website edits", () => {
  it("adds one-hop redirects to the real legacyPaths map in src/proxy.ts, decoded, and updates an existing one", () => {
    const next = addLegacyRedirects(PROXY, [{ from: "/services/old-thing", to: "/areas/jumeirah" }, { from: "/ar/خدمات/قديم", to: AR }])!;
    expect(next).toContain(`  "/services/old-thing": "/areas/jumeirah",\n  "/ar/خدمات/قديم": "${AR}",\n};`);
    expect(next.length).toBeGreaterThan(PROXY.length);
    // nothing else in the file changes
    expect(next.replace(`  "/services/old-thing": "/areas/jumeirah",\n  "/ar/خدمات/قديم": "${AR}",\n`, "")).toBe(PROXY);
    const again = addLegacyRedirects(next, [{ from: "/services/old-thing", to: "/areas/deira" }])!;
    expect(again).toContain(`  "/services/old-thing": "/areas/deira",\n`);
    expect(again.match(/old-thing/g)).toHaveLength(1);
    expect(addLegacyRedirects("export const x = 1;", [{ from: "/a", to: "/b" }])).toBeNull();
  });

  it("rewrites link markup to the old URL only", () => {
    const text = 'See [[AC cleaning|/services/ac-cleaning/al-barari]], [[more|/services/ac-cleaning/al-barari#faq]] and [[other|/services/ac-cleaning/al-barari-x]].';
    expect(replaceLinkTarget(text, "/services/ac-cleaning/al-barari", EN)).toEqual({
      count: 2, text: `See [[AC cleaning|${EN}]], [[more|${EN}#faq]] and [[other|/services/ac-cleaning/al-barari-x]].` });
  });

  it("plans the file edits and reports links that live in templates", () => {
    const changes = assignChanges(member("m5", "/services/old-thing", null, { inbound: 1, linked_from: ["/"] }), { id: "en2", path: "/areas/jumeirah", url: `${SITE}/areas/jumeirah`, locale: "en" });
    const plan = planConsolidation(changes, PROXY, { "src/lib/blog-data.ts": "no links here" });
    if ("error" in plan) throw new Error(plan.error);
    expect(Object.keys(plan.writes)).toEqual([PROXY_FILE]);
    expect(plan.skipped.map((s) => s.change.type)).toEqual(["link"]);
    const plan2 = planConsolidation(changes, PROXY, { "src/lib/blog-data.ts": '"[[x|/services/old-thing]]"' });
    if ("error" in plan2) throw new Error(plan2.error);
    expect(plan2.writes["src/lib/blog-data.ts"]).toBe('"[[x|/areas/jumeirah]]"');
    expect(plan2.skipped).toEqual([]);
  });
});

// ------------------------------------------------------------------ runner

function fakeRepo(files: Record<string, string>) {
  const writes: { path: string; branch: string; text: string }[] = [];
  const repo = {
    branchSha: async (b: string) => (b === "main" ? "abc" : null),
    createBranch: async () => {},
    readFile: async (p: string, ref: string) => {
      const w = [...writes].reverse().find((x) => x.path === p && x.branch === ref);
      return w ? { text: w.text, sha: "s2" } : files[p] !== undefined ? { text: files[p], sha: "s1" } : null;
    },
    listFiles: async () => Object.keys(files).filter((f) => f.startsWith("src/lib/")),
    writeFile: async (p: string, branch: string, text: string) => { writes.push({ path: p, branch, text }); },
    openPull: async () => ({ number: 7, html_url: "https://github.com/x/pull/7" }),
  };
  return { repo: repo as never, writes };
}
const ctx = (fetchImpl: typeof fetch = fetch, db: unknown = null): TaskContext => ({
  siteId: "00000000-0000-0000-0000-000000000001", db: db as SupabaseClient, runId: "r", dryRun: false, signal: new AbortController().signal, cursor: {}, log: () => {}, params: {}, env: {},
  fetch: fetchImpl, now: () => new Date("2027-05-05T05:00:00Z"),
});

describe("consolidation pull request", () => {
  const cr: ConsolidateCr = { id: "11111111-2222-3333-4444-555555555555", title: "Redirect /services/old-thing to /areas/jumeirah", reason: "Google still shows it.", merged_at: null, last_check: null,
    changes: assignChanges(member("m5", "/services/old-thing", null, { inbound: 1, linked_from: ["/blog/a"] }), { id: "en2", path: "/areas/jumeirah", url: `${SITE}/areas/jumeirah`, locale: "en" }) };

  it("opens a pull request that adds the redirect and fixes the link markup, English and Arabic files", async () => {
    const { repo, writes } = fakeRepo({ [PROXY_FILE]: PROXY, "src/lib/blog-data.ts": '"[[read|/services/old-thing]]"', "src/i18n/ar.json": '{\n  "k": "[[اقرأ|/services/old-thing]]"\n}\n' });
    const patches: Record<string, unknown>[] = [];
    const counts = { opened: 0 };
    await openConsolidatePullRequest(ctx(), cr, async () => repo, async (_c, p) => { patches.push(p); }, async (_c, m) => { throw new Error(m); }, counts);
    expect(counts.opened).toBe(1);
    expect(writes.map((w) => [w.path, w.branch])).toEqual([[PROXY_FILE, "seo/consolidate-11111111"], ["src/lib/blog-data.ts", "seo/consolidate-11111111"], ["src/i18n/ar.json", "seo/consolidate-11111111"]]);
    expect(writes[0].text).toContain('"/services/old-thing": "/areas/jumeirah",');
    expect(writes[2].text).toContain("[[اقرأ|/areas/jumeirah]]");
    expect(patches[0]).toMatchObject({ status: "pr_opened", pr_number: 7, last_check: { skipped: [] } });
  });

  it("verifies each old URL answers one permanent redirect to a page that loads, and the links moved", async () => {
    const fetchImpl = (async (u: URL) => {
      if (u.pathname === "/services/old-thing") return new Response(null, { status: 301, headers: { location: "/areas/jumeirah" } });
      if (u.pathname === "/areas/jumeirah") return new Response("ok", { status: 200 });
      if (u.pathname === "/blog/a") return new Response('<a href="/areas/jumeirah">x</a>', { status: 200 });
      return new Response("", { status: 404 });
    }) as unknown as typeof fetch;
    const patches: Record<string, unknown>[] = [];
    const counts = { verified: 0, waiting: 0 };
    await verifyConsolidation(ctx(fetchImpl), { ...cr, merged_at: "2027-05-05T00:00:00Z" }, "www.toptiertechservices.com", async (_c, p) => { patches.push(p); }, async (_c, m) => { throw new Error(m); }, counts);
    expect(counts.verified).toBe(1);
    expect(patches[0]).toMatchObject({ status: "verified" });

    // a temporary redirect is not good enough
    const temp = (async (u: URL) => u.pathname === "/services/old-thing" ? new Response(null, { status: 302, headers: { location: "/areas/jumeirah" } }) : fetchImpl(u)) as unknown as typeof fetch;
    const c2 = { verified: 0, waiting: 0 };
    await verifyConsolidation(ctx(temp), { ...cr, merged_at: "2027-05-05T00:00:00Z" }, "www.toptiertechservices.com", async () => {}, async () => {}, c2);
    expect(c2).toEqual({ verified: 0, waiting: 1 });
  });
});

describe("automation guard", () => {
  it("skips pages in clusters that need consolidating and reports an open consolidation", async () => {
    const data = { targets, members: [member("m2", "/x", "en1", { issues: [{ code: "old_url_redirect_chain", severity: "warning" }] })] };
    const db = {
      rpc: async () => ({ data, error: null }),
      from: () => { const c: Record<string, unknown> = {}; for (const m of ["select", "eq", "in"]) c[m] = () => c; c.limit = async () => ({ data: [{ id: "cr" }], error: null }); return c; },
    };
    const g = await clusterGuard(ctx(fetch, db));
    expect([...g.pages].sort()).toEqual(["ar1", "en1"]);
    expect(g.open).toBe(true);
  });
});
