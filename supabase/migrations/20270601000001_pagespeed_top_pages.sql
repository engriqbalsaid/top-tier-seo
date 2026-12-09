-- P6: PageSpeed for the top pages by Search Console impressions, with real-user (CrUX) data kept apart from the lab test.
-- Additive. seo_pages keeps its headline values (lcp_ms, cls, inp_ms, cwv_source) as before; every test is also kept
-- in pagespeed_results with:
--   field_*  real Chrome users, 28 days, 75th percentile (ACTUAL). field_scope 'url' = this page, 'origin' = the whole
--            site (Google has too few visits to this page), null = no real-user data.
--   lab_*    one simulated Lighthouse load (ESTIMATE). performance_score is the lab score.

create table public.pagespeed_results (
  id                uuid primary key default gen_random_uuid(),
  company_id        uuid not null default public.default_company_id() references public.companies(id),
  page_id           uuid not null references public.seo_pages(id) on delete cascade,
  tested_at         timestamptz not null default now(),
  strategy          text not null default 'mobile' check (strategy in ('mobile','desktop')),
  impressions       bigint check (impressions is null or impressions >= 0),   -- Search Console impressions when picked
  performance_score numeric(5,2) check (performance_score is null or performance_score between 0 and 100),
  lab_lcp_ms        integer check (lab_lcp_ms is null or lab_lcp_ms >= 0),
  lab_cls           numeric(6,3) check (lab_cls is null or lab_cls >= 0),
  lab_tbt_ms        integer check (lab_tbt_ms is null or lab_tbt_ms >= 0),
  field_scope       text check (field_scope in ('url','origin')),
  field_lcp_ms      integer check (field_lcp_ms is null or field_lcp_ms >= 0),
  field_cls         numeric(6,3) check (field_cls is null or field_cls >= 0),
  field_inp_ms      integer check (field_inp_ms is null or field_inp_ms >= 0),
  field_fcp_ms      integer check (field_fcp_ms is null or field_fcp_ms >= 0),
  field_category    text check (field_category in ('FAST','AVERAGE','SLOW'))
);
create index pagespeed_results_page_idx on public.pagespeed_results (page_id, tested_at desc);
alter table public.pagespeed_results enable row level security;
create policy psr_read on public.pagespeed_results for select to authenticated using (public.app_role() is not null);

alter table public.seo_pages add column if not exists cwv_field_scope text check (cwv_field_scope in ('url','origin'));

-- Same as before for seo_pages, plus the full result in pagespeed_results.
-- p_result: {performance_score, lcp_ms, cls, inp_ms, source, impressions?, lab: {lcp_ms, cls, tbt_ms},
--            field: {scope, lcp_ms, cls, inp_ms, fcp_ms, category} | null}
create or replace function public.record_pagespeed(p_page_id uuid, p_result jsonb) returns void
language plpgsql set search_path = public as $$
begin
  update public.seo_pages
     set performance_score = (p_result->>'performance_score')::numeric, lcp_ms = (p_result->>'lcp_ms')::numeric::int,
         cls = (p_result->>'cls')::numeric, inp_ms = (p_result->>'inp_ms')::numeric::int,
         cwv_source = p_result->>'source', cwv_field_scope = p_result->'field'->>'scope', psi_tested_at = now()
   where id = p_page_id;
  insert into public.pagespeed_results (page_id, impressions, performance_score, lab_lcp_ms, lab_cls, lab_tbt_ms,
                                        field_scope, field_lcp_ms, field_cls, field_inp_ms, field_fcp_ms, field_category)
  values (p_page_id, (p_result->>'impressions')::bigint, (p_result->>'performance_score')::numeric,
          (p_result->'lab'->>'lcp_ms')::numeric::int, (p_result->'lab'->>'cls')::numeric, (p_result->'lab'->>'tbt_ms')::numeric::int,
          p_result->'field'->>'scope', (p_result->'field'->>'lcp_ms')::numeric::int, (p_result->'field'->>'cls')::numeric,
          (p_result->'field'->>'inp_ms')::numeric::int, (p_result->'field'->>'fcp_ms')::numeric::int, p_result->'field'->>'category');
end $$;
revoke execute on function public.record_pagespeed(uuid, jsonb) from public, anon, authenticated;
grant  execute on function public.record_pagespeed(uuid, jsonb) to service_role;

-- The live pages that matter most: sitemap pages by Search Console impressions in the period (pages without
-- impressions last), with their latest PageSpeed result. Used by the pagespeed job and the Technical audit page.
create or replace function public.pagespeed_targets(p_from date, p_to date, p_limit int default 50)
returns table (page_id uuid, url text, path text, locale text, page_type text, impressions bigint, clicks bigint,
               tested_at timestamptz, performance_score numeric, lab_lcp_ms int, lab_cls numeric, lab_tbt_ms int,
               field_scope text, field_lcp_ms int, field_cls numeric, field_inp_ms int, field_category text)
language sql stable set search_path = public as $$
  with imp as (
    select page_id, sum(impressions)::bigint as impressions, sum(clicks)::bigint as clicks
      from public.gsc_daily_page where date between p_from and p_to group by page_id
  ), top as (
    select p.id, p.url, p.path, p.locale, p.page_type, coalesce(i.impressions, 0) as impressions, coalesce(i.clicks, 0) as clicks
      from public.seo_pages p left join imp i on i.page_id = p.id
     where p.in_sitemap and p.removed_at is null
     order by coalesce(i.impressions, 0) desc, p.page_type = 'home' desc, p.path
     limit least(greatest(p_limit, 1), 200)
  )
  select t.id, t.url, t.path, t.locale, t.page_type, t.impressions, t.clicks,
         r.tested_at, r.performance_score, r.lab_lcp_ms, r.lab_cls, r.lab_tbt_ms,
         r.field_scope, r.field_lcp_ms, r.field_cls, r.field_inp_ms, r.field_category
    from top t
    left join lateral (select * from public.pagespeed_results x where x.page_id = t.id order by x.tested_at desc limit 1) r on true
   order by t.impressions desc, t.path
$$;
revoke execute on function public.pagespeed_targets(date, date, int) from public, anon;
grant  execute on function public.pagespeed_targets(date, date, int) to authenticated, service_role;
