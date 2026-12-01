-- Content checks, refined: the same word-based matching as 20270126000001, plus
--  * Arabic spelling variants count as the same letter: ى = ي, and أ / إ / آ = ا
--    (searchers type "دبى" for "دبي" and drop hamzas);
--  * an English plural matches the singular: "bathrooms" in a query matches "Bathroom" in a title.
create or replace function public.seo_words_present(p_text text, p_phrase text) returns boolean
language sql immutable set search_path = public as $$
  select coalesce(bool_and(position(case when w ~ '^[a-z]{4,}s$' and w !~ 'ss$' then left(w, -1) else w end in t) > 0), true)
    from (select translate(lower(coalesce(p_text, '')), 'ىأإآ', 'يااا') as t) tx,
         lateral (select case when w0 ~ '^ال' and length(w0) > 4 then substr(w0, 3) else w0 end as w
                    from regexp_split_to_table(translate(lower(coalesce(p_phrase, '')), 'ىأإآ', 'يااا'), '[[:space:][:punct:]]+') as w0) x
   where length(w) >= 2
     and w not in ('the','and','for','from','with','near','me','my','in','on','at','of','to','a','an','is','are','or','by',
                   'best','top','how','what','why','does','do','can','dubai','uae',
                   'في','من','على','عن','مع','او','و','دبي','الامارات','افضل')
$$;
