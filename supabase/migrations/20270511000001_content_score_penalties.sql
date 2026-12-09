-- P3: the content score reflects duplicate, thin and cannibalised pages, so the average is not flattered by them.
--   duplicate_content  an open near_duplicate or google_canonical_other audit finding on the page (-20)
--   thin_content       now also fails when fewer than 300 of the page's words are found on no other page (-15, as before)
--   cannibalized       the page shares a search's impressions with another of the site's pages, the same rule as the
--                      Cannibalization page (50+ impressions, 10%+ share), unless the search was dismissed as intended (-10)
-- Same signature and columns as before; only the checks change.

create or replace function public.content_scores(p_from date, p_to date)
returns table (page_id uuid, path text, url text, locale text, page_type text, score integer, clicks bigint, impressions bigint,
               avg_position numeric, top_query text, failed text[], striking_missing integer)
language sql stable set search_path = public as $$
  with live as (select * from public.seo_pages where in_sitemap and removed_at is null and last_audited_at is not null),
  q as (
    select d.page_id, gq.query, sum(d.clicks) as clicks, sum(d.impressions) as impressions,
           sum(d.position * d.impressions) / nullif(sum(d.impressions), 0) as position
      from public.gsc_daily_query_page d join public.gsc_queries gq on gq.id = d.query_id
     where d.date between p_from and p_to group by d.page_id, gq.query
  ),
  top as (select distinct on (page_id) page_id, query from q order by page_id, impressions desc),
  totals as (select page_id, sum(clicks)::bigint as clicks, sum(impressions)::bigint as impressions,
                    round(sum(position * impressions) / nullif(sum(impressions), 0), 1) as position from q group by page_id),
  kw as (select distinct on (target_page_id) target_page_id as page_id, normalized as keyword from public.seo_keywords
          where target_page_id is not null order by target_page_id, tracked desc, search_volume desc nulls last),
  inbound as (select target_page_id as page_id, count(distinct source_page_id) as n from public.page_links
               where target_page_id is not null group by target_page_id),
  la as (select distinct on (page_id) page_id, schema_types from public.page_audits order by page_id, audited_at desc),
  -- open duplicate findings from the audit: near-duplicate text (with how many words are on no other page) or Google
  -- treating the page as a duplicate of another URL
  dup as (select page_id, min((details->>'unique_words')::int) filter (where issue_code = 'near_duplicate') as unique_words
            from public.audit_issues where resolved_at is null and issue_code in ('near_duplicate', 'google_canonical_other')
           group by page_id),
  -- pages sharing a search's impressions with another of the site's pages (same thresholds as the Cannibalization page),
  -- unless a person dismissed that search as intended
  cann as (select distinct (pg->>'page_id')::uuid as page_id
             from public.cannibalization_candidates(p_from, p_to, 50, 0.1) c, jsonb_array_elements(c.pages) pg
            where not c.dismissed),
  striking as (
    select q.page_id, count(*) as n from q join public.page_content c on c.page_id = q.page_id
     where q.position between 4 and 20 and q.impressions >= 10
       and not public.seo_words_present(c.text, q.query)
     group by q.page_id
  ),
  checks as (
    select p.*, t.query as top_query, coalesce(k.keyword, lower(t.query)) as focus, tt.clicks, tt.impressions, tt.position,
           coalesce(i.n, 0) as inbound, coalesce(s.n, 0) as striking, coalesce(la.schema_types, '{}') as schema_types,
           dup.page_id is not null as duplicate, dup.unique_words, cann.page_id is not null as cannibalized
      from live p left join top t on t.page_id = p.id left join kw k on k.page_id = p.id
      left join totals tt on tt.page_id = p.id left join inbound i on i.page_id = p.id
      left join striking s on s.page_id = p.id left join la on la.page_id = p.id
      left join dup on dup.page_id = p.id left join cann on cann.page_id = p.id
  ),
  failed as (
    select c.*, array_remove(array[
      case when c.title is null or length(c.title) < 20 or length(c.title) > 65 then 'title_length' end,
      case when c.meta_description is null or length(c.meta_description) < 70 or length(c.meta_description) > 165 then 'meta_length' end,
      case when c.focus is not null and not public.seo_words_present(c.title, c.focus) then 'focus_not_in_title' end,
      case when c.focus is not null and not public.seo_words_present(c.h1, c.focus) then 'focus_not_in_h1' end,
      case when c.focus is not null and not public.seo_words_present(c.meta_description, c.focus) then 'focus_not_in_meta' end,
      case when coalesce(c.word_count, 0) < (case when c.page_type in ('service','sub_service','blog') then 600 when c.page_type = 'service_area' then 400 else 250 end)
             or coalesce(c.unique_words, 300) < 300 then 'thin_content' end,
      case when c.duplicate then 'duplicate_content' end,
      case when c.cannibalized then 'cannibalized' end,
      case when c.page_type in ('service','sub_service','service_area') and not ('FAQPage' = any(c.schema_types)) then 'no_faq_schema' end,
      case when c.inbound < 3 and c.page_type <> 'home' then 'few_internal_links' end,
      case when c.alternate_page_id is null then 'no_language_pair' end,
      case when c.striking > 0 then 'striking_queries_missing' end,
      case when c.impressions >= 200 and c.position <= 10 and c.clicks::numeric / nullif(c.impressions, 0) < 0.02 then 'low_ctr' end
    ], null) as failed
      from checks c
  )
  select f.id, f.path, f.url, f.locale, f.page_type,
         greatest(0, 100 - (select coalesce(sum(case x when 'focus_not_in_title' then 15 when 'thin_content' then 15 when 'low_ctr' then 12
                                                      when 'duplicate_content' then 20 when 'cannibalized' then 10
                                                      when 'striking_queries_missing' then 10 when 'focus_not_in_h1' then 10 when 'few_internal_links' then 10
                                                      when 'title_length' then 8 when 'meta_length' then 6 when 'focus_not_in_meta' then 5
                                                      when 'no_faq_schema' then 5 when 'no_language_pair' then 4 else 0 end), 0)
                             from unnest(f.failed) x))::int,
         coalesce(f.clicks, 0), coalesce(f.impressions, 0), f.position, f.top_query, f.failed, f.striking::int
    from failed f
   order by coalesce(f.impressions, 0) desc
$$;
