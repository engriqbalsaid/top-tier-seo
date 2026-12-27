-- Content optimisation: the page timed out (the API gives a page 8 seconds; content_scores took 9 on the live data).
-- Most of the time went into checking which near-page-1 searches are missing from each page: seo_terms_present ran
-- once per page and search (57,000 calls), splitting the search into words every time. Each search's words are now
-- worked out once and checked against the page texts in one join, with the same rules, so the scores do not change.
-- The API may also give this function up to 30 seconds (PostgREST applies a function's statement_timeout).

create or replace function public.content_scores(p_from date, p_to date, p_page_id uuid default null)
returns table (page_id uuid, path text, url text, locale text, page_type text, score integer, clicks bigint, impressions bigint,
               avg_position numeric, top_query text, failed text[], striking_missing integer)
language plpgsql stable set search_path = public set plan_cache_mode = force_custom_plan as $$
#variable_conflict use_column
begin
  return query
  with live as (select * from public.seo_pages where in_sitemap and removed_at is null and last_audited_at is not null
                                          and (p_page_id is null or id = p_page_id)),
  -- totals per page and search: added up by id (faster than by text), then given the search's text
  q as materialized (
    select a.page_id, gq.query, a.clicks, a.impressions, a.position
      from (select d.page_id, d.query_id, sum(d.clicks) as clicks, sum(d.impressions) as impressions,
                   sum(d.position * d.impressions) / nullif(sum(d.impressions), 0) as position
              from public.gsc_daily_query_page d
             where d.date between p_from and p_to and (p_page_id is null or d.page_id = p_page_id) group by d.page_id, d.query_id) a
      join public.gsc_queries gq on gq.id = a.query_id
  ),
  top as (select distinct on (page_id) page_id, query from q order by page_id, impressions desc, query),
  totals as (select page_id, sum(clicks)::bigint as clicks, sum(impressions)::bigint as impressions,
                    round(sum(position * impressions) / nullif(sum(impressions), 0), 1) as position from q group by page_id),
  kw as (select distinct on (target_page_id) target_page_id as page_id, normalized as keyword from public.seo_keywords
          where target_page_id is not null and (p_page_id is null or target_page_id = p_page_id) order by target_page_id, tracked desc, search_volume desc nulls last),
  inbound as (select target_page_id as page_id, count(distinct source_page_id) as n from public.page_links
               where target_page_id is not null and (p_page_id is null or target_page_id = p_page_id) group by target_page_id),
  la as (select distinct on (page_id) page_id, schema_types from public.page_audits where p_page_id is null or page_id = p_page_id
          order by page_id, audited_at desc),
  -- open duplicate findings from the audit: near-duplicate text (with how many words are on no other page) or Google
  -- treating the page as a duplicate of another URL
  dup as (select page_id, min((details->>'unique_words')::int) filter (where issue_code = 'near_duplicate') as unique_words
            from public.audit_issues where resolved_at is null and issue_code in ('near_duplicate', 'google_canonical_other')
             and (p_page_id is null or page_id = p_page_id)
           group by page_id),
  -- pages sharing a search's impressions with another of the site's pages (same thresholds as the Cannibalization page),
  -- unless a person dismissed that search as intended
  cann as (select distinct (pg->>'page_id')::uuid as page_id
             from public.cannibalization_candidates(p_from, p_to, 50, 0.1) c, jsonb_array_elements(c.pages) pg
            where not c.dismissed),
  -- searches at positions 4-20 whose words are missing from the page text; materialized so each page's text is
  -- normalised once, not once per search
  near as materialized (select * from q where q.position between 4 and 20 and q.impressions >= 10),
  texts as materialized (select c.page_id, public.seo_text_norm(c.text) as t from public.page_content c
                          where c.page_id in (select page_id from near)),
  -- each search's words, worked out once per search (not once per page): the same words seo_terms_present checks
  qwords as materialized (
    select s.query, case when x.w ~ '^[a-z]{4,}s$' and x.w !~ 'ss$' then left(x.w, -1) else x.w end as w
      from (select distinct near.query from near) s,
           lateral (select case when w0 ~ '^ال' and length(w0) > 4 then substr(w0, 3) else w0 end as w
                      from regexp_split_to_table(public.seo_text_norm(s.query), '[[:space:][:punct:]]+') as w0) x
     where length(x.w) >= 2
       and x.w not in ('the','and','for','from','with','near','me','my','in','on','at','of','to','a','an','is','are','or','by',
                       'best','top','how','what','why','does','do','can','dubai','uae',
                       'في','من','على','عن','مع','او','و','دبي','الامارات','افضل')
  ),
  -- a search is missing from a page when one of its words is not in the page text
  striking as (
    select m.page_id, count(*) as n
      from (select distinct near.page_id, near.query
              from near join texts c on c.page_id = near.page_id join qwords w on w.query = near.query
             where position(w.w in c.t) = 0) m
     group by m.page_id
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
   order by coalesce(f.impressions, 0) desc;
end;
$$;

alter function public.content_scores(date, date, uuid) set statement_timeout = '30s';
revoke execute on function public.content_scores(date, date, uuid) from public, anon;
grant  execute on function public.content_scores(date, date, uuid) to authenticated, service_role;
