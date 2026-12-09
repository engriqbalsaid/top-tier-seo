-- Technical audit findings across pages and from Google (additive):
--   google_canonical_other   URL Inspection says Google chose another canonical, or files the page as a duplicate
--   near_duplicate           most of a page's text is the same as another page in the same language
--   old_url_*                URLs no longer in the sitemap that still get Search Console impressions, checked by fetching
--                            them: a correct single 301 (info), not redirected, an error, a redirect chain, a 302/307
-- The crawler (record_page_audit) no longer resolves these codes: each check opens and resolves its own.
-- Old URLs that redirect are linked to their final page (seo_pages.redirect_target_id), and growth opportunities credit
-- the old URL's query impressions to that page instead of the retired URL.

alter table public.seo_pages
  add column if not exists redirect_target_id  uuid references public.seo_pages(id) on delete set null,
  add column if not exists redirect_checked_at timestamptz;

-- URLs compared without a trailing slash and case (percent-encoding may be upper or lower case).
create or replace function public.url_key(p_url text) returns text
language sql immutable set search_path = public as $$
  select lower(regexp_replace(coalesce(p_url, ''), '/+$', ''))
$$;

-- Issue codes owned by the old-URL check, and by any check other than the page crawl.
create or replace function public.old_url_codes() returns text[]
language sql immutable set search_path = public as $$
  select array['old_url_impressions','old_url_not_redirected','old_url_error','old_url_redirect_chain','old_url_temporary_redirect']
$$;
create or replace function public.audit_finding_codes() returns text[]
language sql immutable set search_path = public as $$
  select array['google_canonical_other','near_duplicate'] || public.old_url_codes()
$$;

-- ================================================================== ingest (service role)

-- Same as before, except that issues owned by other checks (audit_finding_codes) are left alone.
create or replace function public.record_page_audit(p_page_id uuid, p_audit jsonb, p_issues jsonb, p_links jsonb, p_content jsonb)
returns jsonb
language plpgsql set search_path = public as $$
declare v_opened int; v_resolved int;
begin
  insert into public.page_audits (page_id, http_status, final_url, redirect_chain, response_ms, html_bytes, indexable, robots,
                                  canonical_url, title, meta_description, h1, word_count, html_lang, html_dir, hreflang,
                                  schema_types, images_total, images_missing_alt, internal_links_out, error)
  values (p_page_id, (p_audit->>'http_status')::int, p_audit->>'final_url', coalesce(p_audit->'redirect_chain', '[]'),
          (p_audit->>'response_ms')::int, (p_audit->>'html_bytes')::int, (p_audit->>'indexable')::boolean, p_audit->>'robots',
          p_audit->>'canonical_url', p_audit->>'title', p_audit->>'meta_description',
          coalesce((select array_agg(x) from jsonb_array_elements_text(p_audit->'h1') x), '{}'),
          (p_audit->>'word_count')::int, p_audit->>'html_lang', p_audit->>'html_dir', coalesce(p_audit->'hreflang', '{}'),
          coalesce((select array_agg(x) from jsonb_array_elements_text(p_audit->'schema_types') x), '{}'),
          (p_audit->>'images_total')::int, (p_audit->>'images_missing_alt')::int, (p_audit->>'internal_links_out')::int,
          p_audit->>'error');

  update public.seo_pages
     set last_audited_at = now(), last_crawled_at = now(),
         http_status = (p_audit->>'http_status')::int, indexable = (p_audit->>'indexable')::boolean,
         canonical_url = coalesce(p_audit->>'canonical_url', canonical_url),
         title = coalesce(p_audit->>'title', title), meta_description = coalesce(p_audit->>'meta_description', meta_description),
         h1 = coalesce(p_audit->'h1'->>0, h1), word_count = coalesce((p_audit->>'word_count')::int, word_count),
         content_hash = coalesce(p_audit->>'content_hash', content_hash)
   where id = p_page_id;

  if p_content is not null and p_content ? 'text' then
    insert into public.page_content (page_id, text, headings, updated_at)
    values (p_page_id, left(p_content->>'text', 30000), coalesce(p_content->'headings', '[]'), now())
    on conflict (page_id) do update set text = excluded.text, headings = excluded.headings, updated_at = now();
  end if;

  if p_links is not null then
    delete from public.page_links where source_page_id = p_page_id;
    insert into public.page_links (source_page_id, target_url, target_page_id, anchor_text, nofollow)
    select distinct on (l->>'target_url') p_page_id, l->>'target_url',
           (select t.id from public.seo_pages t where t.company_id = public.default_company_id() and t.url = l->>'target_url'),
           left(l->>'anchor_text', 300), coalesce((l->>'nofollow')::boolean, false)
      from jsonb_array_elements(p_links) l where l->>'target_url' is not null;
  end if;

  update public.audit_issues a set last_seen_at = now(), severity = i->>'severity', details = coalesce(i->'details', '{}')
    from jsonb_array_elements(coalesce(p_issues, '[]')) i
   where a.page_id = p_page_id and a.resolved_at is null and a.issue_code = i->>'code';
  insert into public.audit_issues (page_id, issue_code, severity, details)
  select p_page_id, i->>'code', i->>'severity', coalesce(i->'details', '{}')
    from jsonb_array_elements(coalesce(p_issues, '[]')) i
   where not exists (select 1 from public.audit_issues a where a.page_id = p_page_id and a.resolved_at is null and a.issue_code = i->>'code');
  get diagnostics v_opened = row_count;
  update public.audit_issues a set resolved_at = now()
   where a.page_id = p_page_id and a.resolved_at is null
     and a.issue_code <> all(public.audit_finding_codes())
     and not exists (select 1 from jsonb_array_elements(coalesce(p_issues, '[]')) i where i->>'code' = a.issue_code);
  get diagnostics v_resolved = row_count;
  return jsonb_build_object('opened', v_opened, 'resolved', v_resolved);
