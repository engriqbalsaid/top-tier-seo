-- Top Tier SEO, phase 3: keyword rankings, Moz authority and backlinks, competitors, link gap, cannibalization.
-- Additive only. Facts are written by the scheduled runner (service role) through ingest_* functions;
-- people manage keywords, competitors, link opportunities and cannibalization decisions (RLS).

-- ------------------------------------------------------------------- rankings
-- Daily SERP positions from a search API (Dubai, Google UAE). Search Console positions are computed
-- from gsc_daily_query instead, so they are not stored here. position NULL = not in the top 100.
create table public.keyword_rank_history (
  keyword_id    uuid not null references public.seo_keywords(id) on delete cascade,
  checked_on    date not null,
  source        text not null default 'serper' check (source in ('serper')),
  device        text not null default 'desktop' check (device in ('desktop','mobile')),
  position      integer check (position is null or position between 1 and 100),
  ranking_url   text,
  page_id       uuid references public.seo_pages(id) on delete set null,
  serp_features text[] not null default '{}',
  primary key (keyword_id, checked_on, source, device)
);
create index keyword_rank_date_idx on public.keyword_rank_history (checked_on);

create table public.competitor_keyword_positions (
  competitor_id uuid not null references public.competitors(id) on delete cascade,
  keyword_id    uuid not null references public.seo_keywords(id) on delete cascade,
  checked_on    date not null,
  device        text not null default 'desktop' check (device in ('desktop','mobile')),
  position      integer not null check (position between 1 and 100),
  url           text,
  primary key (competitor_id, keyword_id, checked_on, device)
);
create index competitor_positions_kw_idx on public.competitor_keyword_positions (keyword_id, checked_on);

-- ------------------------------------------------------------ authority (Moz)
create table public.domain_metrics_history (
  company_id           uuid not null default public.default_company_id() references public.companies(id),
  domain               text not null,
  snapshot_date        date not null,
  domain_authority     numeric(5,2),
  page_authority       numeric(5,2),
  spam_score           numeric(5,2),
  linking_root_domains integer,
  external_links       bigint,
  raw                  jsonb not null default '{}'::jsonb,
  primary key (company_id, domain, snapshot_date)
);

-- Domains linking to our site. lost_on is set only from a complete list (never from a truncated one).
create table public.referring_domains (
  id               uuid primary key default gen_random_uuid(),
  company_id       uuid not null default public.default_company_id() references public.companies(id),
  domain           text not null,
  domain_authority numeric(5,2),
  spam_score       numeric(5,2),
  links_count      integer,
  first_seen_on    date not null,
  last_seen_on     date not null,
  lost_on          date,
  constraint referring_domains_unique unique (company_id, domain)
);
create index referring_domains_live_idx on public.referring_domains (company_id, domain_authority desc nulls last) where lost_on is null;

create table public.competitor_linking_domains (
  competitor_id    uuid not null references public.competitors(id) on delete cascade,
  domain           text not null,
  domain_authority numeric(5,2),
  spam_score       numeric(5,2),
  last_seen_on     date not null,
  primary key (competitor_id, domain)
);
create index competitor_linking_domain_idx on public.competitor_linking_domains (domain);

-- People's decisions on link-gap domains.
create table public.backlink_opportunities (
  id         uuid primary key default gen_random_uuid(),
  company_id uuid not null default public.default_company_id() references public.companies(id),
  domain     text not null check (domain = lower(domain)),
  status     text not null default 'new' check (status in ('new','contacting','won','rejected')),
  notes      text check (notes is null or length(notes) <= 2000),
  updated_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint backlink_opportunities_unique unique (company_id, domain)
);
create trigger trg_backlink_opportunities_updated before update on public.backlink_opportunities
  for each row execute function public.set_updated_at();

-- Queries where several pages competing is intended (e.g. a service page and its area page) are dismissed.
create table public.cannibalization_dismissals (
  company_id   uuid not null default public.default_company_id() references public.companies(id),
  query_id     uuid not null references public.gsc_queries(id) on delete cascade,
  note         text check (note is null or length(note) <= 500),
  dismissed_by uuid references public.profiles(id) on delete set null,
  dismissed_at timestamptz not null default now(),
  primary key (company_id, query_id)
);

-- ------------------------------------------------------------------- RLS
alter table public.keyword_rank_history         enable row level security;
alter table public.competitor_keyword_positions enable row level security;
alter table public.domain_metrics_history       enable row level security;
alter table public.referring_domains            enable row level security;
alter table public.competitor_linking_domains   enable row level security;
alter table public.backlink_opportunities       enable row level security;
alter table public.cannibalization_dismissals   enable row level security;

