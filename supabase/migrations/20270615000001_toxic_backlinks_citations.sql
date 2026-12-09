-- P8: toxic backlinks, disavow.txt, a cleaner link gap, and local citation opportunities. Additive.
--
-- * backlink_toxicity(): the rules that flag a domain, in one place (database), with a reason code per rule:
--     spam_score       Moz spam score >= 30%
--     spam_tld         .site / .cfd / .shop domain
--     seo_in_name      "seo" or "backlink" in the domain name (not the TLD; "seoul" is not counted)
--     link_farm        100+ links to us from one domain with Domain Authority under 20 (site-wide links from a weak site)
--     pbn_pattern      links to 3+ of our competitors with Domain Authority under 10 (typical of link networks)
--   These are heuristics from Moz figures, not Google's judgement: people can mark any domain "keep" or "disavow".
-- * backlink_domain_reviews: those decisions (editors and admins), logged in the activity log by the app.
-- * toxic_backlinks() / disavow_list(): the flagged referring domains and the disavow file's contents.
-- * link_gap(): same signature as before, now without flagged or disavowed domains; link_gap_excluded() lists them.
-- * citation_sources: local citation opportunities (UAE directories, chambers of commerce, maps, marketplaces, supplier
--   and brand partner pages) with their status. A starter list is added; nothing is submitted automatically.
-- Existing tables and backlink records are not changed.

create or replace function public.backlink_toxicity(p_domain text, p_spam numeric, p_da numeric, p_links integer, p_competitors integer)
returns text[]
language sql immutable set search_path = public as $$
  select coalesce(array_agg(r order by o), '{}') from (values
    (1, case when p_spam >= 30 then 'spam_score' end),
    (2, case when lower(p_domain) ~ '\.(site|cfd|shop)$' then 'spam_tld' end),
    (3, case when regexp_replace(replace(lower(p_domain), 'seoul', ''), '\.[a-z]{2,}(\.[a-z]{2})?$', '') ~ '(seo|backlink)' then 'seo_in_name' end),
    (4, case when coalesce(p_links, 0) >= 100 and coalesce(p_da, 0) < 20 then 'link_farm' end),
    (5, case when coalesce(p_competitors, 0) >= 3 and coalesce(p_da, 0) < 10 then 'pbn_pattern' end)
  ) t(o, r) where r is not null
$$;
grant execute on function public.backlink_toxicity(text, numeric, numeric, integer, integer) to authenticated, service_role;

create table public.backlink_domain_reviews (
  company_id uuid not null default public.default_company_id() references public.companies(id),
  domain     text not null check (domain = lower(domain) and domain ~ '^[a-z0-9.-]+\.[a-z]{2,}$'),
  decision   text not null check (decision in ('disavow','keep')),
  note       text check (note is null or length(note) <= 500),
  updated_by uuid references public.profiles(id) on delete set null,
  updated_at timestamptz not null default now(),
  primary key (company_id, domain)
);
create trigger trg_backlink_domain_reviews_updated before update on public.backlink_domain_reviews
  for each row execute function public.set_updated_at();
alter table public.backlink_domain_reviews enable row level security;
create policy bdr_read   on public.backlink_domain_reviews for select to authenticated using (public.app_role() is not null);
create policy bdr_insert on public.backlink_domain_reviews for insert to authenticated with check (public.app_role() in ('admin','editor'));
create policy bdr_update on public.backlink_domain_reviews for update to authenticated
  using (public.app_role() in ('admin','editor')) with check (public.app_role() in ('admin','editor'));
create policy bdr_delete on public.backlink_domain_reviews for delete to authenticated using (public.app_role() in ('admin','editor'));

-- Live referring domains that a rule flags or a person marked "disavow", with the reasons and the decision.
create or replace function public.toxic_backlinks()
returns table (domain text, domain_authority numeric, spam_score numeric, links_count integer, first_seen_on date,
               reasons text[], decision text, note text)
