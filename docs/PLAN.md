# Top Tier SEO: Plan (v2)

AI SEO dashboard for **Top Tier Technical Services LLC**, at `seo.toptiertechservices.com`.
Website: https://www.toptiertechservices.com/ (repo `engriqbalsaid/top-tier`).

Status: **plan awaiting approval**. No application code has been written yet.

## 1. Decisions so far

| Topic | Decision |
|---|---|
| Scope | New standalone app for the `top-tier` website. The old backlink manager is not used |
| Repo | `engriqbalsaid/top-tier-seo` (private) |
| Hosting | Hostinger Node.js app on `seo.toptiertechservices.com`, plus Hostinger cron jobs |
| Database | **New** Supabase project (Postgres, Auth, RLS) |
| AI | Anthropic **Claude API** (server-side key) |
| SEO data | **Moz API** (authority, links, spam score, keyword metrics) plus Google Search Console, GA4 and PageSpeed (free) |
| Live-site changes | Only through a GitHub pull request on `top-tier`, opened after admin approval and merged by a human |

## 2. What we know about the website (from the `top-tier` repo)

* Next.js 16 (webpack build), bilingual **English + Arabic** (`/ar/…`, Arabic slugs, RTL).
* Content lives in TypeScript data files, not a CMS: `services-data.ts` (~49), `blog-data.ts` (~44), `area-content.ts`, `sub-service-pages.ts`, `faq-data.ts`, `schema.ts`, plus `sitemap.ts`, `robots.txt` and `llms.txt`.
* Repo rules: Arabic ships with every English change; `npm run i18n:check` must pass; old URLs need redirects (`src/proxy.ts`).
* `docs/` already holds SEO audits, content plans and a disavow file. These get imported as baseline recommendations.

So every approved change becomes a **small, structured edit to those data files, in EN and AR**, delivered as a PR.

## 3. Architecture

```
            seo.toptiertechservices.com  (Next.js 16 + TypeScript + Tailwind, Hostinger)
 ┌──────────────────────────────────────────────────────────────────────────────┐
 │ Supabase Auth login (admin / editor / viewer, sign-ups disabled)             │
 │ Executive dashboard · Performance (GSC, GA4) · Keywords & rankings · Content │
 │ Internal links · Cannibalization · Technical audit · Sitemap & indexing      │
 │ Backlinks · Competitors · AI search · Approval center · Reports · Assistant  │
 │                                                                              │
 │ src/lib/integrations/  gsc · ga4 · pagespeed · moz · serp · github · claude  │
 │   (server-only, retries, quota + cost tracking)                              │
 │ src/lib/seo/           pure analysis functions (unit-tested)                 │
 └──────┬──────────────────────────────┬─────────────────────────┬──────────────┘
        │ Supabase (RLS)               │ Claude API              │ GitHub App (top-tier only)
        ▼                              ▼                         ▼
   seo_* tables                 assistant + analysis     branch → structured EN/AR edit → PR
        ▲                                                         │ human merge
 Hostinger cron ─► scripts/seo-runner.mjs --mode <job>           ▼
 (one-shot jobs, < 25 min, resumable, logged)            Hostinger deploys → dashboard verifies
```

### Claude usage
* Model `claude-opus-5-5`, adaptive thinking, effort `medium` for chat and `high` for audits and rewrites. Refusal fallback enabled.
* **Assistant:** streaming chat inside the dashboard. Tools are **read-only** (query SEO data) plus **draft-only** (create recommendation, draft change request). It has no tool that changes the website.
* **Background analysis and reports** use the Batch API (50% cheaper) and prompt caching.
* **Hard monthly budget cap** (`AI_MONTHLY_BUDGET_USD`), checked before every call. Every call is logged with tokens and cost.
* Crawled and competitor page text is treated as untrusted data (prompt-injection safe by design: no write tools).