create policy rank_read        on public.keyword_rank_history         for select to authenticated using (public.app_role() is not null);
create policy comp_pos_read    on public.competitor_keyword_positions for select to authenticated using (public.app_role() is not null);
create policy dm_read          on public.domain_metrics_history       for select to authenticated using (public.app_role() is not null);
create policy refdom_read      on public.referring_domains            for select to authenticated using (public.app_role() is not null);
create policy comp_ld_read     on public.competitor_linking_domains   for select to authenticated using (public.app_role() is not null);
create policy opp_read         on public.backlink_opportunities       for select to authenticated using (public.app_role() is not null);
create policy dismiss_read     on public.cannibalization_dismissals   for select to authenticated using (public.app_role() is not null);

create policy opp_insert     on public.backlink_opportunities for insert to authenticated with check (public.app_role() in ('admin','editor'));
create policy opp_update     on public.backlink_opportunities for update to authenticated
  using (public.app_role() in ('admin','editor')) with check (public.app_role() in ('admin','editor'));
create policy opp_delete     on public.backlink_opportunities for delete to authenticated using (public.app_role() = 'admin');
create policy dismiss_insert on public.cannibalization_dismissals for insert to authenticated with check (public.app_role() in ('admin','editor'));
create policy dismiss_delete on public.cannibalization_dismissals for delete to authenticated using (public.app_role() in ('admin','editor'));

-- ================================================================== ingest (service role)

-- [{domain, snapshot_date, domain_authority, page_authority, spam_score, linking_root_domains, external_links, raw}]
create or replace function public.ingest_domain_metrics(p_rows jsonb) returns integer
language plpgsql set search_path = public as $$
declare n integer;
begin
  insert into public.domain_metrics_history (domain, snapshot_date, domain_authority, page_authority, spam_score,
                                             linking_root_domains, external_links, raw)
  select distinct on (lower(r->>'domain'), (r->>'snapshot_date')::date)
         lower(r->>'domain'), (r->>'snapshot_date')::date, (r->>'domain_authority')::numeric, (r->>'page_authority')::numeric,
         (r->>'spam_score')::numeric, (r->>'linking_root_domains')::numeric::int, (r->>'external_links')::numeric::bigint,
         coalesce(r->'raw', '{}'::jsonb)
    from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) r
   where r->>'domain' is not null
  on conflict (company_id, domain, snapshot_date) do update
     set domain_authority = excluded.domain_authority, page_authority = excluded.page_authority,
         spam_score = excluded.spam_score, linking_root_domains = excluded.linking_root_domains,
         external_links = excluded.external_links, raw = excluded.raw;
  get diagnostics n = row_count;
  return n;
end $$;

-- Our referring domains: [{domain, domain_authority, spam_score, links_count}].
-- p_complete = the list was fetched in full: only then are domains missing from it marked lost.
create or replace function public.ingest_referring_domains(p_rows jsonb, p_snapshot date, p_complete boolean) returns jsonb
language plpgsql set search_path = public as $$
declare v_new int; v_lost int := 0; v_seen int;
begin
  create temp table _d on commit drop as
  select distinct on (lower(r->>'domain')) lower(r->>'domain') as domain, (r->>'domain_authority')::numeric as da,
         (r->>'spam_score')::numeric as ss, (r->>'links_count')::numeric::int as links
    from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) r where r->>'domain' is not null;
  select count(*) into v_seen from _d;

  select count(*) into v_new from _d d
   where not exists (select 1 from public.referring_domains x where x.company_id = public.default_company_id() and x.domain = d.domain);

  insert into public.referring_domains (domain, domain_authority, spam_score, links_count, first_seen_on, last_seen_on)
  select domain, da, ss, links, p_snapshot, p_snapshot from _d
  on conflict (company_id, domain) do update
     set domain_authority = excluded.domain_authority, spam_score = excluded.spam_score, links_count = excluded.links_count,
         last_seen_on = greatest(public.referring_domains.last_seen_on, excluded.last_seen_on), lost_on = null;

  if p_complete and v_seen > 0 then
    update public.referring_domains r set lost_on = p_snapshot
     where r.company_id = public.default_company_id() and r.lost_on is null and r.last_seen_on < p_snapshot
       and not exists (select 1 from _d d where d.domain = r.domain);
    get diagnostics v_lost = row_count;
  end if;
  drop table _d;
  return jsonb_build_object('seen', v_seen, 'new', v_new, 'lost', v_lost);
end $$;

