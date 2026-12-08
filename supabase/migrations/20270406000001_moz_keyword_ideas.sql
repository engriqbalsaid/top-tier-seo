-- Keyword data comes from Moz again; Google Ads Keyword Planner is no longer used.
-- Additive: existing keywords, ideas and their Google figures are kept as they are.
-- * keyword_ideas gets the provider each idea came from, Moz difficulty and the Moz market (e.g. en-US).
-- * the google_ads_keywords job is switched off (its row and run history stay; it can be re-enabled in Settings).

alter table public.keyword_ideas
  add column source     text not null default 'google_ads' check (source in ('google_ads','moz')),
  add column difficulty numeric check (difficulty is null or difficulty between 0 and 100),
  add column market     text check (market is null or market ~ '^[a-z]{2}-[A-Z]{2}$');

update public.scheduled_tasks
   set enabled = false,
       description = 'Retired: keyword volumes and ideas now come from Moz (moz_weekly)',
       updated_at = now()
 where task_key = 'google_ads_keywords';
