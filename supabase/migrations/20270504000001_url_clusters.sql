-- Duplicate-pattern clusters (additive). A cluster is a live page and every old URL Search Console still shows that
-- ends up on it (seo_pages.redirect_target_id, recorded by the technical audit's old-URL check), English and Arabic
-- together. Grouping by where URLs really go, not by URL pattern: the website merged services and removed
-- service + area pairs, so an old /services/<service>/<area> URL often lands on another service's page or the area page.
--
-- A new change kind, 'consolidate', proposes one-hop 301s for old URLs that do not redirect cleanly and updates the
-- website's own links that still point at old URLs. It goes through the same approval workflow as every change.

alter table public.change_requests drop constraint if exists change_requests_kind_check;
alter table public.change_requests add constraint change_requests_kind_check check (kind in ('meta', 'internal_link', 'consolidate'));

-- Inputs for the clusters, for signed-in users (RLS applies) and the automation.
--   members: old URLs (not in the sitemap) with impressions in the last p_days days of data, an open old-URL finding,
--            or a known destination; their open old-URL findings, and the live pages that still link to them.
--   targets: the live pages they end on, with their other-language page and Google / duplicate findings.
create or replace function public.url_cluster_pages(p_days int default 28) returns jsonb
language sql stable set search_path = public as $$
  with last as (select max(date) as d from public.gsc_daily_page),
  imp as (
    select g.page_id, sum(g.impressions)::bigint as impressions, sum(g.clicks)::bigint as clicks
      from public.gsc_daily_page g, last where g.date > last.d - greatest(p_days, 1) group by g.page_id
  ),
  issues as (
    select a.page_id, jsonb_agg(jsonb_build_object('code', a.issue_code, 'severity', a.severity, 'details', a.details) order by a.issue_code) as list,
           array_agg(a.issue_code) as codes
      from public.audit_issues a where a.resolved_at is null group by a.page_id
  ),
  members as (
    select p.* from public.seo_pages p left join imp i on i.page_id = p.id left join issues s on s.page_id = p.id
     where not p.in_sitemap and p.removed_at is null
       and (coalesce(i.impressions, 0) > 0 or p.redirect_target_id is not null or s.codes && public.old_url_codes())
  ),
  inbound as (
    select l.target_page_id as page_id, count(distinct l.source_page_id) as n,
           (array_agg(distinct src.path))[1:5] as sources
      from public.page_links l join public.seo_pages src on src.id = l.source_page_id
     where src.in_sitemap and src.removed_at is null and l.target_page_id in (select id from members)
     group by l.target_page_id
  ),
  target_ids as (
    select distinct redirect_target_id as id from members where redirect_target_id is not null
    union select t.alternate_page_id from members m join public.seo_pages t on t.id = m.redirect_target_id where t.alternate_page_id is not null
  )
  select jsonb_build_object(
    'members', coalesce((select jsonb_agg(jsonb_build_object(
        'id', m.id, 'url', m.url, 'path', m.path, 'locale', m.locale, 'target_id', m.redirect_target_id,
        'checked_at', m.redirect_checked_at, 'impressions', coalesce(i.impressions, 0), 'clicks', coalesce(i.clicks, 0),
        'issues', coalesce((select jsonb_agg(x) from jsonb_array_elements(s.list) x where x->>'code' = any(public.old_url_codes())), '[]'::jsonb),
        'inbound', coalesce(b.n, 0), 'linked_from', coalesce(to_jsonb(b.sources), '[]'::jsonb)) order by coalesce(i.impressions, 0) desc, m.path)
      from members m left join imp i on i.page_id = m.id left join issues s on s.page_id = m.id left join inbound b on b.page_id = m.id), '[]'::jsonb),
    'targets', coalesce((select jsonb_agg(jsonb_build_object(
        'id', t.id, 'url', t.url, 'path', t.path, 'locale', t.locale, 'page_type', t.page_type, 'live', t.in_sitemap and t.removed_at is null,
        'alternate_id', t.alternate_page_id, 'impressions', coalesce(i.impressions, 0),
        'google_canonical', (select x->'details'->>'google_canonical' from jsonb_array_elements(s.list) x where x->>'code' = 'google_canonical_other' limit 1),
        'google_duplicate', coalesce('google_canonical_other' = any(s.codes), false),
        'near_duplicate', coalesce('near_duplicate' = any(s.codes), false)))
      from public.seo_pages t left join imp i on i.page_id = t.id left join issues s on s.page_id = t.id
     where t.id in (select id from target_ids)), '[]'::jsonb))
$$;

revoke execute on function public.url_cluster_pages(int) from public, anon;
grant  execute on function public.url_cluster_pages(int) to authenticated, service_role;
