-- Top Tier SEO, phase 2: Google Search Console, Google Analytics 4, sitemap and index status.
-- Additive only. All facts are written by the scheduled runner (service role) through the ingest_* functions,
-- which are idempotent: re-importing a day replaces that day's numbers instead of adding to them.

-- ------------------------------------------------------------ page inventory additions
alter table public.seo_pages
  add column if not exists index_verdict        text,
  add column if not exists index_coverage_state text,
  add column if not exists google_canonical     text,
  add column if not exists last_inspected_at    timestamptz;
create index if not exists seo_pages_inspect_idx on public.seo_pages (last_inspected_at nulls first) where in_sitemap and removed_at is null;
create index if not exists seo_pages_path_idx    on public.seo_pages (company_id, path);

-- ------------------------------------------------------------------- search queries
-- Raw Search Console queries (thousands). Kept apart from seo_keywords, which is the curated keyword library.
create table public.gsc_queries (
  id            uuid primary key default gen_random_uuid(),
  company_id    uuid not null default public.default_company_id() references public.companies(id),
  query         text not null,
  locale        text not null check (locale in ('en','ar')),
  first_seen_on date not null,
  constraint gsc_queries_unique unique (company_id, query)
);

-- ------------------------------------------------------------- Search Console facts
-- position is the impression-weighted average position for the row; CTR is derived (clicks / impressions).
create table public.gsc_daily_site (
  company_id  uuid not null default public.default_company_id() references public.companies(id),
  date        date not null,
  device      text not null check (device in ('DESKTOP','MOBILE','TABLET')),
  clicks      integer not null check (clicks >= 0),
  impressions integer not null check (impressions >= 0),
  position    numeric(8,2) not null check (position >= 0),
  primary key (company_id, date, device)
);

create table public.gsc_daily_page (
  date        date not null,
  page_id     uuid not null references public.seo_pages(id) on delete cascade,
  clicks      integer not null check (clicks >= 0),
  impressions integer not null check (impressions >= 0),
  position    numeric(8,2) not null check (position >= 0),
  primary key (date, page_id)
);
create index gsc_daily_page_page_idx on public.gsc_daily_page (page_id, date desc);

create table public.gsc_daily_query (
  date        date not null,
  query_id    uuid not null references public.gsc_queries(id) on delete cascade,
  clicks      integer not null check (clicks >= 0),
  impressions integer not null check (impressions >= 0),
  position    numeric(8,2) not null check (position >= 0),
  primary key (date, query_id)
);
create index gsc_daily_query_query_idx on public.gsc_daily_query (query_id, date desc);

-- query × page: the basis for cannibalization detection and per-page query lists (phase 3)
create table public.gsc_daily_query_page (
  date        date not null,
  query_id    uuid not null references public.gsc_queries(id) on delete cascade,
  page_id     uuid not null references public.seo_pages(id) on delete cascade,
  clicks      integer not null check (clicks >= 0),
  impressions integer not null check (impressions >= 0),
  position    numeric(8,2) not null check (position >= 0),
  primary key (date, query_id, page_id)
);
create index gsc_dqp_page_idx  on public.gsc_daily_query_page (page_id, date desc);
create index gsc_dqp_query_idx on public.gsc_daily_query_page (query_id, date desc);

-- --------------------------------------------------------------------- GA4 facts
create table public.ga4_daily_landing (
  company_id       uuid not null default public.default_company_id() references public.companies(id),
  date             date not null,
  landing_path     text not null,          -- decoded path without query string; '(not set)' kept as-is
  channel_group    text not null,          -- sessionDefaultChannelGroup, e.g. 'Organic Search'
  page_id          uuid references public.seo_pages(id) on delete set null,
  sessions         integer not null check (sessions >= 0),
  engaged_sessions integer not null check (engaged_sessions >= 0),
  total_users      integer not null check (total_users >= 0),
  key_events       numeric(14,2) not null check (key_events >= 0),
  primary key (company_id, date, landing_path, channel_group)
);
create index ga4_landing_page_idx    on public.ga4_daily_landing (page_id, date desc) where page_id is not null;
create index ga4_landing_channel_idx on public.ga4_daily_landing (channel_group, date);