-- A competitor's linking domains: [{domain, domain_authority, spam_score}].
create or replace function public.ingest_competitor_linking_domains(p_competitor_id uuid, p_rows jsonb, p_snapshot date) returns integer
language plpgsql set search_path = public as $$
declare n integer;
begin
  insert into public.competitor_linking_domains (competitor_id, domain, domain_authority, spam_score, last_seen_on)
  select distinct on (lower(r->>'domain')) p_competitor_id, lower(r->>'domain'), (r->>'domain_authority')::numeric,
         (r->>'spam_score')::numeric, p_snapshot
    from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) r where r->>'domain' is not null
  on conflict (competitor_id, domain) do update
     set domain_authority = excluded.domain_authority, spam_score = excluded.spam_score, last_seen_on = excluded.last_seen_on;
  get diagnostics n = row_count;
  return n;
end $$;

-- [{keyword_id, search_volume, difficulty, cpc_usd, locale}]: locale is the Moz market the figures are for (e.g. en-US)
create or replace function public.ingest_keyword_metrics(p_rows jsonb) returns integer
language plpgsql set search_path = public as $$
declare n integer;
begin
  update public.seo_keywords k
     set search_volume = (r->>'search_volume')::numeric::int,
         difficulty = least(greatest((r->>'difficulty')::numeric, 0), 100),
         cpc_usd = coalesce((r->>'cpc_usd')::numeric, k.cpc_usd),
         metrics_source = 'moz' || coalesce(':' || nullif(r->>'locale', ''), ''), metrics_updated_at = now()
    from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) r
   where k.id = (r->>'keyword_id')::uuid;
  get diagnostics n = row_count;
  return n;
end $$;

-- [{keyword_id, checked_on, device, position, ranking_url, serp_features[], competitors: [{competitor_id, position, url}]}]
create or replace function public.ingest_rankings(p_rows jsonb) returns integer
language plpgsql set search_path = public as $$
declare n integer;
begin
  insert into public.keyword_rank_history (keyword_id, checked_on, device, position, ranking_url, page_id, serp_features)
  select (r->>'keyword_id')::uuid, (r->>'checked_on')::date, coalesce(r->>'device', 'desktop'),
         (r->>'position')::int, r->>'ranking_url',
         (select p.id from public.seo_pages p where p.company_id = public.default_company_id() and p.url = r->>'ranking_url'),
         coalesce((select array_agg(x) from jsonb_array_elements_text(r->'serp_features') x), '{}')
    from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) r
  on conflict (keyword_id, checked_on, source, device) do update
     set position = excluded.position, ranking_url = excluded.ranking_url, page_id = excluded.page_id, serp_features = excluded.serp_features;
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

-- ================================================================== reporting (signed-in users)

-- Keyword library with Search Console figures for [p_from, p_to] and the latest SERP position.
create or replace function public.keyword_overview(p_from date, p_to date)
returns table (id uuid, keyword text, locale text, intent text, cluster text, tracked boolean, source text,
               target_page_id uuid, target_path text, search_volume integer, difficulty numeric,
               gsc_clicks bigint, gsc_impressions bigint, gsc_position numeric,
               rank integer, rank_checked_on date, rank_prev integer, ranking_url text)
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
         l.position, l.checked_on, pv.position, l.ranking_url
    from public.seo_keywords k
    left join public.seo_pages p on p.id = k.target_page_id
    left join gsc g on lower(g.query) = k.normalized
    left join latest l on l.keyword_id = k.id
    left join prev pv on pv.keyword_id = k.id
   order by k.tracked desc, coalesce(g.impressions, 0) desc, k.keyword
$$;

-- Daily SERP position and Search Console position for one keyword.
create or replace function public.keyword_rank_series(p_keyword_id uuid, p_from date, p_to date)
returns table (date date, serp_position integer, gsc_position numeric, gsc_clicks bigint, gsc_impressions bigint)
language sql stable set search_path = public as $$
  select d::date,
         (select h.position from public.keyword_rank_history h where h.keyword_id = p_keyword_id and h.checked_on = d::date and h.device = 'desktop'),
         g.position, g.clicks, g.impressions
    from generate_series(p_from, p_to, interval '1 day') d
    left join lateral (
      select round(sum(x.position * x.impressions) / nullif(sum(x.impressions), 0), 1) as position,
             sum(x.clicks)::bigint as clicks, sum(x.impressions)::bigint as impressions
        from public.gsc_daily_query x join public.gsc_queries q on q.id = x.query_id
        join public.seo_keywords k on k.id = p_keyword_id and lower(q.query) = k.normalized
       where x.date = d::date
    ) g on true
   order by 1
$$;

