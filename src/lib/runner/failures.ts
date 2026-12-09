// Why a scheduled job failed, in plain language, and whether trying again soon can help.
// Used by the runner (retries, alert emails) and by Settings (failure list). No server-only imports.

export type FailureKind = "retired" | "timeout" | "setup" | "api_disabled" | "credentials" | "quota" | "network" | "error";

export const FAILURE_KINDS: Record<FailureKind, { label: string; fix: string }> = {
  retired: {
    label: "Retired job still scheduled",
    fix: "This job is no longer used (keyword volumes and ideas now come from Moz in moz_weekly). Delete its cron line in hPanel and leave it disabled in Settings.",
  },
  timeout: {
    label: "Did not finish in time",
    fix: "The run was stopped before it finished (Hostinger ends cron jobs after 30 minutes, or the web app restarted). Runs continue where they stopped; if it keeps happening, run the job with the standalone runner (docs/HOSTINGER.md, option B) or lower its batch size in the job's params.",
  },
  setup: {
    label: "Database not up to date",
    fix: "The job needs a database table or function that does not exist yet. Apply the newest migrations in Supabase → SQL editor (oldest first), then run the job again.",
  },
  api_disabled: {
    label: "Google API not enabled",
    fix: "The credentials work, but the Google Cloud project has this API switched off. Open the link in the message (or Google Cloud → APIs & Services → Library, same project), click Enable, wait about 5 minutes and run the job again. Business Profile APIs also need Google's API access approval first (docs/GOOGLE.md).",
  },
  credentials: {
    label: "Missing or rejected credentials",
    fix: "An API key, token or permission is missing or was refused. Check Settings → Integrations and the server's environment variables (and, for Google, that the service account still has access to Search Console / GA4).",
  },
  quota: {
    label: "Quota or budget reached",
    fix: "A provider's quota, rate limit or the monthly AI budget was reached. It usually clears by itself; raise the limit in Settings or with the provider if it repeats.",
  },
  network: {
    label: "Provider unavailable or network error",
    fix: "The provider did not answer or answered with a server error. This is usually temporary: the job retries a few times by itself and runs again at its next scheduled time.",
  },
  error: {
    label: "Unexpected error",
    fix: "Not a known configuration problem. Open the run's details below; if it repeats, send the message to the developer.",
  },
};

export interface RunLike { mode: string | null; status: string; summary?: string | null; errors?: unknown }

/** The error messages of a run, as text (errors are stored as [{step?, page?, keyword?, message}]). */
export function errorMessages(errors: unknown): string[] {
  if (!Array.isArray(errors)) return [];
  return errors.map((e) => {
    if (typeof e === "string") return e;
    if (e && typeof e === "object") {
      const o = e as Record<string, unknown>;
      const where = [o.step, o.page, o.keyword, o.query].find((v) => typeof v === "string" && v) as string | undefined;
      const msg = typeof o.message === "string" ? o.message : JSON.stringify(o);
      return where ? `${where}: ${msg}` : msg;
    }
    return String(e);
  }).filter(Boolean);
}

/** Removes anything that looks like a key or token (long runs of key-like characters, bearer values, key=value secrets). */
export function redact(s: string): string {
  return s
    .replace(/(bearer\s+)[^\s"']+/gi, "$1[redacted]")
    .replace(/((?:key|token|secret|password|apikey|api_key)["']?\s*[:=]\s*["']?)[^\s"'&,;]+/gi, "$1[redacted]")
    .replace(/\b(?:sk|pk|re|ghp|gho|ghs|eyJ)[A-Za-z0-9_\-.]{16,}/g, "[redacted]")
    .replace(/\b(?=[A-Za-z_]*\d)(?=[\d_]*[A-Za-z])[A-Za-z0-9_]{32,}\b/g, "[redacted]");   // long mixed letters+digits (not slugs or ids)
}

const RULES: [FailureKind, RegExp][] = [
  ["setup", /(relation|function|column|table) [^ ]+ does not exist|could not find the (function|table)|schema cache|PGRST20[0-9]|42883|42P01|42703/i],
  ["api_disabled", /has not been used in project|SERVICE_DISABLED|accessNotConfigured|API has not been enabled|it is disabled\. Enable it/i],
  ["credentials", /\b(401|403)\b|unauthori[sz]ed|forbidden|invalid_grant|invalid[_ ]client|permission|access denied|not configured|is missing|missing (an? )?(api )?(key|token|secret|credential)|api key|refresh token|_API_KEY|_TOKEN\b|credentials/i],
  ["quota", /\b429\b|quota|rate.?limit|too many requests|budget/i],
  ["network", /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network|timed? ?out|\b50[0234]\b|bad gateway|service unavailable|internal server error/i],
];

/** Errors worth retrying within the same run: the provider or network had a temporary problem, or asked us to slow down. */
const TRANSIENT = /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|timed? ?out|\b50[0234]\b|bad gateway|service unavailable|internal server error|\b429\b|rate.?limit|too many requests/i;

export function classifyFailure(run: RunLike): { kind: FailureKind; message: string; transient: boolean } {
  const messages = errorMessages(run.errors);
  const text = [...messages, run.summary ?? ""].join(" \n ");
  const message = redact(messages[0] ?? run.summary ?? "No error message was recorded").slice(0, 300);
  if (run.mode === "google_ads_keywords") return { kind: "retired", message, transient: false };
  if (run.status === "timeout") return { kind: "timeout", message, transient: false };
  const kind = RULES.find(([, re]) => re.test(text))?.[0] ?? "error";
  // a missing key never fixes itself, even when the provider also said "timeout"
  return { kind, message, transient: (kind === "network" || kind === "quota") && TRANSIENT.test(text) };
}

export interface FailedRun extends RunLike { id: string; started_at: string; trigger?: string | null }
export interface FailureGroup {
  task: string; kind: FailureKind; count: number; first_at: string; last_at: string; message: string; run_ids: string[];
  /** a later run of the same job succeeded, so the problem may already be fixed */
  ok_since: string | null;
}

/** Failed runs grouped by job and reason, most recent first, with whether the job has worked since. */
export function groupFailures(runs: FailedRun[], lastOk: ReadonlyMap<string, string>): FailureGroup[] {
  const groups = new Map<string, FailureGroup>();
  for (const r of [...runs].sort((a, b) => b.started_at.localeCompare(a.started_at))) {
    const task = r.mode ?? "(unknown)";
    const c = classifyFailure(r);
    const key = `${task}|${c.kind}`;
    const g = groups.get(key);
    if (g) { g.count++; g.first_at = r.started_at; g.run_ids.push(r.id); continue; }
    const ok = lastOk.get(task);
    groups.set(key, { task, kind: c.kind, count: 1, first_at: r.started_at, last_at: r.started_at, message: c.message, run_ids: [r.id],
      ok_since: ok && ok > r.started_at ? ok : null });
  }
  return [...groups.values()].sort((a, b) => Number(!!a.ok_since) - Number(!!b.ok_since) || b.last_at.localeCompare(a.last_at));
}
