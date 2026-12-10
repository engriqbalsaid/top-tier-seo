-- Cannibalization counts old URLs as the page they redirect to (additive; same function signature).
--
-- Search Console keeps reporting old URLs for weeks after they redirect. They are not pages competing with each other:
-- an old URL whose recorded destination (seo_pages.redirect_target_id, from the technical audit's old-URL check) is a
-- live page now counts as that page, so "/services/villa-maintenance-dubai/dubai-hills-estate" and
-- "/services/villa-maintenance-dubai-hills-estate" both count as "/areas/villa-maintenance-services-dubai-hills-estate".
-- Old URLs the check found without a live destination (redirecting to a page that is not live, or an error) are left
-- out: Technical audit -> Duplicate URL clusters handles them. Old URLs not checked yet, and old URLs that still load
-- as their own page, count as before.

create or replace function public.cannibalization_candidates(p_from date, p_to date, p_min_impressions int default 50, p_min_share numeric default 0.1)
returns table (query_id uuid, query text, locale text, impressions bigint, clicks bigint, page_count integer,
               top_share numeric, severity integer, pages jsonb, dismissed boolean, dismissal_note text)
language sql stable set search_path = public as $$
  with page_map as (
    -- the page each reported URL counts as (null: left out)
    select p.id as page_id,
           case when p.in_sitemap and p.removed_at is null then p.id
                when t.id is not null and t.in_sitemap and t.removed_at is null then t.id
                when p.redirect_target_id is not null then null
                when exists (select 1 from public.audit_issues a where a.page_id = p.id and a.resolved_at is null and a.issue_code = 'old_url_error') then null
                else p.id end as counts_as
      from public.seo_pages p left join public.seo_pages t on t.id = p.redirect_target_id
  ), per_page as (
    select d.query_id, m.counts_as as page_id, sum(d.impressions)::bigint as impressions, sum(d.clicks)::bigint as clicks,
           round(sum(d.position * d.impressions) / nullif(sum(d.impressions), 0), 1) as position
      from public.gsc_daily_query_page d
      join public.gsc_queries q on q.id = d.query_id
      join page_map m on m.page_id = d.page_id and m.counts_as is not null
      join public.seo_pages p on p.id = m.counts_as and p.locale = q.locale
     where d.date between p_from and p_to
     group by d.query_id, m.counts_as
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