-- ------------------------------------------------------------ sitemap and indexing
create table public.sitemap_snapshots (
  id           uuid primary key default gen_random_uuid(),
  company_id   uuid not null default public.default_company_id() references public.companies(id),
  fetched_at   timestamptz not null default now(),
  sitemap_urls text[] not null default '{}',
  url_count    integer not null check (url_count >= 0),
  added        text[] not null default '{}',
  removed      text[] not null default '{}'
);
create index sitemap_snapshots_fetched_idx on public.sitemap_snapshots (company_id, fetched_at desc);

create table public.index_status_history (
  id                uuid primary key default gen_random_uuid(),
  page_id           uuid not null references public.seo_pages(id) on delete cascade,
  inspected_at      timestamptz not null default now(),
  verdict           text,       -- PASS | PARTIAL | FAIL | NEUTRAL | VERDICT_UNSPECIFIED
  coverage_state    text,       -- e.g. 'Submitted and indexed', 'Crawled - currently not indexed'
  indexing_state    text,
  robots_txt_state  text,
  page_fetch_state  text,
  google_canonical  text,
  user_canonical    text,
  last_crawl_time   timestamptz,
  raw               jsonb not null default '{}'::jsonb
);
create index index_status_page_idx on public.index_status_history (page_id, inspected_at desc);

-- ------------------------------------------------------------------- RLS
alter table public.gsc_queries          enable row level security;
alter table public.gsc_daily_site       enable row level security;
alter table public.gsc_daily_page       enable row level security;
alter table public.gsc_daily_query      enable row level security;
alter table public.gsc_daily_query_page enable row level security;
alter table public.ga4_daily_landing    enable row level security;
alter table public.sitemap_snapshots    enable row level security;
alter table public.index_status_history enable row level security;

create policy gsc_queries_read  on public.gsc_queries          for select to authenticated using (public.app_role() is not null);
create policy gsc_site_read     on public.gsc_daily_site       for select to authenticated using (public.app_role() is not null);
create policy gsc_page_read     on public.gsc_daily_page       for select to authenticated using (public.app_role() is not null);
create policy gsc_query_read    on public.gsc_daily_query      for select to authenticated using (public.app_role() is not null);
create policy gsc_qp_read       on public.gsc_daily_query_page for select to authenticated using (public.app_role() is not null);
create policy ga4_landing_read  on public.ga4_daily_landing    for select to authenticated using (public.app_role() is not null);
create policy sitemap_read      on public.sitemap_snapshots    for select to authenticated using (public.app_role() is not null);
create policy index_status_read on public.index_status_history for select to authenticated using (public.app_role() is not null);
-- No write policies: only the service role (scheduled runner) writes these tables.

-- ================================================================== ingest (service role)

-- Inserts any pages that are not known yet. Rows: [{url, path, locale, page_type}]. Existing pages are untouched.
create or replace function public.ensure_pages(p_pages jsonb) returns void
language sql set search_path = public as $$
  insert into public.seo_pages (url, path, locale, page_type)
  select distinct on (p->>'url') p->>'url', p->>'path', p->>'locale', coalesce(p->>'page_type', 'other')
    from jsonb_array_elements(coalesce(p_pages, '[]'::jsonb)) p
   where p->>'url' is not null
  on conflict (company_id, url) do nothing
$$;

