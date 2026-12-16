// Top Tier SEO scheduled runner (Hostinger cron). One-shot: starts, does one job, records it, exits.
//
//   node --env-file=/ABS/PATH/seo-runner.env scripts/seo-runner.mjs --task gsc_sync
//   node --env-file=/ABS/PATH/seo-runner.env scripts/seo-runner.mjs --db-test
//   node scripts/seo-runner.mjs --print-deploy-info
//
// Exit codes: 0 ok / nothing to do, 1 failed, 2 configuration error, 3 partial / locked.
// Bundled into scripts/seo-runner.mjs by `npm run build:runner` so the cron job needs no build step.
import { COMPANY_ID } from "../src/lib/constants";
import { createSiteServiceClient } from "../src/lib/site-scope";
import os from "node:os";
import path from "node:path";
import { ConfigError, loadConfig, parseArgs } from "../src/lib/runner/config";
import { dbTest } from "../src/lib/runner/db-test";
import { jsonLog } from "../src/lib/runner/log";
import { runTask } from "../src/lib/runner/run";

function deployInfo() {
  const script = path.resolve(process.argv[1] ?? "scripts/seo-runner.mjs");
  const home = os.homedir();
  return {
    script_absolute_path: script,
    node_binary: process.execPath,
    node_version: process.version,
    cwd: process.cwd(),
    home,
    server_timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    server_time_local: new Date().toString(),
    suggested_cron_command: `${process.execPath} --env-file=${home}/seo-runner.env ${script} --task <task_key> >> ${home}/seo-runner.log 2>&1`,
  };
}

async function main(): Promise<number> {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    jsonLog("config_error", { message: (e as Error).message });
    return 2;
  }
  if (args.mode === "info") {
    process.stdout.write(JSON.stringify(deployInfo(), null, 2) + "\n");
    return 0;
  }

  let cfg;
  try {
    cfg = loadConfig();
  } catch (e) {
    jsonLog("config_error", { message: (e as Error).message });
    return e instanceof ConfigError ? 2 : 1;
  }
  // the scheduled jobs run for Top Tier only until the runner works through every site
  const db = createSiteServiceClient(cfg.supabaseUrl, cfg.serviceRoleKey, COMPANY_ID);

  if (args.mode === "db-test") {
    const checks = await dbTest(db);
    for (const c of checks) process.stdout.write(`${c.ok ? "✔" : "✘"} ${c.name}${c.detail ? `: ${c.detail}` : ""}\n`);
    return checks.every((c) => c.ok) ? 0 : 1;
  }

  const outcome = await runTask(db, { taskKey: args.task!, dryRun: args.dryRun, force: args.force, maxMinutes: cfg.maxMinutes, host: os.hostname(), log: jsonLog });
  switch (outcome.status) {
    case "succeeded": case "skipped": case "disabled": return 0;
    case "partial": case "locked": case "timeout": return 3;
    case "unknown_task": return 2;
    default: return 1;
  }
}

main().then((code) => process.exit(code), (e) => {
  jsonLog("fatal", { message: (e as Error).message });
  process.exit(1);
});
