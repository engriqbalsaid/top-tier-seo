-- Brand mentions (SQL 21): pages on other websites that newly mention one of our websites, found by Ahrefs'
-- crawler and delivered by Firehose (https://firehose.com). Additive; existing backlink tables are not changed.
--
-- * brand_mentions: one row per website and page, with the text around the mention and whether the page already
--   links to the website (from the page's Markdown; null when Firehose sent none). ACTUAL data from the crawl.
--   People mark a mention as a link opportunity (it is then added to backlink_opportunities if the domain is not
--   there yet; existing opportunities are never changed) or ignore it.
-- * record_brand_mentions: the daily brand_mentions job (service role) saves matches for all three websites.
-- * scheduled task brand_mentions: one daily job for all websites (switched on under Top Tier only); the 15-minute
--   change_requests cron starts it when it is due, so no new cron line is needed.

create table public.brand_mentions (
  id            uuid primary key default gen_random_uuid(),
  company_id    uuid not null default public.default_company_id() references public.companies(id),
  url           text not null check (length(url) between 8 and 2000),
  domain        text not null check (domain = lower(domain) and length(domain) between 3 and 255),
  title         text check (title is null or length(title) <= 300),
  snippet       text check (snippet is null or length(snippet) <= 600),
  language      text check (language is null or length(language) <= 20),
  domain_rating integer check (domain_rating is null or domain_rating between 0 and 100),
  page_category text[] not null default '{}',
  published_at  timestamptz,
  matched_at    timestamptz not null default now(),
  first_seen_at timestamptz not null default now(),
  links_to_site boolean,
  status        text not null default 'new' check (status in ('new', 'opportunity', 'ignored')),
  updated_by    uuid references public.profiles(id) on delete set null,
  updated_at    timestamptz not null default now(),
  constraint brand_mentions_unique unique (company_id, url)
);
create index brand_mentions_list_idx on public.brand_mentions (company_id, matched_at desc);
create trigger trg_brand_mentions_updated before update on public.brand_mentions
  for each row execute function public.set_updated_at();

alter table public.brand_mentions enable row level security;
create policy brand_mentions_read on public.brand_mentions for select to authenticated using (public.app_role() is not null);
create policy brand_mentions_update on public.brand_mentions for update to authenticated
  using (public.app_role() in ('admin', 'editor')) with check (public.app_role() in ('admin', 'editor'));
create policy brand_mentions_current_site on public.brand_mentions as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
-- no insert or delete policies: only the job (service role) adds mentions

-- [{company_id, url, domain, title, snippet, language, domain_rating, page_category, published_at, matched_at, links_to_site}]
-- A page seen again keeps its status; its text and link state are refreshed. Returns {added, updated}.
create or replace function public.record_brand_mentions(p_rows jsonb) returns jsonb
language plpgsql set search_path = public as $$
declare v_added int := 0; v_updated int := 0;
begin
  with incoming as (
    select distinct on (r.company_id, r.url) r.*
      from jsonb_to_recordset(coalesce(p_rows, '[]'::jsonb)) as r(
             company_id uuid, url text, domain text, title text, snippet text, language text, domain_rating integer,
             page_category text[], published_at timestamptz, matched_at timestamptz, links_to_site boolean)
     where exists (select 1 from public.companies c where c.id = r.company_id)
       and r.url ~ '^https?://' and length(r.url) <= 2000 and r.domain is not null
     order by r.company_id, r.url, r.matched_at desc nulls last
  ), saved as (
    insert into public.brand_mentions as b (company_id, url, domain, title, snippet, language, domain_rating, page_category,
                                            published_at, matched_at, links_to_site)
    select company_id, url, lower(left(domain, 255)), left(title, 300), left(snippet, 600), left(language, 20),
           case when domain_rating between 0 and 100 then domain_rating end, coalesce(page_category, '{}'),
           published_at, coalesce(matched_at, now()), links_to_site
      from incoming
    on conflict (company_id, url) do update
       set title         = coalesce(excluded.title, b.title),
           snippet       = coalesce(excluded.snippet, b.snippet),
           domain_rating = coalesce(excluded.domain_rating, b.domain_rating),
           page_category = case when cardinality(excluded.page_category) > 0 then excluded.page_category else b.page_category end,
           published_at  = coalesce(excluded.published_at, b.published_at),
           matched_at    = greatest(excluded.matched_at, b.matched_at),
           links_to_site = coalesce(excluded.links_to_site, b.links_to_site)
    returning (xmax = 0) as inserted
  )
  select count(*) filter (where inserted), count(*) filter (where not inserted) into v_added, v_updated from saved;
  return jsonb_build_object('added', v_added, 'updated', v_updated);
end $$;

revoke execute on function public.record_brand_mentions(jsonb) from public, anon, authenticated;
grant  execute on function public.record_brand_mentions(jsonb) to service_role;

-- API usage of the job (requests only; Firehose bills per match on its own dashboard)
alter table public.api_usage drop constraint api_usage_provider_check;
alter table public.api_usage add constraint api_usage_provider_check check (provider in
  ('anthropic','moz','serper','google_gsc','google_ga4','google_psi','github','resend','google_ads','google_gbp','firehose'));

-- Every site has the same job list (SQL 15); the job itself works for all websites and runs under Top Tier only.
-- Like every new job it starts switched off: an admin switches it on under Top Tier in Settings (Firehose bills per match).
insert into public.scheduled_tasks (company_id, task_key, module, description, schedule, enabled)
select c.id, 'brand_mentions', 'mentions',
       case when c.id = '00000000-0000-0000-0000-000000000001'
            then 'Brand mentions of all three websites on other websites (Firehose by Ahrefs), daily 08:50 Dubai'
            else 'Brand mentions (Firehose): runs under Top Tier for every website; leave this one off' end,
       '50 4 * * *', false
  from public.companies c
on conflict (company_id, task_key) do nothing;
