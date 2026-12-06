-- Automation also works through SEO growth opportunities (Settings → Automation): every night the best open band A
-- (page 1, no clicks) and band B (page 2) searches get a title/description change aimed at that search, and strong
-- band B/C searches get internal-link suggestions with the search's words as the anchor. Same modes, limits and
-- approval rules as the rest of the automation; on by default whenever the automation itself is on.
alter table public.seo_settings
  add column automation_opportunities boolean not null default true;
