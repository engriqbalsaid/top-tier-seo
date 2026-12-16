// Top Tier SEO scheduled runner (Hostinger cron). One-shot: starts, does one job, records it, exits.
//
//   node --env-file=/ABS/PATH/seo-runner.env scripts/seo-runner.mjs --task gsc_sync              (every website)
//   node --env-file=/ABS/PATH/seo-runner.env scripts/seo-runner.mjs --task gsc_sync --site top-tier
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
import { exitCode, runTaskForSites } from "../src/lib/runner/run-sites";
import { listRunnerSites, pickSites } from "../src/lib/runner/sites";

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
    suggested_cron_command: `${process.execPath} --env-file=${home}/seo-runner.env ${script} --task <task_key> [--site <site>] >> ${home}/seo-runner.log 2>&1`,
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
  const client = (siteId: string) => createSiteServiceClient(cfg.supabaseUrl, cfg.serviceRoleKey, siteId);
  let sites;
  try {
    // companies is shared by every site, so any site's client can list them
    sites = pickSites(await listRunnerSites(client(COMPANY_ID)), args.site);
  } catch (e) {
    jsonLog("config_error", { message: (e as Error).message });
    return 2;
  }

  if (args.mode === "db-test") {
    let ok = true;
    for (const site of sites) {
      process.stdout.write(`${site.name}\n`);
      const checks = await dbTest(client(site.id));
      for (const c of checks) process.stdout.write(`  ${c.ok ? "✔" : "✘"} ${c.name}${c.detail ? `: ${c.detail}` : ""}\n`);
      ok &&= checks.every((c) => c.ok);
    }
    return ok ? 0 : 1;
  }

  const outcomes = await runTaskForSites(sites, client,
    { taskKey: args.task!, dryRun: args.dryRun, force: args.force, maxMinutes: cfg.maxMinutes, host: os.hostname(), log: jsonLog });
  return exitCode(outcomes);
}

main().then((code) => process.exit(code), (e) => {
  jsonLog("fatal", { message: (e as Error).message });
  process.exit(1);
});
