# Moz, rankings and competitors (phase 3)

Phase 3 adds:
* **Backlinks:** Domain Authority, linking domains, new and lost referring domains, spam scores, and the
  **link gap** (sites linking to your competitors but not to you).
* **Competitors:** their authority and how they rank against you.
* **Keywords & rankings:** daily Google positions in Dubai, Moz search volume and difficulty, and keyword ideas from Moz.
* **Cannibalization:** queries where your own pages compete with each other.

Cannibalization and the Search Console figures on the Keywords page need no extra service: they use the
Search Console data from phase 2.

| Job | Schedule (Dubai) | Needs | What it does |
|---|---|---|---|
| `moz_weekly` | Sun 09:00 | `MOZ_API_TOKEN` | DA / spam score / linking root domains for your site and each active competitor; your linking domains; each competitor's linking domains; volume and difficulty for keywords without fresh metrics; keyword ideas for your top tracked keywords |
| `rank_tracking` | daily 06:00 | `SERPER_API_KEY` (optional) | One Google search per tracked keyword and results page (UAE, Dubai, English or Arabic): your position and each competitor's, SERP features, and every result in the top 30 (kept 120 days). Then adds competitors found above you (see below) |

Put both keys in the **web app's environment variables** (for *Run now* and the cron web endpoint), and also in the
cron env file if you use the standalone runner. See `docs/HOSTINGER.md` section 3.

## 1. Moz

1. Buy a **Moz API** plan (it is sold separately from Moz Pro), sized for about 5,000–10,000 rows a month.
2. Moz API dashboard → create a token and add it as `MOZ_API_TOKEN` (see above).
3. Dashboard → **Settings → Moz monthly quota (rows)**: enter your plan's monthly rows. The job stops before
   exceeding it, and also uses at most `max_rows_per_run` (default 5,000) per run.
