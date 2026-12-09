-- P7: rank tracking by device, the Dubai map pack, and the gap between Search Console and the tracker. Additive.
--
-- * Mobile: Serper's Google search has no device option, so mobile positions come from Search Console instead:
--   gsc_keyword_device_daily keeps, for each keyword in the library, the daily clicks, impressions and average
--   position per device (ACTUAL, all of Google, not only Dubai). The daily Dubai check stays desktop.
-- * Map pack: keyword_rank_history records whether Google showed a local (map) pack on page 1 of the Dubai results,
--   its top names, and our position in it. seo_settings gets the Google Business Profile name and CID used to
--   recognise the business there (the website address is used too).
-- * keyword_rank_compare / keyword_device_series: read functions for the Keywords pages.

alter table public.seo_settings
  add column business_name text check (business_name is null or length(btrim(business_name)) between 2 and 120),
  add column business_cid  text check (business_cid is null or business_cid ~ '^[0-9]{5,25}$');

alter table public.keyword_rank_history
  add column local_pack_shown    boolean,
  add column local_pack_position integer check (local_pack_position is null or local_pack_position between 1 and 20),
  add column local_pack_top      text[] not null default '{}';

-- Same signature as before, plus local_pack_shown / local_pack_position / local_pack_top (all optional).
-- [{keyword_id, checked_on, device, position, ranking_url, serp_features[], local_pack_shown, local_pack_position,
--   local_pack_top[], competitors: [{competitor_id, position, url}]}]
create or replace function public.ingest_rankings(p_rows jsonb) returns integer
language plpgsql set search_path = public as $$
declare n integer;
begin
  insert into public.keyword_rank_history (keyword_id, checked_on, device, position, ranking_url, page_id, serp_features,
                                           local_pack_shown, local_pack_position, local_pack_top)
  select (r->>'keyword_id')::uuid, (r->>'checked_on')::date, coalesce(r->>'device', 'desktop'),
         (r->>'position')::int, r->>'ranking_url',
         (select p.id from public.seo_pages p where p.company_id = public.default_company_id() and p.url = r->>'ranking_url'),
         coalesce((select array_agg(x) from jsonb_array_elements_text(r->'serp_features') x), '{}'),
         (r->>'local_pack_shown')::boolean, (r->>'local_pack_position')::int,
         coalesce((select array_agg(left(x, 200)) from jsonb_array_elements_text(r->'local_pack_top') x), '{}')
    from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) r
  on conflict (keyword_id, checked_on, source, device) do update
     set position = excluded.position, ranking_url = excluded.ranking_url, page_id = excluded.page_id, serp_features = excluded.serp_features,
         local_pack_shown = excluded.local_pack_shown, local_pack_position = excluded.local_pack_position, local_pack_top = excluded.local_pack_top;
  get diagnostics n = row_count;

  insert into public.competitor_keyword_positions (competitor_id, keyword_id, checked_on, device, position, url)
  -- a competitor can rank with several URLs for one keyword: keep its best position per day and device
  select distinct on ((c->>'competitor_id')::uuid, (r->>'keyword_id')::uuid, (r->>'checked_on')::date, coalesce(r->>'device', 'desktop'))
         (c->>'competitor_id')::uuid, (r->>'keyword_id')::uuid, (r->>'checked_on')::date, coalesce(r->>'device', 'desktop'),
         (c->>'position')::int, c->>'url'
    from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) r, jsonb_array_elements(coalesce(r->'competitors', '[]'::jsonb)) c
   order by (c->>'competitor_id')::uuid, (r->>'keyword_id')::uuid, (r->>'checked_on')::date, coalesce(r->>'device', 'desktop'), (c->>'position')::int
  on conflict (competitor_id, keyword_id, checked_on, device) do update set position = excluded.position, url = excluded.url;
  return n;
end $$;
revoke execute on function public.ingest_rankings(jsonb) from public, anon, authenticated;
grant  execute on function public.ingest_rankings(jsonb) to service_role;

-- ------------------------------------------------------------------ Search Console by device, per keyword
create table public.gsc_keyword_device_daily (
  keyword_id  uuid not null references public.seo_keywords(id) on delete cascade,
  date        date not null,
  device      text not null check (device in ('DESKTOP','MOBILE','TABLET')),
  clicks      integer not null check (clicks >= 0),
  impressions integer not null check (impressions >= 0),
  position    numeric(8,2) not null check (position >= 0),
  primary key (keyword_id, date, device)
);
create index gsc_keyword_device_date_idx on public.gsc_keyword_device_daily (date);
alter table public.gsc_keyword_device_daily enable row level security;
create policy gsc_kw_device_read on public.gsc_keyword_device_daily for select to authenticated using (public.app_role() is not null);
-- no write policies: only the runner (service role) writes, through ingest_gsc_keyword_devices

