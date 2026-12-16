// Runner configuration from environment variables. Used by the Hostinger cron runner, which runs
// outside Next.js, so nothing here may import "server-only" modules.

export type RunnerMode = "task" | "db-test" | "info";

export interface RunnerArgs {
  mode: RunnerMode;
  task: string | null;
  dryRun: boolean;
  force: boolean;
  /** A site slug (or "all", the default): which websites the job runs for. */
  site: string | null;
}

export class ConfigError extends Error {}

export function parseArgs(argv: string[]): RunnerArgs {
  const args: RunnerArgs = { mode: "task", task: null, dryRun: false, force: false, site: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") args.dryRun = true;
    else if (a === "--force") args.force = true;
    else if (a === "--print-deploy-info" || a === "--info") args.mode = "info";
    else if (a === "--db-test") args.mode = "db-test";
    else if (a === "--mode") {
      const v = argv[++i];
      if (v !== "task" && v !== "db-test" && v !== "info") throw new ConfigError(`Unknown --mode "${v ?? ""}" (use task, db-test or info)`);
      args.mode = v;
    } else if (a === "--task") {
      const v = argv[++i];
      if (!v || !/^[a-z0-9_]+$/.test(v)) throw new ConfigError("--task needs a task key such as gsc_sync");
      args.task = v;
    } else if (a === "--site") {
      const v = argv[++i];
      if (!v || !/^[a-z0-9-]+$/.test(v)) throw new ConfigError("--site needs a site slug such as top-tier (or all)");
      args.site = v;
    } else throw new ConfigError(`Unknown argument "${a}"`);
  }
  if (args.mode === "task" && !args.task) throw new ConfigError("Missing --task <task_key> (or use --db-test / --print-deploy-info)");
  return args;
}

export interface RunnerConfig {
  supabaseUrl: string;
  serviceRoleKey: string;
  maxMinutes: number;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): RunnerConfig {
  const supabaseUrl = (env.SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL || "").trim();
  const serviceRoleKey = (env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  const problems: string[] = [];
  if (!/^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/i.test(supabaseUrl) && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/.test(supabaseUrl)) {
    problems.push("SUPABASE_URL must be your project URL, e.g. https://<project-ref>.supabase.co");
  }
  if (serviceRoleKey.length < 20) problems.push("SUPABASE_SERVICE_ROLE_KEY is missing");
  const maxMinutes = Math.min(Math.max(Number(env.RUNNER_MAX_MINUTES ?? 25) || 25, 1), 28);
  if (problems.length) throw new ConfigError(problems.join("; "));
  return { supabaseUrl: supabaseUrl.replace(/\/$/, ""), serviceRoleKey, maxMinutes };
}
