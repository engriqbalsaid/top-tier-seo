-- Competitors found automatically from Google's results. Additive.
--
-- * serp_results: the daily Dubai rank check (Serper, desktop) already downloads Google's top 30 for every tracked
--   keyword; it now keeps every result (URL, domain, title, snippet), not only ours and the listed competitors'.
--   Kept for 120 days. ACTUAL results as Google showed them in Dubai on that day.
-- * competitor_candidates: domains that rank above our page on tracked keywords where we rank (latest check of
--   each keyword in the last p_days). Directories and social sites are flagged, not treated as competitors.
-- * auto_add_competitors (runner only): adds the strongest candidates as competitors (source 'auto') up to a cap,
--   and fills in their positions from the stored results so the head-to-head counts are right straight away.
-- * competitor_ignored_domains: domains people ruled out; they are never added automatically. Ignoring a
--   competitor pauses it; nothing is deleted (its positions and linking domains are kept).

-- ------------------------------------------------------------------ competitors: where they came from
alter table public.competitors
  add column source   text not null default 'manual' check (source in ('manual','auto')),
  add column found_at timestamptz;

-- ------------------------------------------------------------------ every result of the daily check
create table public.serp_results (
  keyword_id uuid not null references public.seo_keywords(id) on delete cascade,
  checked_on date not null,
  device     text not null default 'desktop' check (device in ('desktop','mobile')),
  position   integer not null check (position between 1 and 100),
  url        text not null check (length(url) between 8 and 2000),
  domain     text not null check (domain = lower(domain) and length(domain) between 3 and 255),
  title      text check (title is null or length(title) <= 300),
  snippet    text check (snippet is null or length(snippet) <= 600),
  own        boolean not null default false,
  primary key (keyword_id, checked_on, device, position)
);
create index serp_results_date_idx on public.serp_results (checked_on);
create index serp_results_domain_idx on public.serp_results (domain, checked_on);
alter table public.serp_results enable row level security;
create policy serp_results_read on public.serp_results for select to authenticated using (public.app_role() is not null);
-- no write policies: only the runner (service role) writes, through ingest_rankings

-- ------------------------------------------------------------------ domains people ruled out
create table public.competitor_ignored_domains (
  company_id uuid not null default public.default_company_id() references public.companies(id),
  domain     text not null check (domain = lower(domain) and domain !~ '^www\.' and domain ~ '^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$'),
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  primary key (company_id, domain)
);
alter table public.competitor_ignored_domains enable row level security;
create policy comp_ignored_read   on public.competitor_ignored_domains for select to authenticated using (public.app_role() is not null);
create policy comp_ignored_insert on public.competitor_ignored_domains for insert to authenticated
  with check (public.app_role() in ('admin','editor'));
create policy comp_ignored_delete on public.competitor_ignored_domains for delete to authenticated
  using (public.app_role() in ('admin','editor'));

-- ------------------------------------------------------------------ directories and social sites
-- Sites that list many businesses or host user content. They often rank above service pages but are not a
-- business you compete with, so they are shown separately and never added automatically.
create or replace function public.is_directory_domain(p_domain text) returns boolean
language sql immutable set search_path = public as $$
  select exists (
    select 1 from unnest(array[
      'facebook.com','instagram.com','youtube.com','linkedin.com','twitter.com','x.com','tiktok.com','pinterest.com',
      'reddit.com','quora.com','medium.com','wikipedia.org','yelp.com','tripadvisor.com','trustpilot.com',
      'google.com','google.ae','bing.com','apple.com','amazon.com','amazon.ae','noon.com',
      'dubizzle.com','bayut.com','propertyfinder.ae','yellowpages-uae.com','2gis.ae','connect.ae','indeed.com','glassdoor.com',
      'gov.ae','gov'
    ]) d
    where lower(p_domain) = d or lower(p_domain) like '%.' || d
  )
$$;

