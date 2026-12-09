-- P11: Local SEO module.
-- 1. Google Business Profile (GBP): daily calls, direction requests, website clicks and profile views from the
--    Business Profile Performance API; reviews (with reply status) and posts from the My Business v4 API; the
--    profile's own name, address and phone. Written by the gbp_sync job (service role) only.
-- 2. NAP consistency: each local citation (P8's citation_sources) can carry the name, address and phone shown on
--    the directory, and the nap_check job records whether the listing page shows the business's details.
-- Additive: existing tables keep their rows; citation_sources only gains columns.

-- ------------------------------------------------------------------ settings
alter table public.seo_settings
  add column if not exists business_phone   text check (business_phone is null or business_phone ~ '^\+?[0-9 ()-]{7,25}$'),
  add column if not exists business_address text check (business_address is null or length(btrim(business_address)) between 5 and 300),
  add column if not exists gbp_location_id  text check (gbp_location_id is null or gbp_location_id ~ '^[0-9]{5,30}$');

-- ---------------------------------------------------------------- GBP tables
create table public.gbp_profile (
  company_id     uuid primary key default public.default_company_id() references public.companies(id),
  account_name   text not null check (account_name ~ '^accounts/[0-9]+$'),
  location_name  text not null check (location_name ~ '^locations/[0-9]+$'),
  title          text,
  primary_phone  text,
  address        text,
  website_uri    text,
  maps_uri       text,
  place_id       text,
  average_rating numeric(3,2) check (average_rating is null or average_rating between 0 and 5),
  total_reviews  integer check (total_reviews is null or total_reviews >= 0),
  fetched_at     timestamptz not null default now()
);

create table public.gbp_daily_metrics (
  company_id uuid not null default public.default_company_id() references public.companies(id),
  date       date not null,
  metric     text not null check (metric in ('CALL_CLICKS','BUSINESS_DIRECTION_REQUESTS','WEBSITE_CLICKS','BUSINESS_CONVERSATIONS',
    'BUSINESS_IMPRESSIONS_DESKTOP_MAPS','BUSINESS_IMPRESSIONS_DESKTOP_SEARCH','BUSINESS_IMPRESSIONS_MOBILE_MAPS','BUSINESS_IMPRESSIONS_MOBILE_SEARCH')),
  value      bigint not null check (value >= 0),
  primary key (company_id, date, metric)
);

create table public.gbp_reviews (
  company_id    uuid not null default public.default_company_id() references public.companies(id),
  review_id     text not null check (length(review_id) between 1 and 300),
  star_rating   smallint check (star_rating is null or star_rating between 1 and 5),
  comment       text check (comment is null or length(comment) <= 10000),
  reviewer_name text check (reviewer_name is null or length(reviewer_name) <= 200),
  create_time   timestamptz not null,
  update_time   timestamptz,
  reply_comment text check (reply_comment is null or length(reply_comment) <= 10000),
  reply_time    timestamptz,
  removed_at    timestamptz,              -- no longer returned by Google (deleted by the reviewer or removed)
  last_seen_at  timestamptz not null default now(),
  primary key (company_id, review_id)
);
create index gbp_reviews_time_idx on public.gbp_reviews (company_id, create_time desc);

create table public.gbp_posts (
  company_id   uuid not null default public.default_company_id() references public.companies(id),
  post_name    text not null check (length(post_name) between 1 and 300),
  summary      text check (summary is null or length(summary) <= 3000),
  topic_type   text,
  state        text,
  create_time  timestamptz,
  update_time  timestamptz,
  search_url   text,
  removed_at   timestamptz,
  last_seen_at timestamptz not null default now(),
  primary key (company_id, post_name)
);

alter table public.gbp_profile       enable row level security;
alter table public.gbp_daily_metrics enable row level security;
alter table public.gbp_reviews       enable row level security;
alter table public.gbp_posts         enable row level security;
create policy gbp_profile_read on public.gbp_profile       for select to authenticated using (public.app_role() is not null);
create policy gbp_metrics_read on public.gbp_daily_metrics for select to authenticated using (public.app_role() is not null);
create policy gbp_reviews_read on public.gbp_reviews       for select to authenticated using (public.app_role() is not null);
create policy gbp_posts_read   on public.gbp_posts         for select to authenticated using (public.app_role() is not null);
-- No write policies: only the service role (gbp_sync) writes these tables.

-- ------------------------------------------------------------ NAP on citations
alter table public.citation_sources
  add column if not exists listed_name    text check (listed_name is null or length(listed_name) <= 200),
  add column if not exists listed_address text check (listed_address is null or length(listed_address) <= 400),
  add column if not exists listed_phone   text check (listed_phone is null or length(listed_phone) <= 40),
  add column if not exists nap_status     text check (nap_status is null or nap_status in ('match','partial','not_found','blocked','unreachable')),
  add column if not exists nap_found      jsonb,      -- {"name": true, "phone": true, "address": false}
  add column if not exists nap_error      text check (nap_error is null or length(nap_error) <= 300),
  add column if not exists nap_checked_at timestamptz;

-- ------------------------------------------------------- ingest (service role)
-- p: {account_name, location_name, title, primary_phone, address, website_uri, maps_uri, place_id, average_rating, total_reviews}
create or replace function public.record_gbp_profile(p jsonb) returns void
language sql set search_path = public as $$
  insert into public.gbp_profile (account_name, location_name, title, primary_phone, address, website_uri, maps_uri, place_id,
                                  average_rating, total_reviews, fetched_at)
  values (p->>'account_name', p->>'location_name', p->>'title', p->>'primary_phone', p->>'address', p->>'website_uri',
          p->>'maps_uri', p->>'place_id', (p->>'average_rating')::numeric, (p->>'total_reviews')::int, now())
  on conflict (company_id) do update set
    account_name = excluded.account_name, location_name = excluded.location_name, title = excluded.title,
    primary_phone = excluded.primary_phone, address = excluded.address, website_uri = excluded.website_uri,
    maps_uri = excluded.maps_uri, place_id = excluded.place_id,
    average_rating = coalesce(excluded.average_rating, gbp_profile.average_rating),
    total_reviews = coalesce(excluded.total_reviews, gbp_profile.total_reviews), fetched_at = now()
$$;

-- rows: [{date, metric, value}]. Upserts, so re-importing a day replaces it.
create or replace function public.ingest_gbp_metrics(p_rows jsonb) returns integer
language plpgsql set search_path = public as $$
declare v_count integer := 0;
begin
  if p_rows is null or jsonb_array_length(p_rows) = 0 then return 0; end if;
  insert into public.gbp_daily_metrics (date, metric, value)
  select (x->>'date')::date, x->>'metric', max(greatest(coalesce((x->>'value')::bigint, 0), 0))
    from jsonb_array_elements(p_rows) x
   group by 1, 2
  on conflict (company_id, date, metric) do update set value = excluded.value;
  get diagnostics v_count = row_count;
  return v_count;
end $$;

-- rows: [{review_id, star_rating, comment, reviewer_name, create_time, update_time, reply_comment, reply_time}].
-- p_complete: the rows are every review Google returned, so reviews missing from them are marked removed.
create or replace function public.ingest_gbp_reviews(p_rows jsonb, p_complete boolean default false) returns integer
language plpgsql set search_path = public as $$
declare v_count integer := 0;
begin
  p_rows := coalesce(p_rows, '[]'::jsonb);
  insert into public.gbp_reviews (review_id, star_rating, comment, reviewer_name, create_time, update_time, reply_comment, reply_time, removed_at, last_seen_at)
  select distinct on (x->>'review_id') x->>'review_id', (x->>'star_rating')::smallint, x->>'comment', x->>'reviewer_name',
         (x->>'create_time')::timestamptz, (x->>'update_time')::timestamptz, x->>'reply_comment', (x->>'reply_time')::timestamptz, null, now()
    from jsonb_array_elements(p_rows) x
   where nullif(x->>'review_id', '') is not null and x->>'create_time' is not null
  on conflict (company_id, review_id) do update set
    star_rating = excluded.star_rating, comment = excluded.comment, reviewer_name = excluded.reviewer_name,
    create_time = excluded.create_time, update_time = excluded.update_time, reply_comment = excluded.reply_comment,
    reply_time = excluded.reply_time, removed_at = null, last_seen_at = now();
  get diagnostics v_count = row_count;
  if p_complete then
    update public.gbp_reviews r set removed_at = now()
     where r.company_id = public.default_company_id() and r.removed_at is null
       and not exists (select 1 from jsonb_array_elements(p_rows) x where x->>'review_id' = r.review_id);
  end if;
  return v_count;
end $$;

-- rows: [{post_name, summary, topic_type, state, create_time, update_time, search_url}]
create or replace function public.ingest_gbp_posts(p_rows jsonb, p_complete boolean default false) returns integer
language plpgsql set search_path = public as $$
declare v_count integer := 0;
begin
  p_rows := coalesce(p_rows, '[]'::jsonb);
  insert into public.gbp_posts (post_name, summary, topic_type, state, create_time, update_time, search_url, removed_at, last_seen_at)
  select distinct on (x->>'post_name') x->>'post_name', left(x->>'summary', 3000), x->>'topic_type', x->>'state',
         (x->>'create_time')::timestamptz, (x->>'update_time')::timestamptz, x->>'search_url', null, now()
    from jsonb_array_elements(p_rows) x
   where nullif(x->>'post_name', '') is not null
  on conflict (company_id, post_name) do update set
    summary = excluded.summary, topic_type = excluded.topic_type, state = excluded.state, create_time = excluded.create_time,
    update_time = excluded.update_time, search_url = excluded.search_url, removed_at = null, last_seen_at = now();
  get diagnostics v_count = row_count;
  if p_complete then
    update public.gbp_posts g set removed_at = now()
     where g.company_id = public.default_company_id() and g.removed_at is null
       and not exists (select 1 from jsonb_array_elements(p_rows) x where x->>'post_name' = g.post_name);
  end if;
  return v_count;
end $$;

create or replace function public.gbp_metrics_range() returns jsonb
language sql stable set search_path = public as $$
  select jsonb_build_object('first', min(date), 'last', max(date)) from public.gbp_daily_metrics where company_id = public.default_company_id()
$$;

-- nap_check result for one citation.
create or replace function public.record_nap_check(p_id uuid, p_status text, p_found jsonb, p_error text) returns void
language sql set search_path = public as $$
  update public.citation_sources
     set nap_status = p_status, nap_found = p_found, nap_error = left(p_error, 300), nap_checked_at = now()
   where id = p_id and company_id = public.default_company_id()
$$;

-- ------------------------------------------------------------ read (signed in)
-- Actions and views in the period and the one before; reviews and posts.
create or replace function public.gbp_overview(p_from date, p_to date) returns jsonb
language sql stable set search_path = public as $$
  with m as (
    select metric,
           coalesce(sum(value) filter (where date between p_from and p_to), 0) as cur,
           sum(value) filter (where date between p_from - (p_to - p_from + 1) and p_from - 1) as prev
      from public.gbp_daily_metrics
     where company_id = public.default_company_id() and date between p_from - (p_to - p_from + 1) and p_to
     group by metric
  ), r as (select * from public.gbp_reviews where company_id = public.default_company_id() and removed_at is null),
  rp as (select * from r where create_time::date between p_from and p_to),
  po as (select * from public.gbp_posts where company_id = public.default_company_id() and removed_at is null)
  select jsonb_build_object(
    'metrics', coalesce((select jsonb_object_agg(metric, jsonb_build_object('cur', cur, 'prev', prev)) from m), '{}'::jsonb),
    'metrics_last', (select max(date) from public.gbp_daily_metrics where company_id = public.default_company_id()),
    'reviews', jsonb_build_object(
      'total', (select count(*) from r),
      'average', (select round(avg(star_rating), 2) from r),
      'replied', (select count(*) from r where reply_comment is not null),
      'unanswered', (select count(*) from r where reply_comment is null),
      'period_new', (select count(*) from rp),
      'period_average', (select round(avg(star_rating), 2) from rp),
      'period_replied', (select count(*) from rp where reply_comment is not null),
      'median_reply_hours', (select round((percentile_cont(0.5) within group (order by extract(epoch from reply_time - create_time) / 3600))::numeric, 1)
                               from r where reply_time is not null and reply_time >= create_time),
      'by_stars', coalesce((select jsonb_object_agg(star_rating, n) from (select star_rating, count(*) n from r where star_rating is not null group by 1) x), '{}'::jsonb)),
    'posts', jsonb_build_object(
      'total', (select count(*) from po),
      'period', (select count(*) from po where create_time::date between p_from and p_to),
      'last_post', (select max(create_time) from po)))
$$;

create or replace function public.gbp_metric_series(p_from date, p_to date)
returns table (date date, calls bigint, directions bigint, website bigint, views bigint)
language sql stable set search_path = public as $$
  select d::date,
         coalesce(sum(g.value) filter (where g.metric = 'CALL_CLICKS'), 0)::bigint,
         coalesce(sum(g.value) filter (where g.metric = 'BUSINESS_DIRECTION_REQUESTS'), 0)::bigint,
         coalesce(sum(g.value) filter (where g.metric = 'WEBSITE_CLICKS'), 0)::bigint,
         coalesce(sum(g.value) filter (where g.metric like 'BUSINESS_IMPRESSIONS_%'), 0)::bigint
    from generate_series(p_from, p_to, interval '1 day') d
    left join public.gbp_daily_metrics g on g.date = d::date and g.company_id = public.default_company_id()
   group by 1 order by 1
$$;

-- ------------------------------------------------------------------- grants
revoke execute on function public.record_gbp_profile(jsonb) from public, anon, authenticated;
revoke execute on function public.ingest_gbp_metrics(jsonb) from public, anon, authenticated;
revoke execute on function public.ingest_gbp_reviews(jsonb, boolean) from public, anon, authenticated;
revoke execute on function public.ingest_gbp_posts(jsonb, boolean) from public, anon, authenticated;
revoke execute on function public.record_nap_check(uuid, text, jsonb, text) from public, anon, authenticated;
grant  execute on function public.record_gbp_profile(jsonb) to service_role;
grant  execute on function public.ingest_gbp_metrics(jsonb) to service_role;
grant  execute on function public.ingest_gbp_reviews(jsonb, boolean) to service_role;
grant  execute on function public.ingest_gbp_posts(jsonb, boolean) to service_role;
grant  execute on function public.record_nap_check(uuid, text, jsonb, text) to service_role;
revoke execute on function public.gbp_metrics_range() from public, anon;
revoke execute on function public.gbp_overview(date, date) from public, anon;
revoke execute on function public.gbp_metric_series(date, date) from public, anon;
grant  execute on function public.gbp_metrics_range() to authenticated, service_role;
grant  execute on function public.gbp_overview(date, date) to authenticated, service_role;
grant  execute on function public.gbp_metric_series(date, date) to authenticated, service_role;

-- usage tracking for the new provider
alter table public.api_usage drop constraint api_usage_provider_check;
alter table public.api_usage add constraint api_usage_provider_check check (provider in
  ('anthropic','moz','serper','google_gsc','google_ga4','google_psi','github','resend','google_ads','google_gbp'));

-- ----------------------------------------------------------------- schedules
-- Start disabled, like every task: an admin switches them on once the Business Profile access is configured.
insert into public.scheduled_tasks (task_key, module, description, schedule) values
  ('gbp_sync',  'local_seo', 'Google Business Profile calls, directions, website clicks, reviews and posts (06:15 Dubai)', '15 2 * * *'),
  ('nap_check', 'local_seo', 'NAP consistency check of directory listings (Tue 10:00 Dubai)', '0 6 * * 2')
on conflict (company_id, task_key) do nothing;