-- Search Console rows. p_kind: site | page | query | query_page.
-- Row fields: date, clicks, impressions, position, plus device (site), url/path/locale/page_type (page,
-- query_page), query/query_locale (query, query_page). Duplicate keys in one batch are merged
-- (clicks and impressions summed, position impression-weighted). Returns the number of rows written.
create or replace function public.ingest_gsc(p_kind text, p_rows jsonb) returns integer
language plpgsql set search_path = public as $$
declare v_count integer := 0;
begin
  if p_kind not in ('site','page','query','query_page') then
    raise exception 'unknown kind %', p_kind using errcode = 'P0001';
  end if;
  if p_rows is null or jsonb_array_length(p_rows) = 0 then return 0; end if;

  create temp table _r on commit drop as
  select (r->>'date')::date as date, r->>'device' as device, r->>'url' as url, r->>'query' as query,
         greatest((r->>'clicks')::numeric, 0)::int as clicks, greatest((r->>'impressions')::numeric, 0)::int as impressions,
         greatest((r->>'position')::numeric, 0) as position
    from jsonb_array_elements(p_rows) r;

  if p_kind in ('page','query_page') then
    perform public.ensure_pages(p_rows);
  end if;
  if p_kind in ('query','query_page') then
    insert into public.gsc_queries (query, locale, first_seen_on)
    select r->>'query', coalesce(min(r->>'query_locale'), 'en'), min((r->>'date')::date)
      from jsonb_array_elements(p_rows) r where r->>'query' is not null
     group by r->>'query'
    on conflict (company_id, query) do update set first_seen_on = least(public.gsc_queries.first_seen_on, excluded.first_seen_on);
  end if;

  if p_kind = 'site' then
    insert into public.gsc_daily_site (date, device, clicks, impressions, position)
    select date, device, sum(clicks), sum(impressions),
           case when sum(impressions) > 0 then round(sum(position * impressions) / sum(impressions), 2) else round(avg(position), 2) end
      from _r group by date, device
    on conflict (company_id, date, device) do update
       set clicks = excluded.clicks, impressions = excluded.impressions, position = excluded.position;
  elsif p_kind = 'page' then
    insert into public.gsc_daily_page (date, page_id, clicks, impressions, position)
    select r.date, p.id, sum(r.clicks), sum(r.impressions),
           case when sum(r.impressions) > 0 then round(sum(r.position * r.impressions) / sum(r.impressions), 2) else round(avg(r.position), 2) end
      from _r r join public.seo_pages p on p.company_id = public.default_company_id() and p.url = r.url
     group by r.date, p.id
    on conflict (date, page_id) do update
       set clicks = excluded.clicks, impressions = excluded.impressions, position = excluded.position;
  elsif p_kind = 'query' then
    insert into public.gsc_daily_query (date, query_id, clicks, impressions, position)
    select r.date, q.id, sum(r.clicks), sum(r.impressions),
           case when sum(r.impressions) > 0 then round(sum(r.position * r.impressions) / sum(r.impressions), 2) else round(avg(r.position), 2) end
      from _r r join public.gsc_queries q on q.company_id = public.default_company_id() and q.query = r.query
     group by r.date, q.id
    on conflict (date, query_id) do update
       set clicks = excluded.clicks, impressions = excluded.impressions, position = excluded.position;
  else
    insert into public.gsc_daily_query_page (date, query_id, page_id, clicks, impressions, position)
    select r.date, q.id, p.id, sum(r.clicks), sum(r.impressions),
           case when sum(r.impressions) > 0 then round(sum(r.position * r.impressions) / sum(r.impressions), 2) else round(avg(r.position), 2) end
      from _r r
      join public.gsc_queries q on q.company_id = public.default_company_id() and q.query = r.query
      join public.seo_pages  p on p.company_id = public.default_company_id() and p.url = r.url
     group by r.date, q.id, p.id
    on conflict (date, query_id, page_id) do update
       set clicks = excluded.clicks, impressions = excluded.impressions, position = excluded.position;
  end if;
  get diagnostics v_count = row_count;
  drop table _r;
  return v_count;
end $$;