-- ------------------------------------------------------------------ ingest: same signature, plus results[]
-- [{keyword_id, checked_on, device, position, ranking_url, serp_features[], local_pack_shown, local_pack_position,
--   local_pack_top[], competitors: [{competitor_id, position, url}],
--   results: [{position, url, domain, title, snippet, own}]}]
-- A row with a results key replaces that keyword's stored results for the day. Results older than 120 days are removed.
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

  delete from public.serp_results s
   using jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) r
   where r ? 'results' and s.keyword_id = (r->>'keyword_id')::uuid and s.checked_on = (r->>'checked_on')::date
     and s.device = coalesce(r->>'device', 'desktop');
  insert into public.serp_results (keyword_id, checked_on, device, position, url, domain, title, snippet, own)
  select distinct on ((r->>'keyword_id')::uuid, (r->>'checked_on')::date, coalesce(r->>'device', 'desktop'), (x->>'position')::int)
         (r->>'keyword_id')::uuid, (r->>'checked_on')::date, coalesce(r->>'device', 'desktop'), (x->>'position')::int,
         left(x->>'url', 2000), lower(x->>'domain'), nullif(left(x->>'title', 300), ''), nullif(left(x->>'snippet', 600), ''),
         coalesce((x->>'own')::boolean, false)
    from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) r, jsonb_array_elements(coalesce(r->'results', '[]'::jsonb)) x
   where (x->>'position')::int between 1 and 100 and length(x->>'url') >= 8 and length(coalesce(x->>'domain', '')) >= 3
   order by 1, 2, 3, 4;
  delete from public.serp_results where checked_on < current_date - 120;
  return n;
end $$;
revoke execute on function public.ingest_rankings(jsonb) from public, anon, authenticated;
grant  execute on function public.ingest_rankings(jsonb) to service_role;

-- ------------------------------------------------------------------ who ranks above us
-- For each tracked keyword, its latest check in the last p_days where our site ranks. Every other domain placed
-- above our best result counts once for that keyword. Ordered by the number of keywords, then best position.
create or replace function public.competitor_candidates(p_days integer default 28)
returns table (domain text, keywords_above integer, best_position integer, avg_position numeric,
               keywords text[], example_url text, is_directory boolean, competitor_id uuid,
               competitor_active boolean, competitor_source text, ignored boolean, checked_on date)
language sql stable set search_path = public as $$
  with latest as (
    select distinct on (s.keyword_id) s.keyword_id, s.checked_on
      from public.serp_results s
     where s.device = 'desktop' and s.checked_on >= current_date - greatest(p_days, 1)
     order by s.keyword_id, s.checked_on desc
  ), ours as (
    select s.keyword_id, s.checked_on, min(s.position) as position
      from public.serp_results s join latest l using (keyword_id, checked_on)
     where s.device = 'desktop' and s.own
     group by s.keyword_id, s.checked_on
  ), above as (
    select distinct on (s.domain, s.keyword_id) s.domain, s.keyword_id, s.position, s.url, o.checked_on
      from public.serp_results s join ours o using (keyword_id, checked_on)
     where s.device = 'desktop' and not s.own and s.position < o.position
     order by s.domain, s.keyword_id, s.position
  ), agg as (
    select a.domain, count(*)::int as keywords_above, min(a.position)::int as best_position,
           round(avg(a.position), 1) as avg_position,
           (array_agg(k.keyword order by a.position, k.keyword))[1:5] as keywords,
           (array_agg(a.url order by a.position))[1] as example_url, max(a.checked_on) as checked_on
      from above a join public.seo_keywords k on k.id = a.keyword_id
     group by a.domain
  )
  select g.domain, g.keywords_above, g.best_position, g.avg_position, g.keywords, g.example_url,
         public.is_directory_domain(g.domain), c.id, c.active, c.source,
         exists (select 1 from public.competitor_ignored_domains i where i.company_id = public.default_company_id() and i.domain = g.domain),
         g.checked_on
    from agg g
    left join public.competitors c on c.company_id = public.default_company_id() and c.domain = g.domain
   order by g.keywords_above desc, g.best_position, g.domain
