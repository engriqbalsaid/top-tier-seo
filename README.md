# Top Tier SEO

Private AI SEO dashboard for **Top Tier Technical Services LLC**, served at `seo.toptiertechservices.com`, for the website
https://www.toptiertechservices.com/ (repo `engriqbalsaid/top-tier`).

* The plan, modules and phases are in [docs/PLAN.md](docs/PLAN.md).
* Deployment on Hostinger: [docs/HOSTINGER.md](docs/HOSTINGER.md).

Stack: Next.js 16 (App Router, webpack build) · TypeScript · Tailwind CSS 4 · Supabase (Postgres, Auth, Row Level Security) ·
Zod · Vitest. Later phases add the Claude API, Google Search Console/GA4, PageSpeed, Moz and a GitHub App.

## Status: phase 7 (all phases built: AI search visibility, hardening)

| Area | What exists |
|---|---|
| Login | Supabase email/password; sign-ups disabled; roles `admin`, `editor`, `viewer` (the first user becomes admin) |
| Pages | Executive dashboard (setup checklist, job status, AI budget, activity), Settings (site config, integrations, scheduled jobs, users and roles), Activity log, a "coming in phase N" page for every later module |
| Database | `supabase/migrations/`: core tables, functions, RLS (phase 1); Google data tables, idempotent ingest and report functions (phase 2) |
| Scheduled jobs | `scripts/seo-runner.mjs`: one-shot runner for Hostinger cron (job lock, 25-minute limit, run log) |
| Google (phase 2) | Search Console, GA4, sitemap and URL Inspection imports (`gsc_sync`, `ga4_sync`, `index_inspection`); Search Console, Analytics and Sitemap & indexing pages; executive dashboard with 28-day trends. Setup: [docs/GOOGLE.md](docs/GOOGLE.md) |
| Phase 3 | Keywords & rankings (library, Search Console figures, daily Dubai ranks via Serper), Backlinks (Moz DA, referring domains, link gap), Competitors (found automatically from Google results; "Why they outrank you" page comparison with AI suggestions), Cannibalization; jobs `moz_weekly`, `rank_tracking`, `competitor_pages`. Setup: [docs/MOZ.md](docs/MOZ.md) |
| Phase 4 | Technical audit (crawler of every sitemap page: status, redirects, noindex, canonical, hreflang, titles, descriptions, H1, language/direction, structured data, alt text, speed; site-wide duplicates, orphans, broken links, hreflang reciprocity), PageSpeed / Core Web Vitals, Content optimisation (scores and checks against each page's real queries), Internal linking (link graph, weak pages, suggestions with anchors); jobs `technical_audit`, `pagespeed` |
| Phase 6 | Approval center: page change requests (title, description, H1 and, on service pages, intro / sections / FAQs) from AI drafts, the assistant (draft only) or by hand, for one language or both (empty title, description or H1 fields keep what that page shows now; page copy written in one language is translated into the other by AI when saved, for review before approval); database-enforced workflow (draft → waiting for approval → admin approval → pull request → merged → verified) with an append-only history; GitHub App opens a pull request on `top-tier` editing only `src/i18n/seo-overrides.json`; the live pages are checked after merge (job `change_requests`). Setup: [docs/GITHUB.md](docs/GITHUB.md) |
| Phase 7 | AI search visibility: tracked EN/AR questions asked weekly to Claude with live web search from Dubai; mention and citation rates, cited sites, competitor mentions; AI readiness (llms.txt, AI crawler rules, business structured data) (job `ai_visibility`). Hardening: Content-Security-Policy, security summary and go-live checklist in [docs/SECURITY.md](docs/SECURITY.md), cut-over steps in docs/HOSTINGER.md |
| Indexing | `index_submit`: resubmits the sitemap to Google (Search Console API) and sends unindexed pages to IndexNow; pages needing a fix are listed with it, not submitted. Setup: [docs/GOOGLE.md](docs/GOOGLE.md#submitting-unindexed-pages) |
| Phase 5 | AI SEO assistant (Claude reads the dashboard through read-only tools with the user's permissions, streams answers, saves recommendations; every message, tool call and cost is stored), AI improvement drafts in English and Arabic on each content page, daily and weekly AI reports saved on the Reports page and emailed via Resend (jobs `report_daily`, `report_weekly`). Claude calls are capped by the monthly AI budget in Settings and use the server-side refusal fallback |
| Refresh | A Refresh button on each Optimisation page (Content, Internal linking, Cannibalization, Technical, Sitemap & indexing, AI search; editors and admins) re-checks that page's data in the background with the scheduled jobs: pages whose fix went live first, then pages with open problems, then the oldest. Pages with a fix on its way (waiting for approval, approved, in a pull request, merged, or live but not re-checked) are left out of the lists with a note saying which, and come back only if the live page still needs work. AI search refreshes readiness only (no paid questions). Nothing on the website changes |
| Security | noindex on everything, security headers, secrets only in server env vars, append-only activity log, admin-only settings and roles |

## Local development

```bash
npm install
cp .env.example .env.local      # fill in the Supabase values
npm run dev                     # http://localhost:3000
```

Without Supabase variables the app shows a setup screen; nothing is mocked.

## Checks

```bash
npm test             # database tests (real migrations in an in-process Postgres) + unit tests
npm run typecheck
npm run lint
npm run build        # production build (webpack, same as Hostinger)
```

After changing anything under `src/lib/runner/` or `scripts/seo-runner.ts`, run `npm run build:runner` and commit
`scripts/seo-runner.mjs` (a test fails if the bundle is out of date).

## Security rules

* API keys and tokens live **only** in server-side environment variables. Never in the database, the code or the browser.
  Only `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY` reach the browser, and they are public by design.
* The service-role key (bypasses RLS) is used only by server jobs (`src/lib/supabase/admin.ts`, the runner).
  Pages and server actions use the signed-in user's session, so Row Level Security applies.
* Every table has RLS. Viewers read; editors manage SEO data; admins change settings, roles and schedules.
* The activity log is append-only (enforced by a database trigger), and logged actors come from the session, never from input.
* The dashboard never changes the live website. From phase 6, approved changes become a pull request on `top-tier`
  that a person merges.

## Project layout

```
supabase/migrations/   schema, functions, RLS
src/app/(app)/         signed-in pages (dashboard, settings, activity, [module] placeholders)
src/app/login/         sign-in
src/app/actions/       server actions (auth, settings)
src/lib/               auth, roles, env status, module registry, schemas, Supabase clients
src/lib/runner/        scheduled runner (config, run lifecycle, db check, task registry, jobs/)
src/lib/google/        service-account auth, Search Console and GA4 API clients (no SDK)
src/lib/seo/           URL normalisation, page types, sitemap parsing, dates
src/lib/moz/, serp/    Moz API adapter (all Moz-specific details in one file), Serper client
scripts/               seo-runner.ts (source), seo-runner.mjs (generated bundle), build-runner.mjs
tests/db, tests/unit   tests
```
