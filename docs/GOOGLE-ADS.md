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
so nothing is lost while the Cloud project is still at Explorer access (Keyword Planner needs Basic or Standard).

Free to use: Keyword Planner calls cost nothing. You need a Google Ads account, but it does not have to run ads.

## 1. API access level (Google Cloud project)

Google retired developer tokens on **9 September 2026**. API access now belongs to the **Google Cloud project** of the
OAuth client (step 2) and is managed on its **Google Ads API Overview** page
(console.cloud.google.com/google/ads-apis/overview). A token that was in use before then had its access level moved to
that project. No developer token is needed; if `GOOGLE_ADS_DEVELOPER_TOKEN` is still set, it is sent but not required.

| Access level | What it allows | Enough for this dashboard? |
|---|---|---|
| Test | test accounts only (granted when the API is enabled) | no |
| Explorer | live accounts, up to 2,880 operations a day, **but no Planning services (Keyword Planner)** | no: Keyword Planner calls fail with `DEVELOPER_TOKEN_NOT_APPROVED` |
| **Basic** | live accounts, up to 15,000 operations a day | **yes** (this dashboard uses a few hundred a week) |
| Standard | unlimited | not needed |

To get **Basic access**:

1. Make sure the project's access level shows **Explorer** on the Google Ads API Overview page.
2. **OAuth consent screen** (Google Auth Platform → Audience): User type **External**, Publishing status
   **In production**. Google requires this for Basic access even for an internal tool.
3. Complete **Brand verification** for the Cloud project (Google Auth Platform → Branding: app name, logo, home page,
   privacy policy on your own domain, verified domain).
4. Apply for **Basic access** from the Google Ads API Overview page.

Until Basic access is granted, keyword volumes keep coming from Moz (see above), so nothing is lost.

## 2. OAuth client

1. Google Cloud console, in the same project as Search Console if you like: **APIs & Services → Library → Google Ads API → Enable**.
2. **APIs & Services → OAuth consent screen**: **External**, publishing status **In production** (needed for Basic
   access, and refresh tokens of apps left in *Testing* expire after 7 days).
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
| `GOOGLE_ADS_DEVELOPER_TOKEN` | not needed any more (retired by Google); leave it out. If an old one is set and Google answers `DEVELOPER_TOKEN_INVALID` or `DEVELOPER_TOKEN_PROHIBITED`, remove it |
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
| `DEVELOPER_TOKEN_NOT_APPROVED` | The Cloud project's access level does not cover this call. Explorer access cannot use Keyword Planner: get Basic access (step 1). |
| `DEVELOPER_TOKEN_INVALID` / `_PROHIBITED` | An old developer token is still set. Remove `GOOGLE_ADS_DEVELOPER_TOKEN` from the server environment. |
| `USER_PERMISSION_DENIED` | `GOOGLE_ADS_LOGIN_CUSTOMER_ID` is missing or not the manager the account is linked under, or the refresh token belongs to a Google user without access to that manager. The connection test says which. |
| `CUSTOMER_NOT_ENABLED` | The Ads account isn't fully set up (billing details) or was cancelled. |
| `RESOURCE_EXHAUSTED` / 429 | Rate limit; the job retries twice, then the rest waits for next week. |
