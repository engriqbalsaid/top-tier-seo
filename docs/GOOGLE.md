# Connecting Google Search Console and Google Analytics 4

This page sets up Top Tier. For Rapid Plumbers Dubai and AC Experts Dubai, the same service account and OAuth token are reused: see `docs/SITES.md`.

The dashboard reads Google data with a **service account**: a robot Google account that you give read-only
access to your Search Console property and GA4 property. There are no login screens, and you can revoke
access at any time by removing its email address from both products.

The key is only used by the scheduled jobs. Put it in the **web app's environment variables** (for *Run now* and
option A in `docs/HOSTINGER.md`), and also in the cron env file if you use the standalone runner (option B).

## 1. Create the service account (Google Cloud, about 5 minutes)

1. Open https://console.cloud.google.com/ and create a project, e.g. `top-tier-seo`.
2. **APIs & Services → Library**: enable
   * **Google Search Console API**
   * **Google Analytics Data API**
   * **PageSpeed Insights API** (used in phase 4; enabling it now saves a step)
3. **IAM & Admin → Service Accounts → Create service account**: name `seo-dashboard`, no roles needed. Create.
4. Open the new account → **Keys → Add key → Create new key → JSON**. A `.json` file downloads.
   Keep it private. Never email it, commit it or paste it into a chat.
5. Copy the account's email address. It looks like `seo-dashboard@top-tier-seo.iam.gserviceaccount.com`.

## 2. Give it access

**Search Console:** https://search.google.com/search-console → property `toptiertechservices.com` →
Settings → **Users and permissions → Add user**. Paste the service account email, permission **Restricted**
(read-only is enough for the reports). To let the `index_submit` job resubmit the sitemap, choose **Full**
instead (or change it later: click the user → Full). Full lets it submit sitemaps; it never changes the website.

### Submitting unindexed pages

The `index_submit` job (Sitemap & indexing → **Submit now**, or daily at 07:30 Dubai when enabled) uses only methods
allowed for ordinary pages:

* **Google:** resubmits the sitemap with the Search Console API, so Google re-reads it. Needs **Full** permission above.
* **IndexNow** (Bing, Yandex, Seznam, Naver): sends every unindexed page that a crawl can help. Set `INDEXNOW_KEY` to
  `a85bbfcf40344e9995002bbdec5aec9b`; the website already serves the matching file at `/a85bbfcf40344e9995002bbdec5aec9b.txt`.
  The other websites have their own keys (`INDEXNOW_KEY_RAPID_PLUMBERS_DUBAI`, `INDEXNOW_KEY_AC_EXPERTS_DUBAI`; see `docs/SITES.md`).
* Pages Google rejected for a reason on the page (noindex, redirect, 404, canonical, robots.txt) are **not** submitted:
  the page lists each one with the fix. A page is re-sent at most once every 7 days.

Google's **Indexing API is not used**: Google allows it only for job-posting and livestream pages and can revoke access
if it is used for other pages. For a few important pages, open **Inspect in Search Console** from the list and click
**Request indexing**.

**Google Analytics 4:** https://analytics.google.com → Admin → *Property* → **Property access management → +
→ Add users**. Paste the email, role **Viewer**, untick "Notify new users". Note the **Property ID**
(Admin → Property details): a number such as `412345678`.

## 3. Configure the dashboard

1. Dashboard → **Settings**:
   * **Search Console property**: `sc-domain:toptiertechservices.com` for a Domain property (the default), or
     `https://www.toptiertechservices.com/` for a URL-prefix property. It must match the property in Search Console exactly.
   * **GA4 property ID**: the number from step 2.
2. Base64-encode the key on one line and add it to the web app's environment variables in hPanel (and to the cron
   env file `$HOME/seo-runner.env` if you use the standalone runner):
   ```
   base64 -w0 seo-dashboard-key.json        # Linux;  macOS: base64 -i seo-dashboard-key.json
   ```
   ```
   GOOGLE_SERVICE_ACCOUNT_JSON_B64=<the long base64 string>
   ```
   Then delete the downloaded `.json` file from any shared location.