$$;
revoke execute on function public.competitor_candidates(integer) from public, anon;
grant  execute on function public.competitor_candidates(integer) to authenticated, service_role;

-- ------------------------------------------------------------------ add the strongest ones (runner only)
-- Adds candidates that beat us on at least p_min_keywords keywords, are not directories, not ignored and not
-- already listed, until there are p_max automatically added competitors that are not ignored (paused ones count,
-- so pausing never pulls in a replacement; ignoring one frees its place). Copies their positions for the last
-- p_days from the stored results. Returns the added domains.
create or replace function public.auto_add_competitors(p_max integer default 10, p_min_keywords integer default 3, p_days integer default 28)
returns table (id uuid, domain text, keywords_above integer)
language plpgsql set search_path = public as $$
#variable_conflict use_column
declare v_free integer;
begin
  select greatest(least(p_max, 50) - count(*), 0) into v_free
    from public.competitors c
   where c.company_id = public.default_company_id() and c.source = 'auto'
     and not exists (select 1 from public.competitor_ignored_domains i where i.company_id = c.company_id and i.domain = c.domain);
  if v_free = 0 then return; end if;

  return query
  with picked as (
    select x.domain, x.keywords_above
      from public.competitor_candidates(p_days) x
     where not x.is_directory and not x.ignored and x.competitor_id is null and x.keywords_above >= greatest(p_min_keywords, 1)
       and x.domain !~ '^www\.' and x.domain ~ '^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$'
     order by x.keywords_above desc, x.best_position, x.domain
     limit v_free
  ), ins as (
    insert into public.competitors (domain, source, found_at, active, notes)
    select p.domain, 'auto', now(), true, 'Found automatically: ranks above you on ' || p.keywords_above || ' tracked keyword(s) in Google Dubai'
      from picked p
    on conflict (company_id, domain) do nothing
    returning competitors.id, competitors.domain
  )
  select ins.id, ins.domain, p.keywords_above from ins join picked p using (domain);
end $$;
revoke execute on function public.auto_add_competitors(integer, integer, integer) from public, anon, authenticated;
grant  execute on function public.auto_add_competitors(integer, integer, integer) to service_role;

-- Positions of one competitor (its domain and subdomains) from the stored results, best per keyword and day.
-- Used after a competitor is added, so its head-to-head counts do not wait for the next daily check.
-- Runs as the owner because positions are written by the server only; callers must be the server or an editor.
create or replace function public.backfill_competitor_positions(p_competitor_id uuid, p_days integer default 28)
returns integer
language plpgsql security definer set search_path = public as $$
declare
  n integer; v_domain text;
  caller text := coalesce(nullif(current_setting('role', true), ''), 'none');
begin
  if caller not in ('service_role', 'none') and coalesce(public.app_role(), '') not in ('admin', 'editor') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select c.domain into v_domain from public.competitors c where c.id = p_competitor_id;
  if v_domain is null then return 0; end if;
  insert into public.competitor_keyword_positions (competitor_id, keyword_id, checked_on, device, position, url)
  select distinct on (s.keyword_id, s.checked_on, s.device) p_competitor_id, s.keyword_id, s.checked_on, s.device, s.position, s.url
    from public.serp_results s
   where (s.domain = v_domain or s.domain like '%.' || v_domain) and not s.own
     and s.checked_on >= current_date - greatest(p_days, 1)
   order by s.keyword_id, s.checked_on, s.device, s.position
  on conflict (competitor_id, keyword_id, checked_on, device) do nothing;
  get diagnostics n = row_count;
  return n;
end $$;
revoke execute on function public.backfill_competitor_positions(uuid, integer) from public, anon;
grant  execute on function public.backfill_competitor_positions(uuid, integer) to authenticated, service_role;