-- GA4 landing-page rows: [{date, landing_path, channel_group, sessions, engaged_sessions, total_users, key_events}].
-- landing_path is matched to the page inventory by path (both decoded, no query string).
create or replace function public.ingest_ga4(p_rows jsonb) returns integer
language plpgsql set search_path = public as $$
declare v_count integer := 0;
begin
  if p_rows is null or jsonb_array_length(p_rows) = 0 then return 0; end if;
  insert into public.ga4_daily_landing (date, landing_path, channel_group, page_id, sessions, engaged_sessions, total_users, key_events)
  select r.date, r.landing_path, r.channel_group,
         (select p.id from public.seo_pages p
           where p.company_id = public.default_company_id() and p.path = r.landing_path and p.removed_at is null
           order by p.in_sitemap desc, p.created_at limit 1),
         r.sessions, r.engaged_sessions, r.total_users, r.key_events
    from (
      select (x->>'date')::date as date, coalesce(nullif(x->>'landing_path', ''), '(not set)') as landing_path,
             coalesce(nullif(x->>'channel_group', ''), '(not set)') as channel_group,
             sum(greatest((x->>'sessions')::numeric, 0))::int as sessions,
             sum(greatest((x->>'engaged_sessions')::numeric, 0))::int as engaged_sessions,
             sum(greatest((x->>'total_users')::numeric, 0))::int as total_users,
             sum(greatest((x->>'key_events')::numeric, 0)) as key_events
        from jsonb_array_elements(p_rows) x
       group by 1, 2, 3
    ) r
  on conflict (company_id, date, landing_path, channel_group) do update
     set page_id = excluded.page_id, sessions = excluded.sessions, engaged_sessions = excluded.engaged_sessions,
         total_users = excluded.total_users, key_events = excluded.key_events;
  get diagnostics v_count = row_count;
  return v_count;
end $$;

-- Sitemap import. p_entries: [{url, path, locale, page_type, alternate_url}]. The sitemap is authoritative for
-- page_type and EN<->AR pairing. Pages that dropped out of the sitemap are flagged (never deleted).
-- Refuses an empty list so a failed download can never mark the whole site as removed.
create or replace function public.ingest_sitemap(p_entries jsonb, p_sitemap_urls text[] default '{}') returns jsonb
language plpgsql set search_path = public as $$
declare v_added text[]; v_removed text[]; v_count int;
begin
  v_count := coalesce(jsonb_array_length(p_entries), 0);
  if v_count = 0 then
    raise exception 'sitemap is empty: nothing imported' using errcode = 'P0001';
  end if;

  create temp table _s on commit drop as
  select distinct on (e->>'url') e->>'url' as url, e->>'path' as path, e->>'locale' as locale,
         coalesce(e->>'page_type', 'other') as page_type, e->>'alternate_url' as alternate_url
    from jsonb_array_elements(p_entries) e where e->>'url' is not null;

  select coalesce(array_agg(s.url order by s.url), '{}') into v_added
    from _s s
   where not exists (select 1 from public.seo_pages p
                      where p.company_id = public.default_company_id() and p.url = s.url and p.in_sitemap);
  select coalesce(array_agg(p.url order by p.url), '{}') into v_removed
    from public.seo_pages p
   where p.company_id = public.default_company_id() and p.in_sitemap
     and not exists (select 1 from _s s where s.url = p.url);

  insert into public.seo_pages (url, path, locale, page_type, in_sitemap, last_seen_in_sitemap_at)
  select url, path, locale, page_type, true, now() from _s
  on conflict (company_id, url) do update
     set in_sitemap = true, last_seen_in_sitemap_at = now(), removed_at = null,
         page_type = excluded.page_type, path = excluded.path, locale = excluded.locale;

  update public.seo_pages p set in_sitemap = false
   where p.company_id = public.default_company_id() and p.url = any(v_removed);

  update public.seo_pages p set alternate_page_id = a.id
    from _s s join public.seo_pages a on a.company_id = public.default_company_id() and a.url = s.alternate_url
   where p.company_id = public.default_company_id() and p.url = s.url and s.alternate_url is not null
     and p.alternate_page_id is distinct from a.id;

  insert into public.sitemap_snapshots (sitemap_urls, url_count, added, removed)
  values (coalesce(p_sitemap_urls, '{}'), (select count(*) from _s), v_added, v_removed);
  drop table _s;
  return jsonb_build_object('count', v_count, 'added', cardinality(v_added), 'removed', cardinality(v_removed),
                            'added_urls', to_jsonb(v_added[1:50]), 'removed_urls', to_jsonb(v_removed[1:50]));
