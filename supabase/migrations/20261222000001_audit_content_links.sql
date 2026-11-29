-- Top Tier SEO, phase 4: technical audit (crawler + PageSpeed), page content, internal link graph,
-- content scores and internal-link suggestions. Additive only.

-- ------------------------------------------------------------------ crawl results
-- One row per page per audit (history). The latest values are also copied onto seo_pages.
create table public.page_audits (
  id                 uuid primary key default gen_random_uuid(),
  page_id            uuid not null references public.seo_pages(id) on delete cascade,
  audited_at         timestamptz not null default now(),
  http_status        integer,
  final_url          text,
  redirect_chain     jsonb not null default '[]'::jsonb,
  response_ms        integer,
  html_bytes         integer,
  indexable          boolean,
  robots             text,
  canonical_url      text,
  title              text,
  meta_description   text,
  h1                 text[] not null default '{}',
  word_count         integer,
  html_lang          text,
  html_dir           text,
  hreflang           jsonb not null default '{}'::jsonb,   -- {"en-AE": url, "ar-AE": url, "x-default": url}
  schema_types       text[] not null default '{}',
  images_total       integer,
  images_missing_alt integer,
  internal_links_out integer,
  error              text
);
create index page_audits_page_idx on public.page_audits (page_id, audited_at desc);

alter table public.seo_pages
  add column if not exists last_audited_at   timestamptz,
  add column if not exists performance_score numeric(5,2),   -- PageSpeed (mobile) 0-100
  add column if not exists lcp_ms            integer,
  add column if not exists cls               numeric(6,3),
  add column if not exists inp_ms            integer,
  add column if not exists cwv_source        text,           -- 'field' (real users, CrUX) or 'lab' (Lighthouse)
  add column if not exists psi_tested_at     timestamptz;
create index if not exists seo_pages_audit_idx on public.seo_pages (last_audited_at nulls first) where in_sitemap and removed_at is null;

-- Visible text and headings of each page (latest crawl), for content checks and link suggestions.
create table public.page_content (
  page_id    uuid primary key references public.seo_pages(id) on delete cascade,
  text       text not null default '',          -- visible text, truncated to 30,000 characters
  headings   jsonb not null default '[]'::jsonb,  -- [{"level": 2, "text": "..."}]
  updated_at timestamptz not null default now()
);

-- Internal links found on each page (replaced on every crawl of the source page).
create table public.page_links (
  source_page_id uuid not null references public.seo_pages(id) on delete cascade,
  target_url     text not null,
  target_page_id uuid references public.seo_pages(id) on delete set null,
  anchor_text    text,
  nofollow       boolean not null default false,
  primary key (source_page_id, target_url)
);
create index page_links_target_idx on public.page_links (target_page_id) where target_page_id is not null;

-- Page-level problems with a lifecycle: opened when first seen, resolved when a later crawl no longer finds them.
create table public.audit_issues (
  id            uuid primary key default gen_random_uuid(),
  page_id       uuid not null references public.seo_pages(id) on delete cascade,
  issue_code    text not null,
  severity      text not null check (severity in ('critical','warning','info')),
  details       jsonb not null default '{}'::jsonb,
  first_seen_at timestamptz not null default now(),
  last_seen_at  timestamptz not null default now(),
  resolved_at   timestamptz
);
create unique index audit_issues_open_unique on public.audit_issues (page_id, issue_code) where resolved_at is null;
create index audit_issues_code_idx on public.audit_issues (issue_code) where resolved_at is null;

-- ------------------------------------------------------- internal-link suggestions
create table public.internal_link_suggestions (
  id             uuid primary key default gen_random_uuid(),
  company_id     uuid not null default public.default_company_id() references public.companies(id),
  source_page_id uuid not null references public.seo_pages(id) on delete cascade,
  target_page_id uuid not null references public.seo_pages(id) on delete cascade,
  anchor_text    text not null,
  context        text,              -- the sentence on the source page where the anchor appears
  reason         text,
  score          numeric(10,2) not null default 0,
  status         text not null default 'new' check (status in ('new','planned','done','dismissed')),
  updated_by     uuid references public.profiles(id) on delete set null,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  constraint internal_link_suggestions_unique unique (source_page_id, target_page_id, anchor_text),
  constraint internal_link_suggestions_self check (source_page_id <> target_page_id)
);
create index internal_link_suggestions_status_idx on public.internal_link_suggestions (status, score desc);
create trigger trg_internal_link_suggestions_updated before update on public.internal_link_suggestions
  for each row execute function public.set_updated_at();

