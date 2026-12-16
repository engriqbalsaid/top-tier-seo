// Rebuilds a dashboard pull request that has conflicts with main.
//
// Every title/description change edits the same src/i18n/seo-overrides.json, so open pull requests often conflict
// once another one is merged. Resolving that by hand in GitHub's editor has broken the file twice (dropped "},"),
// failing the website build. Instead, the branch is rebuilt: pointed at the latest main and the same approved change
// applied again, so the pull request shows one clean commit and the website's checks run again. Nothing is merged
// here and main is never written; fully automatic mode still merges only after every check passes.
//
// Only branches with nothing but this App's commits, GitHub Actions commits (the Arabic sync) and merges of main are
// rebuilt. A commit a person made is never thrown away: the change request then says what to do instead.
import { applyOverrides, parseOverrides, serializeOverrides, type MetaChange } from "@/lib/changes/meta";
import { TOP_TIER_PROFILE, type PublishProfile } from "@/lib/changes/profiles";
import { BASE_BRANCH, type PullRequest, type WebsiteRepo } from "@/lib/github/app";
import type { LinkChange } from "@/lib/changes/links";
import type { TaskContext } from "../tasks";
import { linkCheck, linkEdits, writeFiles } from "./link-changes";
import { consolidateCheck, consolidateEdits } from "./consolidate-changes";
import type { ConsolidateChange } from "@/lib/seo/url-clusters";

export interface RebuildCr {
  id: string; kind: string; title: string; reason: string; changes: unknown[]; branch: string | null;
  merged_at: string | null; last_check: Record<string, unknown> | null;
}
type Update = (cr: { id: string; title: string }, patch: Record<string, unknown>, action?: string) => Promise<void>;
type Fail = (cr: { id: string; title: string }, message: string) => Promise<void>;

/** Branches the dashboard creates; anything else is never reset. */
const DASHBOARD_BRANCH = /^seo\/[a-z0-9-]+$/;

export type RebuildOutcome = "rebuilt" | "waiting" | "blocked" | "failed";

/**
 * Rebuilds the pull request's branch on the latest main when GitHub reports conflicts. `strict` (fully automatic mode,
 * automation's own change) fails the change request when it cannot be rebuilt; otherwise it waits for a person.
 */
export async function rebuildConflicted(ctx: TaskContext, repo: WebsiteRepo, cr: RebuildCr, pr: PullRequest,
  update: Update, fail: Fail, strict: boolean, problem = "has conflicts with main", profile: PublishProfile = TOP_TIER_PROFILE): Promise<RebuildOutcome> {
  const OVERRIDES_FILE = profile.overridesFile;
  const branch = cr.branch ?? pr.head.ref;
  const stop = async (message: string): Promise<RebuildOutcome> => {
    if (strict) { await fail(cr, message); return "failed"; }
    await update(cr, { status_note: message.slice(0, 2000) });
    return "blocked";
  };
  if (!DASHBOARD_BRANCH.test(branch)) return stop(`Pull request #${pr.number} ${problem}. Its branch ${branch} was not made by the dashboard, so it was not rebuilt.`);

  const mainSha = await repo.branchSha(BASE_BRANCH);
  if (!mainSha) throw new Error("The website repository has no main branch");
  const previous = cr.last_check?.rebuilt as { main_sha?: string; count?: number } | undefined;
  if (previous?.main_sha === mainSha) {
    // Already rebuilt on this main: GitHub is still re-checking, or something other than main causes the conflict.
    return "waiting";
  }

  const people = (await repo.branchCommits(BASE_BRANCH, branch)).filter((c) => !c.bot && !c.merge);
  if (people.length) {
    const who = [...new Set(people.map((c) => c.login ?? "someone"))].join(", ");
    return stop(`Pull request #${pr.number} ${problem} and holds ${people.length} commit(s) made by ${who}, so it was not rebuilt automatically ` +
      "(that would discard them). Resolve the conflict on GitHub, keeping every entry and its closing \"},\", or close the pull request and submit the change again.");
  }

  let writes: [string, string][];
  let extra: Record<string, unknown> = {};
  if (cr.kind === "consolidate") {
    const edits = await consolidateEdits({ ...cr, merged_at: null, last_check: cr.last_check ?? null, changes: cr.changes as ConsolidateChange[] }, repo);
    if ("error" in edits) return stop(`Pull request #${pr.number} ${problem} and could not be rebuilt: ${edits.error}`);
    writes = edits.writes;
    extra = consolidateCheck(edits.skipped);
  } else if (cr.kind === "internal_link") {
    const edits = await linkEdits(ctx, { ...cr, changes: cr.changes as LinkChange[] }, repo);
    if ("error" in edits) return stop(`Pull request #${pr.number} ${problem} and could not be rebuilt: ${edits.error}`);
    writes = edits.writes;
    extra = linkCheck(edits.plan);
  } else {
    const onMain = await repo.readFile(OVERRIDES_FILE, BASE_BRANCH);
    let next: string;
    try { next = applyOverrides(onMain?.text ?? null, cr.changes as MetaChange[], cr.id); } catch (e) {
      return stop(`Pull request #${pr.number} ${problem}, and ${OVERRIDES_FILE} on main cannot be read (${(e as Error).message}). Fix main first; the change is rebuilt on the next run.`);
    }
    if (onMain && next === serializeOverrides(parseOverrides(onMain.text))) return stop(`Pull request #${pr.number} ${problem}, but main already has exactly these titles and descriptions. Close the pull request.`);
    writes = [[OVERRIDES_FILE, next]];
  }

  await repo.resetBranch(branch, mainSha);
  await writeFiles(repo, branch, writes, `Rebuild on latest main: ${cr.title}`.slice(0, 200));
  const count = (previous?.count ?? 0) + 1;
  await update(cr, {
    last_check: { ...(cr.last_check ?? {}), ...extra, rebuilt: { main_sha: mainSha, from_head: pr.head.sha ?? null, at: new Date().toISOString(), count } },
    status_note: `Pull request #${pr.number} ${problem.replace(/^has/, "had")}: rebuilt on the latest main (${mainSha.slice(0, 7)}), waiting for the website's checks`,
  }, "change_request.rebuilt");
  return "rebuilt";
}