end $$;

-- Results of one finding check. p_codes: the codes this check owns; p_page_ids: the pages it looked at;
-- p_issues: [{page_id, code, severity, details}] found now. Open issues with these codes on these pages that were not
-- found again are resolved; issues on other pages are left alone.
create or replace function public.record_findings(p_codes text[], p_page_ids uuid[], p_issues jsonb) returns jsonb
language plpgsql set search_path = public as $$
declare v_opened int; v_resolved int;
begin
  if p_codes is null or not (p_codes <@ public.audit_finding_codes()) then
    raise exception 'record_findings only takes finding codes' using errcode = 'P0001';
  end if;
  create temp table _f on commit drop as
  select distinct on ((i->>'page_id')::uuid, i->>'code') (i->>'page_id')::uuid as page_id, i->>'code' as code,
         i->>'severity' as severity, coalesce(i->'details', '{}'::jsonb) as details
    from jsonb_array_elements(coalesce(p_issues, '[]')) i
   where i->>'code' = any(p_codes) and (i->>'page_id')::uuid = any(coalesce(p_page_ids, '{}'));

  update public.audit_issues a set last_seen_at = now(), severity = f.severity, details = f.details
    from _f f where a.page_id = f.page_id and a.issue_code = f.code and a.resolved_at is null;
  insert into public.audit_issues (page_id, issue_code, severity, details)
  select f.page_id, f.code, f.severity, f.details from _f f
   where not exists (select 1 from public.audit_issues a where a.page_id = f.page_id and a.issue_code = f.code and a.resolved_at is null);
  get diagnostics v_opened = row_count;
  update public.audit_issues a set resolved_at = now()
   where a.resolved_at is null and a.issue_code = any(p_codes) and a.page_id = any(coalesce(p_page_ids, '{}'))
     and not exists (select 1 from _f f where f.page_id = a.page_id and f.code = a.issue_code);
  get diagnostics v_resolved = row_count;
  drop table _f;
  return jsonb_build_object('opened', v_opened, 'resolved', v_resolved);
end $$;

-- Google-chosen canonical vs ours, from one URL Inspection result (sitemap pages only).
create or replace function public.google_canonical_issue(p_url text, p_result jsonb) returns jsonb
language sql immutable set search_path = public as $$
  select case
    when (nullif(p_result->>'googleCanonical', '') is not null
          and public.url_key(p_result->>'googleCanonical') <> public.url_key(coalesce(nullif(p_result->>'userCanonical', ''), p_url)))
      or coalesce(p_result->>'coverageState', '') ilike 'duplicate%'
    then jsonb_build_array(jsonb_build_object('code', 'google_canonical_other', 'severity', 'warning', 'details',
           jsonb_strip_nulls(jsonb_build_object('google_canonical', nullif(p_result->>'googleCanonical', ''),
                                                'user_canonical', nullif(p_result->>'userCanonical', ''),
                                                'coverage', nullif(p_result->>'coverageState', '')))))
    else '[]'::jsonb end
$$;

