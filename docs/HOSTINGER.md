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

## 3. Scheduled jobs

**Run a job once:** Settings → Scheduled jobs → **Run now** (admins). The job runs in the background inside the
web app, using the keys in the web app's environment variables. Refresh after a minute or two: the job's row shows
its status, a summary and any problems (e.g. a missing key, or Google refusing access).
**Run `gsc_sync`, `ga4_sync` and `index_inspection` once after setting up Google**, so the reports fill straight away.

**Run jobs on a schedule** (pick one option):

### Option A (simplest): cron calls the web app

The web app already has all the keys, so a cron job only needs to call it. In hPanel → **Advanced → Cron Jobs**,
add one job per task (times in UTC; Dubai is UTC+4), using your `CRON_SECRET`:

```
curl -fsS -X POST -H "Authorization: Bearer YOUR_CRON_SECRET" "https://seo.toptiertechservices.com/api/cron/run?task=gsc_sync"
```

| task | Schedule (UTC) | Dubai |
|---|---|---|
| `gsc_sync` | `30 1 * * *` | 05:30 daily |
| `ga4_sync` | `45 1 * * *` | 05:45 daily |
| `rank_tracking` | `0 2 * * *` | 06:00 daily |
| `gbp_sync` | `15 2 * * *` | 06:15 daily (Business Profile metrics, reviews, posts; `docs/GOOGLE.md`) |
| `index_inspection` | `0 3 * * *` | 07:00 daily |
| `index_submit` | `30 3 * * *` | 07:30 daily (sitemap to Google, unindexed pages to IndexNow) |
| `competitor_pages` | `30 3 * * 1` | Mon 07:30 (measures the pages ranking above yours; `docs/MOZ.md`) |
| `moz_weekly` | `0 5 * * 0` | Sun 09:00 (backlinks, Domain Authority, keyword volumes and keyword ideas) |
| `technical_audit` | `0 */2 * * 6,0` | every 2 h at weekends (re-checks the pages audited longest ago) |
| `pagespeed` | `0 6 * * 6` | Sat 10:00 |
| `nap_check` | `0 6 * * 2` | Tue 10:00 (NAP check of directory listings) |
| `report_daily` | `0 17 * * *` | 21:00 daily (AI summary + email) |
| `report_weekly` | `0 4 * * 1` | Mon 08:00 (AI summary + email) |
| `change_requests` | `*/15 * * * *` | every 15 min (pull requests for approved changes, merge tracking, live check) |
| `auto_optimize` | `0 20 * * *` | 00:00 daily (Settings → Automation; skipped while it is Off) |
| `ai_visibility` | `0 5 * * 3` | Wed 09:00 (AI search questions with web search + AI readiness; ~$0.05–0.15 per question) |

Only jobs **enabled** in Settings run this way (others answer "disabled"). The call returns at once (HTTP 202)
and the job continues in the background.

**Several websites.** Each website (switch with the site menu in the sidebar) has its own list of jobs in Settings,
all switched off at first. One cron line serves every website: without `site`, the call runs the job for each
website where it is enabled, one after the other (the answer lists them in `sites`). To give a website its own
time, add `&site=<slug>` (`top-tier`, `rapid-plumbers-dubai`, `ac-experts-dubai`) and use a separate cron line.
`change_requests` only runs for a website whose publishing is set up, and `auto_optimize` only for Top Tier. Setting up the other two websites: `docs/SITES.md`. Note that the secret is visible to anyone with access to your hPanel cron
list; if that is a concern, use option B.

Hostinger stops a Node.js app that has had no requests for a few minutes, which used to cut in-app jobs off about
5 minutes after the request that started them (runs closed as "timeout" with part of the work done). While a job
runs in the web app (this call or **Run now**), the app now requests its own `/api/health` page once a minute through
`APP_URL` (or, if that is not set, the address the starting request came to), so it stays up for the job's full
25 minutes. If runs started this way still stop after about 5 minutes, use option B for the long jobs
(`index_inspection`, `technical_audit`, `moz_weekly`, `competitor_pages`).

### Option B: the standalone runner

`scripts/seo-runner.mjs` runs a job directly with Node, outside the web app. It is useful if the web app restarts
often or a job needs the full 25 minutes. It reads its settings from an **env file**, because cron jobs do not
see the web app's variables.