end $$;

-- One URL Inspection API result (inspectionResult.indexStatusResult) for a page.
create or replace function public.record_url_inspection(p_page_id uuid, p_result jsonb) returns void
language plpgsql set search_path = public as $$
begin
  insert into public.index_status_history (page_id, verdict, coverage_state, indexing_state, robots_txt_state,
                                           page_fetch_state, google_canonical, user_canonical, last_crawl_time, raw)
  values (p_page_id, p_result->>'verdict', p_result->>'coverageState', p_result->>'indexingState', p_result->>'robotsTxtState',
          p_result->>'pageFetchState', p_result->>'googleCanonical', p_result->>'userCanonical',
          nullif(p_result->>'lastCrawlTime', '')::timestamptz, coalesce(p_result, '{}'::jsonb));
  update public.seo_pages
     set index_verdict = p_result->>'verdict', index_coverage_state = p_result->>'coverageState',
         google_canonical = p_result->>'googleCanonical', last_inspected_at = now()
   where id = p_page_id;
end $$;

-- ================================================================== reporting (signed-in users, RLS applies)

-- Latest and earliest dates with data, so periods end on the last day Google has reported (GSC lags ~2-3 days).
create or replace function public.google_data_range() returns jsonb
language sql stable set search_path = public as $$
  select jsonb_build_object(
    'gsc_first', (select min(date) from public.gsc_daily_site),
    'gsc_last',  (select max(date) from public.gsc_daily_site),
    'ga4_first', (select min(date) from public.ga4_daily_landing),
    'ga4_last',  (select max(date) from public.ga4_daily_landing))
$$;

-- Totals for [p_from, p_to] and the same-length period before it. p_locale null = whole property
-- (property-level numbers, as in Search Console); 'en'/'ar' = sum of that language's pages.
create or replace function public.gsc_summary(p_from date, p_to date, p_locale text default null) returns jsonb
language sql stable set search_path = public as $$
  with periods as (
    select 'cur' as period, p_from as d1, p_to as d2
    union all select 'prev', p_from - (p_to - p_from + 1), p_from - 1
  ), rows as (
    select pr.period, s.clicks, s.impressions, s.position
      from periods pr join public.gsc_daily_site s on s.date between pr.d1 and pr.d2
     where p_locale is null
    union all
    select pr.period, g.clicks, g.impressions, g.position
      from periods pr join public.gsc_daily_page g on g.date between pr.d1 and pr.d2
      join public.seo_pages p on p.id = g.page_id and p.locale = p_locale
     where p_locale is not null
  ), agg as (
    select period, sum(clicks)::bigint as clicks, sum(impressions)::bigint as impressions,
           case when sum(impressions) > 0 then round(sum(position * impressions) / sum(impressions), 1) end as position
      from rows group by period
  )
  select jsonb_build_object(
    'clicks',      coalesce((select clicks from agg where period = 'cur'), 0),
    'impressions', coalesce((select impressions from agg where period = 'cur'), 0),
    'position',    (select position from agg where period = 'cur'),
    'prev', jsonb_build_object(
      'clicks',      (select clicks from agg where period = 'prev'),
      'impressions', (select impressions from agg where period = 'prev'),
      'position',    (select position from agg where period = 'prev')))