-- Queries where two or more pages of the query's language each take a meaningful share of impressions.
create or replace function public.cannibalization_candidates(p_from date, p_to date, p_min_impressions int default 50, p_min_share numeric default 0.1)
returns table (query_id uuid, query text, locale text, impressions bigint, clicks bigint, page_count integer,
               top_share numeric, severity integer, pages jsonb, dismissed boolean, dismissal_note text)
language sql stable set search_path = public as $$
  with per_page as (
    select d.query_id, d.page_id, sum(d.impressions)::bigint as impressions, sum(d.clicks)::bigint as clicks,
           round(sum(d.position * d.impressions) / nullif(sum(d.impressions), 0), 1) as position
      from public.gsc_daily_query_page d
      join public.gsc_queries q on q.id = d.query_id
      join public.seo_pages p on p.id = d.page_id and p.locale = q.locale
     where d.date between p_from and p_to
     group by d.query_id, d.page_id
  ), totals as (
    select query_id, sum(impressions) as impressions, sum(clicks) as clicks from per_page group by query_id
  ), shares as (
    select pp.*, pp.impressions::numeric / nullif(t.impressions, 0) as share from per_page pp join totals t using (query_id)
  ), competing as (
    select query_id, count(*) filter (where share >= p_min_share) as n, max(share) as top_share from shares group by query_id
  )
  select q.id, q.query, q.locale, t.impressions::bigint, t.clicks::bigint, c.n::int, round(c.top_share, 3),
         -- 0-100: how evenly impressions are split (100 = perfectly split) weighted up for larger queries
         least(100, round((1 - c.top_share) * 200 * least(1, log(greatest(t.impressions, 1)) / 3)))::int,
         (select jsonb_agg(jsonb_build_object('page_id', s.page_id, 'path', p.path, 'url', p.url, 'impressions', s.impressions,
                                              'clicks', s.clicks, 'position', s.position, 'share', round(s.share, 3))
                           order by s.impressions desc)
            from shares s join public.seo_pages p on p.id = s.page_id
           where s.query_id = q.id and s.share >= p_min_share),
         dm.query_id is not null, dm.note
    from competing c
    join totals t using (query_id)
    join public.gsc_queries q on q.id = c.query_id
    left join public.cannibalization_dismissals dm on dm.query_id = q.id
   where c.n >= 2 and t.impressions >= p_min_impressions
   order by dm.query_id is not null, 8 desc, t.impressions desc
$$;

create or replace function public.backlink_overview(p_domain text) returns jsonb
language sql stable set search_path = public as $$
  with m as (
    select * from public.domain_metrics_history where domain = lower(p_domain) order by snapshot_date desc limit 2
  )
  select jsonb_build_object(
    'latest',   (select to_jsonb(x) - 'raw' - 'company_id' from (select * from m order by snapshot_date desc limit 1) x),
    'previous', (select to_jsonb(x) - 'raw' - 'company_id' from (select * from m order by snapshot_date desc offset 1 limit 1) x),
    'live',     (select count(*) from public.referring_domains where lost_on is null),
    'new_30d',  (select count(*) from public.referring_domains where lost_on is null and first_seen_on > current_date - 30),
    'lost_30d', (select count(*) from public.referring_domains where lost_on > current_date - 30),
    'spammy',   (select count(*) from public.referring_domains where lost_on is null and spam_score >= 30))
$$;

create or replace function public.domain_metrics_series(p_domain text)
returns table (snapshot_date date, domain_authority numeric, linking_root_domains integer, spam_score numeric)
language sql stable set search_path = public as $$
  select snapshot_date, domain_authority, linking_root_domains, spam_score
    from public.domain_metrics_history where domain = lower(p_domain) order by snapshot_date
$$;

-- Domains linking to at least p_min competitors but not to us: the link gap.
create or replace function public.link_gap(p_min_competitors int default 2, p_limit int default 200)
returns table (domain text, competitor_count integer, competitors text[], domain_authority numeric, spam_score numeric,
               status text, notes text)
language sql stable set search_path = public as $$
  select l.domain, count(distinct l.competitor_id)::int, array_agg(distinct c.domain order by c.domain),
         max(l.domain_authority), max(l.spam_score), coalesce(o.status, 'new'), o.notes
    from public.competitor_linking_domains l
    join public.competitors c on c.id = l.competitor_id and c.active
    left join public.backlink_opportunities o on o.domain = l.domain
   where not exists (select 1 from public.referring_domains r where r.domain = l.domain and r.lost_on is null)
   group by l.domain, o.status, o.notes
  having count(distinct l.competitor_id) >= least(p_min_competitors, (select count(*) from public.competitors where active))
   order by (coalesce(o.status, 'new') = 'rejected'), count(distinct l.competitor_id) desc, max(l.domain_authority) desc nulls last
   limit least(greatest(p_limit, 1), 1000)
