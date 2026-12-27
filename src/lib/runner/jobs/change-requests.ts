import { applyOverrides, checkLive, metaProblems, parseOverrides, pullRequestText, repeatedSentences, serializeOverrides, type MetaChange } from "@/lib/changes/meta";
import { supports, TOP_TIER_PROFILE, type PublishProfile } from "@/lib/changes/profiles";
import { COMPANY_ID } from "@/lib/constants";
import { publishProfile, runnerSite } from "../sites";
import { BASE_BRANCH, GitHubApiError, GitHubConfigError, websiteRepo, type WebsiteRepo } from "@/lib/github/app";
import type { TaskContext, TaskHandler } from "../tasks";
import { openLinkPullRequest, verifyLinks, type LinkCr } from "./link-changes";
import { openConsolidatePullRequest, verifyConsolidation, type ConsolidateCr } from "./consolidate-changes";
import { loadSettings } from "./common";
import { rebuildConflicted } from "./rebuild-conflicts";
import { recheckPages } from "./technical-audit";
import { crPageIds } from "@/lib/seo/fixes";
import { AUTOMATION_USER } from "@/lib/automation/constants";
import type { PullRequest } from "@/lib/github/app";

const VERIFY_WINDOW_MS = 48 * 3_600_000;  // a merged change must be live within 48 hours

interface Cr {
  id: string; kind: string; status: string; title: string; reason: string; changes: MetaChange[]; last_check: Record<string, unknown> | null; created_by?: string;
  pr_number: number | null; branch: string | null; merged_at: string | null; approved_by: string | null;
}

/**
 * Moves approved change requests through publishing:
 *   approved  → opens a pull request on the site's repository that edits only its overrides file (the site's publishing
 *               profile, src/lib/changes/profiles.ts: src/i18n/seo-overrides.json on engriqbalsaid/top-tier)
 *   pr_opened → merged when a person merges it on GitHub (closed if it is closed without merging); a pull request with
 *               conflicts is rebuilt on the latest main instead of being resolved by hand (rebuild-conflicts.ts)
 *   merged    → verified once both live pages show the new title and description (failed after 48 hours)
 * It never merges and never writes to main.
 */
