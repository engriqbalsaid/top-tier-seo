# Google Ads API: keyword volumes and ideas

Once this is set up, keyword data comes from **Google Ads Keyword Planner** instead of Moz:

* **Search volume**: Google's own average monthly searches in the **UAE**, Google Search only, English or Arabic
  per keyword. Accounts with no ad spend get ranges, not exact figures; the dashboard shows what Google returns and
  nothing else. Keywords Google has no data for keep no volume and are checked again after 30 days.
* **Ads competition** (Low / Medium / High, 0–100) and **top-of-page bids**: these describe *paid* search, not how hard
  it is to rank organically. They are labelled that way everywhere.
* **Keyword ideas**: related searches Keyword Planner suggests from your tracked keywords and your website, with at
  least 10 searches a month and not already in your library. Track or dismiss them on the Keywords page.

Moz stays for **backlinks and Domain Authority**. Its keyword difficulty measured earlier is kept and shown as "Moz diff.";
the Moz weekly job stops fetching keyword volumes as soon as Google Ads is configured.

Free to use: Keyword Planner calls cost nothing. You need a Google Ads account, but it does not have to run ads.

## 1. Developer token

1. Sign in to a **Google Ads manager account** (create one free at ads.google.com/home/tools/manager-accounts if you have none)
   and link your normal Ads account to it.
2. In the manager account: **Admin → API Center**. Fill in the form and accept the terms. You get a developer token.
3. Apply for **Basic access** from the same page (a short form: "internal tool for keyword research for our own website").
   A token with only *Test account* access cannot read real accounts; Keyword Planner calls fail with
   `DEVELOPER_TOKEN_NOT_APPROVED` until Basic access is granted (usually a few working days).

## 2. OAuth client

1. Google Cloud console, in the same project as Search Console if you like: **APIs & Services → Library → Google Ads API → Enable**.
2. **APIs & Services → OAuth consent screen**: External or Internal, add your Google account as a test user,
   and set the publishing status to **In production** (refresh tokens of apps left in *Testing* expire after 7 days).
3. **Credentials → Create credentials → OAuth client ID → Desktop app**. Note the client ID and client secret.

## 3. Refresh token (on your own computer)

With the repo checked out on your computer:

```bash
GOOGLE_ADS_CLIENT_ID=... GOOGLE_ADS_CLIENT_SECRET=... npm run google-ads:auth
```

It opens Google's sign-in in your browser. Sign in with the Google account that can open the Ads account, allow access,
and the terminal prints `GOOGLE_ADS_REFRESH_TOKEN=...`. Copy it straight into the server environment (next step).
Don't paste it into chat, a ticket or a commit; anyone with it and the client secret can read your Ads account.

## 4. Server environment variables

hPanel → your Node.js app → Environment variables (and `seo-runner.env` if you use the standalone runner):

| Variable | Value |
|---|---|
| `GOOGLE_ADS_DEVELOPER_TOKEN` | from step 1 |
| `GOOGLE_ADS_CLIENT_ID` | from step 2 |
| `GOOGLE_ADS_CLIENT_SECRET` | from step 2 |
| `GOOGLE_ADS_REFRESH_TOKEN` | from step 3 |
| `GOOGLE_ADS_CUSTOMER_ID` | the 10-digit ID of the Ads account (top right in Google Ads; dashes are fine) |
| `GOOGLE_ADS_LOGIN_CUSTOMER_ID` | only if you reach that account through a manager account: the manager's 10-digit ID |
| `GOOGLE_ADS_API_VERSION` | optional; defaults to `v26`. Google retires versions about a year after release; set a newer one here when needed |

Restart the app. **Settings → Integrations** shows "Google Ads API" as configured (yes/no only; values are never shown).

## 5. Database and schedule

1. Run `supabase/migrations/20270323000001_google_ads_keywords.sql` in the Supabase SQL editor.
2. Add the cron job on Hostinger (Monday 08:15 Dubai = `15 4 * * 1` UTC), the same way as your other jobs in
   `docs/HOSTINGER.md` §3. Option A (cron calls the web app):

   ```
   curl -fsS -X POST -H "Authorization: Bearer YOUR_CRON_SECRET" "https://seo.toptiertechservices.com/api/cron/run?task=google_ads_keywords"
   ```

   Option B (standalone runner): `--task google_ads_keywords`, with the `GOOGLE_ADS_*` variables also in `seo-runner.env`.

3. **Settings → Scheduled jobs → google_ads_keywords → Run now** once. The run summary says how many keywords got
   volumes, how many Google had no data for, and how many ideas were saved.

Parameters (Settings → Scheduled jobs): `max_keywords` (default 2000 per run) and `max_ideas` (default 200 per language).

## Errors

| Message | Meaning |
|---|---|
| `Google sign-in failed: invalid_grant` | The refresh token was revoked or expired (consent screen left in *Testing*). Repeat step 3. |
| `DEVELOPER_TOKEN_NOT_APPROVED` | Basic access is not granted yet (step 1.3). |
| `USER_PERMISSION_DENIED` | The signed-in Google account can't open the customer ID, or `GOOGLE_ADS_LOGIN_CUSTOMER_ID` is missing for a manager-linked account. |
| `CUSTOMER_NOT_ENABLED` | The Ads account isn't fully set up (billing details) or was cancelled. |
| `RESOURCE_EXHAUSTED` / 429 | Rate limit; the job retries twice, then the rest waits for next week. |