-- PageSpeed job (weekly) next to the crawl.
insert into public.scheduled_tasks (task_key, module, description, schedule)
values ('pagespeed', 'technical_audit', 'PageSpeed / Core Web Vitals for key pages (Sat 10:00 Dubai)', '0 6 * * 6')
on conflict (company_id, task_key) do nothing;

-- ------------------------------------------------------------------------ RLS
alter table public.page_audits               enable row level security;
alter table public.page_content              enable row level security;
alter table public.page_links                enable row level security;
alter table public.audit_issues              enable row level security;
alter table public.internal_link_suggestions enable row level security;

create policy page_audits_read  on public.page_audits               for select to authenticated using (public.app_role() is not null);
create policy page_content_read on public.page_content              for select to authenticated using (public.app_role() is not null);
create policy page_links_read   on public.page_links                for select to authenticated using (public.app_role() is not null);
create policy audit_issues_read on public.audit_issues              for select to authenticated using (public.app_role() is not null);
create policy ils_read          on public.internal_link_suggestions for select to authenticated using (public.app_role() is not null);
-- editors decide on suggestions (status only; the rest is written by the audit job)
create policy ils_update on public.internal_link_suggestions for update to authenticated
  using (public.app_role() in ('admin','editor')) with check (public.app_role() in ('admin','editor'));

-- Explicit table privileges for every table so far (phases 1-4): newer Supabase projects no longer grant them
-- automatically, which leaves signed-in users and the server jobs with "permission denied". Row Level Security
-- still decides which rows each role can see or change; anonymous visitors get no privileges here.
grant usage on schema public to authenticated, service_role;
grant select, insert, update, delete on all tables in schema public to authenticated;
grant all on all tables in schema public to service_role;
alter default privileges in schema public grant select, insert, update, delete on tables to authenticated;
alter default privileges in schema public grant all on tables to service_role;

-- ================================================================== ingest (service role)

-- One crawled page. p_audit: page_audits fields; p_issues: [{code, severity, details}];
-- p_links: [{target_url, anchor_text, nofollow}]; p_content: {text, headings}.
-- Open issues of this page that were not found again are resolved.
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

  -- refresh issues still present, open new ones, resolve the rest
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
     and not exists (select 1 from jsonb_array_elements(coalesce(p_issues, '[]')) i where i->>'code' = a.issue_code);
  get diagnostics v_resolved = row_count;
  return jsonb_build_object('opened', v_opened, 'resolved', v_resolved);
end $$;

-- PageSpeed result for a page: {performance_score, lcp_ms, cls, inp_ms, source}
create or replace function public.record_pagespeed(p_page_id uuid, p_result jsonb) returns void
language sql set search_path = public as $$
  update public.seo_pages
     set performance_score = (p_result->>'performance_score')::numeric, lcp_ms = (p_result->>'lcp_ms')::numeric::int,
         cls = (p_result->>'cls')::numeric, inp_ms = (p_result->>'inp_ms')::numeric::int,
         cwv_source = p_result->>'source', psi_tested_at = now()
   where id = p_page_id
$$;

-- Replaces 'new' suggestions with a fresh set; planned / done / dismissed decisions are kept and never re-suggested.
create or replace function public.replace_link_suggestions(p_rows jsonb) returns integer
language plpgsql set search_path = public as $$
declare n int;
begin
  delete from public.internal_link_suggestions where status = 'new';
  insert into public.internal_link_suggestions (source_page_id, target_page_id, anchor_text, context, reason, score)
  select (r->>'source_page_id')::uuid, (r->>'target_page_id')::uuid, left(r->>'anchor_text', 200), left(r->>'context', 400),
         left(r->>'reason', 300), coalesce((r->>'score')::numeric, 0)
    from jsonb_array_elements(coalesce(p_rows, '[]')) r
   where (r->>'source_page_id') <> (r->>'target_page_id')
  on conflict (source_page_id, target_page_id, anchor_text) do nothing;
  get diagnostics n = row_count;
  return n;
end $$;

-- ================================================================== reporting (signed-in users)

