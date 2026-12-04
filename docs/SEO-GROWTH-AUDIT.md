# SEO growth audit and plan (December 2026)

This audit answers the "Master Prompt" brief. It looks at the dashboard (`engriqbalsaid/top-tier-seo`) and the website
(`engriqbalsaid/top-tier`) as they are on `main`, and it builds on them rather than rebuilding them.

## 1. Existing architecture

| Layer | What is there |
|---|---|
| **App** | Next.js 16 App Router. Signed-in pages are under `src/app/(app)` and rendered per request. Server actions are in `src/app/actions/*` and use the session client, so RLS applies. |
| **Database** | Supabase Postgres with 16 additive migrations. Roles (`admin`, `editor`, `viewer`) come from `app_role()`. `activity_logs` and `approval_events` are append-only. |
| **Google** | A service account (no per-user OAuth). `gsc_sync` imports `site` (date × device), `page`, `query` and `query × page` into `gsc_daily_*`, with full history and incremental days. `index_inspection` runs URL Inspection. GA4 data goes into `ga4_daily_landing`. |
| **Other data** | Moz (domain metrics, keyword volume and difficulty), Serper (daily Dubai rankings for tracked keywords), the site crawler (`seo_pages`, `page_content`, `page_links`, `page_audits`), and Claude (drafts, assistant, AI visibility). |
| **Jobs** | Runner tasks (`src/lib/runner/`) started by a Hostinger cron through `/api/cron/run?task=…` or by "Run now". Each run is recorded in `job_runs`. |
| **Changes** | `change_requests`: draft → pending approval → approved → PR on `top-tier` → merged → verified. `meta` changes cover title, description and H1 through `seo-overrides.json`; `internal_link` changes add links. The automation is off by default and admin-switched. |

## 2. Features to reuse (not rebuild)

* **Search Console sync and tables.** They already cover the brief's `gsc_query_metrics` and `gsc_page_metrics`:
  `gsc_daily_query`, `gsc_daily_page` and `gsc_daily_query_page`, plus `job_runs` for sync history.
* **Keyword library and mapping.** `seo_keywords.target_page_id` and the auto-assign of target pages already do the
  keyword-to-page mapping (the brief's `seo_keyword_page_map`).
* **Cannibalization.** `cannibalization_candidates` already checks for it, with dismissals.
* **Content scores.** `content_scores` already runs 11 checks: focus keyword in title, H1 and meta; length; thin
  content; FAQ schema; internal links; language pair; striking-distance queries; low CTR.
* **Approval workflow.** The approval workflow and the change history (`approval_events`, `activity_logs`) already
  serve as the brief's `seo_action_history`.
* **Reports, AI assistant, AI-visibility tracking and backlinks.** All four are unchanged by this work.

## 3. Problems found

1. **No single prioritised "what to do next" list.** Opportunities were spread across Keywords, Content and
   Cannibalization, with no A/B/C/D grouping by position band.
2. **No CSV export anywhere.**
3. **Missing Search Console dimensions.** The sync has no **country** dimension and only the `web` search type.
   Filters by country, image, video or news are therefore not possible yet.
4. **Not every query is mapped to a page.** Keyword-to-page mapping exists only for keywords in the library. Queries
   outside it have no mapping, beyond the page that Google already shows for them.
5. **No check of results after a change.** A change request is verified once it is live, but its effect on clicks and
   position afterwards is not tracked.
6. **Production setup items carried over from earlier work:**
   * `APP_URL` should use `https://`;
   * GitHub App "Checks: Read-only" is needed for auto-merge;
   * the automation's own PRs should be left for the bot to merge.
7. **Conflicts with the brief, flagged rather than silently changed:**
   * **Google access.** The brief asks for OAuth. The service account already works and keeps no refresh token in the
     database, so I recommend keeping it.
   * **Table names.** The suggested `gsc_*_metrics` tables would duplicate the existing `gsc_daily_*` tables, so
     those are reused instead.
   * **Merging.** The brief says "merge only after approval". You chose **Fully automatic** for meta and H1 changes.
     That stays behind the admin switch, which is off by default.

## 4. Database changes

| Phase | Change |
|---|---|
| 1 (this PR) | `seo_opportunity_status`: the status of each opportunity (new, planned, in progress, done, dismissed), with RLS. RPC `growth_opportunities(from, to, min_impressions)`. RPC `gsc_ctr_by_position(from, to)`: this site's own CTR by position, for the estimates. |
| 2 | `gsc_daily_country` (date × country × device). An optional `search_type` column on the daily tables, defaulting to `web`. |
| 5 | `change_impact`: clicks, impressions and position for 28 days before and after each merged change request (computed from the existing tables). |

## 5. Prioritised plan

| # | Phase | Status |
|---|---|---|
| 1 | **SEO growth opportunities** (A/B/C/D): actual Search Console metrics; intent (rule-based); business relevance; priority score; estimated clicks (labelled); recommended action; status; filters; CSV export. | **This PR** |
| 2 | Search Console: country dimension and search-type filters (sync and Search Console page). | Next |
| 3 | Overview: top pages, biggest gains and losses, zero-click queries, and the top 5 open opportunities on the Executive dashboard. | |
| 4 | Keyword-to-page map for all queries: "no landing page" and "wrong page ranks" flags; links to Cannibalization. | |
| 5 | Change impact: before and after figures for each merged change, on the Approvals and Activity pages. | |
| 6 | Local SEO section: checks of area pages against the website's rules. No thin location pages; new area pages only with a hand-written local guide. | |
| 7 | AI recommendations from opportunities: "Draft fix" on an opportunity creates a change request (drafts only, approval workflow). | |
| 8 | Reports: weekly opportunity summary and CSV exports on other pages. | |

### How the opportunity figures are labelled

* **Actual (Search Console):** impressions, clicks, CTR, average position, and the page that gets most of the query's
  impressions.
* **Worked out:**
  * **Intent** is guessed from the words in the query (English and Arabic word lists).
  * **Business relevance** comes from the type of page Google shows. Job, training and shopping searches are rated
    low.
  * **Priority** is out of 100: impressions 40 (log scale) + position 25 + relevance 25 + intent 10.
* **Estimate:** extra clicks per 28 days = impressions per 28 days × (CTR at the target position − current CTR).
  * The CTR comes from this site's own Search Console data wherever a position has 300 or more impressions.
  * Otherwise it comes from a generic curve, and that is marked "generic".
  * Target positions:

    | Band | Target position |
    |---|---|
    | A | its current position (the gap is the click, not the ranking) |
    | B | 8 |
    | C | 15 |
    | D | 30 |

* **Difficulty** is Moz keyword difficulty. It is shown only for queries in the keyword library and is never invented.
