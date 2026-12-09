-- P9: conversions (WhatsApp, call, quote form, email) per landing page and per service, and the GA4 "(not set)"
-- landing pages. Additive: ga4_daily_landing and its functions are unchanged.
--
-- ga4_daily_events holds GA4 event counts by event name, landing page (session scope) and the page the event fired
-- on (pagePath, event scope). GA4 reports landing page "(not set)" for sessions that have no page_view (for example
-- a session that timed out while the tab stayed open and restarted with a WhatsApp click). The event page is always
-- known, so those events are attributed to the page they happened on instead, and counted separately.

create table public.ga4_daily_events (
  company_id      uuid not null default public.default_company_id() references public.companies(id),
  date            date not null,
  event_name      text not null,
  landing_path    text not null,           -- decoded path, '(not set)' kept as-is
  page_path       text not null,           -- page the event fired on (decoded path)
  is_key_event    boolean not null default false,   -- marked as a key event in GA4
  landing_page_id uuid references public.seo_pages(id) on delete set null,
  page_id         uuid references public.seo_pages(id) on delete set null,
  events          numeric(14,2) not null check (events >= 0),
  primary key (company_id, date, event_name, landing_path, page_path)
);
create index ga4_events_date_idx on public.ga4_daily_events (company_id, date);
create index ga4_events_page_idx on public.ga4_daily_events (page_id, date) where page_id is not null;

-- Events in sessions whose landing page is "(not set)": shows what starts those sessions (no page_view = GA4 cannot
-- name a landing page).
create table public.ga4_daily_notset (
  company_id uuid not null default public.default_company_id() references public.companies(id),
  date       date not null,
  event_name text not null,
  events     numeric(14,2) not null check (events >= 0),
  sessions   integer not null check (sessions >= 0),
  primary key (company_id, date, event_name)
);

alter table public.ga4_daily_events enable row level security;
alter table public.ga4_daily_notset enable row level security;
create policy ga4_events_read on public.ga4_daily_events for select to authenticated using (public.app_role() is not null);
create policy ga4_notset_read on public.ga4_daily_notset for select to authenticated using (public.app_role() is not null);
-- No write policies: only the service role (scheduled runner) writes these tables.

-- Which kind of conversion an event is. One place for the website's event names (PhoneClickTracker, QuoteForm).
create or replace function public.ga4_event_kind(p_event text) returns text
language sql immutable set search_path = public as $$
  select case p_event
    when 'whatsapp_click' then 'whatsapp'
    when 'phone_click' then 'call'
    when 'form_submit' then 'quote'
    when 'webmcp_quote_request' then 'quote'
    when 'generate_lead' then 'quote'
    when 'email_click' then 'email'
    else 'other' end
$$;

-- Page id for a decoded path (same rule as ingest_ga4).
create or replace function public.ga4_page_for_path(p_path text) returns uuid
language sql stable set search_path = public as $$
  select p.id from public.seo_pages p
   where p.company_id = public.default_company_id() and p.path = p_path and p.removed_at is null
   order by p.in_sitemap desc, p.created_at limit 1
$$;

-- Rows: [{date, event_name, landing_path, page_path, is_key_event, events}]. Upserts, like ingest_ga4, so the
-- runner can send one date range in several batches.
create or replace function public.ingest_ga4_events(p_rows jsonb) returns integer
language plpgsql set search_path = public as $$
declare v_count integer := 0;
begin
  if p_rows is null or jsonb_array_length(p_rows) = 0 then return 0; end if;
  create temp table _e on commit drop as
    select (x->>'date')::date as date, coalesce(nullif(x->>'event_name', ''), '(not set)') as event_name,
           coalesce(nullif(x->>'landing_path', ''), '(not set)') as landing_path,
           coalesce(nullif(x->>'page_path', ''), '(not set)') as page_path,
           bool_or(coalesce((x->>'is_key_event')::boolean, false)) as is_key_event,
           sum(greatest(coalesce((x->>'events')::numeric, 0), 0)) as events
      from jsonb_array_elements(p_rows) x
     group by 1, 2, 3, 4;
  insert into public.ga4_daily_events (date, event_name, landing_path, page_path, is_key_event, landing_page_id, page_id, events)
  select e.date, e.event_name, e.landing_path, e.page_path, e.is_key_event,
         public.ga4_page_for_path(e.landing_path), public.ga4_page_for_path(e.page_path), e.events
    from _e e
  on conflict (company_id, date, event_name, landing_path, page_path) do update
     set is_key_event = excluded.is_key_event, landing_page_id = excluded.landing_page_id,
         page_id = excluded.page_id, events = excluded.events;
  get diagnostics v_count = row_count;
  drop table _e;
  return v_count;