export const changeRequests: TaskHandler = async (ctx) => {
  const errors: { step: string; message: string }[] = [];
  const counts = { opened: 0, merged: 0, closed: 0, verified: 0, failed: 0, waiting: 0, rebuilt: 0, rechecked: 0 };
  const { data, error } = await ctx.db.from("change_requests")
    .select("id, kind, status, title, reason, changes, pr_number, branch, merged_at, approved_by, last_check, created_by")
    .in("status", ["approved", "pr_opened", "merged"]).order("updated_at", { ascending: true }).limit(50);
  if (error) throw new Error(`Could not list change requests: ${error.message}`);
  const rows = (data ?? []) as Cr[];
  if (!rows.length) return { status: "succeeded", counts, summary: "No approved or open change requests" };

  // the site's repository and what it takes; plain test clients without a companies row count as Top Tier
  const site = await runnerSite(ctx.db, ctx.siteId).catch(() => null);
  const profile = publishProfile(site) ?? (!site && ctx.siteId === COMPANY_ID ? TOP_TIER_PROFILE : null);
  if (!profile) return { status: "skipped", counts, summary: "Publishing changes is not set up for this website yet" };
  const settings = await loadSettings(ctx.db, ctx.siteId);
  const { data: auto } = await ctx.db.from("seo_settings").select("automation_mode").eq("company_id", ctx.siteId).maybeSingle();
  const autoMerge = auto?.automation_mode === "auto";
  const siteHost = new URL(settings.site_url).hostname;
  let repo: WebsiteRepo | null = null;
  const getRepo = async () => (repo ??= await websiteRepo(ctx.env, ctx.fetch, ctx.signal, profile));

  // pages whose change went live in this run: re-checked at the end, so the dashboard's lists show the new pages
  const liveNow: string[] = [];
  const update = async (cr: { id: string; title: string }, patch: Record<string, unknown>, action?: string) => {
    if (ctx.dryRun) return;
    const { error: e } = await ctx.db.from("change_requests").update(patch).eq("id", cr.id);
    if (e) throw new Error(`Could not update change request: ${e.message}`);
    if (patch.status === "verified") {
      const row = rows.find((r) => r.id === cr.id);
      if (row && row.kind !== "consolidate") liveNow.push(...crPageIds({ kind: row.kind, page_id: null, changes: row.changes as Parameters<typeof crPageIds>[0]["changes"] }));
    }
    if (action) {
      await ctx.db.from("activity_logs").insert({ actor_type: "system", module: "approvals", action, entity_type: "change_request", entity_id: cr.id,
        details: { title: cr.title, ...(patch.pr_url ? { pr_url: patch.pr_url } : {}), ...(patch.error ? { error: patch.error } : {}) } });
    }
  };
  const fail = (cr: { id: string; title: string }, message: string) => { counts.failed++; return update(cr, { status: "failed", error: message, status_note: message.slice(0, 2000) }, "change_request.failed"); };

  for (const cr of rows) {
    if (ctx.signal.aborted) break;
    try {
      const needs = cr.kind === "internal_link" ? "internal_link" : cr.kind === "consolidate" ? "consolidate" : "meta";
      if (cr.status === "approved" && !supports(profile, needs)) { await fail(cr, "This kind of change cannot be published to this website from the dashboard."); continue; }
      if (cr.status === "approved" && cr.kind === "internal_link") await openLinkPullRequest(ctx, cr as unknown as LinkCr, getRepo, update, fail, counts);
      else if (cr.status === "approved" && cr.kind === "consolidate") await openConsolidatePullRequest(ctx, cr as unknown as ConsolidateCr, getRepo, update, fail, counts);
      else if (cr.status === "approved") await openPullRequest(ctx, cr, getRepo, update, fail, counts, profile);
      else if (cr.status === "pr_opened") {
        if (!cr.pr_number) { await fail(cr, "No pull request number recorded"); continue; }
        const pr = await (await getRepo()).getPull(cr.pr_number);
        if (pr.merged) { counts.merged++; await update(cr, { status: "merged", merged_at: pr.merged_at ?? new Date().toISOString(), status_note: `Pull request #${pr.number} merged` }, "change_request.merged"); }
        else if (pr.state === "closed") { counts.closed++; await update(cr, { status: "closed", status_note: `Pull request #${pr.number} was closed without merging` }, "change_request.closed"); }
        else if (!ctx.dryRun && (pr.mergeable === false || (cr.kind === "meta" && !(await overridesValid(await getRepo(), pr, profile))))) {
          // Conflicts, or a merge of main into the branch (GitHub's "Update branch") that left invalid JSON.
          const strict = autoMerge && cr.created_by === AUTOMATION_USER;
          const problem = pr.mergeable === false ? CONFLICTS : invalidJson(profile);
          const outcome = await rebuildConflicted(ctx, await getRepo(), cr, pr, update, fail, strict, problem, profile);
          if (outcome === "rebuilt") counts.rebuilt++;
          else if (outcome !== "failed") counts.waiting++;
        }
        else if (autoMerge && cr.created_by === AUTOMATION_USER && !ctx.dryRun) await autoMergeIfChecksPass(ctx, await getRepo(), cr, pr, update, fail, counts);
        else counts.waiting++;
      } else if (cr.status === "merged" && cr.kind === "consolidate") {
        await verifyConsolidation(ctx, cr as unknown as ConsolidateCr, siteHost, update, fail, counts);
      } else if (cr.status === "merged" && cr.kind === "internal_link") {
        await verifyLinks(ctx, cr as unknown as LinkCr, siteHost, update, fail, counts);
      } else if (cr.status === "merged") {
        await verifyLive(ctx, cr, siteHost, update, fail, counts);
      }
    } catch (e) {
      if (e instanceof GitHubConfigError) { errors.push({ step: "github", message: e.message }); break; }
      const msg = (e as Error).message;
      errors.push({ step: cr.status, message: `${cr.title}: ${msg}` });
      // A clear refusal from GitHub (bad request, no access, conflict) fails the change; anything else is retried next run.
      if (cr.status === "approved" && e instanceof GitHubApiError && e.status >= 400 && e.status < 500 && e.status !== 429) await fail(cr, msg);
    }
  }

  if (liveNow.length && !ctx.signal.aborted && !ctx.dryRun) {
    try {
      const r = await recheckPages(ctx, liveNow);
      counts.rechecked = r.audited;
      for (const m of r.errors) errors.push({ step: "recheck", message: m });
    } catch (e) { errors.push({ step: "recheck", message: (e as Error).message }); }
  }

  const summary = [
    counts.opened && `${counts.opened} pull request(s) opened`, counts.merged && `${counts.merged} merged`, counts.verified && `${counts.verified} verified live`, counts.rechecked && `${counts.rechecked} live page(s) re-checked`,
    counts.closed && `${counts.closed} closed`, counts.rebuilt && `${counts.rebuilt} rebuilt on the latest main (conflicts)`, counts.failed && `${counts.failed} failed`, counts.waiting && `${counts.waiting} waiting for merge or deploy`,
  ].filter(Boolean).join("; ") || "Nothing changed";
  const progressed = counts.opened + counts.merged + counts.verified + counts.closed + counts.waiting + counts.rebuilt > 0;
  return { status: errors.length === 0 ? "succeeded" : progressed ? "partial" : "failed", counts, errors, summary: ctx.dryRun ? `Dry run: ${summary}` : summary };
};