3. Test: **Settings → Scheduled jobs → Run now** on `gsc_sync`, `ga4_sync` and `index_inspection`, then refresh after a
   minute. Each row shows the result or Google's exact error. With the standalone runner you can instead do a
   dry run (`--dry-run` reads from Google but writes nothing):
   ```
   <node_binary> --env-file=$HOME/seo-runner.env <script_absolute_path> --task gsc_sync --dry-run
   <node_binary> --env-file=$HOME/seo-runner.env <script_absolute_path> --task ga4_sync --dry-run
   <node_binary> --env-file=$HOME/seo-runner.env <script_absolute_path> --task index_inspection --dry-run
   ```
   Each prints JSON lines ending in `run_finished` with `"status":"succeeded"`. A Google error is printed as is,
   e.g. *"User does not have sufficient permission for site"* means step 2 is missing or the property in
   Settings does not match.
4. **Settings → Scheduled jobs**: enable `gsc_sync`, `ga4_sync` and `index_inspection`, and create their cron
   jobs (see `docs/HOSTINGER.md`).

## What the jobs do

| Job | Schedule (Dubai) | What it imports |
|---|---|---|
| `gsc_sync` | daily 05:30 | Search Console clicks, impressions, CTR, position by day for the whole site (by device), each page, each query, and each query × page. Includes Google's preliminary figures up to yesterday, as the Search Console screen does (the pages label them "preliminary"), and re-imports the last 7 days on every run so they are replaced by final figures; set the job param `fresh: false` for final data only (2–3 days behind); the first run backfills **16 months** of history, newest first (if it reaches the 25-minute limit, the next run continues where it stopped) |
| `ga4_sync` | daily 05:45 | GA4 sessions, engaged sessions, users and key events by landing page and channel. Last 3 days every run, plus 16 months of history. Also the conversion events (WhatsApp, phone, quote form, email) by landing page and by the page they fired on, and the events seen in "(not set)" sessions, with their own history backfill (params: `key_events: false` turns this off, `event_ranges_per_run` default 6). If that report fails, the landing-page import still counts and the run's counts show `key_events_error` |
| `index_inspection` | daily 07:00 | Downloads the sitemap (EN/AR pages and their hreflang pairs, added/removed pages), then inspects up to 200 pages a day with the URL Inspection API, oldest-checked first, so every page is checked about every two weeks. Google allows 2,000 a day; raise `max_inspections` in the job's params if needed |

Search Console data lags by 2–3 days, so the reports always end on the newest day Google has published,
never "today". All imports can be repeated safely: re-importing a day replaces it instead of adding to it.

### Key events

The Analytics page counts GA4 **key events** (formerly conversions). Mark the events that matter as key events
in GA4 (Admin → Data display → Events → *Mark as key event*), e.g. the quote form submission, WhatsApp click and
phone click, so they show up here.

The **Conversions** section on the Analytics page counts these website events directly, whether or not they are
marked as key events (it says which ones are not marked):

| Event | Pushed by (website) | Shown as |
|---|---|---|
| `whatsapp_click` | `PhoneClickTracker` (any wa.me / WhatsApp link) | WhatsApp clicks |
| `phone_click` | `PhoneClickTracker` (`tel:` links) | Phone clicks |
| `form_submit` (`form_name: quote_form`), `webmcp_quote_request` | `QuoteForm`, WebMCP quote tool | Quote requests |
| `email_click` | `PhoneClickTracker` (`mailto:` links) | Email clicks |

* **Per landing page**: the page the visit started on, with conversions per session started there.
* **Per service**: the page the click happened on. Service + area pages (`/areas/<service>-services-<area>`) count for
  the service page whose slug starts with `<service>`; Arabic pages count for their English pair. Home, area hubs,
  blog and other pages are shown as groups.
* **Landing page "(not set)"**: GA4 names a session's landing page after its first `page_view`; sessions without
  one (an idle tab that resumes after 30 minutes with a WhatsApp tap, a visitor who leaves before Tag Manager has
  loaded, a page where the GA4 tag does not fire) get "(not set)". The portal credits their conversions to the page
  where the click happened, and lists the events seen in those sessions so the cause is visible. To reduce them:
  the Google tag in GTM must fire on *Initialization – All Pages*, and GA4's enhanced measurement must keep
  "Page changes based on browser history events" on (the website changes pages without a full reload).

## Google Business Profile