create or replace function public.technical_overview() returns jsonb
language sql stable set search_path = public as $$
  with live as (select * from public.seo_pages where in_sitemap and removed_at is null),
  open_issues as (select a.* from public.audit_issues a join live p on p.id = a.page_id where a.resolved_at is null)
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
                          from (select issue_code, max(severity) as severity, count(*) as n from open_issues group by issue_code) x), '[]'),
    'psi_tested', (select count(*) from live where psi_tested_at is not null),
    'psi_avg', (select round(avg(performance_score)) from live where performance_score is not null),
    'cwv_poor', (select count(*) from live where lcp_ms > 4000 or cls > 0.25 or inp_ms > 500),
    'duplicate_titles', (select count(*) from (select lower(title) from live where title is not null and title <> '' group by lower(title), locale having count(*) > 1) d),
    'duplicate_meta', (select count(*) from (select lower(meta_description) from live where meta_description is not null and meta_description <> '' group by lower(meta_description), locale having count(*) > 1) d),
    'orphans', (select count(*) from live p where p.last_audited_at is not null and p.page_type <> 'home'
                  and not exists (select 1 from public.page_links l where l.target_page_id = p.id and l.source_page_id <> p.id)),
    'broken_links', (select count(*) from public.page_links l join public.seo_pages t on t.id = l.target_page_id where t.http_status >= 400))
$$;

-- Site-wide problems computed across pages: duplicate titles / descriptions, broken internal links, orphan pages,
-- and hreflang links that are not returned by the other language.
create or replace function public.site_issues() returns jsonb
language sql stable set search_path = public as $$
  with live as (select * from public.seo_pages where in_sitemap and removed_at is null)
  select jsonb_build_object(
    'duplicate_titles', coalesce((select jsonb_agg(jsonb_build_object('value', v, 'locale', locale, 'paths', paths)) from (
        select min(title) as v, locale, array_agg(path order by path) as paths from live
         where title is not null and title <> '' group by lower(title), locale having count(*) > 1 limit 50) d), '[]'),
    'duplicate_meta', coalesce((select jsonb_agg(jsonb_build_object('value', v, 'locale', locale, 'paths', paths)) from (
        select min(meta_description) as v, locale, array_agg(path order by path) as paths from live
         where meta_description is not null and meta_description <> '' group by lower(meta_description), locale having count(*) > 1 limit 50) d), '[]'),
    'broken_links', coalesce((select jsonb_agg(jsonb_build_object('source', s.path, 'target', t.path, 'status', t.http_status, 'anchor', l.anchor_text)) from (
        select * from public.page_links limit 100000) l
        join public.seo_pages s on s.id = l.source_page_id join public.seo_pages t on t.id = l.target_page_id
       where t.http_status >= 400), '[]'),
    'orphans', coalesce((select jsonb_agg(jsonb_build_object('page_id', p.id, 'path', p.path, 'locale', p.locale, 'page_type', p.page_type) order by p.path)
        from live p where p.last_audited_at is not null and p.page_type <> 'home'
         and not exists (select 1 from public.page_links l where l.target_page_id = p.id and l.source_page_id <> p.id)), '[]'),
    'hreflang_not_returned', coalesce((select jsonb_agg(jsonb_build_object('page', a.path, 'points_to', b.path)) from (
        select distinct on (p.id) p.*, x.value as alt_url from live p
          join lateral (select pa.hreflang from public.page_audits pa where pa.page_id = p.id order by pa.audited_at desc limit 1) la on true
          cross join lateral jsonb_each_text(la.hreflang) x
         where x.key not like 'x-%' and x.value <> p.url) a
        join public.seo_pages b on b.url = a.alt_url
        join lateral (select pa.hreflang from public.page_audits pa where pa.page_id = b.id order by pa.audited_at desc limit 1) lb on true
       where not exists (select 1 from jsonb_each_text(lb.hreflang) y where y.value = a.url)), '[]'))
$$;

-- Content score per page for [p_from, p_to]: rule-based checks against the queries the page actually receives.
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
       and exists (select 1 from unnest(string_to_array(lower(q.query), ' ')) w where length(w) >= 3 and position(w in lower(c.text)) = 0)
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
      case when c.focus is not null and position(c.focus in lower(coalesce(c.title, ''))) = 0 then 'focus_not_in_title' end,
      case when c.focus is not null and position(c.focus in lower(coalesce(c.h1, ''))) = 0 then 'focus_not_in_h1' end,
      case when c.focus is not null and position(c.focus in lower(coalesce(c.meta_description, ''))) = 0 then 'focus_not_in_meta' end,
      case when coalesce(c.word_count, 0) < (case when c.page_type in ('service','sub_service','service_area','blog') then 600 else 250 end) then 'thin_content' end,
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

