-- Speed: the Content optimisation list and every content page detail took several seconds because content_scores
-- re-lowercased each page's whole text once per word of every search it checks (≈ 12,000 page/search pairs × 3 words
-- on a site with 760 pages), and cannibalization_candidates built each search's page list with a subquery that
-- re-read every row of its working set once per search. Same results, same signatures; only how they are computed changes.

-- The text normalisation used by the word checks (lower case; Arabic ى = ي and أ / إ / آ = ا).
create or replace function public.seo_text_norm(p_text text) returns text
language sql immutable set search_path = public as $$
  select translate(lower(coalesce(p_text, '')), 'ىأإآ', 'يااا')
$$;

-- seo_words_present on text that is already normalised with seo_text_norm, so a long page text is normalised once
-- instead of once per word of the phrase.
create or replace function public.seo_terms_present(p_norm text, p_phrase text) returns boolean
language sql immutable set search_path = public as $$
  select coalesce(bool_and(position(case when w ~ '^[a-z]{4,}s$' and w !~ 'ss$' then left(w, -1) else w end in p_norm) > 0), true)
    from (select case when w0 ~ '^ال' and length(w0) > 4 then substr(w0, 3) else w0 end as w
            from regexp_split_to_table(public.seo_text_norm(p_phrase), '[[:space:][:punct:]]+') as w0) x
   where length(w) >= 2
     and w not in ('the','and','for','from','with','near','me','my','in','on','at','of','to','a','an','is','are','or','by',
                   'best','top','how','what','why','does','do','can','dubai','uae',
                   'في','من','على','عن','مع','او','و','دبي','الامارات','افضل')
$$;

-- Same rule as before (20270202000001); the text is now normalised once per call.
create or replace function public.seo_words_present(p_text text, p_phrase text) returns boolean
language sql immutable set search_path = public as $$
  select public.seo_terms_present(public.seo_text_norm(p_text), p_phrase)
$$;

-- As 20270713000001; each search's page list is now built in one grouped pass (pages with equal impressions, and
-- searches that tie, are now listed in a fixed order).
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
  ), page_lists as (
    select s.query_id, jsonb_agg(jsonb_build_object('page_id', s.page_id, 'path', p.path, 'url', p.url, 'impressions', s.impressions,
                                                    'clicks', s.clicks, 'position', s.position, 'share', round(s.share, 3))
                                 order by s.impressions desc, p.path) as pages
      from shares s join public.seo_pages p on p.id = s.page_id
     where s.share >= p_min_share
     group by s.query_id
  )
  select q.id, q.query, q.locale, t.impressions::bigint, t.clicks::bigint, c.n::int, round(c.top_share, 3),
         -- 0-100: how evenly impressions are split (100 = perfectly split) weighted up for larger queries
         least(100, round((1 - c.top_share) * 200 * least(1, log(greatest(t.impressions, 1)) / 3)))::int,
         pl.pages,
         dm.query_id is not null, dm.note
    from competing c
    join totals t using (query_id)
    join public.gsc_queries q on q.id = c.query_id
    left join page_lists pl on pl.query_id = c.query_id
    left join public.cannibalization_dismissals dm on dm.query_id = q.id
   where c.n >= 2 and t.impressions >= p_min_impressions
   order by dm.query_id is not null, 8 desc, t.impressions desc, q.query
$$;

-- As 20270511000001, with an optional page: given p_page_id, only that page is scored (the content page detail needs
-- one row, and scoring all pages to show one made every title link slow). Each page's text is now normalised once
-- for the striking-distance check. Calls without p_page_id score every page, as before. PL/pgSQL with a custom plan per
-- call, so each mode is planned with its own row counts (a shared plan for "one page or all" picked nested loops that
-- took over 10 seconds for all pages). A page's top search, when two tie on impressions, is now the first alphabetically.
drop function if exists public.content_scores(date, date);
create or replace function public.content_scores(p_from date, p_to date, p_page_id uuid default null)
returns table (page_id uuid, path text, url text, locale text, page_type text, score integer, clicks bigint, impressions bigint,
               avg_position numeric, top_query text, failed text[], striking_missing integer)
language plpgsql stable set search_path = public set plan_cache_mode = force_custom_plan as $$
#variable_conflict use_column
begin
  return query
  with live as (select * from public.seo_pages where in_sitemap and removed_at is null and last_audited_at is not null
                                          and (p_page_id is null or id = p_page_id)),
  q as (
    select d.page_id, gq.query, sum(d.clicks) as clicks, sum(d.impressions) as impressions,
           sum(d.position * d.impressions) / nullif(sum(d.impressions), 0) as position
      from public.gsc_daily_query_page d join public.gsc_queries gq on gq.id = d.query_id
     where d.date between p_from and p_to and (p_page_id is null or d.page_id = p_page_id) group by d.page_id, gq.query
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
  near as (select * from q where q.position between 4 and 20 and q.impressions >= 10),
  texts as materialized (select c.page_id, public.seo_text_norm(c.text) as t from public.page_content c
                          where c.page_id in (select page_id from near)),
  striking as (
    select near.page_id, count(*) as n from near join texts c on c.page_id = near.page_id
     where not public.seo_terms_present(c.t, near.query)
     group by near.page_id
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

-- Same access as before: signed-in users and server jobs, not signed-out visitors.
revoke execute on function public.content_scores(date, date, uuid)  from public, anon;
revoke execute on function public.seo_text_norm(text)               from public, anon;
revoke execute on function public.seo_terms_present(text, text)     from public, anon;
grant  execute on function public.content_scores(date, date, uuid)  to authenticated, service_role;
grant  execute on function public.seo_text_norm(text)               to authenticated, service_role;
grant  execute on function public.seo_terms_present(text, text)     to authenticated, service_role;
