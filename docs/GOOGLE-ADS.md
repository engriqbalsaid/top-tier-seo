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
the Moz weekly job keeps fetching keyword volumes until Keyword Planner has actually saved volumes (in the last 45 days),
so nothing is lost while the developer token is still at Explorer access (Keyword Planner needs Basic or Standard).

Free to use: Keyword Planner calls cost nothing. You need a Google Ads account, but it does not have to run ads.

## 1. Developer token

1. Sign in to a **Google Ads manager account** (create one free at ads.google.com/home/tools/manager-accounts if you have none)
   and link your normal Ads account to it.
2. In the manager account: **Admin → API Center**. Fill in the form and accept the terms. You get a developer token.
3. API Center shows the token's **access level** (Test account, Explorer, Basic or Standard). A token with only
   *Test account* access cannot read real accounts. Explorer access works with live accounts within a small daily
   operation limit; this dashboard needs only a few hundred operations a week. If Keyword Planner calls fail with
   `DEVELOPER_TOKEN_NOT_APPROVED`, apply for **Basic access** from the same page (a short form: "internal tool for
   keyword research for our own website"; usually a few working days).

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
| `GOOGLE_ADS_CUSTOMER_ID` | the **advertising** account Keyword Planner runs on: `231-871-2095` (hyphens are fine) |
| `GOOGLE_ADS_LOGIN_CUSTOMER_ID` | the **manager** account it is linked under: `579-534-4791`. Sent as the `login-customer-id` header on every account request. Required when the signed-in Google user reaches the advertising account through the manager; without it Google answers `USER_PERMISSION_DENIED` |
| `GOOGLE_ADS_API_VERSION` | optional; defaults to `v26`. Google retires versions about a year after release; set a newer one here when needed |

Set the same values in both places if you use both: the web app (Run now, connection test) and `seo-runner.env`
(cron with the standalone runner) do not share variables.

Restart the app. **Settings → Integrations** shows "Google Ads API" as configured (yes/no only; values are never shown).

### Connection test

**Settings → Integrations → Test Google Ads connection** (admins), or on the server:

```
<node_binary> --env-file=<home>/seo-runner.env <script_absolute_path> --ads-test
```

It checks, in order, and stops at the first problem with what to fix:

1. settings: the operating customer ID and login-customer-id it will use (hyphens removed);
2. Google sign-in: the refresh token works and has the Google Ads scope;
3. the signed-in Google user can open the manager account (or the advertising account when there is no manager);
4. the advertising account is linked under the manager;
5. the advertising account is reachable, enabled and not itself a manager account (shows its name and currency);
6. one Keyword Planner request for the UAE.

It uses at most five API operations. The weekly job runs the account check (step 5) before any keyword research and
stops with the same explanation if it fails. Each Google Ads response is logged with the customer ID, login-customer-id,
HTTP status and Google's `request-id` (quote it to Google Ads API support); tokens and secrets are never logged.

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
| `DEVELOPER_TOKEN_NOT_APPROVED` | The token's access level does not cover this call on a live account. Check the access level in API Center (step 1.3). |
| `USER_PERMISSION_DENIED` | `GOOGLE_ADS_LOGIN_CUSTOMER_ID` is missing or not the manager the account is linked under, or the refresh token belongs to a Google user without access to that manager. The connection test says which. |
| `CUSTOMER_NOT_ENABLED` | The Ads account isn't fully set up (billing details) or was cancelled. |
| `RESOURCE_EXHAUSTED` / 429 | Rate limit; the job retries twice, then the rest waits for next week. |