### Approval → publish
`draft → pending_approval → approved (admin only) → pr_opened → merged → deployed → verified`, or `rejected / failed / rolled_back`.
A database trigger enforces this and every step is written to an append-only log. PRs are opened against `top-tier`, never pushed to `main`. A GitHub Action on `top-tier` runs `i18n:check` and the build; that workflow will be added in its own PR, for your approval.

## 4. Modules

| # | Module | Source | Output |
|---|---|---|---|
| 1 | Executive dashboard | all | KPIs, 28-day vs previous, EN vs AR, movers, alerts, pending approvals |
| 2 | Claude assistant | DB + Claude | chat with data; drafts recommendations and changes |
| 3 | Search Console | GSC API | daily site/page/query/query×page, 16-month backfill |
| 4 | Analytics | GA4 Data API | organic landing pages, engagement, key events (quote form, WhatsApp, calls) |
| 5 | Keywords and tracking | Moz + GSC + SERP API | keyword library (EN/AR), volume, difficulty, intent, target page, daily Dubai rankings |
| 6 | Content optimization | page snapshot + GSC + Claude | page score; EN + AR title/meta/H1/section/FAQ drafts |
| 7 | Internal linking | crawl link graph + GSC | orphan/weak pages, source → target link suggestions with anchors |
| 8 | Cannibalization | GSC query×page | competing URLs per query, severity, suggested fix |
| 9 | Technical audit | own crawler + PageSpeed | status, redirects, canonical, hreflang EN↔AR, schema, meta, CWV; issue lifecycle |
| 10 | Sitemap and indexing | sitemap + URL Inspection API | sitemap diff, index-status history, drop alerts |
| 11 | Backlinks | Moz | DA/PA, linking domains, new/lost domains, spam score, link-gap opportunities |
| 12 | Competitors | Moz + SERP API | authority trends, keyword overlap, content gaps |
| 13 | AI search optimization | Claude + web search | tracked prompts (EN/AR): brand mentions, citations, competitors; llms.txt/schema checks |
| 14 | Approval center | change requests | diff preview, approve/reject, PR status, verification |
| 15 | Reports | all + Claude | daily (21:00 Dubai) and weekly (Mon 08:00) email + archive |

## 5. Database (new Supabase project)

All tables have `company_id`, RLS enabled, natural-key unique constraints for idempotent syncs, and indexes on `(entity, date desc)`.

* **Core:** `profiles` (role), `seo_settings` (property IDs, locales, budget, recipients; **no secrets**), `seo_pages` (url, locale, EN↔AR pair, type, title, meta, h1), `seo_keywords` (unique normalized+locale), `competitors`
* **Performance history:** `gsc_daily_site`, `gsc_daily_page`, `gsc_daily_query`, `gsc_daily_query_page`, `ga4_daily_page`
* **Rankings and authority:** `keyword_rank_history`, `domain_metrics_history` (own + competitors, Moz), `referring_domains`, `backlinks`, `backlink_opportunities`
* **Audits and indexing:** `page_audits`, `audit_issues` (partial unique on open issue per page+code), `sitemap_snapshots`, `index_status_history`
* **Analysis:** `seo_recommendations` (unique `dedupe_key`), `content_optimizations`, `internal_link_suggestions`, `cannibalization_issues`, `ai_visibility_prompts`, `ai_visibility_checks`
* **Workflow and audit:** `change_requests`, `approval_events` (append-only), `activity_logs` (append-only; actor_type user/ai/system/cron)
* **Runs and scheduling:** `research_runs` (every job run: module, status, resume cursor, counts, cost), `scheduled_tasks`, `api_usage` (Moz/SERP quota)
* **AI and reports:** `ai_conversations` (owner-only), `ai_messages` (tokens, cost), `ai_usage`, `seo_reports` (unique type+period)

**RLS:**
* Any signed-in role can read.
* Metric tables are written only by the server (service role).
* Editors can manage keywords, competitors and recommendations.
* Approving goes through an admin-only RPC.
* Logs are append-only.
* Conversations are private to their owner (admins can audit).