-- Queries one page receives, with whether each appears in its title, H1 and text (for the content detail view).
create or replace function public.content_page_queries(p_page_id uuid, p_from date, p_to date)
returns table (query text, clicks bigint, impressions bigint, avg_position numeric, in_title boolean, in_h1 boolean, in_text boolean)
language sql stable set search_path = public as $$
  with p as (select s.title, s.h1, c.text from public.seo_pages s left join public.page_content c on c.page_id = s.id where s.id = p_page_id)
  select gq.query, sum(d.clicks)::bigint, sum(d.impressions)::bigint,
         round(sum(d.position * d.impressions) / nullif(sum(d.impressions), 0), 1),
         position(lower(gq.query) in lower(coalesce(p.title, ''))) > 0,
         position(lower(gq.query) in lower(coalesce(p.h1, ''))) > 0,
         not exists (select 1 from unnest(string_to_array(lower(gq.query), ' ')) w where length(w) >= 3 and position(w in lower(coalesce(p.text, ''))) = 0)
    from public.gsc_daily_query_page d join public.gsc_queries gq on gq.id = d.query_id, p
   where d.page_id = p_page_id and d.date between p_from and p_to
   group by gq.query, p.title, p.h1, p.text
   order by 3 desc
   limit 50
$$;

create or replace function public.internal_link_overview() returns jsonb
language sql stable set search_path = public as $$
  with live as (select * from public.seo_pages where in_sitemap and removed_at is null and last_audited_at is not null),
  inbound as (select target_page_id, count(distinct source_page_id) as n from public.page_links
               where target_page_id is not null and source_page_id <> target_page_id group by target_page_id),
  clicks as (select page_id, sum(impressions) as impressions from public.gsc_daily_page where date > current_date - 90 group by page_id)
  select jsonb_build_object(
    'pages', (select count(*) from live),
    'links', (select count(*) from public.page_links l join live p on p.id = l.source_page_id where l.target_page_id is not null),
    'suggestions_new', (select count(*) from public.internal_link_suggestions where status = 'new'),
    'suggestions_planned', (select count(*) from public.internal_link_suggestions where status = 'planned'),
    'weak', coalesce((select jsonb_agg(jsonb_build_object('page_id', p.id, 'path', p.path, 'locale', p.locale, 'page_type', p.page_type,
                                                          'inbound', coalesce(i.n, 0), 'impressions_90d', coalesce(c.impressions, 0))
                                       order by coalesce(i.n, 0), coalesce(c.impressions, 0) desc)
                        from live p left join inbound i on i.target_page_id = p.id left join clicks c on c.page_id = p.id
                       where p.page_type <> 'home' and coalesce(i.n, 0) < 3), '[]'))
$$;

-- --------------------------------------------------------------------------- grants
revoke execute on function public.record_page_audit(uuid, jsonb, jsonb, jsonb, jsonb) from public, anon, authenticated;
revoke execute on function public.record_pagespeed(uuid, jsonb)                       from public, anon, authenticated;
revoke execute on function public.replace_link_suggestions(jsonb)                     from public, anon, authenticated;
grant  execute on function public.record_page_audit(uuid, jsonb, jsonb, jsonb, jsonb) to service_role;
grant  execute on function public.record_pagespeed(uuid, jsonb)                       to service_role;
grant  execute on function public.replace_link_suggestions(jsonb)                     to service_role;

revoke execute on function public.technical_overview()                      from public, anon;
revoke execute on function public.site_issues()                             from public, anon;
revoke execute on function public.content_scores(date, date)                from public, anon;
revoke execute on function public.content_page_queries(uuid, date, date)    from public, anon;
revoke execute on function public.internal_link_overview()                  from public, anon;
grant  execute on function public.technical_overview()                      to authenticated, service_role;
grant  execute on function public.site_issues()                             to authenticated, service_role;
grant  execute on function public.content_scores(date, date)                to authenticated, service_role;
grant  execute on function public.content_page_queries(uuid, date, date)    to authenticated, service_role;
grant  execute on function public.internal_link_overview()                  to authenticated, service_role;
