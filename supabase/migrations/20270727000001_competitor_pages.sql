-- Pages that outrank ours, measured side by side. Additive.
--
-- * competitor_pages: what the weekly competitor_pages job measured on each page it fetched (the pages above our
--   page on tracked keywords, and our ranking page itself for a fair comparison): title, description, H1, heading
--   outline, word count, FAQs, structured data types, images, links, last-modified date and a text excerpt for the
--   AI comparison. ACTUAL values read from the page; robots.txt is respected (blocked pages are recorded as such).
-- * competitor_compare_targets: which pages to measure for each tracked keyword: Google's top p_top results and the
--   p_near results just above our page (directories and social sites left out), plus our page.
-- * competitor_analyses + seo_recommendations (module 'competitors', source 'ai'): the AI comparison a person asked for.

create table public.competitor_pages (
  company_id         uuid not null default public.default_company_id() references public.companies(id),
  url                text not null check (length(url) between 8 and 2000),
  domain             text not null check (domain = lower(domain) and length(domain) between 3 and 255),
  own                boolean not null default false,
  fetched_at         timestamptz not null default now(),
  http_status        integer,
  final_url          text check (final_url is null or length(final_url) <= 2000),
  error              text check (error is null or length(error) <= 300),
  blocked_by_robots  boolean not null default false,
  title              text check (title is null or length(title) <= 300),
  meta_description   text check (meta_description is null or length(meta_description) <= 500),
  h1                 text check (h1 is null or length(h1) <= 300),
  headings           jsonb not null default '[]'::jsonb,   -- [{"level": 2, "text": "..."}], at most 80
  word_count         integer check (word_count is null or word_count >= 0),
  faq_count          integer check (faq_count is null or faq_count >= 0),
  schema_types       text[] not null default '{}',
  images_total       integer check (images_total is null or images_total >= 0),
  images_missing_alt integer check (images_missing_alt is null or images_missing_alt >= 0),
  internal_links     integer check (internal_links is null or internal_links >= 0),
  external_links     integer check (external_links is null or external_links >= 0),
  modified_on        date,
  text_excerpt       text check (text_excerpt is null or length(text_excerpt) <= 8000),
  primary key (company_id, url)
);
create index competitor_pages_fetched_idx on public.competitor_pages (fetched_at);
alter table public.competitor_pages enable row level security;
create policy competitor_pages_read on public.competitor_pages for select to authenticated using (public.app_role() is not null);
-- no write policies: only the runner (service role) writes

-- The latest AI comparison per keyword (summary and missing topics; its suggestions are seo_recommendations).
-- Written by the server after a person clicks "Get suggestions"; every call is also in ai usage and the activity log.
create table public.competitor_analyses (
  keyword_id     uuid primary key references public.seo_keywords(id) on delete cascade,
  page_id        uuid references public.seo_pages(id) on delete set null,
  checked_on     date,
  summary        text not null default '' check (length(summary) <= 2000),
  missing_topics text[] not null default '{}',
  gaps           text[] not null default '{}',
  compared_urls  text[] not null default '{}',
  model          text,
  cost_usd       numeric(12,6) not null default 0,
  created_by     uuid references public.profiles(id) on delete set null,
  created_at     timestamptz not null default now()
);
alter table public.competitor_analyses enable row level security;
create policy competitor_analyses_read on public.competitor_analyses for select to authenticated using (public.app_role() is not null);
-- no write policies: written by the server (service role)

create index seo_recommendations_keyword_idx on public.seo_recommendations (keyword_id, module) where keyword_id is not null;

-- For each tracked keyword's latest check in the last p_days where our site ranks: Google's top p_top results above
-- our page and the p_near results just above it (directories and social sites left out), and our own best result.
-- p_keyword_id limits it to one keyword.
create or replace function public.competitor_compare_targets(p_days integer default 7, p_top integer default 3, p_near integer default 2,
                                                             p_keyword_id uuid default null)
returns table (keyword_id uuid, keyword text, locale text, checked_on date, "position" integer, url text, domain text, own boolean)
language sql stable set search_path = public as $$
  with latest as (
    select distinct on (s.keyword_id) s.keyword_id, s.checked_on
      from public.serp_results s
     where s.device = 'desktop' and s.checked_on >= current_date - greatest(p_days, 1)
       and (p_keyword_id is null or s.keyword_id = p_keyword_id)
     order by s.keyword_id, s.checked_on desc
  ), ours as (
    select distinct on (s.keyword_id) s.keyword_id, s.checked_on, s.position, s.url, s.domain
      from public.serp_results s join latest l on l.keyword_id = s.keyword_id and l.checked_on = s.checked_on
     where s.device = 'desktop' and s.own
     order by s.keyword_id, s.position
  ), above as (
    select s.keyword_id, s.checked_on, s.position, s.url, s.domain,
           row_number() over (partition by s.keyword_id order by s.position) as from_top,
           row_number() over (partition by s.keyword_id order by s.position desc) as from_us
      from public.serp_results s join ours o on o.keyword_id = s.keyword_id and o.checked_on = s.checked_on
     where s.device = 'desktop' and not s.own and s.position < o.position and not public.is_directory_domain(s.domain)
  )
  select a.keyword_id, k.keyword, k.locale, a.checked_on, a.position, a.url, a.domain, false
    from above a join public.seo_keywords k on k.id = a.keyword_id
   where k.tracked and (a.from_top <= greatest(p_top, 0) or a.from_us <= greatest(p_near, 0))
  union all
  select o.keyword_id, k.keyword, k.locale, o.checked_on, o.position, o.url, o.domain, true
    from ours o join public.seo_keywords k on k.id = o.keyword_id
   where k.tracked and exists (select 1 from above a where a.keyword_id = o.keyword_id)
   order by 1, 5
$$;
revoke execute on function public.competitor_compare_targets(integer, integer, integer, uuid) from public, anon;
grant  execute on function public.competitor_compare_targets(integer, integer, integer, uuid) to authenticated, service_role;

-- ----------------------------------------------------------------- schedule
-- Starts disabled, like every task: an admin switches it on in Settings.
insert into public.scheduled_tasks (task_key, module, description, schedule) values
  ('competitor_pages', 'competitors', 'Measure the pages that rank above yours (Mon 07:30 Dubai)', '30 3 * * 1')
on conflict (company_id, task_key) do nothing;
