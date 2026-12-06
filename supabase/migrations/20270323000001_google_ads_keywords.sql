-- Google Ads Keyword Planner replaces Moz for keyword data (Moz stays for backlinks and Domain Authority).
-- * seo_keywords gets Google's own UAE search volume (search_volume, metrics_source 'google_ads:AE') plus PAID-search
--   competition and top-of-page bids. Those are commercial signals, not organic difficulty; the existing Moz difficulty
--   stays as it was and is not overwritten.
-- * keyword_ideas: related keywords Keyword Planner suggests from your keywords and pages, for people to track or dismiss.

alter table public.seo_keywords
  add column ads_competition       text check (ads_competition is null or ads_competition in ('LOW','MEDIUM','HIGH','UNSPECIFIED','UNKNOWN')),
  add column ads_competition_index integer check (ads_competition_index is null or ads_competition_index between 0 and 100),
  add column ads_low_bid           numeric(12,2) check (ads_low_bid is null or ads_low_bid >= 0),
  add column ads_high_bid          numeric(12,2) check (ads_high_bid is null or ads_high_bid >= 0),
  add column ads_currency          text check (ads_currency is null or ads_currency ~ '^[A-Z]{3}$'),
  add column ads_monthly           jsonb,      -- [{month: 'YYYY-MM', searches}] for the last 12 months
  add column ads_updated_at        timestamptz;

create table public.keyword_ideas (
  id                    uuid primary key default gen_random_uuid(),
  company_id            uuid not null default public.default_company_id() references public.companies(id),
  keyword               text not null check (length(btrim(keyword)) between 1 and 200),
  normalized            text not null check (normalized <> '' and normalized = lower(btrim(normalized))),
  locale                text not null check (locale in ('en','ar')),
  avg_monthly_searches  integer check (avg_monthly_searches is null or avg_monthly_searches >= 0),
  competition           text check (competition is null or competition in ('LOW','MEDIUM','HIGH','UNSPECIFIED','UNKNOWN')),
  competition_index     integer check (competition_index is null or competition_index between 0 and 100),
  low_bid               numeric(12,2),
  high_bid              numeric(12,2),
  currency              text,
  seed                  text,              -- what the idea came from (a page URL or keywords), for context
  status                text not null default 'new' check (status in ('new','tracked','dismissed')),
  updated_by            uuid references public.profiles(id) on delete set null,
  fetched_at            timestamptz not null default now(),
  created_at            timestamptz not null default now(),
  constraint keyword_ideas_unique unique (company_id, normalized, locale)
);
create index keyword_ideas_status_idx on public.keyword_ideas (company_id, status, avg_monthly_searches desc nulls last);

alter table public.keyword_ideas enable row level security;
create policy kideas_read   on public.keyword_ideas for select to authenticated using (public.app_role() is not null);
create policy kideas_update on public.keyword_ideas for update to authenticated
  using (public.app_role() in ('admin','editor')) with check (public.app_role() in ('admin','editor'));
-- inserts come from the runner (service role) only

-- [{keyword_id, search_volume, competition, competition_index, low_bid, high_bid, currency, monthly}]
create or replace function public.ingest_ads_keyword_metrics(p_rows jsonb) returns integer
language plpgsql set search_path = public as $$
declare n integer;
begin
  update public.seo_keywords k
     set search_volume = (r->>'search_volume')::numeric::int,
         ads_competition = nullif(r->>'competition', ''),
         ads_competition_index = (r->>'competition_index')::numeric::int,
         ads_low_bid = (r->>'low_bid')::numeric,
         ads_high_bid = (r->>'high_bid')::numeric,
         ads_currency = nullif(r->>'currency', ''),
         ads_monthly = r->'monthly',
         ads_updated_at = now(),
         metrics_source = 'google_ads:AE', metrics_updated_at = now()
    from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) r
   where k.id = (r->>'keyword_id')::uuid;
  get diagnostics n = row_count;
  return n;
end $$;
revoke execute on function public.ingest_ads_keyword_metrics(jsonb) from public, anon, authenticated;
grant  execute on function public.ingest_ads_keyword_metrics(jsonb) to service_role;

-- Keyword library: as before, plus the Google Ads figures.
drop function public.keyword_overview(date, date);
create function public.keyword_overview(p_from date, p_to date)
returns table (id uuid, keyword text, locale text, intent text, cluster text, tracked boolean, source text,
               target_page_id uuid, target_path text, search_volume integer, difficulty numeric,
               gsc_clicks bigint, gsc_impressions bigint, gsc_position numeric,
               rank integer, rank_checked_on date, rank_prev integer, ranking_url text,
               metrics_source text, ads_competition text, ads_competition_index integer,
               ads_low_bid numeric, ads_high_bid numeric, ads_currency text)
language sql stable set search_path = public as $$
  with gsc as (
    select q.query, sum(d.clicks)::bigint as clicks, sum(d.impressions)::bigint as impressions,
           case when sum(d.impressions) > 0 then round(sum(d.position * d.impressions) / sum(d.impressions), 1) end as position
      from public.gsc_daily_query d join public.gsc_queries q on q.id = d.query_id
     where d.date between p_from and p_to group by q.query
  ), latest as (
    select distinct on (keyword_id) keyword_id, position, checked_on, ranking_url
      from public.keyword_rank_history where device = 'desktop' order by keyword_id, checked_on desc
  ), prev as (
    select distinct on (h.keyword_id) h.keyword_id, h.position
      from public.keyword_rank_history h join latest l on l.keyword_id = h.keyword_id
     where h.device = 'desktop' and h.checked_on <= l.checked_on - 7
     order by h.keyword_id, h.checked_on desc
  )
  select k.id, k.keyword, k.locale, k.intent, k.cluster, k.tracked, k.source, k.target_page_id, p.path,
         k.search_volume, k.difficulty, g.clicks, g.impressions, g.position,
         l.position, l.checked_on, pv.position, l.ranking_url,
         k.metrics_source, k.ads_competition, k.ads_competition_index, k.ads_low_bid, k.ads_high_bid, k.ads_currency
    from public.seo_keywords k
    left join public.seo_pages p on p.id = k.target_page_id
    left join gsc g on lower(g.query) = k.normalized
    left join latest l on l.keyword_id = k.id
    left join prev pv on pv.keyword_id = k.id
   order by k.tracked desc, coalesce(g.impressions, 0) desc, k.keyword
$$;
revoke execute on function public.keyword_overview(date, date) from public, anon;
grant  execute on function public.keyword_overview(date, date) to authenticated, service_role;

insert into public.scheduled_tasks (task_key, module, description, schedule)
values ('google_ads_keywords', 'keywords', 'Search volume and keyword ideas from Google Ads Keyword Planner, UAE (Mon 08:15 Dubai)', '15 4 * * 1')
on conflict (company_id, task_key) do nothing;

-- usage tracking for the new provider
alter table public.api_usage drop constraint api_usage_provider_check;
alter table public.api_usage add constraint api_usage_provider_check check (provider in
  ('anthropic','moz','serper','google_gsc','google_ga4','google_psi','github','resend','google_ads'));

-- keywords added from a Keyword Planner idea
alter table public.seo_keywords drop constraint seo_keywords_source_check;
alter table public.seo_keywords add constraint seo_keywords_source_check check (source in ('manual','gsc','moz','ai','import','google_ads'));
