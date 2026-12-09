// Consolidation change requests (duplicate-pattern clusters): the pull request adds one-hop 301s to the website's
// legacyPaths map and points its link markup at the current URLs; after the merge each redirect is checked live.
import { AR_FILE } from "@/lib/changes/links";
import { BASE_BRANCH, type WebsiteRepo } from "@/lib/github/app";
import { urlKey } from "@/lib/audit/findings";
import {
  consolidatePullRequestText, consolidateProblems, planConsolidation, PROXY_FILE,
  type ConsolidateChange, type LinkUpdateChange, type RedirectChange,
} from "@/lib/seo/url-clusters";
import type { TaskContext } from "../tasks";
import { websiteTexts, writeFiles } from "./link-changes";

export interface ConsolidateCr { id: string; title: string; reason: string; changes: ConsolidateChange[]; merged_at: string | null; last_check: Record<string, unknown> | null }
type Update = (cr: { id: string; title: string }, patch: Record<string, unknown>, action?: string) => Promise<void>;
type Fail = (cr: { id: string; title: string }, message: string) => Promise<void>;

const VERIFY_WINDOW_MS = 48 * 3_600_000;

/** The file edits for a consolidation on top of `ref` (main), or why the pull request cannot be made. */
export async function consolidateEdits(cr: ConsolidateCr, repo: WebsiteRepo, ref = BASE_BRANCH) {
  const proxy = await repo.readFile(PROXY_FILE, ref);
  if (!proxy) return { error: `The website has no ${PROXY_FILE}.` } as const;
  const hasLinks = cr.changes.some((c) => c.type === "link");
  const texts = hasLinks ? await websiteTexts(repo, ref) : null;
  const files = texts ? { ...texts.files, [AR_FILE]: texts.ar } : {};
  const plan = planConsolidation(cr.changes, proxy.text, files);
  if ("error" in plan) return { error: plan.error } as const;
  const writes = Object.entries(plan.writes) as [string, string][];
  if (!writes.length) {
    return { error: `Nothing to change on the website: ${plan.skipped.map((s) => `${s.change.from_path}: ${s.problem}`).join("; ") || "the redirects are already there"}.` } as const;
  }
  return { writes, skipped: plan.skipped } as const;
}

export const consolidateCheck = (skipped: { change: ConsolidateChange; problem: string }[]) =>
  ({ skipped: skipped.map((s) => ({ from_path: s.change.from_path, problem: s.problem })) });

export async function openConsolidatePullRequest(ctx: TaskContext, cr: ConsolidateCr, getRepo: () => Promise<WebsiteRepo>, update: Update, fail: Fail, counts: Record<string, number>) {
  const problems = consolidateProblems(cr.changes);
  if (problems.length) return fail(cr, problems.join(" "));
  if (ctx.dryRun) { counts.opened++; return; }
  const repo = await getRepo();
  const mainSha = await repo.branchSha(BASE_BRANCH);
  if (!mainSha) throw new Error("The website repository has no main branch");
  const edits = await consolidateEdits(cr, repo);
  if ("error" in edits) return fail(cr, edits.error!);
  const text = consolidatePullRequestText(cr, cr.changes, edits.skipped, ctx.env.APP_URL);
  if (!(await repo.branchSha(text.branch))) await repo.createBranch(text.branch, mainSha);
  await writeFiles(repo, text.branch, edits.writes, text.commitMessage);
  const pr = await repo.openPull(text.branch, text.title, text.body);
  counts.opened++;
  await update(cr, {
    status: "pr_opened", pr_number: pr.number, pr_url: pr.html_url, branch: text.branch, error: null, last_check: consolidateCheck(edits.skipped),
    status_note: `Pull request #${pr.number} opened${edits.skipped.length ? `; ${edits.skipped.length} link(s) need changing by hand` : ""}`,
  }, "change_request.pr_opened");
}

/** One request without following redirects (own website only). */
async function head(ctx: TaskContext, url: string, siteHost: string) {
  const u = new URL(url);
  if (u.hostname !== siteHost || u.protocol !== "https:") throw new Error("not on the website's host");
  u.searchParams.set("seo_verify", String(Date.now()));
  const res = await ctx.fetch(u, { headers: { "user-agent": "TopTierSEO-Dashboard/1.0", "cache-control": "no-cache" }, redirect: "manual",
    signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(30_000)]) });
  const location = res.headers.get("location");
  return { status: res.status, location: location ? new URL(location, u).href : null, text: res.status === 200 ? await res.text() : null };
}

const PERMANENT = new Set([301, 308]);
const withoutVerify = (u: string) => { const x = new URL(u); x.searchParams.delete("seo_verify"); return x.href; };

/** Live check after the merge: each old URL answers one permanent redirect to its page, which loads; links are updated. */
export async function verifyConsolidation(ctx: TaskContext, cr: ConsolidateCr, siteHost: string, update: Update, fail: Fail, counts: Record<string, number>) {
  const origin = `https://${siteHost}`;
  const skipped = new Set(((cr.last_check?.skipped as { from_path: string }[] | undefined) ?? []).map((s) => s.from_path));
  const results: Record<string, unknown>[] = [];
  let allOk = true;
  for (const c of cr.changes.filter((x): x is RedirectChange => x.type === "redirect")) {
    try {
      const first = await head(ctx, c.from_url, siteHost);
      const to = first.location ? withoutVerify(first.location) : null;
      let ok = PERMANENT.has(first.status) && !!to && urlKey(to) === urlKey(c.to_url);
      if (ok) ok = (await head(ctx, c.to_url, siteHost)).status === 200;
      allOk &&= ok;
      results.push({ url: c.from_url, ok, http_status: first.status, ...(to ? { to } : {}) });
    } catch (e) { allOk = false; results.push({ url: c.from_url, error: (e as Error).message }); }
  }
  for (const c of cr.changes.filter((x): x is LinkUpdateChange => x.type === "link" && !skipped.has(x.from_path))) {
    for (const source of c.linked_from) {
      const url = origin + encodeURI(source);
      try {
        const page = await head(ctx, url, siteHost);
        const stillLinked = page.text !== null && (page.text.includes(`href="${encodeURI(c.from_path)}"`) || page.text.includes(`href="${c.from_path}"`));
        const ok = page.status === 200 && !stillLinked;
        allOk &&= ok;
        results.push({ url, ok, ...(stillLinked ? { error: `still links to ${c.from_path}` } : page.status !== 200 ? { http_status: page.status } : {}) });
      } catch (e) { allOk = false; results.push({ url, error: (e as Error).message }); }
    }
  }
  const now = new Date().toISOString();
  const lastCheck = { ...(cr.last_check ?? {}), results };
  if (allOk) {
    counts.verified++;
    return update(cr, { status: "verified", verified_at: now, last_check_at: now, last_check: lastCheck, status_note: "Every old URL answers one 301 to its page, and the links are updated" }, "change_request.verified");
  }
  await update(cr, { last_check_at: now, last_check: lastCheck });
  const mergedAt = cr.merged_at ? new Date(cr.merged_at).getTime() : ctx.now().getTime();
  if (ctx.now().getTime() - mergedAt > VERIFY_WINDOW_MS) return fail(cr, "Some old URLs still do not answer a single 301 to their page 48 hours after the merge. Check the deploy on Hostinger.");
  counts.waiting++;
}