-- [{date, query, device, clicks, impressions, position}] from Search Console (dimensions date, query, device).
-- Queries are matched to the keyword library the same way as the keyword pages (lower case, trimmed, single
-- spaces); queries that are not keywords are ignored. Returns the number of rows written.
create or replace function public.ingest_gsc_keyword_devices(p_rows jsonb) returns integer
language plpgsql set search_path = public as $$
declare n integer;
begin
  insert into public.gsc_keyword_device_daily (keyword_id, date, device, clicks, impressions, position)
  select k.id, (r->>'date')::date, upper(r->>'device'), (r->>'clicks')::int, (r->>'impressions')::int, round((r->>'position')::numeric, 2)
    from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) r
    join public.seo_keywords k on k.company_id = public.default_company_id()
                              and k.normalized = lower(regexp_replace(btrim(r->>'query'), '\s+', ' ', 'g'))
   where upper(r->>'device') in ('DESKTOP','MOBILE','TABLET')
  on conflict (keyword_id, date, device) do update
     set clicks = excluded.clicks, impressions = excluded.impressions, position = excluded.position;
  get diagnostics n = row_count;
  return n;
end $$;
revoke execute on function public.ingest_gsc_keyword_devices(jsonb) from public, anon, authenticated;
grant  execute on function public.ingest_gsc_keyword_devices(jsonb) to service_role;

-- ------------------------------------------------------------------ reporting (signed-in users)

-- Per keyword: the latest Dubai check (desktop) with its map pack, and Search Console's average position per device
-- for [p_from, p_to] (impression-weighted). The Keywords page compares the two.
create or replace function public.keyword_rank_compare(p_from date, p_to date)
returns table (keyword_id uuid, rank integer, rank_checked_on date, ranking_url text,
               local_pack_shown boolean, local_pack_position integer, local_pack_top text[],
               gsc_desktop_position numeric, gsc_desktop_impressions bigint, gsc_desktop_clicks bigint,
               gsc_mobile_position numeric, gsc_mobile_impressions bigint, gsc_mobile_clicks bigint)
language sql stable set search_path = public as $$
  with latest as (
    select distinct on (keyword_id) keyword_id, position, checked_on, ranking_url, local_pack_shown, local_pack_position, local_pack_top
      from public.keyword_rank_history where device = 'desktop' order by keyword_id, checked_on desc
  ), dev as (
    select d.keyword_id, d.device, sum(d.impressions)::bigint as impressions, sum(d.clicks)::bigint as clicks,
           case when sum(d.impressions) > 0 then round(sum(d.position * d.impressions) / sum(d.impressions), 1) end as position
      from public.gsc_keyword_device_daily d where d.date between p_from and p_to group by d.keyword_id, d.device
  )
  select k.id, l.position, l.checked_on, l.ranking_url, l.local_pack_shown, l.local_pack_position, coalesce(l.local_pack_top, '{}'),
         dd.position, dd.impressions, dd.clicks, dm.position, dm.impressions, dm.clicks
    from public.seo_keywords k
    left join latest l on l.keyword_id = k.id
    left join dev dd on dd.keyword_id = k.id and dd.device = 'DESKTOP'
    left join dev dm on dm.keyword_id = k.id and dm.device = 'MOBILE'
$$;
revoke execute on function public.keyword_rank_compare(date, date) from public, anon;
grant  execute on function public.keyword_rank_compare(date, date) to authenticated, service_role;

-- Daily series for one keyword: Search Console position on desktop and on mobile, and the map pack position.
create or replace function public.keyword_device_series(p_keyword_id uuid, p_from date, p_to date)
returns table (date date, gsc_desktop_position numeric, gsc_mobile_position numeric, local_pack_shown boolean, local_pack_position integer)
language sql stable set search_path = public as $$
  select d::date,
         (select x.position from public.gsc_keyword_device_daily x where x.keyword_id = p_keyword_id and x.date = d::date and x.device = 'DESKTOP' and x.impressions > 0),
         (select x.position from public.gsc_keyword_device_daily x where x.keyword_id = p_keyword_id and x.date = d::date and x.device = 'MOBILE' and x.impressions > 0),
         h.local_pack_shown, h.local_pack_position
    from generate_series(p_from, p_to, interval '1 day') d
    left join public.keyword_rank_history h on h.keyword_id = p_keyword_id and h.checked_on = d::date and h.device = 'desktop'
   order by 1
$$;
revoke execute on function public.keyword_device_series(uuid, date, date) from public, anon;
grant  execute on function public.keyword_device_series(uuid, date, date) to authenticated, service_role;