end $$;

-- Rows: [{date, event_name, events, sessions}] for sessions whose landing page is "(not set)". Upserts.
create or replace function public.ingest_ga4_notset(p_rows jsonb) returns integer
language plpgsql set search_path = public as $$
declare v_count integer := 0;
begin
  if p_rows is null or jsonb_array_length(p_rows) = 0 then return 0; end if;
  create temp table _n on commit drop as
    select (x->>'date')::date as date, coalesce(nullif(x->>'event_name', ''), '(not set)') as event_name,
           sum(greatest(coalesce((x->>'events')::numeric, 0), 0)) as events,
           sum(greatest(coalesce((x->>'sessions')::numeric, 0), 0))::int as sessions
      from jsonb_array_elements(p_rows) x
     group by 1, 2;
  insert into public.ga4_daily_notset (date, event_name, events, sessions) select date, event_name, events, sessions from _n
  on conflict (company_id, date, event_name) do update set events = excluded.events, sessions = excluded.sessions;
  get diagnostics v_count = row_count;
  drop table _n;
  return v_count;
end $$;

-- Dates already imported, so the runner can backfill history in chunks like the landing-page report.
create or replace function public.ga4_events_range() returns jsonb
language sql stable set search_path = public as $$
  select jsonb_build_object('first', (select min(date) from public.ga4_daily_events where company_id = public.default_company_id()),
                            'last',  (select max(date) from public.ga4_daily_events where company_id = public.default_company_id()))
$$;

-- Conversion events in the period and the one before, by event name.
create or replace function public.ga4_key_events_summary(p_from date, p_to date)
returns table (event_name text, kind text, is_key_event boolean, events numeric, prev_events numeric, not_set_landing numeric)
language sql stable set search_path = public as $$
  select g.event_name, public.ga4_event_kind(g.event_name), bool_or(g.is_key_event),
         coalesce(sum(g.events) filter (where g.date between p_from and p_to), 0),
         coalesce(sum(g.events) filter (where g.date between p_from - (p_to - p_from + 1) and p_from - 1), 0),
         coalesce(sum(g.events) filter (where g.date between p_from and p_to and g.landing_path = '(not set)'), 0)
    from public.ga4_daily_events g
   where g.company_id = public.default_company_id() and g.date between p_from - (p_to - p_from + 1) and p_to
   group by g.event_name
   order by 4 desc, 1
$$;

-- Conversions per landing page. Events whose session has no landing page are attributed to the page they fired on
-- (counted in from_event_page). Sessions come from ga4_daily_landing for the same path (all channels).
create or replace function public.ga4_key_events_by_landing(p_from date, p_to date, p_limit int default 50)
returns table (path text, page_id uuid, locale text, whatsapp numeric, calls numeric, quotes numeric, emails numeric,
               total numeric, from_event_page numeric, sessions bigint, prev_total numeric)
