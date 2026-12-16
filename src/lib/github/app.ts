// GitHub App client for one website repository at a time. Authenticates as the App (RS256 JWT, node crypto),
// exchanges it for a short-lived installation token limited to that repository (a publishing profile in
// src/lib/changes/profiles.ts: engriqbalsaid/top-tier unless another site's profile is given) with contents and pull
// requests write, and offers only the few calls needed to open a pull request. It never pushes to main; it merges a pull
// request only when the automation (fully automatic mode in Settings) asks, after every check on it has passed.
// Runner-safe: no server-only imports.
import { createSign } from "node:crypto";
import { PUBLISH_PROFILES, repoParts, TOP_TIER_PROFILE, type PublishProfile } from "../changes/profiles";

export const REPO_OWNER = "engriqbalsaid";
export const REPO_NAME = "top-tier";
export const BASE_BRANCH = "main";
const API = "https://api.github.com";

export class GitHubConfigError extends Error {}
export class GitHubApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

type FetchLike = typeof fetch;

export interface GitHubAppConfig { appId: string; privateKey: string; installationId: string }

export function githubConfigFromEnv(env: Record<string, string | undefined>): GitHubAppConfig {
  const appId = env.GITHUB_APP_ID?.trim(), b64 = env.GITHUB_APP_PRIVATE_KEY_B64?.trim(), installationId = env.GITHUB_APP_INSTALLATION_ID?.trim();
  if (!appId || !b64 || !installationId) throw new GitHubConfigError("GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY_B64 and GITHUB_APP_INSTALLATION_ID must be set");
  const privateKey = Buffer.from(b64, "base64").toString("utf8");
  if (!privateKey.includes("PRIVATE KEY")) throw new GitHubConfigError("GITHUB_APP_PRIVATE_KEY_B64 is not a base64-encoded PEM private key");
  return { appId, privateKey, installationId };
}

const b64url = (v: string | Buffer) => Buffer.from(v).toString("base64url");

/** App JWT: valid 9 minutes, issued 60 s in the past to allow for clock drift (GitHub's recommendation). */
export function appJwt(cfg: GitHubAppConfig, nowSeconds = Math.floor(Date.now() / 1000)): string {
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = b64url(JSON.stringify({ iat: nowSeconds - 60, exp: nowSeconds + 540, iss: cfg.appId }));
  const sig = createSign("RSA-SHA256").update(`${head}.${body}`).sign(cfg.privateKey);
  return `${head}.${body}.${b64url(sig)}`;
}

