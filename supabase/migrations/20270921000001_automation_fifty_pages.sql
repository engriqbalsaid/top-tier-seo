-- SQL 18: Settings → Automation → "Pages per night" goes up to 50 (it was 20), so the SEO opportunities list
-- (about 150 page-2 searches) is worked through faster. The nightly job writes several pages at a time to fit its
-- time limit. Only the allowed range changes; every site keeps its current value and RLS is unchanged.

alter table public.seo_settings drop constraint if exists seo_settings_automation_daily_pages_check;
alter table public.seo_settings
  add constraint seo_settings_automation_daily_pages_check check (automation_daily_pages between 1 and 50);
