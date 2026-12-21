-- SQL 17: the weekend site audit ("technical_audit") hit "canceling statement due to statement timeout" in two steps.
--
-- 1. record_old_url_checks matched each checked old URL's final address against every page of the site with a regular
--    expression (url_key) and no index, and found the latest Search Console day by scanning all of the site's daily rows.
--    It now looks the final address up through an index on url_key, and finds the latest day with one index probe per page.
--    old_url_candidates finds the latest day the same way.
-- 2. The link-suggestion step called content_scores (every content check, cannibalization and page-text matching over
--    90 days) only to read each page's impressions and top search. page_search_totals returns just those two.
-- 3. Background jobs use the service_role key. On Supabase that role has no timeout of its own and falls back to the
--    authenticator's 8 seconds. It gets 60 seconds, for server jobs only; signed-in pages keep their 8 seconds.

create index if not exists seo_pages_url_key_idx on public.seo_pages (company_id, public.url_key(url));

-- The latest day with Search Console page data for the current site: one index probe per page.
create or replace function public.gsc_last_page_date() returns date
language sql stable set search_path = public as $$
  select max(x.date)
    from public.seo_pages sp
    cross join lateral (select g.date from public.gsc_daily_page g where g.page_id = sp.id order by g.date desc limit 1) x
   where sp.company_id = (select public.default_company_id())
$$;

create or replace function public.old_url_candidates(p_days integer default 28, p_limit integer default 300)
returns table(page_id uuid, url text, impressions bigint, clicks bigint)
language sql stable set search_path = public as $$
  with last as (select public.gsc_last_page_date() as d),
  imp as (
    select g.page_id, sum(g.impressions)::bigint as impressions, sum(g.clicks)::bigint as clicks
      from public.gsc_daily_page g, last
     where g.date > last.d - greatest(p_days, 1)
       and g.page_id in (select sp.id from public.seo_pages sp where sp.company_id = (select public.default_company_id()))
     group by g.page_id having sum(g.impressions) > 0
  )
  select p.id, p.url, i.impressions, i.clicks
    from imp i join public.seo_pages p on p.id = i.page_id
   where p.company_id = (select public.default_company_id()) and not p.in_sitemap and p.removed_at is null
   order by p.redirect_checked_at nulls first, i.impressions desc
   limit greatest(p_limit, 0)
$$;

create or replace function public.record_old_url_checks(p_rows jsonb, p_days integer default 28) returns jsonb
language plpgsql set search_path = public as $$
declare v_company uuid := public.default_company_id(); v jsonb; v_stale int; v_last date := public.gsc_last_page_date();
begin
  with checked as (
    select distinct on ((r->>'page_id')::uuid) (r->>'page_id')::uuid as page_id, public.url_key(r->>'final_url') as final_key
      from jsonb_array_elements(coalesce(p_rows, '[]')) r
     order by (r->>'page_id')::uuid
  )
  update public.seo_pages p
     set redirect_checked_at = now(),
         redirect_target_id = (select t.id from public.seo_pages t
                                where t.company_id = v_company and public.url_key(t.url) = c.final_key
                                  and t.id <> p.id order by t.in_sitemap desc, t.created_at limit 1)
    from checked c
   where p.id = c.page_id and p.company_id = v_company;

  v := public.record_findings(public.old_url_codes(),
         (select coalesce(array_agg((r->>'page_id')::uuid), '{}') from jsonb_array_elements(coalesce(p_rows, '[]')) r),
         (select coalesce(jsonb_agg(i || jsonb_build_object('page_id', r->>'page_id')), '[]'::jsonb)
            from jsonb_array_elements(coalesce(p_rows, '[]')) r cross join jsonb_array_elements(coalesce(r->'issues', '[]')) i));

  update public.audit_issues a set resolved_at = now()
    from public.seo_pages p
   where a.page_id = p.id and p.company_id = v_company and a.resolved_at is null and a.issue_code = any(public.old_url_codes())
     and (p.in_sitemap or p.removed_at is not null
          or not exists (select 1 from public.gsc_daily_page g where g.page_id = p.id and g.date > v_last - greatest(p_days, 1) and g.impressions > 0));
  get diagnostics v_stale = row_count;
  return v || jsonb_build_object('resolved_stale', v_stale);
end $$;

-- Each live, audited page's Search Console impressions and top search over a date range: the two columns of
-- content_scores that link suggestions use, without the content checks.
create or replace function public.page_search_totals(p_from date, p_to date)
returns table(page_id uuid, impressions bigint, top_query text)
language sql stable set search_path = public as $$
  with live as (select sp.id from public.seo_pages sp
                 where sp.company_id = (select public.default_company_id()) and sp.in_sitemap and sp.removed_at is null
                   and sp.last_audited_at is not null),
  q as (
    select d.page_id, gq.query, sum(d.impressions) as impressions
      from public.gsc_daily_query_page d join public.gsc_queries gq on gq.id = d.query_id
     where d.date between p_from and p_to and d.page_id in (select id from live)
     group by d.page_id, gq.query
  ),
  top as (select distinct on (q.page_id) q.page_id, q.query from q order by q.page_id, q.impressions desc, q.query)
  select q.page_id, sum(q.impressions)::bigint, t.query
    from q join top t on t.page_id = q.page_id
   group by q.page_id, t.query
$$;

revoke execute on function public.gsc_last_page_date()               from public, anon, authenticated;
revoke execute on function public.page_search_totals(date, date)     from public, anon, authenticated;
grant  execute on function public.gsc_last_page_date()               to service_role;
grant  execute on function public.page_search_totals(date, date)     to service_role;

alter role service_role set statement_timeout = '60s';
notify pgrst, 'reload config';