-- Same as before, plus the google_canonical_other finding for sitemap pages.
create or replace function public.record_url_inspection(p_page_id uuid, p_result jsonb) returns void
language plpgsql set search_path = public as $$
declare v_url text; v_live boolean;
begin
  insert into public.index_status_history (page_id, verdict, coverage_state, indexing_state, robots_txt_state,
                                           page_fetch_state, google_canonical, user_canonical, last_crawl_time, raw)
  values (p_page_id, p_result->>'verdict', p_result->>'coverageState', p_result->>'indexingState', p_result->>'robotsTxtState',
          p_result->>'pageFetchState', p_result->>'googleCanonical', p_result->>'userCanonical',
          nullif(p_result->>'lastCrawlTime', '')::timestamptz, coalesce(p_result, '{}'::jsonb));
  update public.seo_pages
     set index_verdict = p_result->>'verdict', index_coverage_state = p_result->>'coverageState',
         google_canonical = p_result->>'googleCanonical', last_inspected_at = now()
   where id = p_page_id
  returning url, in_sitemap and removed_at is null into v_url, v_live;
  if v_url is not null then
    perform public.record_findings(array['google_canonical_other'], array[p_page_id],
      (select coalesce(jsonb_agg(i || jsonb_build_object('page_id', p_page_id)), '[]'::jsonb)
         from jsonb_array_elements(case when v_live then public.google_canonical_issue(v_url, p_result) else '[]'::jsonb end) i));
  end if;
end $$;

-- Old URLs to check: not in the sitemap, with impressions in the last p_days days of Search Console data.
-- Never checked first, then checked longest ago.
create or replace function public.old_url_candidates(p_days int default 28, p_limit int default 300)
returns table (page_id uuid, url text, impressions bigint, clicks bigint)
language sql stable set search_path = public as $$
  with last as (select max(date) as d from public.gsc_daily_page),
  imp as (
    select g.page_id, sum(g.impressions)::bigint as impressions, sum(g.clicks)::bigint as clicks
      from public.gsc_daily_page g, last
     where g.date > last.d - greatest(p_days, 1)
     group by g.page_id having sum(g.impressions) > 0
  )
  select p.id, p.url, i.impressions, i.clicks
    from imp i join public.seo_pages p on p.id = i.page_id
   where not p.in_sitemap and p.removed_at is null
   order by p.redirect_checked_at nulls first, i.impressions desc
   limit greatest(p_limit, 0)
$$;

-- Results of checking old URLs. p_rows: [{page_id, final_url (when it redirects), issues: [{code, severity, details}]}].
-- Links each redirecting URL to its final page, records the old_url_* findings, and resolves them on pages that are
-- back in the sitemap or had no impressions in the last p_days days.
create or replace function public.record_old_url_checks(p_rows jsonb, p_days int default 28) returns jsonb
language plpgsql set search_path = public as $$
declare v jsonb; v_stale int;
begin
  update public.seo_pages p
     set redirect_checked_at = now(),
         redirect_target_id = (select t.id from public.seo_pages t
                                where t.company_id = p.company_id and public.url_key(t.url) = public.url_key(r->>'final_url')
                                  and t.id <> p.id order by t.in_sitemap desc, t.created_at limit 1)
    from jsonb_array_elements(coalesce(p_rows, '[]')) r
   where p.id = (r->>'page_id')::uuid;

  v := public.record_findings(public.old_url_codes(),
         (select coalesce(array_agg((r->>'page_id')::uuid), '{}') from jsonb_array_elements(coalesce(p_rows, '[]')) r),
         (select coalesce(jsonb_agg(i || jsonb_build_object('page_id', r->>'page_id')), '[]'::jsonb)
            from jsonb_array_elements(coalesce(p_rows, '[]')) r cross join jsonb_array_elements(coalesce(r->'issues', '[]')) i));

  with last as (select max(date) as d from public.gsc_daily_page)
  update public.audit_issues a set resolved_at = now()
    from public.seo_pages p, last
   where a.page_id = p.id and a.resolved_at is null and a.issue_code = any(public.old_url_codes())
     and (p.in_sitemap or p.removed_at is not null
          or not exists (select 1 from public.gsc_daily_page g where g.page_id = p.id and g.date > last.d - greatest(p_days, 1) and g.impressions > 0));
  get diagnostics v_stale = row_count;
  return v || jsonb_build_object('resolved_stale', v_stale);
end $$;

-- ================================================================== reporting (signed-in users)