4. **First run:** Settings → Scheduled jobs → **Run now** on `moz_weekly`, then refresh after a minute. With the
   standalone runner you can instead do a dry run, which reads from Moz but writes nothing:
   ```
   <node_binary> --env-file=$HOME/seo-runner.env <script_absolute_path> --task moz_weekly --dry-run --force
   ```
   **Please send me the result of this first run** (the job's summary and problems in Settings, or the runner output). Moz's API reference could not be reached while this phase
   was built. The endpoint, the token header and the site/keyword metrics methods are confirmed by several
   sources. The linking-domain list method and some field names are best evidence only. Everything
   Moz-specific is in one file (`src/lib/moz/client.ts`). If Moz answers in a different shape, the run prints
   `moz_shape_error` with the fields Moz actually returned, and that file is a small, quick fix. Steps that
   work are kept, so a problem in one step does not block the others.
5. When the dry run looks right: enable `moz_weekly` in Settings → Scheduled jobs and add its cron line.

**Keyword data comes from Moz.** Google Ads Keyword Planner is no longer used: the `google_ads_keywords` job is
switched off and figures Google measured earlier are kept until Moz refreshes them (within 30 days).

**Keyword ideas.** Each week Moz suggests related keywords for your top tracked keywords in the job's market. Ideas
Moz has a volume for (at least 10 searches a month) appear under **Keywords → Keyword ideas from Moz**, where you can
track or dismiss them. Ideas already in your library or already suggested are not measured again. The keyword
suggestions method is best evidence only (see step 4 above); if Moz answers in another shape, the run's problems
show `moz_shape_error` with the fields Moz returned.

**Competitor backlink pages.** Each week Moz's link list (`data.site.link.list`) gives, for each competitor, the
page on each linking site that links to it (the best link per site, strongest sites first, live external links only).
**Backlinks → Competitor backlinks: where to post** lists the ones on sites that do not link to you yet (spam, link
networks, disavowed domains and competitors' own sites left out), with the page, its anchor text, follow / nofollow,
a guessed site type and a Google search to find how to get listed or published there. The method and field names
come from public documentation of Moz API v3; if Moz answers in another shape, the run's problems show
`moz_shape_error` with the fields Moz returned.

**Search volume and the UAE.** Moz's keyword data covers a limited set of markets, so volume and difficulty
are requested for `en-US` by default (the market is shown with each figure). Treat them as a relative guide to
demand and competition, not as UAE numbers. For real UAE demand, use the **Search Console impressions** shown
next to each keyword. To try another market, set `moz_locale` in the job's params (e.g. `en-GB`).

Quota use per weekly run, roughly: 1 row per measured domain, 1 row per linking domain returned (up to
`max_linking_domains`, default 1,000, for your site and `max_competitor_linking_domains`, default 300, per
competitor), 1 row per keyword measured (up to `max_keywords`, default 100), and for keyword ideas 1 row per suggestion
(`max_idea_seeds` tracked keywords, default 3, × `suggestions_per_seed`, default 10) plus 1 row per idea measured
(up to `max_ideas`, default 30; set it to 0 to turn ideas off), and 1 row per competitor backlink page (up to
`max_competitor_link_pages`, default 50, per competitor; 0 turns it off). When few rows are left, lists are cut short rather than
skipped (your own linking domains first, then the rest shared between competitors), and only keywords in the
market's language are measured (Moz has no Arabic data for `en-US`). A step is skipped only when no rows are left;
its message shows the monthly quota from Settings and the rows used this month. The Backlinks page shows
the rows used this month.

## 2. Daily rankings (Serper, optional)

Without this, the Keywords page still shows each keyword's **Search Console** position, which is free. With it,
you also get the exact daily Google position in Dubai, competitors' positions and SERP features.

1. Create an account at https://serper.dev and copy the API key. Add it as `SERPER_API_KEY` (see above).
2. Test it: `… --task rank_tracking --dry-run --force`
3. Enable `rank_tracking` and add its cron line. Each tracked keyword costs one search per results page a day
   (default 3 pages = top 30, so 100 keywords ≈ 9,000 searches a month). Keep `tracked` on for the keywords that matter.
4. Map pack: the first results page also shows whether Google has a local (map) pack for the search in Dubai, its
   top 3 and your place in it, at no extra cost. Set **Google Business Profile name** (and, for an exact match, the
   **Google Maps CID**, the number after `cid=` in your Maps link) in Settings; a listing that links to the website is
   recognised without them.

**Mobile:** Serper's Google search has no device option (it accepts `q`, `location`, `gl`, `hl`, `num`, `autocorrect`,
`tbs`, `page`), so the daily Dubai check is desktop. Mobile positions come from Search Console: `gsc_sync` imports each
library keyword's average position per device for the last 28 days (param `device_days`, 0 = off). These are actual
searches from every location, not a Dubai snapshot. The Keywords page shows both and flags keywords where the Dubai
check and Search Console differ by 10 places or more.

## 3. Using the pages

* **Keywords:** add keywords (one per line, English or Arabic), or click **Track** on queries suggested from
  Search Console. On a keyword's page, set its target page (the page that should rank), intent and group.
* **Competitors:** add the domains you compete with. **Pause** a competitor to stop spending Moz rows on it
  without losing its history. After each daily rank check, sites that rank above your page on 3 or more tracked
  keywords (where you rank) are added automatically, marked *found automatically*, up to 10 (task params
  `max_auto_competitors`, `auto_competitor_min_keywords`; 0 turns it off). Directories and social sites
  (Facebook, Dubizzle, Yellow Pages, government sites…) are listed separately and never added. **Not a competitor** /
  **Ignore** pauses a site and stops it from being added again; nothing is deleted. Each keyword's page lists the
  sites above you in Google Dubai from the latest check.
* **Why they outrank you** (each keyword's page): the weekly `competitor_pages` job (Mon 07:30 Dubai, no API key;
  enable it in Settings → Scheduled jobs) fetches, for every tracked keyword where you rank, Google's top 3 and the 2
  pages just above yours (directories and social sites left out) plus your own page, and measures each the same way:
  words, H2/H3 sections, FAQs, structured data, images, keyword in title / H1 and update date. It respects robots.txt
  (blocked pages are listed as blocked), sends one request at a time per site, re-measures a page at most weekly and
  stops at 300 pages a run (params `max_pages`, `refresh_days`, `top`, `near`). Gaps that at least half of the pages
  above you share are listed as *measured*.
  **Get suggestions** sends the measured pages to Claude and saves its specific changes as recommendations (labelled
  *AI suggestion*; one call per click, within the monthly AI budget, logged). **Write content draft** writes an English
  + Arabic draft for your ranking page from the comparison; it goes through the usual review and approval, nothing is
  published automatically. Other sites' text is used only to compare topics and is never copied.
* **Backlinks → Link gap:** record what you decide for each site (contacting, won, not suitable) with notes. Spam and
  link-network domains are left out (listed under the table; **Keep** puts one back).
* **Backlinks → Flagged toxic:** referring domains flagged by the rules (Moz spam score ≥ 30%, `.site`/`.cfd`/`.shop`,
  "seo"/"backlink" in the name, link farms: 100+ links from one domain with DA under 20, link networks: links to 3+
  competitors with DA under 10). Mark each **Keep** or **Disavow**, then **Download disavow.txt** and upload it yourself
  in Search Console's disavow links tool, only if spammy links are a real problem. The dashboard never uploads it.
* **Backlinks → Local citation opportunities:** maps, UAE directories, Dubai Chambers, marketplaces, social profiles and
  supplier or brand partner pages, with a status and the listing address for each. "links to you" appears when Moz
  already sees a link from that site. Add your suppliers' installer or applicator pages as you find them.
  Decisions are kept even when the list is refreshed.
* **Cannibalization:** each case shows the competing pages and how impressions are split.
  * **Dismiss as intended** when the overlap is fine, e.g. a service page and its area page.
  * Otherwise make one page the clear target. Phase 4 adds content suggestions for this.
* Every change is recorded in the Activity log. Editors can change things, viewers can only look, and only
  admins can delete keywords.