language sql stable set search_path = public as $$
  with comp as (
    select l.domain, count(distinct l.competitor_id)::int as n
      from public.competitor_linking_domains l join public.competitors c on c.id = l.competitor_id and c.active group by l.domain
  )
  select r.domain, r.domain_authority, r.spam_score, r.links_count, r.first_seen_on,
         public.backlink_toxicity(r.domain, r.spam_score, r.domain_authority, r.links_count, comp.n), v.decision, v.note
    from public.referring_domains r
    left join comp on comp.domain = r.domain
    left join public.backlink_domain_reviews v on v.company_id = r.company_id and v.domain = r.domain
   where r.lost_on is null
     and (cardinality(public.backlink_toxicity(r.domain, r.spam_score, r.domain_authority, r.links_count, comp.n)) > 0 or v.decision = 'disavow')
   order by (v.decision = 'keep') nulls first, r.spam_score desc nulls last, r.domain
$$;

-- The domains for disavow.txt: flagged live referring domains nobody marked "keep", plus every domain marked "disavow".
create or replace function public.disavow_list()
returns table (domain text, reasons text[], manual boolean)
language sql stable set search_path = public as $$
  select t.domain, t.reasons, coalesce(t.decision = 'disavow', false) from public.toxic_backlinks() t
   where t.decision is distinct from 'keep'
  union
  select v.domain, '{}'::text[], true from public.backlink_domain_reviews v
   where v.decision = 'disavow' and not exists (select 1 from public.referring_domains r where r.domain = v.domain and r.lost_on is null)
   order by 1
$$;

-- Link gap without spam and link-network domains (flagged by a rule, unless a person marked them "keep") and without
-- domains marked "disavow". Same signature and columns as before.
create or replace function public.link_gap(p_min_competitors int default 2, p_limit int default 200)
returns table (domain text, competitor_count integer, competitors text[], domain_authority numeric, spam_score numeric,
               status text, notes text)
language sql stable set search_path = public as $$
  select l.domain, count(distinct l.competitor_id)::int, array_agg(distinct c.domain order by c.domain),
         max(l.domain_authority), max(l.spam_score), coalesce(o.status, 'new'), o.notes
    from public.competitor_linking_domains l
    join public.competitors c on c.id = l.competitor_id and c.active
    left join public.backlink_opportunities o on o.domain = l.domain
    left join public.backlink_domain_reviews v on v.domain = l.domain
   where not exists (select 1 from public.referring_domains r where r.domain = l.domain and r.lost_on is null)
     and v.decision is distinct from 'disavow'
   group by l.domain, o.status, o.notes, v.decision
  having count(distinct l.competitor_id) >= least(p_min_competitors, (select count(*) from public.competitors where active))
     and (v.decision = 'keep'
          or cardinality(public.backlink_toxicity(l.domain, max(l.spam_score), max(l.domain_authority), null, count(distinct l.competitor_id)::int)) = 0)
   order by (coalesce(o.status, 'new') = 'rejected'), count(distinct l.competitor_id) desc, max(l.domain_authority) desc nulls last
   limit least(greatest(p_limit, 1), 1000)
$$;

-- The link-gap domains left out above, with the reasons, so people can check them (and mark one "keep").
create or replace function public.link_gap_excluded(p_min_competitors int default 2, p_limit int default 200)
returns table (domain text, competitor_count integer, domain_authority numeric, spam_score numeric, reasons text[], decision text)
language sql stable set search_path = public as $$
  select l.domain, count(distinct l.competitor_id)::int, max(l.domain_authority), max(l.spam_score),
         public.backlink_toxicity(l.domain, max(l.spam_score), max(l.domain_authority), null, count(distinct l.competitor_id)::int), v.decision
    from public.competitor_linking_domains l
    join public.competitors c on c.id = l.competitor_id and c.active
    left join public.backlink_domain_reviews v on v.domain = l.domain
   where not exists (select 1 from public.referring_domains r where r.domain = l.domain and r.lost_on is null)
   group by l.domain, v.decision
  having count(distinct l.competitor_id) >= least(p_min_competitors, (select count(*) from public.competitors where active))
     and (v.decision = 'disavow'
          or (v.decision is distinct from 'keep'
              and cardinality(public.backlink_toxicity(l.domain, max(l.spam_score), max(l.domain_authority), null, count(distinct l.competitor_id)::int)) > 0))
   order by count(distinct l.competitor_id) desc, l.domain
   limit least(greatest(p_limit, 1), 1000)
$$;

