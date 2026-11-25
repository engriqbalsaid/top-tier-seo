# Deploying Top Tier SEO on Hostinger

Target: `https://seo.toptiertechservices.com`, a Hostinger **Node.js Web App** connected to this GitHub repo,
plus Hostinger **Cron Jobs** for the scheduled work. There is no permanent background process: each job is a
one-shot command that finishes well inside Hostinger's 30-minute limit.

Hostinger panel labels can differ slightly from the names below. The values are what the app needs.

## 1. Supabase project (one time)

Do these **in this order**: the admin user must be created *after* the migrations, because the migration adds
the trigger that gives the first user the admin role.

1. **Apply the migrations.** Use either:
   * Supabase → SQL Editor: paste and run each file from `supabase/migrations/` in name order
     (`…000001_core_schema.sql`, `…000002_core_functions.sql`, `…000003_core_rls.sql`), or
   * the Supabase CLI: `supabase link --project-ref <ref>` then `supabase db push`.

   Later phases add new migration files; apply each new file the same way before deploying that phase.
2. **Authentication → Sign In / Providers → Email:** turn **off** "Allow new users to sign up".
3. **Authentication → URL Configuration:** set the Site URL to `https://seo.toptiertechservices.com`.
4. **Authentication → Users → Add user:** create your account (email + password, auto-confirm).
   It becomes **admin** automatically. Add staff the same way, then give them a role in the dashboard's
   Settings → Users and roles (new users start as viewer).
5. **Project Settings → API:** note the Project URL, the `anon` key and the `service_role` key.
   The service-role key is secret: it goes only into Hostinger's environment variables and the cron env file.

## 2. The web app

1. hPanel → Websites → add a **Node.js Web App** on `seo.toptiertechservices.com` and connect the GitHub repo
   `engriqbalsaid/top-tier-seo`, branch `main`.
2. Build settings:

   | Setting | Value |
   |---|---|
   | Node.js version | 22.x |
   | Install command | `npm ci` |
   | Build command | `npm run build` |
   | Start command | `npm start` |

3. Environment variables (phase 1):

   | Variable | Value |
   |---|---|
   | `NEXT_PUBLIC_SUPABASE_URL` | `https://<project-ref>.supabase.co` |
   | `NEXT_PUBLIC_SUPABASE_ANON_KEY` | the `anon` key |
   | `SUPABASE_SERVICE_ROLE_KEY` | the `service_role` key (secret) |
   | `CRON_SECRET` | output of `openssl rand -hex 32` (secret) |
   | `APP_URL` | `https://seo.toptiertechservices.com` |

   The variables for later phases are listed in `.env.example`. Add each when its phase ships.
4. SSL: enable the free certificate and force HTTPS for the subdomain.
5. Deploy. Then check:
   * `https://seo.toptiertechservices.com/api/health` returns `{"ok":true,…}`
   * the home page redirects to the sign-in page; sign in with the admin account
   * Settings shows Supabase, service role and scheduled jobs secret as **configured**
   * response headers include `X-Robots-Tag: noindex, nofollow, noarchive`

The dashboard must never be indexed. Every response carries `X-Robots-Tag: noindex`, `robots.txt` disallows
everything, and the subdomain must not be added to the website's sitemap or to Search Console.

## 3. Scheduled jobs (cron)

The runner is `scripts/seo-runner.mjs`, a single self-contained file committed to the repo, so cron needs no
build step. It reads its settings from an **env file**, because cron jobs do not see the web app's variables.

1. **Find the exact paths on the server.** Do not guess them. Create a temporary cron job (every minute) or
   use the terminal if your plan has one:
   ```
   cd <APP_DIR> && node scripts/seo-runner.mjs --print-deploy-info
   ```
   `<APP_DIR>` is the folder holding `package.json`. The output gives `node_binary`, `script_absolute_path`,
   `home`, `server_timezone` and a `suggested_cron_command`. Delete the temporary job afterwards.
2. **Create the env file** at `<home>/seo-runner.env` from `.env.runner.example` (outside the web root), then
   `chmod 600 <home>/seo-runner.env`.
3. **Test the connection** (read-only, writes nothing). It must print only ✔ lines:
   ```
   <node_binary> --env-file=<home>/seo-runner.env <script_absolute_path> --db-test
   ```
4. **Create the cron jobs** (times are UTC; Dubai is UTC+4), each with this command shape:
   ```
   <node_binary> --env-file=<home>/seo-runner.env <script_absolute_path> --task <task_key> >> <home>/seo-runner.log 2>&1
   ```

   | task_key | Schedule (UTC) | Dubai |
   |---|---|---|
   | `gsc_sync` | `30 1 * * *` | 05:30 daily |
   | `ga4_sync` | `45 1 * * *` | 05:45 daily |
   | `rank_tracking` | `0 2 * * *` | 06:00 daily |
   | `index_inspection` | `0 3 * * *` | 07:00 daily |
   | `technical_audit` | `0 */2 * * 6,0` | every 2 h at weekends (resumes until done) |
   | `moz_weekly` | `0 5 * * 0` | Sun 09:00 |
   | `ai_visibility` | `0 5 * * 3` | Wed 09:00 |
   | `report_daily` | `0 17 * * *` | 21:00 daily |
   | `report_weekly` | `0 4 * * 1` | Mon 08:00 |

   Implemented so far: `gsc_sync`, `ga4_sync` and `index_inspection` (phase 2, set up with `docs/GOOGLE.md`);
   `moz_weekly` and `rank_tracking` (phase 3, set up with `docs/MOZ.md`).
   A job only does work when it is **enabled** in Settings → Scheduled jobs and has been implemented (phases 2–7).
   Until then a run is recorded as `skipped` or exits immediately. The cron jobs can therefore be created now or
   phase by phase.

Runner exit codes: `0` ok or nothing to do, `1` failed, `2` configuration error, `3` partial (time limit) or
another run of the same job still active. Results appear in Settings → Scheduled jobs and in the `research_runs` table.

While the first 16-month backfill is running you can run `gsc_sync` and `ga4_sync` by hand a few times
(same command) instead of waiting for the next day; each run continues where the previous one stopped.

## 4. Updates and rollback

* Normal flow: work on a branch → pull request → checks pass → merge to `main` → Hostinger redeploys.
* Rollback: redeploy the previous commit in hPanel. Database migrations are additive, so older code keeps working.
* Before any migration on production, take a backup (Supabase Pro has daily backups; on the free plan use
  `pg_dump` with the session-pooler connection string).