language sql stable set search_path = public as $$
  with ev as (
    select case when g.landing_path = '(not set)' then g.page_path else g.landing_path end as path,
           case when g.landing_path = '(not set)' then g.page_id else g.landing_page_id end as page_id,
           g.landing_path = '(not set)' as fallback, public.ga4_event_kind(g.event_name) as kind, g.events, g.date
      from public.ga4_daily_events g
     where g.company_id = public.default_company_id() and public.ga4_event_kind(g.event_name) <> 'other'
       and g.date between p_from - (p_to - p_from + 1) and p_to
  ), agg as (
    select path, max(page_id::text)::uuid as page_id,
           coalesce(sum(events) filter (where kind = 'whatsapp' and date >= p_from), 0) as whatsapp,
           coalesce(sum(events) filter (where kind = 'call' and date >= p_from), 0) as calls,
           coalesce(sum(events) filter (where kind = 'quote' and date >= p_from), 0) as quotes,
           coalesce(sum(events) filter (where kind = 'email' and date >= p_from), 0) as emails,
           coalesce(sum(events) filter (where date >= p_from), 0) as total,
           coalesce(sum(events) filter (where fallback and date >= p_from), 0) as from_event_page,
           coalesce(sum(events) filter (where date < p_from), 0) as prev_total
      from ev group by path
  ), sess as (
    select l.landing_path, sum(l.sessions)::bigint as sessions
      from public.ga4_daily_landing l
     where l.company_id = public.default_company_id() and l.date between p_from and p_to
     group by l.landing_path
  )
  select a.path, a.page_id, p.locale, a.whatsapp, a.calls, a.quotes, a.emails, a.total, a.from_event_page,
         coalesce(s.sessions, 0), a.prev_total
    from agg a
    left join sess s on s.landing_path = a.path
    left join public.seo_pages p on p.id = a.page_id
   where a.total > 0
   order by a.total desc, coalesce(s.sessions, 0) desc, a.path
   limit least(greatest(p_limit, 1), 500)
$$;

-- The service a page belongs to: service pages are their own service; service + area pages
-- (/areas/<service>-services-<area>) belong to the service page whose slug starts with <service>; Arabic pages
-- follow their English counterpart. Other pages are grouped by type (home, area pages, blog, other).
create or replace function public.page_service_map()
returns table (page_id uuid, service_page_id uuid, group_key text)
language sql stable set search_path = public as $$
  with pages as (
    select p.id, coalesce(en.path, p.path) as en_path, coalesce(en.page_type, p.page_type) as en_type
      from public.seo_pages p
      left join public.seo_pages en on p.locale = 'ar' and en.id = p.alternate_page_id and en.locale = 'en'
     where p.company_id = public.default_company_id()
  ), svc as (
    select s.id, s.path, substring(s.path from '^/services/([^/]+)$') as slug
      from public.seo_pages s
     where s.company_id = public.default_company_id() and s.locale = 'en' and s.removed_at is null
       and s.page_type in ('service', 'sub_service') and s.path ~ '^/services/[^/]+$'
  ), mapped as (
    select pg.id, pg.en_type,
           case
             when pg.en_type in ('service', 'sub_service') then (select s.id from svc s where s.path = pg.en_path limit 1)
             when pg.en_type = 'service_area' then (
               select s.id from svc s, lateral (select substring(pg.en_path from '^/areas/(.+?)-services-') as stem) x
                where x.stem is not null and (s.slug = x.stem or s.slug like x.stem || '-%')
                order by (s.slug = x.stem) desc, length(s.slug), s.path limit 1)
           end as service_page_id
      from pages pg
  )
  select m.id, m.service_page_id,
         case when m.service_page_id is not null then 'service'
              when m.en_type = 'home' then 'home'
              when m.en_type in ('area', 'service_area') then 'area'
              when m.en_type in ('blog', 'blog_index') then 'blog'
              else 'other' end
    from mapped m
$$;

-- Conversions per service, by the page the event fired on (a WhatsApp tap on an AC cleaning page counts for AC
-- cleaning, whatever page the visit started on).
create or replace function public.ga4_key_events_by_service(p_from date, p_to date)
returns table (group_key text, service_page_id uuid, path text, title text, whatsapp numeric, calls numeric,
               quotes numeric, emails numeric, total numeric, prev_total numeric, pages bigint)