$$;

-- Per competitor: latest authority and change, and head-to-head on tracked keywords (latest SERP check).
create or replace function public.competitor_overview()
returns table (id uuid, domain text, name text, active boolean, domain_authority numeric, da_change numeric,
               linking_root_domains integer, keywords_both integer, keywords_they_win integer, keywords_we_win integer,
               linking_domains_known integer)
language sql stable set search_path = public as $$
  with latest_day as (select max(checked_on) as d from public.keyword_rank_history),
  ours as (select keyword_id, position from public.keyword_rank_history, latest_day where checked_on = latest_day.d and device = 'desktop'),
  theirs as (select competitor_id, keyword_id, position from public.competitor_keyword_positions, latest_day where checked_on = latest_day.d and device = 'desktop')
  select c.id, c.domain, c.name, c.active, m1.domain_authority, m1.domain_authority - m2.domain_authority, m1.linking_root_domains,
         (select count(*) from theirs t join ours o using (keyword_id) where t.competitor_id = c.id and o.position is not null)::int,
         (select count(*) from theirs t left join ours o using (keyword_id) where t.competitor_id = c.id and (o.position is null or t.position < o.position))::int,
         (select count(*) from theirs t join ours o using (keyword_id) where t.competitor_id = c.id and o.position < t.position)::int,
         (select count(*) from public.competitor_linking_domains l where l.competitor_id = c.id)::int
    from public.competitors c
    left join lateral (select * from public.domain_metrics_history m where m.domain = c.domain order by snapshot_date desc limit 1) m1 on true
    left join lateral (select * from public.domain_metrics_history m where m.domain = c.domain order by snapshot_date desc offset 1 limit 1) m2 on true
   order by c.active desc, m1.domain_authority desc nulls last, c.domain
$$;

-- Moz rows used in the current calendar month (Dubai time) against the configured quota.
create or replace function public.moz_quota_status() returns jsonb
language sql stable set search_path = public as $$
  select jsonb_build_object(
    'used', coalesce((select sum(units) from public.api_usage where provider = 'moz'
                       and usage_date >= date_trunc('month', (now() at time zone 'Asia/Dubai'))::date), 0),
    'limit', (select moz_monthly_row_limit from public.seo_settings where company_id = public.default_company_id()))
$$;

-- --------------------------------------------------------------------------- grants
revoke execute on function public.ingest_domain_metrics(jsonb)                          from public, anon, authenticated;
revoke execute on function public.ingest_referring_domains(jsonb, date, boolean)        from public, anon, authenticated;
revoke execute on function public.ingest_competitor_linking_domains(uuid, jsonb, date)  from public, anon, authenticated;
revoke execute on function public.ingest_keyword_metrics(jsonb)                         from public, anon, authenticated;
revoke execute on function public.ingest_rankings(jsonb)                                from public, anon, authenticated;
grant  execute on function public.ingest_domain_metrics(jsonb)                          to service_role;
grant  execute on function public.ingest_referring_domains(jsonb, date, boolean)        to service_role;
grant  execute on function public.ingest_competitor_linking_domains(uuid, jsonb, date)  to service_role;
grant  execute on function public.ingest_keyword_metrics(jsonb)                         to service_role;
grant  execute on function public.ingest_rankings(jsonb)                                to service_role;

revoke execute on function public.keyword_overview(date, date)                              from public, anon;
revoke execute on function public.keyword_rank_series(uuid, date, date)                     from public, anon;
revoke execute on function public.cannibalization_candidates(date, date, int, numeric)      from public, anon;
revoke execute on function public.backlink_overview(text)                                   from public, anon;
revoke execute on function public.domain_metrics_series(text)                               from public, anon;
revoke execute on function public.link_gap(int, int)                                        from public, anon;
revoke execute on function public.competitor_overview()                                     from public, anon;
revoke execute on function public.moz_quota_status()                                        from public, anon;
grant  execute on function public.keyword_overview(date, date)                              to authenticated, service_role;
grant  execute on function public.keyword_rank_series(uuid, date, date)                     to authenticated, service_role;
grant  execute on function public.cannibalization_candidates(date, date, int, numeric)      to authenticated, service_role;
grant  execute on function public.backlink_overview(text)                                   to authenticated, service_role;
grant  execute on function public.domain_metrics_series(text)                               to authenticated, service_role;
grant  execute on function public.link_gap(int, int)                                        to authenticated, service_role;
grant  execute on function public.competitor_overview()                                     to authenticated, service_role;
grant  execute on function public.moz_quota_status()                                        to authenticated, service_role;
