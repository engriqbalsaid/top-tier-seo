-- Competitor backlink pages: for each active competitor, the page on each linking site that links to it (the best
-- link per site, from Moz's link list in the weekly moz_weekly job), so people can see where competitors are
-- mentioned and where to post. Additive.
--   competitor_link_pages            one row per competitor and linking site (the page, its title, anchor, follow/nofollow,
--                                    authority, spam score, first/last seen). Read by signed-in users; written by the job.
--   ingest_competitor_link_pages     the job's writer (service role only)
--   competitor_link_opportunities    the pages on sites that link to competitors but not to us, without spam / link
--                                    networks, disavowed domains or competitors' own sites, with the decision recorded
--                                    for the site in backlink_opportunities (shared with the Link gap)

create table public.competitor_link_pages (
  competitor_id    uuid not null references public.competitors(id) on delete cascade,
  source_domain    text not null check (source_domain = lower(source_domain) and length(source_domain) <= 255),
  source_url       text not null check (source_url ~ '^https?://' and length(source_url) <= 2000),
  source_title     text check (source_title is null or length(source_title) <= 300),
  target_url       text check (target_url is null or (target_url ~ '^https?://' and length(target_url) <= 2000)),
  anchor_text      text check (anchor_text is null or length(anchor_text) <= 300),
  nofollow         boolean not null default false,
  domain_authority numeric(5,2),
  page_authority   numeric(5,2),
  spam_score       numeric(5,2),
  first_seen       date,
  last_seen        date,
  fetched_on       date not null,
  primary key (competitor_id, source_domain)
);
create index competitor_link_pages_domain_idx on public.competitor_link_pages (source_domain);

alter table public.competitor_link_pages enable row level security;
create policy competitor_link_pages_read on public.competitor_link_pages for select to authenticated using (public.app_role() is not null);
-- no write policies: written by the moz_weekly job (service role)

-- One competitor's pages from this week's run: added or refreshed; pages not seen for 90 days are removed (a short
-- run, e.g. on a small quota, does not wipe the rest).
create or replace function public.ingest_competitor_link_pages(p_competitor_id uuid, p_rows jsonb, p_snapshot date) returns integer
language plpgsql set search_path = public as $$
declare n integer;
begin
  insert into public.competitor_link_pages (competitor_id, source_domain, source_url, source_title, target_url, anchor_text, nofollow,
                                            domain_authority, page_authority, spam_score, first_seen, last_seen, fetched_on)
  select distinct on (lower(r->>'source_domain')) p_competitor_id, lower(r->>'source_domain'), r->>'source_url',
         left(nullif(r->>'source_title', ''), 300), nullif(r->>'target_url', ''), left(nullif(r->>'anchor_text', ''), 300),
         coalesce((r->>'nofollow')::boolean, false), (r->>'domain_authority')::numeric, (r->>'page_authority')::numeric,
         (r->>'spam_score')::numeric, (r->>'first_seen')::date, (r->>'last_seen')::date, p_snapshot
    from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) r
   where r->>'source_domain' is not null and r->>'source_url' ~ '^https?://'
   order by lower(r->>'source_domain'), (r->>'page_authority')::numeric desc nulls last
  on conflict (competitor_id, source_domain) do update
     set source_url = excluded.source_url, source_title = excluded.source_title, target_url = excluded.target_url,
         anchor_text = excluded.anchor_text, nofollow = excluded.nofollow, domain_authority = excluded.domain_authority,
         page_authority = excluded.page_authority, spam_score = excluded.spam_score, first_seen = excluded.first_seen,
         last_seen = excluded.last_seen, fetched_on = excluded.fetched_on;
  get diagnostics n = row_count;
  delete from public.competitor_link_pages where competitor_id = p_competitor_id and fetched_on < p_snapshot - 90;
  return n;
end $$;

-- The pages to look at: sites linking to an active competitor but not to us (no live referring domain), the same
-- spam / link-network rule and "keep" / "disavow" decisions as the Link gap, competitors' own sites left out.
-- competitors_on_site: how many active competitors that site links to (2+ is the Link gap).
create or replace function public.competitor_link_opportunities(p_limit integer default 500)
returns table (source_domain text, source_url text, source_title text, target_url text, competitor text, anchor_text text,
               nofollow boolean, domain_authority numeric, page_authority numeric, spam_score numeric, first_seen date,
               last_seen date, fetched_on date, competitors_on_site integer, status text, notes text)
language sql stable set search_path = public as $$
  with live as (
    select p.*, c.domain as competitor from public.competitor_link_pages p
      join public.competitors c on c.id = p.competitor_id and c.active
  ), site as (
    -- competitors the site links to: from the link pages and from the linking-domain lists
    select d.source_domain, count(distinct d.competitor_id)::int as n, max(d.da) as da, max(d.spam) as spam from (
      select l.source_domain, l.competitor_id, l.domain_authority as da, l.spam_score as spam from live l
      union all
      select cl.domain, cl.competitor_id, cl.domain_authority, cl.spam_score from public.competitor_linking_domains cl
        join public.competitors c on c.id = cl.competitor_id and c.active
       where cl.domain in (select l.source_domain from live l)
    ) d group by d.source_domain
  )
  select l.source_domain, l.source_url, l.source_title, l.target_url, l.competitor, l.anchor_text, l.nofollow,
         l.domain_authority, l.page_authority, l.spam_score, l.first_seen, l.last_seen, l.fetched_on, s.n,
         coalesce(o.status, 'new'), o.notes
    from live l
    join site s on s.source_domain = l.source_domain
    left join public.backlink_opportunities o on o.domain = l.source_domain
    left join public.backlink_domain_reviews v on v.domain = l.source_domain
   where not exists (select 1 from public.referring_domains r where r.domain = l.source_domain and r.lost_on is null)
     and not exists (select 1 from public.competitors c where c.domain = l.source_domain)
     and v.decision is distinct from 'disavow'
     and (v.decision = 'keep' or cardinality(public.backlink_toxicity(l.source_domain, s.spam, s.da, null, s.n)) = 0)
   order by (coalesce(o.status, 'new') = 'rejected'), s.n desc, s.da desc nulls last, l.source_domain, l.competitor
   limit least(greatest(p_limit, 1), 2000)
$$;

revoke execute on function public.ingest_competitor_link_pages(uuid, jsonb, date) from public, anon, authenticated;
revoke execute on function public.competitor_link_opportunities(integer)          from public, anon;
grant  execute on function public.ingest_competitor_link_pages(uuid, jsonb, date) to service_role;
grant  execute on function public.competitor_link_opportunities(integer)          to authenticated, service_role;