$$;

create or replace function public.gsc_timeseries(p_from date, p_to date, p_locale text default null)
returns table (date date, clicks bigint, impressions bigint, avg_position numeric)
language sql stable set search_path = public as $$
  select d::date, coalesce(x.clicks, 0), coalesce(x.impressions, 0), x.position
    from generate_series(p_from, p_to, interval '1 day') d
    left join (
      select s.date, sum(s.clicks)::bigint as clicks, sum(s.impressions)::bigint as impressions,
             case when sum(s.impressions) > 0 then round(sum(s.position * s.impressions) / sum(s.impressions), 1) end as position
        from public.gsc_daily_site s where p_locale is null and s.date between p_from and p_to group by s.date
      union all
      select g.date, sum(g.clicks)::bigint, sum(g.impressions)::bigint,
             case when sum(g.impressions) > 0 then round(sum(g.position * g.impressions) / sum(g.impressions), 1) end
        from public.gsc_daily_page g join public.seo_pages p on p.id = g.page_id and p.locale = p_locale
       where p_locale is not null and g.date between p_from and p_to group by g.date
    ) x on x.date = d::date
   order by 1
$$;

create or replace function public.gsc_devices(p_from date, p_to date)
returns table (device text, clicks bigint, impressions bigint, avg_position numeric)
language sql stable set search_path = public as $$
  select device, sum(clicks)::bigint, sum(impressions)::bigint,
         case when sum(impressions) > 0 then round(sum(position * impressions) / sum(impressions), 1) end
    from public.gsc_daily_site where date between p_from and p_to
   group by device order by 2 desc
$$;

create or replace function public.gsc_top_pages(p_from date, p_to date, p_locale text default null, p_limit int default 50)
returns table (page_id uuid, url text, path text, locale text, page_type text, clicks bigint, impressions bigint,
               avg_position numeric, prev_clicks bigint)
language sql stable set search_path = public as $$
  with cur as (
    select page_id, sum(clicks)::bigint as clicks, sum(impressions)::bigint as impressions,
           case when sum(impressions) > 0 then round(sum(position * impressions) / sum(impressions), 1) end as position
      from public.gsc_daily_page where date between p_from and p_to group by page_id
  ), prev as (
    select page_id, sum(clicks)::bigint as clicks
      from public.gsc_daily_page where date between p_from - (p_to - p_from + 1) and p_from - 1 group by page_id
  )
  select p.id, p.url, p.path, p.locale, p.page_type, c.clicks, c.impressions, c.position, coalesce(pv.clicks, 0)
    from cur c join public.seo_pages p on p.id = c.page_id
    left join prev pv on pv.page_id = c.page_id
   where p_locale is null or p.locale = p_locale
   order by c.clicks desc, c.impressions desc
   limit least(greatest(p_limit, 1), 500)
$$;

create or replace function public.gsc_top_queries(p_from date, p_to date, p_locale text default null, p_limit int default 50)
returns table (query_id uuid, query text, locale text, clicks bigint, impressions bigint, avg_position numeric, prev_clicks bigint)
language sql stable set search_path = public as $$
  with cur as (
    select query_id, sum(clicks)::bigint as clicks, sum(impressions)::bigint as impressions,
           case when sum(impressions) > 0 then round(sum(position * impressions) / sum(impressions), 1) end as position
      from public.gsc_daily_query where date between p_from and p_to group by query_id
  ), prev as (
    select query_id, sum(clicks)::bigint as clicks
      from public.gsc_daily_query where date between p_from - (p_to - p_from + 1) and p_from - 1 group by query_id
  )
  select q.id, q.query, q.locale, c.clicks, c.impressions, c.position, coalesce(pv.clicks, 0)
    from cur c join public.gsc_queries q on q.id = c.query_id
    left join prev pv on pv.query_id = c.query_id
   where p_locale is null or q.locale = p_locale
   order by c.clicks desc, c.impressions desc
   limit least(greatest(p_limit, 1), 500)
