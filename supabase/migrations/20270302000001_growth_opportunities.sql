-- SEO growth opportunities: Search Console queries grouped by how far they are from page one (A: positions 1–10 with no
-- clicks, B: 11–20, C: 21–50, D: 51+). The figures are the real Search Console numbers for the chosen period; intent,
-- relevance, priority and the click estimate are worked out in the app (src/lib/seo/opportunities.ts) and labelled there.
-- Only the status of each opportunity is stored, so nothing here can drift from Search Console.

create table public.seo_opportunity_status (
  company_id uuid not null default public.default_company_id() references public.companies(id),
  query_id   uuid not null references public.gsc_queries(id) on delete cascade,
  status     text not null default 'new' check (status in ('new','planned','in_progress','done','dismissed')),
  note       text check (note is null or length(note) <= 500),
  updated_by uuid references public.profiles(id) on delete set null,
  updated_at timestamptz not null default now(),
  primary key (company_id, query_id)
);
create trigger trg_seo_opportunity_status_updated before update on public.seo_opportunity_status
  for each row execute function public.set_updated_at();

alter table public.seo_opportunity_status enable row level security;
create policy growth_status_read   on public.seo_opportunity_status for select to authenticated using (public.app_role() is not null);
create policy growth_status_insert on public.seo_opportunity_status for insert to authenticated with check (public.app_role() in ('admin','editor'));
create policy growth_status_update on public.seo_opportunity_status for update to authenticated
  using (public.app_role() in ('admin','editor')) with check (public.app_role() in ('admin','editor'));
create policy growth_status_delete on public.seo_opportunity_status for delete to authenticated using (public.app_role() = 'admin');

-- One row per query with at least p_min_impressions impressions in [p_from, p_to]: Search Console totals for the query,
-- the page that gets most of its impressions, whether the query's words appear in that page's title / H1 / text,
-- Moz volume and difficulty when the query is in the keyword library, and the stored status.
create or replace function public.growth_opportunities(p_from date, p_to date, p_min_impressions int default 10)
returns table (query_id uuid, query text, locale text, clicks bigint, impressions bigint, avg_position numeric,
               page_id uuid, path text, url text, page_type text, page_count integer,
               in_title boolean, in_h1 boolean, in_text boolean, search_volume integer, difficulty numeric,
               status text, status_note text, status_updated_at timestamptz)
language sql stable set search_path = public as $$
  with q as (
    select d.query_id, sum(d.clicks)::bigint as clicks, sum(d.impressions)::bigint as impressions,
           round(sum(d.position * d.impressions) / nullif(sum(d.impressions), 0), 1) as position
      from public.gsc_daily_query d
     where d.date between p_from and p_to
     group by d.query_id
    having sum(d.impressions) >= greatest(p_min_impressions, 1)
  ), pp as (
    select d.query_id, d.page_id, sum(d.impressions) as impressions
      from public.gsc_daily_query_page d join q on q.query_id = d.query_id
     where d.date between p_from and p_to
     group by d.query_id, d.page_id
  ), top as (
    select distinct on (pp.query_id) pp.query_id, pp.page_id from pp order by pp.query_id, pp.impressions desc, pp.page_id
  ), cnt as (
    select pp.query_id, (count(*) filter (where pp.impressions >= 5))::int as n from pp group by pp.query_id
  )
  select q.query_id, g.query, g.locale, q.clicks, q.impressions, q.position,
         p.id, p.path, p.url, p.page_type, coalesce(c.n, 0),
         case when p.id is not null then public.seo_words_present(p.title, g.query) end,
         case when p.id is not null then public.seo_words_present(p.h1, g.query) end,
         case when pc.page_id is not null then public.seo_words_present(pc.text, g.query) end,
         k.search_volume, k.difficulty,
         coalesce(s.status, 'new'), s.note, s.updated_at
    from q
    join public.gsc_queries g on g.id = q.query_id
    left join top t on t.query_id = q.query_id
    left join public.seo_pages p on p.id = t.page_id
    left join public.page_content pc on pc.page_id = p.id
    left join cnt c on c.query_id = q.query_id
    left join public.seo_keywords k on k.normalized = lower(g.query) and k.locale = g.locale
    left join public.seo_opportunity_status s on s.query_id = q.query_id
   order by q.impressions desc, g.query
$$;

-- This site's own click-through rate by (rounded) position, from daily query rows; 21 = position 21 or lower.
-- Used for the click estimates so they come from your own Search Console data where there is enough of it.
create or replace function public.gsc_ctr_by_position(p_from date, p_to date)
returns table (pos integer, clicks bigint, impressions bigint)
language sql stable set search_path = public as $$
  select least(greatest(round(d.position)::int, 1), 21) as pos, sum(d.clicks)::bigint, sum(d.impressions)::bigint
    from public.gsc_daily_query d
   where d.date between p_from and p_to
   group by 1
   order by 1
$$;

revoke execute on function public.growth_opportunities(date, date, int) from public, anon;
revoke execute on function public.gsc_ctr_by_position(date, date)        from public, anon;
grant execute on function public.growth_opportunities(date, date, int) to authenticated, service_role;
grant execute on function public.gsc_ctr_by_position(date, date)        to authenticated, service_role;
