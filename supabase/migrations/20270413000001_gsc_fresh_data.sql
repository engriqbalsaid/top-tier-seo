-- Search Console "fresh" data: gsc_sync now imports Google's preliminary figures for the most recent days too
-- (dataState 'all'), so the portal matches the Search Console screen. Google reports the first day whose figures
-- are still being processed; it is kept here so pages can label those days as preliminary. Every run re-imports
-- the last 7 days, so preliminary figures are replaced by final ones once Google publishes them.
-- Additive: one small table, and google_data_range() returns one more key.

create table public.gsc_sync_state (
  company_id      uuid primary key default public.default_company_id() references public.companies(id),
  incomplete_from date,          -- first day with preliminary figures; null = everything imported is final
  updated_at      timestamptz not null default now()
);
alter table public.gsc_sync_state enable row level security;
create policy gsc_sync_state_read on public.gsc_sync_state for select to authenticated using (public.app_role() is not null);
-- written by the runner only, through the function below

create or replace function public.set_gsc_incomplete_from(p_date date) returns void
language sql security definer set search_path = public as $$
  insert into public.gsc_sync_state (company_id, incomplete_from, updated_at)
  values (public.default_company_id(), p_date, now())
  on conflict (company_id) do update set incomplete_from = excluded.incomplete_from, updated_at = now();
$$;
revoke execute on function public.set_gsc_incomplete_from(date) from public, anon, authenticated;
grant  execute on function public.set_gsc_incomplete_from(date) to service_role;

create or replace function public.google_data_range() returns jsonb
language sql stable set search_path = public as $$
  select jsonb_build_object(
    'gsc_first', (select min(date) from public.gsc_daily_site),
    'gsc_last',  (select max(date) from public.gsc_daily_site),
    'gsc_incomplete_from', (select incomplete_from from public.gsc_sync_state where company_id = public.default_company_id()),
    'ga4_first', (select min(date) from public.ga4_daily_landing),
    'ga4_last',  (select max(date) from public.ga4_daily_landing))
$$;