The **Local SEO** page shows the Business Profile's calls, direction requests, website clicks, profile views,
reviews (rating, response rate, reply time, unanswered reviews) and posts. The `gbp_sync` job reads them every
night. It only reads: it never replies to reviews, publishes posts or edits the profile.

A Business Profile cannot be shared with a service account, so this uses **OAuth**: you sign in once with a
Google account that is an owner or manager of the profile, and the job uses the resulting refresh token.

### 1. Get API access (Google, a few days)

1. In the Google Cloud project used above, note the **project number** (Cloud console → project dashboard).
2. Request access to the Business Profile APIs with Google's *Business Profile API access request* form (search
   "Business Profile APIs prerequisites"; use the Google account that manages the profile and the project number).
   Until it is approved, the APIs' quota is 0 and the job fails with `403`/`429`.
3. Once approved, enable these APIs in the project (APIs & Services → Library):
   *My Business Account Management API*, *My Business Business Information API*, *Business Profile Performance API*
   and *Google My Business API* (reviews and posts).

### 2. Create the OAuth client and refresh token (about 10 minutes)

1. APIs & Services → **OAuth consent screen**: user type *External*, app name "Top Tier SEO", your email.
   Add the scope `https://www.googleapis.com/auth/business.manage`. Set the publishing status to
   **In production**: in *Testing* status Google expires refresh tokens after 7 days. The app does not need to be
   verified for your own account; Google shows an "unverified app" warning once, choose *Advanced → Continue*.
2. APIs & Services → **Credentials → Create credentials → OAuth client ID**, type *Web application*, authorised
   redirect URI `https://developers.google.com/oauthplayground`. Keep the client ID and secret.
3. Open the **OAuth 2.0 Playground** (developers.google.com/oauthplayground). Gear icon → tick *Use your own OAuth
   credentials* → paste the client ID and secret. In step 1 enter the scope
   `https://www.googleapis.com/auth/business.manage` → *Authorize APIs* → sign in with the account that manages
   the profile. In step 2 click *Exchange authorization code for tokens* and copy the **refresh token**.
4. Add the three values to the web app's environment variables and the runner's env file (never anywhere else,
   never in the dashboard):

   ```
   GBP_OAUTH_CLIENT_ID=...
   GBP_OAUTH_CLIENT_SECRET=...
   GBP_OAUTH_REFRESH_TOKEN=...
   ```

   Settings → Integrations shows only whether they are set. If the token is revoked (password change, access
   removed, or it was created in *Testing* status) the job fails with `invalid_grant`: repeat step 3.

### 3. Configure and run

1. **Settings → Site configuration**: enter the business phone and address exactly as they should appear everywhere
   (used by the NAP check). If the account manages more than one profile, also enter the **Business Profile ID**
   (Business Profile → ⋮ → Business Profile settings → Advanced settings → *Business Profile ID*). With one profile,
   or one whose website matches the site URL, it is found automatically.
2. **Settings → Scheduled jobs → Run now** on `gbp_sync`. The first run imports 18 months of daily metrics (Google
   keeps about that much); later runs re-import the last 14 days, because Google revises recent days.
3. Enable `gbp_sync` (and create its cron line for the standalone runner, see `docs/HOSTINGER.md`).

### NAP consistency (UAE directories)

The **NAP check** on the Local SEO page compares the business name, address and phone on each directory listing
with the canonical ones (Settings first, then the Business Profile). For each directory in *Citations* that has
a listing URL, the weekly `nap_check` job downloads the listing page and records whether the name, phone and
address appear on it (`match`, `partial`, `not_found`). Directories that block automated visits are marked
`blocked`; pages that load their details with JavaScript can look empty, so the page also lets you type in what the
listing shows and compares that instead. The job only reads public listing pages (https, no private addresses);
it never logs in or edits a listing.

| Job | Schedule (Dubai) | What it does |
|---|---|---|
| `gbp_sync` | daily 06:15 | Business Profile calls, direction requests, website clicks, conversations and profile views (Maps/Search, mobile/desktop) per day; all reviews with replies; all posts. Params: `history_days` (default 540), `refresh_days` (default 14) |
| `nap_check` | Tuesdays 10:00 | Checks up to 40 directory listings, least recently checked first (param `max_listings`) |