revoke execute on function public.toxic_backlinks() from public, anon;
revoke execute on function public.disavow_list() from public, anon;
revoke execute on function public.link_gap_excluded(int, int) from public, anon;
grant  execute on function public.toxic_backlinks() to authenticated, service_role;
grant  execute on function public.disavow_list() to authenticated, service_role;
grant  execute on function public.link_gap_excluded(int, int) to authenticated, service_role;

-- ------------------------------------------------------------------ local citations
create table public.citation_sources (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null default public.default_company_id() references public.companies(id),
  name        text not null check (length(btrim(name)) between 2 and 120),
  url         text check (url is null or url ~ '^https://[^\s]+$'),
  category    text not null check (category in ('map','directory','chamber','marketplace','social','partner')),
  description text check (description is null or length(description) <= 500),
  status      text not null default 'todo' check (status in ('todo','submitted','live','not_suitable')),
  listing_url text check (listing_url is null or listing_url ~ '^https://[^\s]+$'),
  notes       text check (notes is null or length(notes) <= 1000),
  built_in    boolean not null default false,
  updated_by  uuid references public.profiles(id) on delete set null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  constraint citation_sources_unique unique (company_id, name)
);
create trigger trg_citation_sources_updated before update on public.citation_sources
  for each row execute function public.set_updated_at();
alter table public.citation_sources enable row level security;
create policy cit_read   on public.citation_sources for select to authenticated using (public.app_role() is not null);
create policy cit_insert on public.citation_sources for insert to authenticated with check (public.app_role() in ('admin','editor') and not built_in);
create policy cit_update on public.citation_sources for update to authenticated
  using (public.app_role() in ('admin','editor')) with check (public.app_role() in ('admin','editor'));
create policy cit_delete on public.citation_sources for delete to authenticated using (public.app_role() = 'admin' and not built_in);

-- Starter list: places a Dubai home-services business is usually listed. Check each one; the status starts at "to do".
insert into public.citation_sources (name, url, category, description, built_in) values
  ('Google Business Profile', 'https://business.google.com/', 'map', 'The listing behind the map pack. Keep name, address, phone, hours, services and photos complete and identical everywhere.', true),
  ('Bing Places for Business', 'https://www.bingplaces.com/', 'map', 'Bing and Bing-powered maps; can import the Google Business Profile.', true),
  ('Apple Business Connect', 'https://businessconnect.apple.com/', 'map', 'Apple Maps and Siri on iPhone, common in Dubai.', true),
  ('Dubai Chambers member directory', 'https://www.dubaichambers.com/', 'chamber', 'Chamber of commerce membership and its business directory (licensed Dubai companies).', true),
  ('Yellow Pages UAE', 'https://www.yellowpages-uae.com/', 'directory', 'Long-standing UAE business directory.', true),
  ('Connect.ae', 'https://www.connect.ae/', 'directory', 'UAE business directory.', true),
  ('2GIS Dubai', 'https://2gis.ae/', 'directory', 'Map-based directory used in Dubai; add the company card.', true),
  ('Foursquare for Business', 'https://foursquare.com/', 'directory', 'Feeds location data to many apps and in-car maps.', true),
  ('ServiceMarket', 'https://servicemarket.com/', 'marketplace', 'UAE home-services marketplace: a provider profile is a relevant, local citation.', true),
  ('dubizzle (services)', 'https://dubizzle.com/', 'marketplace', 'UAE classifieds; business profile in the services section.', true),
  ('Facebook page', 'https://www.facebook.com/', 'social', 'Business page with the same name, address and phone as the website.', true),
  ('LinkedIn company page', 'https://www.linkedin.com/', 'social', 'Company page linking to the website.', true),
  ('Instagram business profile', 'https://www.instagram.com/', 'social', 'Profile link and contact button pointing to the website.', true),
  ('Supplier: AC brands you install', null, 'partner', 'Ask the AC brands or distributors you work with to list you on their dealer, installer or service-partner page. Add each one with its page address.', true),
  ('Supplier: paint and coatings brands', null, 'partner', 'Paint, waterproofing and epoxy suppliers often publish approved applicator lists. Add each supplier you buy from.', true),
  ('Partners: developers and facility managers', null, 'partner', 'Communities, building managers and developers you serve may list approved contractors.', true)
on conflict (company_id, name) do nothing;