$$;

-- GA4 totals. p_channel null = all channels.
create or replace function public.ga4_summary(p_from date, p_to date, p_channel text default null) returns jsonb
language sql stable set search_path = public as $$
  with periods as (
    select 'cur' as period, p_from as d1, p_to as d2
    union all select 'prev', p_from - (p_to - p_from + 1), p_from - 1
  ), agg as (
    select pr.period, sum(g.sessions)::bigint as sessions, sum(g.engaged_sessions)::bigint as engaged,
           sum(g.total_users)::bigint as users, sum(g.key_events) as key_events
      from periods pr join public.ga4_daily_landing g on g.date between pr.d1 and pr.d2
     where p_channel is null or g.channel_group = p_channel
     group by pr.period
  )
  select jsonb_build_object(
    'sessions', coalesce((select sessions from agg where period = 'cur'), 0),
    'engaged_sessions', coalesce((select engaged from agg where period = 'cur'), 0),
    'users', coalesce((select users from agg where period = 'cur'), 0),
    'key_events', coalesce((select key_events from agg where period = 'cur'), 0),
    'prev', jsonb_build_object(
      'sessions', (select sessions from agg where period = 'prev'),
      'engaged_sessions', (select engaged from agg where period = 'prev'),
      'users', (select users from agg where period = 'prev'),
      'key_events', (select key_events from agg where period = 'prev')))
$$;

create or replace function public.ga4_timeseries(p_from date, p_to date, p_channel text default null)
returns table (date date, sessions bigint, key_events numeric)
language sql stable set search_path = public as $$
  select d::date, coalesce(sum(g.sessions), 0)::bigint, coalesce(sum(g.key_events), 0)
    from generate_series(p_from, p_to, interval '1 day') d
    left join public.ga4_daily_landing g on g.date = d::date and (p_channel is null or g.channel_group = p_channel)
   group by 1 order by 1
$$;

create or replace function public.ga4_channels(p_from date, p_to date)
returns table (channel_group text, sessions bigint, engaged_sessions bigint, key_events numeric)
language sql stable set search_path = public as $$
  select channel_group, sum(sessions)::bigint, sum(engaged_sessions)::bigint, sum(key_events)
    from public.ga4_daily_landing where date between p_from and p_to
   group by channel_group order by 2 desc
$$;

create or replace function public.ga4_top_landing(p_from date, p_to date, p_channel text default null, p_limit int default 50)
returns table (landing_path text, page_id uuid, locale text, sessions bigint, engaged_sessions bigint, key_events numeric, prev_sessions bigint)
language sql stable set search_path = public as $$
  with cur as (
    select landing_path, max(page_id::text)::uuid as page_id, sum(sessions)::bigint as sessions,
           sum(engaged_sessions)::bigint as engaged, sum(key_events) as key_events
      from public.ga4_daily_landing
     where date between p_from and p_to and (p_channel is null or channel_group = p_channel)
     group by landing_path
  ), prev as (
    select landing_path, sum(sessions)::bigint as sessions
      from public.ga4_daily_landing
     where date between p_from - (p_to - p_from + 1) and p_from - 1 and (p_channel is null or channel_group = p_channel)
     group by landing_path
  )
  select c.landing_path, c.page_id, p.locale, c.sessions, c.engaged, c.key_events, coalesce(pv.sessions, 0)
    from cur c left join prev pv using (landing_path)
    left join public.seo_pages p on p.id = c.page_id
   order by c.sessions desc
   limit least(greatest(p_limit, 1), 500)
$$;