## 6. Credentials (server-side env only: Hostinger env vars and the cron env file)

| Variable | Notes |
|---|---|
| `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` | new project; public by design |
| `SUPABASE_SERVICE_ROLE_KEY` | secret, server and cron only |
| `ANTHROPIC_API_KEY`, `AI_MONTHLY_BUDGET_USD` | create a dedicated key; also set a spend limit in the Anthropic console |
| `GOOGLE_SERVICE_ACCOUNT_JSON_B64` | service account added to the GSC property (restricted user) and GA4 (Viewer) |
| `GSC_SITE_URL`, `GA4_PROPERTY_ID` | not secret |
| `PAGESPEED_API_KEY` | free, restricted to the PSI API |
| `MOZ_API_TOKEN` | Moz API plan |
| `SERPER_API_KEY` | optional, for daily SERP rank tracking (low cost) |
| `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY_B64`, `GITHUB_APP_INSTALLATION_ID` | App installed only on `top-tier`: Contents and Pull requests write |
| `RESEND_API_KEY`, `NOTIFY_EMAIL_FROM`, `NOTIFY_EMAIL_TO` | report emails |
| `CRON_SECRET`, `APP_URL` | internal |

## 7. Phases

| Phase | Scope | Est. |
|---|---|---|
| 1 | App scaffold (Next.js 16, Tailwind, shadcn), auth and roles, core migrations + RLS + tests, layout/nav, noindex, settings, runner skeleton, Hostinger deploy | 1–1.5 wk |
| 2 | Google: GSC + GA4 sync with backfill, sitemap, page inventory (EN/AR pairs), Performance pages, executive dashboard v1 | 1.5–2 wk |
| 3 | Moz: keywords, rankings, backlinks, referring domains, competitors; cannibalization | 1.5–2 wk |
| 4 | Crawler + PageSpeed technical audit, URL Inspection, content scoring, internal links | 2 wk |
| 5 | Claude: assistant, recommendations, content drafts (EN + AR), daily/weekly reports, budget guard | 2 wk |
| 6 | Approval center + GitHub PRs + live verification; CI workflow PR for `top-tier` | 1.5–2 wk |
| 7 | AI search visibility, hardening, security review, docs, production cut-over | 1–1.5 wk |

Each phase ends with passing tests, typecheck, lint and a deploy for your review.

## 8. Running costs (estimate)

| Item | Monthly |
|---|---|
| Claude API (Opus 5.5, normal use, capped) | ~$50–130 |
| Moz API | per the plan you buy (~5–10k results/month needed) |
| Supabase | free to start; Pro $25 recommended for backups |
| Google APIs | free |
| Serper (optional rank tracking) | a few USD |
| Hostinger, GitHub, Resend | existing / free tiers |

## 9. Hostinger deployment

1. Create `seo.toptiertechservices.com` → Node.js Web App (Node 22), connected to `top-tier-seo`, branch `main`.
2. Install `npm ci`, build `npm run build`, start `npm start`.
3. Add the env vars from section 6 and force HTTPS.
4. In Supabase → Auth: set the Site URL to the subdomain and disable sign-ups. Create the admin user.
5. Apply migrations with `supabase db push`.
6. Cron jobs (UTC; Dubai = UTC+4):

   | Job | Schedule (UTC) | Dubai |
   |---|---|---|
   | GSC + GA4 sync | `30 1 * * *` | 05:30 |
   | rankings | `0 2 * * *` | 06:00 |
   | indexing | `0 3 * * *` | 07:00 |
   | audit (chunked) | weekends | |
   | Moz | weekly | |
   | daily report | `0 17 * * *` | 21:00 |
   | weekly report | `0 4 * * 1` | Mon 08:00 |

7. The whole subdomain is served with `X-Robots-Tag: noindex`.