1. Find the exact paths on the server (a temporary cron job, or the terminal if your plan has one):
   ```
   cd <APP_DIR> && node scripts/seo-runner.mjs --print-deploy-info
   ```
   Use `node_binary`, `script_absolute_path` and `home` from the output.
2. Create `<home>/seo-runner.env` from `.env.runner.example` (outside the web root), then `chmod 600` it.
3. Test it (read-only): `<node_binary> --env-file=<home>/seo-runner.env <script_absolute_path> --db-test`
4. Add one cron job per task, with the schedules above:
   ```
   <node_binary> --env-file=<home>/seo-runner.env <script_absolute_path> --task <task_key> >> <home>/seo-runner.log 2>&1
   ```
   This runs the job for every website where it is enabled, one after the other (each with its own 25-minute
   limit). Add `--site <slug>` to run one website only. `--db-test` checks every website (or the one in `--site`).

Runner exit codes (over all websites run): `0` ok or nothing to do, `1` a run failed, `2` configuration error,
`3` partial (time limit) or another run of the same job still active.

Implemented so far: `gsc_sync`, `ga4_sync`, `index_inspection` (set up with `docs/GOOGLE.md`), `moz_weekly`,
`rank_tracking` (set up with `docs/MOZ.md`), and `technical_audit`, `pagespeed` (phase 4: run `index_inspection` first so the
audit knows the pages; `pagespeed` tests the top 50 live pages by Search Console impressions, oldest results first, and keeps real-user Chrome UX Report
data (actual) apart from the Lighthouse lab test (estimate); set `PAGESPEED_API_KEY`, since without it Google's anonymous limit allows
only one test at a time and a run may not reach all 50; `max_pages` and `concurrency` params change this). `report_daily` and `report_weekly` (phase 5) use `ANTHROPIC_API_KEY` and, for email, `RESEND_API_KEY` and `NOTIFY_EMAIL_FROM`; without a Claude key they still save the figures.

### Failures, retries and alerts

* **Settings → Job failures** lists every failed or timed-out run of the last 7 days, grouped by job and reason
  (missing credentials, quota, provider/network error, did not finish in time, database not up to date, retired
  job), with the fix and whether the job has worked since. The dashboard's "failed in 7 days" links there.
* **Retries:** jobs that only read data or redo the same work (`gsc_sync`, `ga4_sync`, `index_inspection`,
  `index_submit`, `moz_weekly`, `rank_tracking`, `technical_audit`, `pagespeed`, `gbp_sync`, `nap_check`) retry temporary provider and network
  errors (5xx, 429, connection errors) up to 2 times inside the same run, waiting 30 s and then 2 min, while the
  25-minute limit allows. Set `max_retries` (0–3) in a job's params to change it. Missing keys are never retried. Jobs that
  spend AI money, open pull requests or send email are not retried; they run again at their next scheduled time.
* **Alert email:** when a job fails 3 times in a row (Settings → Site configuration; 2–10), the report recipients get
  one email with the reason and fix, at most once a day per job. It needs `RESEND_API_KEY` and `NOTIFY_EMAIL_FROM`;
  without them the alert is still listed under Job failures with the reason it was not emailed.
* `google_ads_keywords` is retired (keyword data comes from Moz). If its cron line is still in hPanel, delete it.

## 4. Updates and rollback

* Normal flow: work on a branch → pull request → checks pass → merge to `main` → Hostinger redeploys.
* Rollback: redeploy the previous commit in hPanel. Database migrations are additive, so older code keeps working.
* Before any migration on production, take a backup (Supabase Pro has daily backups; on the free plan use
  `pg_dump` with the session-pooler connection string).

## 5. Production cut-over

1. Merge the phase pull requests in order and run each new migration (Supabase → SQL editor), oldest first.
2. Work through the checklist in [docs/SECURITY.md](SECURITY.md#before-go-live-checklist).
3. Settings → Scheduled jobs: **Run now** once each for `index_inspection`, `gsc_sync`, `ga4_sync`, `moz_weekly`, `technical_audit`,
   `pagespeed`, `ai_visibility`; check each shows *succeeded* (or a clear reason).
4. Enable the jobs you want on a schedule and add their cron lines (section 3).
5. Approval center: make one small title change end to end (draft → approve → pull request → merge → *verified*).
6. Watch the first daily report email and the AI budget for a week.