type Update = (cr: { id: string; title: string }, patch: Record<string, unknown>, action?: string) => Promise<void>;
type Fail = (cr: { id: string; title: string }, message: string) => Promise<void>;

const CONFLICTS = "has conflicts with main";
const invalidJson = (profile: PublishProfile) => `has an invalid ${profile.overridesFile} (a merge of main into the branch dropped a closing "},")`;

/**
 * Whether the pull request's seo-overrides.json is valid JSON as committed (no repair applied). Best effort: if the
 * file cannot be read this run, the pull request is treated as before (the website's own checks still catch it).
 */
async function overridesValid(repo: WebsiteRepo, pr: PullRequest, profile: PublishProfile): Promise<boolean> {
  let file: { text: string } | null;
  try { file = await repo.readFile(profile.overridesFile, pr.head.sha ?? pr.head.ref); } catch { return true; }
  if (!file) return true;
  try { JSON.parse(file.text); return true; } catch { return false; }
}

async function openPullRequest(ctx: TaskContext, cr: Cr, getRepo: () => Promise<WebsiteRepo>, update: Update, fail: Fail, counts: Record<string, number>,
  profile: PublishProfile) {
  const OVERRIDES_FILE = profile.overridesFile;
  const problems = metaProblems(cr.changes, profile);
  if (problems.length) return fail(cr, problems.join(" "));
  if (ctx.dryRun) { counts.opened++; return; }
  const repo = await getRepo();
  const text = pullRequestText(cr, ctx.env.APP_URL, profile);
  const mainSha = await repo.branchSha(BASE_BRANCH);
  if (!mainSha) throw new Error("The website repository has no main branch");
  const onMain = await repo.readFile(OVERRIDES_FILE, BASE_BRANCH);
  if (!onMain) return fail(cr, `The website has no ${OVERRIDES_FILE} yet: merge the "SEO title/description overrides" pull request on ${profile.repo} first, then move this change back to draft and submit it again.`);
  const next = applyOverrides(onMain.text, cr.changes, cr.id);
  if (next === serializeOverrides(parseOverrides(onMain.text))) return fail(cr, "The website already has exactly these titles and descriptions.");
  const repeated = repeatedSentences(parseOverrides(next), cr.changes.map((c) => c.path));
  if (repeated.length) return fail(cr, repeated.join(" "));

  if (!(await repo.branchSha(text.branch))) await repo.createBranch(text.branch, mainSha);
  const onBranch = await repo.readFile(OVERRIDES_FILE, text.branch);
  if (onBranch?.text !== next) await repo.writeFile(OVERRIDES_FILE, text.branch, next, text.commitMessage, onBranch?.sha ?? null);
  const pr = await repo.openPull(text.branch, text.title, text.body);
  counts.opened++;
  await update(cr, { status: "pr_opened", pr_number: pr.number, pr_url: pr.html_url, branch: text.branch, error: null,
    status_note: `Pull request #${pr.number} opened` }, "change_request.pr_opened");
}