language sql stable set search_path = public as $$
  with ev as (
    select coalesce(m.group_key, 'other') as group_key, m.service_page_id, g.page_id,
           public.ga4_event_kind(g.event_name) as kind, g.events, g.date
      from public.ga4_daily_events g
      left join public.page_service_map() m on m.page_id = g.page_id
     where g.company_id = public.default_company_id() and public.ga4_event_kind(g.event_name) <> 'other'
       and g.date between p_from - (p_to - p_from + 1) and p_to
  ), agg as (
    select group_key, service_page_id,
           coalesce(sum(events) filter (where kind = 'whatsapp' and date >= p_from), 0) as whatsapp,
           coalesce(sum(events) filter (where kind = 'call' and date >= p_from), 0) as calls,
           coalesce(sum(events) filter (where kind = 'quote' and date >= p_from), 0) as quotes,
           coalesce(sum(events) filter (where kind = 'email' and date >= p_from), 0) as emails,
           coalesce(sum(events) filter (where date >= p_from), 0) as total,
           coalesce(sum(events) filter (where date < p_from), 0) as prev_total,
           count(distinct page_id) filter (where date >= p_from and events > 0) as pages
      from ev group by group_key, service_page_id
  )
  select a.group_key, a.service_page_id, s.path, coalesce(nullif(s.h1, ''), nullif(s.title, ''), s.path),
         a.whatsapp, a.calls, a.quotes, a.emails, a.total, a.prev_total, a.pages
    from agg a left join public.seo_pages s on s.id = a.service_page_id
   where a.total > 0 or a.prev_total > 0
   order by a.total desc, a.prev_total desc, 4
$$;

-- "(not set)" landing pages: their share of sessions and the events seen in those sessions.
create or replace function public.ga4_notset_overview(p_from date, p_to date) returns jsonb
language sql stable set search_path = public as $$
  select jsonb_build_object(
    'sessions', coalesce((select sum(sessions) from public.ga4_daily_landing
                           where company_id = public.default_company_id() and date between p_from and p_to), 0),
    'not_set_sessions', coalesce((select sum(sessions) from public.ga4_daily_landing
                                   where company_id = public.default_company_id() and date between p_from and p_to
                                     and landing_path = '(not set)'), 0),
    'events', coalesce((select jsonb_agg(jsonb_build_object('event_name', event_name, 'events', events, 'sessions', sessions)
                                         order by sessions desc, events desc)
                          from (select event_name, sum(events) as events, sum(sessions)::bigint as sessions
                                  from public.ga4_daily_notset
                                 where company_id = public.default_company_id() and date between p_from and p_to
                                 group by event_name) x), '[]'::jsonb),
    'diagnosed', exists (select 1 from public.ga4_daily_notset
                          where company_id = public.default_company_id() and date between p_from and p_to))
$$;

revoke execute on function public.ingest_ga4_events(jsonb) from public, anon, authenticated;
revoke execute on function public.ingest_ga4_notset(jsonb) from public, anon, authenticated;
revoke execute on function public.ga4_page_for_path(text) from public, anon, authenticated;
grant  execute on function public.ingest_ga4_events(jsonb) to service_role;
grant  execute on function public.ingest_ga4_notset(jsonb) to service_role;
grant  execute on function public.ga4_page_for_path(text) to service_role;

revoke execute on function public.ga4_events_range() from public, anon;
revoke execute on function public.ga4_key_events_summary(date, date) from public, anon;
revoke execute on function public.ga4_key_events_by_landing(date, date, int) from public, anon;
revoke execute on function public.page_service_map() from public, anon;
revoke execute on function public.ga4_key_events_by_service(date, date) from public, anon;
revoke execute on function public.ga4_notset_overview(date, date) from public, anon;
grant  execute on function public.ga4_event_kind(text) to authenticated, service_role;
grant  execute on function public.ga4_events_range() to authenticated, service_role;
grant  execute on function public.ga4_key_events_summary(date, date) to authenticated, service_role;
grant  execute on function public.ga4_key_events_by_landing(date, date, int) to authenticated, service_role;
grant  execute on function public.page_service_map() to authenticated, service_role;
grant  execute on function public.ga4_key_events_by_service(date, date) to authenticated, service_role;
grant  execute on function public.ga4_notset_overview(date, date) to authenticated, service_role;