-- Same as before; issues on old URLs (not in the sitemap) now count too, and Google's own duplicate count is shown.
create or replace function public.technical_overview() returns jsonb
language sql stable set search_path = public as $$
  with live as (select * from public.seo_pages where in_sitemap and removed_at is null),
  open_issues as (
    select a.* from public.audit_issues a join public.seo_pages p on p.id = a.page_id
     where a.resolved_at is null and p.removed_at is null
       and (p.in_sitemap or a.issue_code like 'old\_url\_%')
  )
  select jsonb_build_object(
    'pages', (select count(*) from live),
    'audited', (select count(*) from live where last_audited_at is not null),
    'last_audit', (select max(last_audited_at) from live),
    'critical', (select count(*) from open_issues where severity = 'critical'),
    'warning', (select count(*) from open_issues where severity = 'warning'),
    'info', (select count(*) from open_issues where severity = 'info'),
    'pages_with_critical', (select count(distinct page_id) from open_issues where severity = 'critical'),
    'by_code', coalesce((select jsonb_agg(jsonb_build_object('code', issue_code, 'severity', severity, 'pages', n) order by
                           case severity when 'critical' then 0 when 'warning' then 1 else 2 end, n desc)
                          from (select issue_code,
                                       case min(case severity when 'critical' then 0 when 'warning' then 1 else 2 end)
                                         when 0 then 'critical' when 1 then 'warning' else 'info' end as severity,
                                       count(*) as n from open_issues group by issue_code) x), '[]'),
    'psi_tested', (select count(*) from live where psi_tested_at is not null),
    'psi_avg', (select round(avg(performance_score)) from live where performance_score is not null),
    'cwv_poor', (select count(*) from live where lcp_ms > 4000 or cls > 0.25 or inp_ms > 500),
    'duplicate_titles', (select count(*) from (select lower(title) from live where title is not null and title <> '' group by lower(title), locale having count(*) > 1) d),
    'duplicate_meta', (select count(*) from (select lower(meta_description) from live where meta_description is not null and meta_description <> '' group by lower(meta_description), locale having count(*) > 1) d),
    'orphans', (select count(*) from live p where p.last_audited_at is not null and p.page_type <> 'home'
                  and not exists (select 1 from public.page_links l where l.target_page_id = p.id and l.source_page_id <> p.id)),
    'broken_links', (select count(*) from public.page_links l join public.seo_pages t on t.id = l.target_page_id where t.http_status >= 400),
    'inspected', (select count(*) from live where last_inspected_at is not null),
    'google_duplicates', (select count(*) from open_issues where issue_code = 'google_canonical_other'),
    'old_urls', (select count(distinct page_id) from open_issues where issue_code like 'old\_url\_%'))
$$;

-- Growth opportunities: as before, but a query's impressions on an old URL that redirects count for the page it
-- redirects to (the old URL has no content to change).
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
    select d.query_id, coalesce(sp.redirect_target_id, d.page_id) as page_id, sum(d.impressions) as impressions
      from public.gsc_daily_query_page d join q on q.query_id = d.query_id
      left join public.seo_pages sp on sp.id = d.page_id
     where d.date between p_from and p_to
     group by d.query_id, coalesce(sp.redirect_target_id, d.page_id)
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

-- ------------------------------------------------------------------ backfill
-- Pages already inspected get the Google-canonical finding from their latest inspection now, not on the next one.
insert into public.audit_issues (page_id, issue_code, severity, details)
select p.id, i->>'code', i->>'severity', i->'details'
  from public.seo_pages p
  join lateral (select h.raw from public.index_status_history h where h.page_id = p.id order by h.inspected_at desc limit 1) h on true
  cross join lateral jsonb_array_elements(public.google_canonical_issue(p.url, h.raw)) i
 where p.in_sitemap and p.removed_at is null
   and not exists (select 1 from public.audit_issues a where a.page_id = p.id and a.issue_code = 'google_canonical_other' and a.resolved_at is null);

-- --------------------------------------------------------------------------- grants
revoke execute on function public.record_findings(text[], uuid[], jsonb)  from public, anon, authenticated;
revoke execute on function public.old_url_candidates(int, int)            from public, anon, authenticated;
revoke execute on function public.record_old_url_checks(jsonb, int)       from public, anon, authenticated;
grant  execute on function public.record_findings(text[], uuid[], jsonb)  to service_role;
grant  execute on function public.old_url_candidates(int, int)            to service_role;
grant  execute on function public.record_old_url_checks(jsonb, int)       to service_role;

revoke execute on function public.url_key(text)                           from public, anon;
revoke execute on function public.audit_finding_codes()                   from public, anon;
revoke execute on function public.old_url_codes()                         from public, anon;
revoke execute on function public.google_canonical_issue(text, jsonb)     from public, anon;
grant  execute on function public.url_key(text)                           to authenticated, service_role;
grant  execute on function public.audit_finding_codes()                   to authenticated, service_role;
grant  execute on function public.old_url_codes()                         to authenticated, service_role;
grant  execute on function public.google_canonical_issue(text, jsonb)     to authenticated, service_role;