async function verifyLive(ctx: TaskContext, cr: Cr, siteHost: string, update: Update, fail: Fail, counts: Record<string, number>) {
  const results: Record<string, unknown>[] = [];
  let allOk = true;
  for (const c of cr.changes) {
    const u = new URL(c.url);
    if (u.hostname !== siteHost || u.protocol !== "https:") { allOk = false; results.push({ url: c.url, error: "not on the website's host" }); continue; }
    u.searchParams.set("seo_verify", String(Date.now()));   // skip caches
    try {
      const res = await ctx.fetch(u, { headers: { "user-agent": "TopTierSEO-Dashboard/1.0", "cache-control": "no-cache" }, redirect: "manual",
        signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(30_000)]) });
      if (res.status !== 200) { allOk = false; results.push({ url: c.url, http_status: res.status }); continue; }
      const live = checkLive(await res.text(), c);
      allOk &&= live.ok;
      results.push({ url: c.url, locale: c.locale, ...live });
    } catch (e) {
      allOk = false;
      results.push({ url: c.url, error: (e as Error).message });
    }
  }
  const now = new Date().toISOString();
  if (allOk) {
    counts.verified++;
    return update(cr, { status: "verified", verified_at: now, last_check_at: now, last_check: { results }, status_note: cr.changes.length > 1 ? "Both pages show the change" : "The page shows the change" }, "change_request.verified");
  }
  const mergedAt = cr.merged_at ? new Date(cr.merged_at).getTime() : ctx.now().getTime();
  await update(cr, { last_check_at: now, last_check: { results } });
  if (ctx.now().getTime() - mergedAt > VERIFY_WINDOW_MS) return fail(cr, `The live page${cr.changes.length > 1 ? "s still do" : " still does"} not show the change 48 hours after the merge. Check the deploy on Hostinger.`);
  counts.waiting++;
}

const FAILED = new Set(["failure", "cancelled", "timed_out", "action_required", "startup_failure", "stale"]);
const SETTLE_MS = 10 * 60_000;          // let the website's workflows start (and the Arabic sync push) before judging
const NO_CHECKS_MS = 2 * 3_600_000;     // no checks at all after 2 hours: something is wrong with the website's CI

/**
 * Fully automatic mode: merge a pull request the automation opened, but only when GitHub reports no conflicts and
 * every check on its latest commit (the website's CI: Arabic check, lint, build) finished successfully. A failed check
 * stops the change and leaves the pull request open for a person.
 */
async function autoMergeIfChecksPass(ctx: TaskContext, repo: WebsiteRepo, cr: Cr, pr: PullRequest, update: Update, fail: Fail, counts: Record<string, number>) {
  const age = pr.created_at ? ctx.now().getTime() - new Date(pr.created_at).getTime() : 0;
  const sha = pr.head.sha;
  if (!sha || age < SETTLE_MS) { counts.waiting++; return; }
  let runs;
  try {
    runs = await repo.checkRuns(sha);
  } catch (e) {
    if (e instanceof GitHubApiError && (e.status === 403 || e.status === 404)) {
      throw new Error('Cannot read the pull request checks: give the GitHub App "Checks: Read-only" permission (App settings → Permissions & events), then accept the new permission on the installation.');
    }
    throw e;
  }
  const failed = runs.filter((r) => r.conclusion && FAILED.has(r.conclusion));
  if (failed.length) {
    return fail(cr, `The website's checks failed on pull request #${pr.number} (${failed.map((r) => r.name).join(", ")}), so it was not merged. Review it on GitHub.`);
  }
  if (!runs.length) {
    if (age > NO_CHECKS_MS) return fail(cr, `No checks ran on pull request #${pr.number} within 2 hours, so it was not merged. Check the website's GitHub Actions.`);
    counts.waiting++; return;
  }
  if (runs.some((r) => r.status !== "completed") || pr.mergeable == null) { counts.waiting++; return; }
  if (pr.mergeable === false) return fail(cr, `Pull request #${pr.number} has conflicts with main, so it was not merged.`);
  try {
    await repo.mergePull(pr.number, sha, `${pr.number}: ${cr.title}`.slice(0, 120));
  } catch (e) {
    // 405 not mergeable yet / 409 the branch moved since the checks: try again next run
    if (e instanceof GitHubApiError && (e.status === 405 || e.status === 409)) { counts.waiting++; return; }
    throw e;
  }
  counts.merged++;
  await update(cr, { status: "merged", merged_at: new Date().toISOString(),
    status_note: `Merged automatically after ${runs.length} check(s) passed (${runs.map((r) => r.name).join(", ")})` }, "change_request.auto_merged");
}