async function gh<T>(fetchImpl: FetchLike, token: string, method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetchImpl(`${API}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28",
      "user-agent": "TopTierSEO-Dashboard", ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (!res.ok) {
    let message = text.slice(0, 300);
    try { message = (JSON.parse(text) as { message?: string }).message ?? message; } catch { /* not JSON */ }
    throw new GitHubApiError(res.status, `GitHub ${res.status} ${method} ${path.split("?")[0]}: ${message}`);
  }
  return (text ? JSON.parse(text) : undefined) as T;
}

export interface PullRequest {
  number: number; html_url: string; state: "open" | "closed"; merged: boolean; merged_at: string | null; created_at?: string;
  mergeable?: boolean | null; head: { ref: string; sha?: string };
}
/** A commit on a pull request branch: a bot (this GitHub App, GitHub Actions), a merge of main, or a person's edit. */
export interface BranchCommit { sha: string; merge: boolean; login: string | null; bot: boolean; message: string }
export interface CheckRun { name: string; status: string; conclusion: string | null }

/** A branch name in a URL path: each part encoded, slashes kept (seo/cr-1 → seo/cr-1). */
const encRef = (ref: string) => ref.split("/").map(encodeURIComponent).join("/");

/** A client limited to one website repository (Top Tier's unless another publishing profile is given). */
export async function websiteRepo(env: Record<string, string | undefined>, fetchImpl: FetchLike = fetch, signal?: AbortSignal,
  profile: PublishProfile = TOP_TIER_PROFILE) {
  // only the repositories the dashboard knows how to publish to
  if (!PUBLISH_PROFILES.includes(profile)) throw new GitHubConfigError(`No publishing profile for ${profile.repo}`);
  const { owner: REPO_OWNER, name: REPO_NAME } = repoParts(profile);
  const cfg = githubConfigFromEnv(env);
  const { token } = await gh<{ token: string }>(fetchImpl, appJwt(cfg), "POST", `/app/installations/${encodeURIComponent(cfg.installationId)}/access_tokens`,
    { repositories: [REPO_NAME], permissions: { contents: "write", pull_requests: "write" } }, signal);
  const repo = `/repos/${REPO_OWNER}/${REPO_NAME}`;
  const call = <T>(method: string, path: string, body?: unknown) => gh<T>(fetchImpl, token, method, `${repo}${path}`, body, signal);

  return {
    async branchSha(branch: string): Promise<string | null> {
      try {
        return (await call<{ object: { sha: string } }>("GET", `/git/ref/heads/${encodeURIComponent(branch)}`)).object.sha;
      } catch (e) {
        if (e instanceof GitHubApiError && e.status === 404) return null;
        throw e;
      }
    },
    async createBranch(branch: string, fromSha: string): Promise<void> {
      if (branch === BASE_BRANCH) throw new Error("refusing to write to the main branch");
      await call("POST", "/git/refs", { ref: `refs/heads/${branch}`, sha: fromSha });
    },
    /** File text and blob sha on a branch, or null if the file does not exist. Files over 1 MB are read raw. */
    async readFile(path: string, ref: string): Promise<{ text: string; sha: string } | null> {
      try {
        const f = await call<{ content: string; encoding: string; sha: string; size: number }>("GET", `/contents/${path}?ref=${encodeURIComponent(ref)}`);
        if (f.encoding === "base64") return { text: Buffer.from(f.content, "base64").toString("utf8"), sha: f.sha };
        // GitHub omits the content of files over 1 MB from this response: fetch the raw text instead.
        const res = await fetchImpl(`${API}${repo}/contents/${path}?ref=${encodeURIComponent(ref)}`, {
          headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github.raw", "x-github-api-version": "2022-11-28", "user-agent": "TopTierSEO-Dashboard" },
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000),
        });
        if (!res.ok) throw new GitHubApiError(res.status, `GitHub ${res.status} GET /contents/${path} (raw)`);
        return { text: await res.text(), sha: f.sha };
      } catch (e) {
        if (e instanceof GitHubApiError && e.status === 404) return null;
        throw e;
      }
    },
    /** Paths of the files directly inside the given folders on a branch (with `deep`, in their sub-folders too). */
    async listFiles(ref: string, folders: string[], deep = false): Promise<string[]> {
      const tree = await call<{ tree: { path: string; type: string }[] }>("GET", `/git/trees/${encodeURIComponent(ref)}?recursive=1`);
      return tree.tree.filter((t) => t.type === "blob" && folders.some((f) => t.path.startsWith(`${f}/`) && (deep || !t.path.slice(f.length + 1).includes("/"))))
        .map((t) => t.path);
    },
    async writeFile(path: string, branch: string, text: string, message: string, sha: string | null): Promise<void> {
      if (branch === BASE_BRANCH) throw new Error("refusing to write to the main branch");
      await call("PUT", `/contents/${path}`, { message, branch, content: Buffer.from(text, "utf8").toString("base64"), ...(sha ? { sha } : {}) });
    },
    async openPull(head: string, title: string, body: string): Promise<PullRequest> {
      const existing = await call<PullRequest[]>("GET", `/pulls?state=open&head=${encodeURIComponent(`${REPO_OWNER}:${head}`)}`);
      if (existing.length) return existing[0];
      return call<PullRequest>("POST", "/pulls", { title, head, base: BASE_BRANCH, body, maintainer_can_modify: true });
    },
    getPull: (n: number) => call<PullRequest>("GET", `/pulls/${n}`),
    /** Commits on `head` that are not on `base` (oldest first), with who made them. */
    async branchCommits(base: string, head: string): Promise<BranchCommit[]> {
      const r = await call<{ commits: { sha: string; parents: unknown[]; author: { login: string; type: string } | null; commit: { message: string } }[] }>(
        "GET", `/compare/${encRef(base)}...${encRef(head)}`);
      return r.commits.map((c) => ({ sha: c.sha, merge: c.parents.length > 1, login: c.author?.login ?? null, bot: c.author?.type === "Bot", message: c.commit.message.split("\n")[0] }));
    },
    /** Points a dashboard branch at another commit (force). Never main. */
    async resetBranch(branch: string, sha: string): Promise<void> {
      if (branch === BASE_BRANCH) throw new Error("refusing to write to the main branch");
      await call("PATCH", `/git/refs/heads/${encRef(branch)}`, { sha, force: true });
    },
    /** The checks (GitHub Actions jobs) on a commit. Needs the App's "Checks: Read-only" permission. */
    async checkRuns(sha: string): Promise<CheckRun[]> {
      return (await call<{ check_runs: CheckRun[] }>("GET", `/commits/${encodeURIComponent(sha)}/check-runs?per_page=100`)).check_runs;
    },
    /** Merges a pull request, only if its head is still `sha` (so nothing pushed after the checks gets merged unchecked). */
    async mergePull(n: number, sha: string, title: string): Promise<void> {
      await call("PUT", `/pulls/${n}/merge`, { sha, merge_method: "merge", commit_title: title });
    },
  };
}
export type WebsiteRepo = Awaited<ReturnType<typeof websiteRepo>>;