create or replace function public.indexing_overview() returns jsonb
language sql stable set search_path = public as $$
  with live as (select * from public.seo_pages where removed_at is null and in_sitemap)
  select jsonb_build_object(
    'in_sitemap',     (select count(*) from live),
    'en',             (select count(*) from live where locale = 'en'),
    'ar',             (select count(*) from live where locale = 'ar'),
    'inspected',      (select count(*) from live where last_inspected_at is not null),
    'indexed',        (select count(*) from live where index_verdict = 'PASS'),
    'not_indexed',    (select count(*) from live where index_verdict is not null and index_verdict <> 'PASS'),
    'missing_pair',   (select count(*) from live where alternate_page_id is null),
    'not_in_sitemap_with_clicks', (select count(distinct p.id) from public.seo_pages p
                                     join public.gsc_daily_page g on g.page_id = p.id and g.date > current_date - 30
                                    where not p.in_sitemap and p.removed_at is null),
    'by_coverage',    coalesce((select jsonb_agg(jsonb_build_object('state', s, 'count', n) order by n desc)
                                  from (select coalesce(index_coverage_state, 'Not inspected yet') s, count(*) n
                                          from live group by 1) x), '[]'::jsonb),
    'last_snapshot',  (select to_jsonb(s) - 'company_id' from public.sitemap_snapshots s order by fetched_at desc limit 1))
$$;

-- --------------------------------------------------------------------------- grants
revoke execute on function public.ensure_pages(jsonb)                   from public, anon, authenticated;
revoke execute on function public.ingest_gsc(text, jsonb)               from public, anon, authenticated;
revoke execute on function public.ingest_ga4(jsonb)                     from public, anon, authenticated;
revoke execute on function public.ingest_sitemap(jsonb, text[])         from public, anon, authenticated;
revoke execute on function public.record_url_inspection(uuid, jsonb)    from public, anon, authenticated;
grant  execute on function public.ensure_pages(jsonb)                   to service_role;
grant  execute on function public.ingest_gsc(text, jsonb)               to service_role;
grant  execute on function public.ingest_ga4(jsonb)                     to service_role;
grant  execute on function public.ingest_sitemap(jsonb, text[])         to service_role;
grant  execute on function public.record_url_inspection(uuid, jsonb)    to service_role;

revoke execute on function public.google_data_range()                         from public, anon;
revoke execute on function public.gsc_summary(date, date, text)               from public, anon;
revoke execute on function public.gsc_timeseries(date, date, text)            from public, anon;
revoke execute on function public.gsc_devices(date, date)                     from public, anon;
revoke execute on function public.gsc_top_pages(date, date, text, int)        from public, anon;
revoke execute on function public.gsc_top_queries(date, date, text, int)      from public, anon;
revoke execute on function public.ga4_summary(date, date, text)               from public, anon;
revoke execute on function public.ga4_timeseries(date, date, text)            from public, anon;
revoke execute on function public.ga4_channels(date, date)                    from public, anon;
revoke execute on function public.ga4_top_landing(date, date, text, int)      from public, anon;
revoke execute on function public.indexing_overview()                         from public, anon;
grant  execute on function public.google_data_range()                         to authenticated, service_role;
grant  execute on function public.gsc_summary(date, date, text)               to authenticated, service_role;
grant  execute on function public.gsc_timeseries(date, date, text)            to authenticated, service_role;
grant  execute on function public.gsc_devices(date, date)                     to authenticated, service_role;
grant  execute on function public.gsc_top_pages(date, date, text, int)        to authenticated, service_role;
grant  execute on function public.gsc_top_queries(date, date, text, int)      to authenticated, service_role;
grant  execute on function public.ga4_summary(date, date, text)               to authenticated, service_role;
grant  execute on function public.ga4_timeseries(date, date, text)            to authenticated, service_role;
grant  execute on function public.ga4_channels(date, date)                    to authenticated, service_role;
grant  execute on function public.ga4_top_landing(date, date, text, int)      to authenticated, service_role;
grant  execute on function public.indexing_overview()                         to authenticated, service_role;
