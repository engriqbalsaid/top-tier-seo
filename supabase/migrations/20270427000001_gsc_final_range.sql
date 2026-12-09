-- Search Console periods end on Google's last FINAL day, as the Search Console screen does. Before, they ended on
-- the newest preliminary day, so "last 28 days" covered a later window than Search Console's and the totals
-- differed (e.g. 194 clicks in the portal vs 184 in Search Console, whose window ended two days earlier).
-- Preliminary days are still imported (and replaced by final figures later); they are just not the period end.
-- gsc_last = last final day (the day before Google's first preliminary day, when that is within the data);
-- gsc_latest = newest day imported, preliminary or not (the sync job plans its ranges from it).
create or replace function public.google_data_range() returns jsonb
language sql stable set search_path = public as $$
  with s as (select min(date) as first, max(date) as latest from public.gsc_daily_site),
  inc as (select incomplete_from from public.gsc_sync_state where company_id = public.default_company_id())
  select jsonb_build_object(
    'gsc_first', s.first,
    'gsc_last', case when (select incomplete_from from inc) is not null and (select incomplete_from from inc) <= s.latest
                     then greatest(s.first, (select incomplete_from from inc) - 1) else s.latest end,
    'gsc_latest', s.latest,
    'gsc_incomplete_from', (select incomplete_from from inc),
    'ga4_first', (select min(date) from public.ga4_daily_landing),
    'ga4_last',  (select max(date) from public.ga4_daily_landing))
    from s
$$;
