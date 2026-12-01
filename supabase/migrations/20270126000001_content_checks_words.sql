-- Content checks match on WORDS, not the exact phrase: a query counts as "in the title" when each meaningful word of it
-- appears there, in any order. Small words ("the", "from", "in"…) and "Dubai" (every page is about Dubai) are ignored,
-- and the Arabic article "ال" is ignored. Before, "water heater leaking from bottom" failed against an H1 saying
-- "leaking from the bottom", and every area page failed for not saying "dubai".
-- Area pages are short local guides: "too little content" now starts below 400 words for them (600 for service and
-- blog pages, as before).

create or replace function public.seo_words_present(p_text text, p_phrase text) returns boolean
language sql immutable set search_path = public as $$
  select coalesce(bool_and(position(w in lower(coalesce(p_text, ''))) > 0), true)
    from (select case when w0 ~ '^ال' and length(w0) > 4 then substr(w0, 3) else w0 end as w
            from regexp_split_to_table(lower(coalesce(p_phrase, '')), '[[:space:][:punct:]]+') as w0) x
   where length(w) >= 2
     and w not in ('the','and','for','from','with','near','me','my','in','on','at','of','to','a','an','is','are','or','by',
                   'best','top','how','what','why','does','do','can','dubai','uae',
                   'في','من','على','عن','مع','او','أو','و','دبي','الإمارات','الامارات','افضل','أفضل')
$$;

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
  striking as (
    select q.page_id, count(*) as n from q join public.page_content c on c.page_id = q.page_id
     where q.position between 4 and 20 and q.impressions >= 10
       and not public.seo_words_present(c.text, q.query)
     group by q.page_id
  ),
  checks as (
    select p.*, t.query as top_query, coalesce(k.keyword, lower(t.query)) as focus, tt.clicks, tt.impressions, tt.position,
           coalesce(i.n, 0) as inbound, coalesce(s.n, 0) as striking, coalesce(la.schema_types, '{}') as schema_types
      from live p left join top t on t.page_id = p.id left join kw k on k.page_id = p.id
      left join totals tt on tt.page_id = p.id left join inbound i on i.page_id = p.id
      left join striking s on s.page_id = p.id left join la on la.page_id = p.id
  ),
  failed as (
    select c.*, array_remove(array[
      case when c.title is null or length(c.title) < 20 or length(c.title) > 65 then 'title_length' end,
      case when c.meta_description is null or length(c.meta_description) < 70 or length(c.meta_description) > 165 then 'meta_length' end,
      case when c.focus is not null and not public.seo_words_present(c.title, c.focus) then 'focus_not_in_title' end,
      case when c.focus is not null and not public.seo_words_present(c.h1, c.focus) then 'focus_not_in_h1' end,
      case when c.focus is not null and not public.seo_words_present(c.meta_description, c.focus) then 'focus_not_in_meta' end,
      case when coalesce(c.word_count, 0) < (case when c.page_type in ('service','sub_service','blog') then 600 when c.page_type = 'service_area' then 400 else 250 end) then 'thin_content' end,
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
                                                      when 'striking_queries_missing' then 10 when 'focus_not_in_h1' then 10 when 'few_internal_links' then 10
                                                      when 'title_length' then 8 when 'meta_length' then 6 when 'focus_not_in_meta' then 5
                                                      when 'no_faq_schema' then 5 when 'no_language_pair' then 4 else 0 end), 0)
                             from unnest(f.failed) x))::int,
         coalesce(f.clicks, 0), coalesce(f.impressions, 0), f.position, f.top_query, f.failed, f.striking::int
    from failed f
   order by coalesce(f.impressions, 0) desc
$$;

create or replace function public.content_page_queries(p_page_id uuid, p_from date, p_to date)
returns table (query text, clicks bigint, impressions bigint, avg_position numeric, in_title boolean, in_h1 boolean, in_text boolean)
language sql stable set search_path = public as $$
  with p as (select s.title, s.h1, c.text from public.seo_pages s left join public.page_content c on c.page_id = s.id where s.id = p_page_id)
  select gq.query, sum(d.clicks)::bigint, sum(d.impressions)::bigint,
         round(sum(d.position * d.impressions) / nullif(sum(d.impressions), 0), 1),
         public.seo_words_present(p.title, gq.query),
         public.seo_words_present(p.h1, gq.query),
         public.seo_words_present(p.text, gq.query)
    from public.gsc_daily_query_page d join public.gsc_queries gq on gq.id = d.query_id, p
   where d.page_id = p_page_id and d.date between p_from and p_to
   group by gq.query, p.title, p.h1, p.text
   order by 3 desc
   limit 50
$$;

revoke execute on function public.seo_words_present(text, text) from public, anon;
grant  execute on function public.seo_words_present(text, text) to authenticated, service_role;
