# Adding Rapid Plumbers Dubai and AC Experts Dubai to the dashboard

The dashboard manages three websites. Switch between them with the **site menu** at the top of the sidebar. Every
page, setting and job then works on that site only.

| Site | Slug | Repository | Languages | What the dashboard can publish |
|---|---|---|---|---|
| Top Tier | `top-tier` | `engriqbalsaid/top-tier` | English + Arabic | everything (titles, descriptions, H1, page copy, internal links, automation) |
| Rapid Plumbers Dubai | `rapid-plumbers-dubai` | `engriqbalsaid/rapid-plumbers-dubai` | English | the title and description of one English page per change |
| AC Experts Dubai | `ac-experts-dubai` | `engriqbalsaid/ac-experts-dubai` | English | the title and description of one English page per change |

All three sites share the same keys: the Google service account, the GitHub App, Moz, Serper, Claude and Resend.
Each site only needs to be given access to them. The one key that differs per site is IndexNow (step 5).
Nothing on this page publishes anything: approved changes still become pull requests that you merge.

Do the steps in this order. Steps 1 and 2 are needed before anything else works for the new sites.

## 1. Database (Supabase SQL Editor)

Apply these files in order, if you have not applied them yet. Each one is in `supabase/migrations/`:

1. `20270817000001_multi_site.sql` (SQL 13): adds the two sites, their settings and per-site data
2. `20270824000001_site_settings.sql` (SQL 14): site settings and the publishing switch
3. `20270831000001_site_schedules.sql` (SQL 15): per-site scheduled jobs (copied from Top Tier, all **off**)
4. `20270907000001_site_publishing.sql` (SQL 16): what can be published to an English-only site
5. `20270914000001_audit_timeouts.sql` (SQL 17): faster old-URL checks and link suggestions in the weekend site audit, and a 60-second timeout for server jobs (fixes "canceling statement due to statement timeout")

Then deploy the latest `main` on Hostinger.

To check: the site menu in the sidebar lists the three sites.

## 2. Website pull requests (one time)

Merge and deploy these pull requests:

* engriqbalsaid/rapid-plumbers-dubai#22
* engriqbalsaid/ac-experts-dubai#16

Each one adds an empty `lib/seo-overrides.json` that the website applies to its titles and descriptions, and a CI
check (`npm run seo:check`) that rejects a broken overrides file. Until they are merged, the dashboard's pull requests
have nothing to apply.

## 3. Search Console

Use the same service account as Top Tier. Its email is the `client_email` in the key file and looks like
`seo-dashboard@….iam.gserviceaccount.com`. For each site:

1. https://search.google.com/search-console → open the property (`rapidplumbersdubai.com` or `acexpertsdubai.com`).
   If it does not exist yet, add it as a **Domain** property and verify it with the DNS record Google shows.
2. Settings → **Users and permissions → Add user** → paste the service account email.
   Choose **Full** so the `index_submit` job can resubmit the sitemap. **Restricted** is enough for the reports only.
3. Dashboard → switch to the site → **Settings → Search Console property**. Enter it exactly as Search Console shows it:
   `sc-domain:rapidplumbersdubai.com` for a Domain property, or `https://rapidplumbersdubai.com/` for a URL-prefix property.

## 4. Google Analytics 4

* **Rapid Plumbers Dubai:** the website sends data to the GA4 stream `G-FJQRD368PR`.
* **AC Experts Dubai:** the website loads Google Tag Manager `GTM-NXRWWHPJ`. The GA4 property is the one that tag
  sends to (Tag Manager → Tags → the Google tag → its measurement ID).

For each site's GA4 **property**:

1. https://analytics.google.com → Admin → **Property access management → + → Add users**. Paste the service account email,
   role **Viewer**, and untick "Notify new users".
2. Admin → Property details: copy the **Property ID**. It is a number such as `412345678`, not the `G-…` ID.
3. Dashboard → switch to the site → **Settings → GA4 property ID**.

Optional: mark the WhatsApp, phone and form events as **key events** in GA4 so the Analytics page counts them.

## 5. IndexNow (Bing and others)

Each site already serves its own IndexNow key file. The dashboard reads one environment variable per site:

| Site | Variable | Value | File on the website |
|---|---|---|---|
| Top Tier | `INDEXNOW_KEY` | (already set) | `/a85bbfcf40344e9995002bbdec5aec9b.txt` |
| Rapid Plumbers Dubai | `INDEXNOW_KEY_RAPID_PLUMBERS_DUBAI` | `b6bc550bd86049f68a08d7cedfd9a438` | `/b6bc550bd86049f68a08d7cedfd9a438.txt` |
| AC Experts Dubai | `INDEXNOW_KEY_AC_EXPERTS_DUBAI` | `374676db2e494ff0bd22f19185187ec3` | `/374676db2e494ff0bd22f19185187ec3.txt` |

Add the two new variables to the web app's environment variables in hPanel, and to `$HOME/seo-runner.env` if you use
the standalone runner. Then restart the app. These keys are public by design, because the website serves them, so they
are not secrets. Without the variable, `index_submit` still resubmits the sitemap to Google and reports which
variable is missing.

## 6. GitHub App (publishing)

Add the two repositories to the existing App installation. You do not need a new App or new keys:

1. GitHub → your profile → **Settings → Applications → Installed GitHub Apps** → *Top Tier SEO* → **Configure**.
2. Repository access → **Only select repositories** → add `rapid-plumbers-dubai` and `ac-experts-dubai` → Save.

The installation ID stays the same. Each pull request uses a token that is limited to that one site's repository.

Then switch publishing on for the two sites. It is off until you run this in the SQL Editor:

```sql
update public.companies set publishing_enabled = true where slug in ('rapid-plumbers-dubai', 'ac-experts-dubai');
```

To check: switch to Rapid Plumbers Dubai → **Approval center → New change**. The form asks only for the English
title and description. Titles are used exactly as written; the website adds no " | Brand" suffix.

Pull requests change only `lib/seo-overrides.json`. Merge them on GitHub; the website's own deployment publishes
them. The dashboard then checks the live page and marks the change **verified**.

These stay Top Tier only, and the dashboard says so on the other sites: AI page drafts, page copy, H1 changes,
internal links, consolidation and cannibalisation fixes, and the nightly automation.

## 7. Business Profile (optional)

The `gbp_sync` job signs in with the one Google account whose refresh token is in `GBP_OAUTH_REFRESH_TOKEN`.
That account must be an owner or manager of the site's Business Profile:

1. Business Profile → **⋮ → Business Profile settings → Managers → Add** → the Google account used for the Top Tier
   refresh token, role **Manager**. Accept the invitation from that account.
2. Dashboard → switch to the site → **Settings**. Enter the **Business phone** and **Business address** exactly as they
   should appear everywhere; the NAP check uses them. Also enter the **Business Profile location ID**: one account now
   manages several profiles, so the job needs it unless the profile's website matches the site URL exactly.
   To find it: Business Profile → ⋮ → Business Profile settings → Advanced settings → *Business Profile ID*.

The address seeded for AC Experts Dubai is empty, and Rapid's is "Al Khabeesi, Dubai, UAE". Check both.

## 8. Turn on the jobs

Switch to each site → **Settings → Scheduled jobs**. Every job starts **off**. Use **Run now** once to test each one;
the row shows the result or Google's exact error. Then enable the jobs you want:

| First | Then | Optional |
|---|---|---|
| `gsc_sync`, `ga4_sync`, `index_inspection` | `technical_audit`, `index_submit`, `change_requests`, `report_daily`, `report_weekly` | `rank_tracking` (add keywords first), `moz_weekly`, `competitor_pages`, `pagespeed`, `ai_visibility` (add questions first), `gbp_sync`, `nap_check` |

`auto_optimize` is not available for these sites.

**Cron:** the existing cron lines already serve every site. Without `&site=…`, each call runs the job, one site after
another, for every site where it is enabled (see `docs/HOSTINGER.md`). Add a separate line only if you want a site
to run at its own time.

**Settings per site:** report recipients, target location (rank tracking), AI budget cap and the business details.
Review them for each site; they are not copied from Top Tier.

## Checklist

- [ ] SQL 13, 14, 15 and 16 applied; latest `main` deployed
- [ ] Website PRs rapid#22 and ac#16 merged and deployed
- [ ] Search Console: service account added and property set in Settings (both sites)
- [ ] GA4: service account added and property ID set in Settings (both sites)
- [ ] `INDEXNOW_KEY_RAPID_PLUMBERS_DUBAI` and `INDEXNOW_KEY_AC_EXPERTS_DUBAI` set; app restarted
- [ ] GitHub App installation covers both repositories; `publishing_enabled` switched on
- [ ] (optional) Business Profile manager access and location ID
- [ ] Jobs tested with **Run now**, then enabled
