-- URL Inspection: "Google chose a different canonical" where the URL Google chose is this page's own old address,
-- which now sends one permanent redirect straight to the page. That is Google still moving to the new URL after a
-- URL change, not duplicate content. The index_inspection job checks the redirect live and adds
-- googleCanonicalRedirectsHere = true to the result; such pages get the info finding google_prefers_old_url instead
-- of google_canonical_other, so they no longer lose the duplicate_content points in content_scores and the nightly
-- automation no longer skips them. Google choosing a different page (or an old URL that does not redirect here)
-- stays google_canonical_other.

create or replace function public.audit_finding_codes() returns text[]
language sql immutable set search_path = public as $$
  select array['google_canonical_other','google_prefers_old_url','near_duplicate'] || public.old_url_codes()
$$;

create or replace function public.google_canonical_issue(p_url text, p_result jsonb) returns jsonb
language sql immutable set search_path = public as $$
  select case
    when (nullif(p_result->>'googleCanonical', '') is not null
          and public.url_key(p_result->>'googleCanonical') <> public.url_key(coalesce(nullif(p_result->>'userCanonical', ''), p_url)))
      or coalesce(p_result->>'coverageState', '') ilike 'duplicate%'
    then jsonb_build_array(jsonb_build_object(
           'code', case when coalesce((p_result->>'googleCanonicalRedirectsHere')::boolean, false)
                         and nullif(p_result->>'googleCanonical', '') is not null
                        then 'google_prefers_old_url' else 'google_canonical_other' end,
           'severity', case when coalesce((p_result->>'googleCanonicalRedirectsHere')::boolean, false)
                             and nullif(p_result->>'googleCanonical', '') is not null
                            then 'info' else 'warning' end,
           'details', jsonb_strip_nulls(jsonb_build_object('google_canonical', nullif(p_result->>'googleCanonical', ''),
                                                           'user_canonical', nullif(p_result->>'userCanonical', ''),
                                                           'coverage', nullif(p_result->>'coverageState', '')))))
    else '[]'::jsonb end
$$;

-- Same as before, except that each inspection now settles both Google-canonical codes (one replaces the other).
create or replace function public.record_url_inspection(p_page_id uuid, p_result jsonb) returns void
language plpgsql set search_path = public as $$
declare v_url text; v_live boolean; v_company uuid := public.default_company_id();
begin
  insert into public.index_status_history (page_id, verdict, coverage_state, indexing_state, robots_txt_state,
                                           page_fetch_state, google_canonical, user_canonical, last_crawl_time, raw)
  select p_page_id, p_result->>'verdict', p_result->>'coverageState', p_result->>'indexingState', p_result->>'robotsTxtState',
          p_result->>'pageFetchState', p_result->>'googleCanonical', p_result->>'userCanonical',
          nullif(p_result->>'lastCrawlTime', '')::timestamptz, coalesce(p_result, '{}'::jsonb)
   where exists (select 1 from public.seo_pages s where s.id = p_page_id and s.company_id = v_company);
  update public.seo_pages
     set index_verdict = p_result->>'verdict', index_coverage_state = p_result->>'coverageState',
         google_canonical = p_result->>'googleCanonical', last_inspected_at = now()
   where id = p_page_id and company_id = v_company
  returning url, in_sitemap and removed_at is null into v_url, v_live;
  if v_url is not null then
    perform public.record_findings(array['google_canonical_other','google_prefers_old_url'], array[p_page_id],
      (select coalesce(jsonb_agg(i || jsonb_build_object('page_id', p_page_id)), '[]'::jsonb)
         from jsonb_array_elements(case when v_live then public.google_canonical_issue(v_url, p_result) else '[]'::jsonb end) i));
  end if;
end $$;

-- Open findings recorded before this change: reclassify those whose chosen URL is already known (from the old-URL
-- check) to redirect to this page. The rest are settled by the next inspection of each page.
update public.audit_issues a
   set issue_code = 'google_prefers_old_url', severity = 'info', last_seen_at = now()
  from public.seo_pages p
 where a.page_id = p.id and a.resolved_at is null and a.issue_code = 'google_canonical_other'
   and a.details->>'google_canonical' is not null
   and exists (select 1 from public.seo_pages o
                where o.company_id = p.company_id and o.redirect_target_id = p.id
                  and public.url_key(o.url) = public.url_key(a.details->>'google_canonical'))
   and not exists (select 1 from public.audit_issues b
                    where b.page_id = a.page_id and b.issue_code = 'google_prefers_old_url' and b.resolved_at is null);
