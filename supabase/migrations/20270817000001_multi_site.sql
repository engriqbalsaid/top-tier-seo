-- Top Tier SEO: several websites in one portal (multi-site, part 1: database layer)
--
-- The portal now manages more than one website ("site" = a row in public.companies):
--   * Top Tier Technical Services   (00000000-0000-0000-0000-000000000001, unchanged, the default)
--   * Rapid Plumbers Dubai          (00000000-0000-0000-0000-000000000002, new)
--   * AC Experts Dubai              (00000000-0000-0000-0000-000000000003, new)
--
-- The current site comes from the request:
--   * the "x-company-id" HTTP header (sent by the portal through PostgREST), or
--   * the "app.company_id" setting (set_config, for SQL sessions and tests).
-- Without either, the current site is Top Tier, exactly as before this migration, so the portal and the
-- runner keep working unchanged until they start sending a site. An unknown id selects no site at all
-- (the zero uuid), so a wrong header can never fall back to another site's data.
--
-- Isolation:
--   * public.default_company_id() returns the current site. Every company_id column already defaults to it,
--     so new rows land in the current site.
--   * RESTRICTIVE row-level policies on every site table (and, through their parent, on child tables) limit
--     signed-in users to the current site, on top of the existing role policies.
--   * Functions that read or write site data (many run as the service role or SECURITY DEFINER, which
--     bypass RLS) now filter by the current site explicitly.
--
-- Nothing is deleted or rewritten: existing rows all belong to Top Tier already. The two new sites start
-- empty, with settings only; their scheduled jobs are added in a later migration.

-- ----------------------------------------------------------------- current site
create or replace function public.default_company_id() returns uuid
language sql stable security definer set search_path = public as $$
  select case
    when v.raw is null then '00000000-0000-0000-0000-000000000001'::uuid
    else coalesce(
      (select c.id from public.companies c where c.id::text = lower(btrim(v.raw))),
      '00000000-0000-0000-0000-000000000000'::uuid)
  end
  from (select coalesce(
          nullif(current_setting('app.company_id', true), ''),
          nullif(nullif(current_setting('request.headers', true), '')::json ->> 'x-company-id', '')
        ) as raw) v
$$;
comment on function public.default_company_id() is
  'The site (company) this request works on: x-company-id header or app.company_id setting; Top Tier when neither is set; the zero uuid (no site) for an unknown id.';

-- ----------------------------------------------------------------- sites
alter table public.companies
  add column if not exists slug            text,
  add column if not exists short_name      text,
  add column if not exists domain          text,
  add column if not exists brand_suffix_en text not null default '',
  add column if not exists brand_suffix_ar text not null default '',
  add column if not exists brand_names     text[] not null default '{}',
  add column if not exists github_repo     text,
  add column if not exists sort_order      int not null default 0;

alter table public.companies
  add constraint companies_slug_format   check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  add constraint companies_domain_format check (domain ~ '^[a-z0-9.-]+\.[a-z]{2,}$'),
  add constraint companies_github_repo_format check (github_repo ~ '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$');
create unique index if not exists companies_slug_key on public.companies (slug);

update public.companies set
  slug            = 'top-tier',
  short_name      = 'Top Tier',
  domain          = 'toptiertechservices.com',
  brand_suffix_en = ' | Top Tier',
  brand_suffix_ar = ' | توب تير',
  brand_names     = array['Top Tier Technical Services', 'Top Tier Technical', 'TopTier', 'Top Tier', 'توب تير'],
  github_repo     = 'engriqbalsaid/top-tier',
  sort_order      = 1
where id = '00000000-0000-0000-0000-000000000001';

insert into public.companies
  (id, name, website, slug, short_name, domain, brand_suffix_en, brand_suffix_ar, brand_names, github_repo, sort_order)
values
  ('00000000-0000-0000-0000-000000000002', 'Rapid Plumbers Dubai', 'https://rapidplumbersdubai.com/',
   'rapid-plumbers-dubai', 'Rapid Plumbers', 'rapidplumbersdubai.com', ' | Rapid Plumbers Dubai', '',
   array['Rapid Plumbers Dubai', 'Rapid Plumbers', 'rapidplumbersdubai'], 'engriqbalsaid/rapid-plumbers-dubai', 2),
  ('00000000-0000-0000-0000-000000000003', 'AC Experts Dubai', 'https://acexpertsdubai.com/',
   'ac-experts-dubai', 'AC Experts', 'acexpertsdubai.com', '', '',
   array['AC Experts Dubai', 'AC Experts', 'acexpertsdubai'], 'engriqbalsaid/ac-experts-dubai', 3)
on conflict (id) do nothing;

alter table public.companies alter column slug set not null;
alter table public.companies alter column short_name set not null;
alter table public.companies alter column domain set not null;

-- Settings for the new sites: English only, Search Console / GA4 not connected yet (set them in Settings).
insert into public.seo_settings (company_id, site_url, gsc_site_url, locales, primary_locale,
                                 business_name, business_phone, business_address)
values
  ('00000000-0000-0000-0000-000000000002', 'https://rapidplumbersdubai.com/', null, '{en}', 'en',
   'Rapid Plumbers Dubai', '+971 52 827 7836', 'Al Khabeesi, Dubai, UAE'),
  ('00000000-0000-0000-0000-000000000003', 'https://acexpertsdubai.com/', null, '{en}', 'en',
   'AC Experts Dubai', '+971 52 440 9422', null)
on conflict (company_id) do nothing;

-- ----------------------------------------------------------------- functions: filter by the current site
-- Same functions as before; the only change in each is that every read, update and delete of site data
-- (directly, or through the parent row for child tables) is limited to public.default_company_id(), and
-- ids passed in from outside only reach rows of the current site.

CREATE OR REPLACE FUNCTION public.ai_budget_status()
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  select jsonb_build_object(
    'month_start', date_trunc('month', (now() at time zone 'Asia/Dubai'))::date,
    'spent_usd',   coalesce((select sum(cost_usd) from public.api_usage
                              where company_id = (select public.default_company_id())
                                and provider = 'anthropic'
                                and usage_date >= date_trunc('month', (now() at time zone 'Asia/Dubai'))::date), 0),
    'budget_usd',  (select ai_monthly_budget_usd from public.seo_settings where company_id = (select public.default_company_id()))
  )
$function$
;

CREATE OR REPLACE FUNCTION public.ai_usage_by_feature(p_days integer DEFAULT 30)
 RETURNS TABLE(feature text, requests bigint, cost_usd numeric)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  select operation, sum(requests)::bigint, round(sum(cost_usd), 4)
    from public.api_usage
   where company_id = (select public.default_company_id())
     and provider = 'anthropic' and usage_date > (now() at time zone 'Asia/Dubai')::date - p_days
   group by operation order by 3 desc
$function$
;

CREATE OR REPLACE FUNCTION public.ai_visibility_overview(p_days integer DEFAULT 90)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with c as (select * from public.ai_visibility_checks where company_id = (select public.default_company_id()) and error is null and checked_at > now() - make_interval(days => p_days))
  select jsonb_build_object(
    'checks',        (select count(*) from c),
    'mention_rate',  (select avg(brand_mentioned::int)::numeric(5,3) from c),
    'cite_rate',     (select avg(site_cited::int)::numeric(5,3) from c),
    'weekly',        coalesce((select jsonb_agg(jsonb_build_object('week', w, 'checks', n, 'mention_rate', m, 'cite_rate', ct) order by w)
                                 from (select date_trunc('week', checked_on)::date w, count(*) n,
                                              avg(brand_mentioned::int)::numeric(5,3) m, avg(site_cited::int)::numeric(5,3) ct
                                         from c group by 1) x), '[]'::jsonb),
    'top_domains',   coalesce((select jsonb_agg(jsonb_build_object('domain', d, 'count', n) order by n desc)
                                 from (select d, count(*) n from c, unnest(cited_domains) d group by d order by count(*) desc limit 15) x), '[]'::jsonb),
    'competitors',   coalesce((select jsonb_agg(jsonb_build_object('domain', d, 'count', n) order by n desc)
                                 from (select d, count(*) n from c, unnest(competitors_mentioned) d group by d order by count(*) desc limit 15) x), '[]'::jsonb),
    'cost_usd',      (select coalesce(sum(cost_usd), 0) from public.ai_visibility_checks where company_id = (select public.default_company_id()) and checked_at > now() - make_interval(days => p_days)))
$function$
;

CREATE OR REPLACE FUNCTION public.backfill_competitor_positions(p_competitor_id uuid, p_days integer DEFAULT 28)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_company uuid := public.default_company_id();
  n integer; v_domain text;
  caller text := coalesce(nullif(current_setting('role', true), ''), 'none');
begin
  if caller not in ('service_role', 'none') and coalesce(public.app_role(), '') not in ('admin', 'editor') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select c.domain into v_domain from public.competitors c where c.id = p_competitor_id and c.company_id = v_company;
  if v_domain is null then return 0; end if;
  insert into public.competitor_keyword_positions (competitor_id, keyword_id, checked_on, device, position, url)
  select distinct on (s.keyword_id, s.checked_on, s.device) p_competitor_id, s.keyword_id, s.checked_on, s.device, s.position, s.url
    from public.serp_results s
   where (s.domain = v_domain or s.domain like '%.' || v_domain) and not s.own
     and exists (select 1 from public.seo_keywords k where k.id = s.keyword_id and k.company_id = v_company)
     and s.checked_on >= current_date - greatest(p_days, 1)
   order by s.keyword_id, s.checked_on, s.device, s.position
  on conflict (competitor_id, keyword_id, checked_on, device) do nothing;
  get diagnostics n = row_count;
  return n;
end $function$
;

CREATE OR REPLACE FUNCTION public.backlink_overview(p_domain text)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with m as (
    select * from public.domain_metrics_history where company_id = (select public.default_company_id()) and domain = lower(p_domain) order by snapshot_date desc limit 2
  )
  select jsonb_build_object(
    'latest',   (select to_jsonb(x) - 'raw' - 'company_id' from (select * from m order by snapshot_date desc limit 1) x),
    'previous', (select to_jsonb(x) - 'raw' - 'company_id' from (select * from m order by snapshot_date desc offset 1 limit 1) x),
    'live',     (select count(*) from public.referring_domains where company_id = (select public.default_company_id()) and lost_on is null),
    'new_30d',  (select count(*) from public.referring_domains where company_id = (select public.default_company_id()) and lost_on is null and first_seen_on > current_date - 30),
    'lost_30d', (select count(*) from public.referring_domains where company_id = (select public.default_company_id()) and lost_on > current_date - 30),
    'spammy',   (select count(*) from public.referring_domains where company_id = (select public.default_company_id()) and lost_on is null and spam_score >= 30))
$function$
;

CREATE OR REPLACE FUNCTION public.cannibalization_candidates(p_from date, p_to date, p_min_impressions integer DEFAULT 50, p_min_share numeric DEFAULT 0.1)
 RETURNS TABLE(query_id uuid, query text, locale text, impressions bigint, clicks bigint, page_count integer, top_share numeric, severity integer, pages jsonb, dismissed boolean, dismissal_note text)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with page_map as (
    -- the page each reported URL counts as (null: left out)
    select p.id as page_id,
           case when p.in_sitemap and p.removed_at is null then p.id
                when t.id is not null and t.in_sitemap and t.removed_at is null then t.id
                when p.redirect_target_id is not null then null
                when exists (select 1 from public.audit_issues a where a.page_id = p.id and a.resolved_at is null and a.issue_code = 'old_url_error') then null
                else p.id end as counts_as
      from public.seo_pages p left join public.seo_pages t on t.id = p.redirect_target_id and t.company_id = (select public.default_company_id())
     where p.company_id = (select public.default_company_id())
  ), per_page as (
    select d.query_id, m.counts_as as page_id, sum(d.impressions)::bigint as impressions, sum(d.clicks)::bigint as clicks,
           round(sum(d.position * d.impressions) / nullif(sum(d.impressions), 0), 1) as position
      from public.gsc_daily_query_page d
      join public.gsc_queries q on q.id = d.query_id and q.company_id = (select public.default_company_id())
      join page_map m on m.page_id = d.page_id and m.counts_as is not null
      join public.seo_pages p on p.id = m.counts_as and p.locale = q.locale and p.company_id = (select public.default_company_id())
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
      from shares s join public.seo_pages p on p.id = s.page_id and p.company_id = (select public.default_company_id())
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
    join public.gsc_queries q on q.id = c.query_id and q.company_id = (select public.default_company_id())
    left join page_lists pl on pl.query_id = c.query_id
    left join public.cannibalization_dismissals dm on dm.query_id = q.id and dm.company_id = (select public.default_company_id())
   where c.n >= 2 and t.impressions >= p_min_impressions
   order by dm.query_id is not null, 8 desc, t.impressions desc, q.query
$function$
;

CREATE OR REPLACE FUNCTION public.competitor_candidates(p_days integer DEFAULT 28)
 RETURNS TABLE(domain text, keywords_above integer, best_position integer, avg_position numeric, keywords text[], example_url text, is_directory boolean, competitor_id uuid, competitor_active boolean, competitor_source text, ignored boolean, checked_on date)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with latest as (
    select distinct on (s.keyword_id) s.keyword_id, s.checked_on
      from public.serp_results s
     where s.device = 'desktop' and s.checked_on >= current_date - greatest(p_days, 1)
       and exists (select 1 from public.seo_keywords sk where sk.id = s.keyword_id and sk.company_id = (select public.default_company_id()))
     order by s.keyword_id, s.checked_on desc
  ), ours as (
    select s.keyword_id, s.checked_on, min(s.position) as position
      from public.serp_results s join latest l using (keyword_id, checked_on)
     where s.device = 'desktop' and s.own
     group by s.keyword_id, s.checked_on
  ), above as (
    select distinct on (s.domain, s.keyword_id) s.domain, s.keyword_id, s.position, s.url, o.checked_on
      from public.serp_results s join ours o using (keyword_id, checked_on)
     where s.device = 'desktop' and not s.own and s.position < o.position
     order by s.domain, s.keyword_id, s.position
  ), agg as (
    select a.domain, count(*)::int as keywords_above, min(a.position)::int as best_position,
           round(avg(a.position), 1) as avg_position,
           (array_agg(k.keyword order by a.position, k.keyword))[1:5] as keywords,
           (array_agg(a.url order by a.position))[1] as example_url, max(a.checked_on) as checked_on
      from above a join public.seo_keywords k on k.id = a.keyword_id and k.company_id = (select public.default_company_id())
     group by a.domain
  )
  select g.domain, g.keywords_above, g.best_position, g.avg_position, g.keywords, g.example_url,
         public.is_directory_domain(g.domain), c.id, c.active, c.source,
         exists (select 1 from public.competitor_ignored_domains i where i.company_id = (select public.default_company_id()) and i.domain = g.domain),
         g.checked_on
    from agg g
    left join public.competitors c on c.company_id = (select public.default_company_id()) and c.domain = g.domain
   order by g.keywords_above desc, g.best_position, g.domain
$function$
;

CREATE OR REPLACE FUNCTION public.competitor_compare_targets(p_days integer DEFAULT 7, p_top integer DEFAULT 3, p_near integer DEFAULT 2, p_keyword_id uuid DEFAULT NULL::uuid)
 RETURNS TABLE(keyword_id uuid, keyword text, locale text, checked_on date, "position" integer, url text, domain text, own boolean)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with latest as (
    select distinct on (s.keyword_id) s.keyword_id, s.checked_on
      from public.serp_results s
     where s.device = 'desktop' and s.checked_on >= current_date - greatest(p_days, 1)
       and (p_keyword_id is null or s.keyword_id = p_keyword_id)
       and exists (select 1 from public.seo_keywords k where k.id = s.keyword_id and k.company_id = (select public.default_company_id()))
     order by s.keyword_id, s.checked_on desc
  ), ours as (
    select distinct on (s.keyword_id) s.keyword_id, s.checked_on, s.position, s.url, s.domain
      from public.serp_results s join latest l on l.keyword_id = s.keyword_id and l.checked_on = s.checked_on
     where s.device = 'desktop' and s.own
     order by s.keyword_id, s.position
  ), above as (
    select s.keyword_id, s.checked_on, s.position, s.url, s.domain,
           row_number() over (partition by s.keyword_id order by s.position) as from_top,
           row_number() over (partition by s.keyword_id order by s.position desc) as from_us
      from public.serp_results s join ours o on o.keyword_id = s.keyword_id and o.checked_on = s.checked_on
     where s.device = 'desktop' and not s.own and s.position < o.position and not public.is_directory_domain(s.domain)
  )
  select a.keyword_id, k.keyword, k.locale, a.checked_on, a.position, a.url, a.domain, false
    from above a join public.seo_keywords k on k.id = a.keyword_id
   where k.tracked and k.company_id = (select public.default_company_id()) and (a.from_top <= greatest(p_top, 0) or a.from_us <= greatest(p_near, 0))
  union all
  select o.keyword_id, k.keyword, k.locale, o.checked_on, o.position, o.url, o.domain, true
    from ours o join public.seo_keywords k on k.id = o.keyword_id
   where k.tracked and k.company_id = (select public.default_company_id()) and exists (select 1 from above a where a.keyword_id = o.keyword_id)
   order by 1, 5
$function$
;

CREATE OR REPLACE FUNCTION public.competitor_link_opportunities(p_limit integer DEFAULT 500)
 RETURNS TABLE(source_domain text, source_url text, source_title text, target_url text, competitor text, anchor_text text, nofollow boolean, domain_authority numeric, page_authority numeric, spam_score numeric, first_seen date, last_seen date, fetched_on date, competitors_on_site integer, status text, notes text)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with live as (
    select p.*, c.domain as competitor from public.competitor_link_pages p
      join public.competitors c on c.id = p.competitor_id and c.active and c.company_id = (select public.default_company_id())
  ), site as (
    -- competitors the site links to: from the link pages and from the linking-domain lists
    select d.source_domain, count(distinct d.competitor_id)::int as n, max(d.da) as da, max(d.spam) as spam from (
      select l.source_domain, l.competitor_id, l.domain_authority as da, l.spam_score as spam from live l
      union all
      select cl.domain, cl.competitor_id, cl.domain_authority, cl.spam_score from public.competitor_linking_domains cl
        join public.competitors c on c.id = cl.competitor_id and c.active and c.company_id = (select public.default_company_id())
       where cl.domain in (select l.source_domain from live l)
    ) d group by d.source_domain
  )
  select l.source_domain, l.source_url, l.source_title, l.target_url, l.competitor, l.anchor_text, l.nofollow,
         l.domain_authority, l.page_authority, l.spam_score, l.first_seen, l.last_seen, l.fetched_on, s.n,
         coalesce(o.status, 'new'), o.notes
    from live l
    join site s on s.source_domain = l.source_domain
    left join public.backlink_opportunities o on o.domain = l.source_domain and o.company_id = (select public.default_company_id())
    left join public.backlink_domain_reviews v on v.domain = l.source_domain and v.company_id = (select public.default_company_id())
   where not exists (select 1 from public.referring_domains r where r.domain = l.source_domain and r.lost_on is null and r.company_id = (select public.default_company_id()))
     and not exists (select 1 from public.competitors c where c.domain = l.source_domain and c.company_id = (select public.default_company_id()))
     and v.decision is distinct from 'disavow'
     and (v.decision = 'keep' or cardinality(public.backlink_toxicity(l.source_domain, s.spam, s.da, null, s.n)) = 0)
   order by (coalesce(o.status, 'new') = 'rejected'), s.n desc, s.da desc nulls last, l.source_domain, l.competitor
   limit least(greatest(p_limit, 1), 2000)
$function$
;

CREATE OR REPLACE FUNCTION public.competitor_overview()
 RETURNS TABLE(id uuid, domain text, name text, active boolean, domain_authority numeric, da_change numeric, linking_root_domains integer, keywords_both integer, keywords_they_win integer, keywords_we_win integer, linking_domains_known integer)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with latest_day as (select max(checked_on) as d from public.keyword_rank_history
                       where keyword_id in (select k.id from public.seo_keywords k where k.company_id = (select public.default_company_id()))),
  ours as (select keyword_id, position from public.keyword_rank_history, latest_day where checked_on = latest_day.d and device = 'desktop'
              and keyword_id in (select k.id from public.seo_keywords k where k.company_id = (select public.default_company_id()))),
  theirs as (select competitor_id, keyword_id, position from public.competitor_keyword_positions, latest_day where checked_on = latest_day.d and device = 'desktop'
                and competitor_id in (select x.id from public.competitors x where x.company_id = (select public.default_company_id())))
  select c.id, c.domain, c.name, c.active, m1.domain_authority, m1.domain_authority - m2.domain_authority, m1.linking_root_domains,
         (select count(*) from theirs t join ours o using (keyword_id) where t.competitor_id = c.id and o.position is not null)::int,
         (select count(*) from theirs t left join ours o using (keyword_id) where t.competitor_id = c.id and (o.position is null or t.position < o.position))::int,
         (select count(*) from theirs t join ours o using (keyword_id) where t.competitor_id = c.id and o.position < t.position)::int,
         (select count(*) from public.competitor_linking_domains l where l.competitor_id = c.id)::int
    from public.competitors c
    left join lateral (select * from public.domain_metrics_history m where m.company_id = (select public.default_company_id()) and m.domain = c.domain order by snapshot_date desc limit 1) m1 on true
    left join lateral (select * from public.domain_metrics_history m where m.company_id = (select public.default_company_id()) and m.domain = c.domain order by snapshot_date desc offset 1 limit 1) m2 on true
   where c.company_id = (select public.default_company_id())
   order by c.active desc, m1.domain_authority desc nulls last, c.domain
$function$
;

CREATE OR REPLACE FUNCTION public.content_page_queries(p_page_id uuid, p_from date, p_to date)
 RETURNS TABLE(query text, clicks bigint, impressions bigint, avg_position numeric, in_title boolean, in_h1 boolean, in_text boolean)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with p as (select s.title, s.h1, c.text from public.seo_pages s left join public.page_content c on c.page_id = s.id where s.id = p_page_id and s.company_id = (select public.default_company_id()))
  select gq.query, sum(d.clicks)::bigint, sum(d.impressions)::bigint,
         round(sum(d.position * d.impressions) / nullif(sum(d.impressions), 0), 1),
         public.seo_words_present(p.title, gq.query),
         public.seo_words_present(p.h1, gq.query),
         public.seo_words_present(p.text, gq.query)
    from public.gsc_daily_query_page d join public.gsc_queries gq on gq.id = d.query_id and gq.company_id = (select public.default_company_id()), p
   where d.page_id = p_page_id and d.date between p_from and p_to
   group by gq.query, p.title, p.h1, p.text
   order by 3 desc
   limit 50
$function$
;

CREATE OR REPLACE FUNCTION public.content_scores(p_from date, p_to date, p_page_id uuid DEFAULT NULL::uuid)
 RETURNS TABLE(page_id uuid, path text, url text, locale text, page_type text, score integer, clicks bigint, impressions bigint, avg_position numeric, top_query text, failed text[], striking_missing integer)
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public'
 SET plan_cache_mode TO 'force_custom_plan'
AS $function$
#variable_conflict use_column
declare
  v_company uuid := public.default_company_id();
begin
  return query
  with live as (select * from public.seo_pages where company_id = v_company and in_sitemap and removed_at is null and last_audited_at is not null
                                          and (p_page_id is null or id = p_page_id)),
  q as (
    select d.page_id, gq.query, sum(d.clicks) as clicks, sum(d.impressions) as impressions,
           sum(d.position * d.impressions) / nullif(sum(d.impressions), 0) as position
      from public.gsc_daily_query_page d join public.gsc_queries gq on gq.id = d.query_id and gq.company_id = v_company
     where d.date between p_from and p_to and (p_page_id is null or d.page_id = p_page_id) group by d.page_id, gq.query
  ),
  top as (select distinct on (page_id) page_id, query from q order by page_id, impressions desc, query),
  totals as (select page_id, sum(clicks)::bigint as clicks, sum(impressions)::bigint as impressions,
                    round(sum(position * impressions) / nullif(sum(impressions), 0), 1) as position from q group by page_id),
  kw as (select distinct on (target_page_id) target_page_id as page_id, normalized as keyword from public.seo_keywords
          where company_id = v_company
            and target_page_id is not null and (p_page_id is null or target_page_id = p_page_id) order by target_page_id, tracked desc, search_volume desc nulls last),
  inbound as (select target_page_id as page_id, count(distinct source_page_id) as n from public.page_links
               where source_page_id in (select sp.id from public.seo_pages sp where sp.company_id = v_company)
                 and target_page_id is not null and (p_page_id is null or target_page_id = p_page_id) group by target_page_id),
  la as (select distinct on (page_id) page_id, schema_types from public.page_audits
          where page_id in (select sp.id from public.seo_pages sp where sp.company_id = v_company)
            and (p_page_id is null or page_id = p_page_id)
          order by page_id, audited_at desc),
  -- open duplicate findings from the audit: near-duplicate text (with how many words are on no other page) or Google
  -- treating the page as a duplicate of another URL
  dup as (select page_id, min((details->>'unique_words')::int) filter (where issue_code = 'near_duplicate') as unique_words
            from public.audit_issues where resolved_at is null and issue_code in ('near_duplicate', 'google_canonical_other')
             and page_id in (select sp.id from public.seo_pages sp where sp.company_id = v_company)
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
$function$
;

CREATE OR REPLACE FUNCTION public.dashboard_overview()
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  select jsonb_build_object(
    'pages',            (select count(*) from public.seo_pages where company_id = (select public.default_company_id()) and removed_at is null),
    'pages_en',         (select count(*) from public.seo_pages where company_id = (select public.default_company_id()) and removed_at is null and locale = 'en'),
    'pages_ar',         (select count(*) from public.seo_pages where company_id = (select public.default_company_id()) and removed_at is null and locale = 'ar'),
    'keywords',         (select count(*) from public.seo_keywords where company_id = (select public.default_company_id())),
    'tracked_keywords', (select count(*) from public.seo_keywords where company_id = (select public.default_company_id()) and tracked),
    'competitors',      (select count(*) from public.competitors where company_id = (select public.default_company_id()) and active),
    'tasks_enabled',    (select count(*) from public.scheduled_tasks where company_id = (select public.default_company_id()) and enabled),
    'runs_failed_7d',   (select count(*) from public.research_runs
                          where company_id = (select public.default_company_id())
                            and status in ('failed','timeout') and started_at > now() - interval '7 days'),
    'last_runs',        coalesce((select jsonb_agg(r order by r.started_at desc) from (
                          select distinct on (module) module, status, started_at, finished_at, summary
                            from public.research_runs where company_id = (select public.default_company_id()) and not dry_run
                           order by module, started_at desc) r), '[]'::jsonb)
  )
$function$
;

CREATE OR REPLACE FUNCTION public.disavow_list()
 RETURNS TABLE(domain text, reasons text[], manual boolean)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  select t.domain, t.reasons, coalesce(t.decision = 'disavow', false) from public.toxic_backlinks() t
   where t.decision is distinct from 'keep'
  union
  select v.domain, '{}'::text[], true from public.backlink_domain_reviews v
   where v.company_id = (select public.default_company_id())
     and v.decision = 'disavow' and not exists (select 1 from public.referring_domains r where r.company_id = (select public.default_company_id()) and r.domain = v.domain and r.lost_on is null)
   order by 1
$function$
;

CREATE OR REPLACE FUNCTION public.domain_metrics_series(p_domain text)
 RETURNS TABLE(snapshot_date date, domain_authority numeric, linking_root_domains integer, spam_score numeric)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  select snapshot_date, domain_authority, linking_root_domains, spam_score
    from public.domain_metrics_history where company_id = (select public.default_company_id()) and domain = lower(p_domain) order by snapshot_date
$function$
;

CREATE OR REPLACE FUNCTION public.finish_run(p_id uuid, p_status text, p_counts jsonb DEFAULT '{}'::jsonb, p_errors jsonb DEFAULT '[]'::jsonb, p_summary text DEFAULT NULL::text, p_cost_usd numeric DEFAULT 0, p_cursor jsonb DEFAULT NULL::jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare v_module text; v_task text; v_company uuid := public.default_company_id();
begin
  if p_status not in ('succeeded','partial','failed','timeout','skipped') then
    raise exception 'invalid final status %', p_status using errcode = 'P0001';
  end if;
  update public.research_runs
     set status = p_status, finished_at = now(),
         duration_ms = (extract(epoch from now() - started_at) * 1000)::int,
         counts = coalesce(p_counts, '{}'::jsonb), errors = coalesce(p_errors, '[]'::jsonb),
         summary = p_summary, cost_usd = coalesce(p_cost_usd, 0), cursor = coalesce(p_cursor, cursor)
   where id = p_id and status = 'running' and company_id = v_company
  returning module, mode into v_module, v_task;
  if not found then
    raise exception 'run % is not running', p_id using errcode = 'P0001';
  end if;
  -- the runner passes the scheduled task key as the run's mode
  update public.scheduled_tasks
     set last_run_id = p_id, last_run_at = now(), last_status = p_status
   where task_key = v_task and company_id = v_company;
end $function$
;

CREATE OR REPLACE FUNCTION public.ga4_channels(p_from date, p_to date)
 RETURNS TABLE(channel_group text, sessions bigint, engaged_sessions bigint, key_events numeric)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  select channel_group, sum(sessions)::bigint, sum(engaged_sessions)::bigint, sum(key_events)
    from public.ga4_daily_landing where company_id = (select public.default_company_id()) and date between p_from and p_to
   group by channel_group order by 2 desc
$function$
;

CREATE OR REPLACE FUNCTION public.ga4_key_events_by_landing(p_from date, p_to date, p_limit integer DEFAULT 50)
 RETURNS TABLE(path text, page_id uuid, locale text, whatsapp numeric, calls numeric, quotes numeric, emails numeric, total numeric, from_event_page numeric, sessions bigint, prev_total numeric)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with ev as (
    select case when g.landing_path = '(not set)' then g.page_path else g.landing_path end as path,
           case when g.landing_path = '(not set)' then g.page_id else g.landing_page_id end as page_id,
           g.landing_path = '(not set)' as fallback, public.ga4_event_kind(g.event_name) as kind, g.events, g.date
      from public.ga4_daily_events g
     where g.company_id = (select public.default_company_id()) and public.ga4_event_kind(g.event_name) <> 'other'
       and g.date between p_from - (p_to - p_from + 1) and p_to
  ), agg as (
    select path, max(page_id::text)::uuid as page_id,
           coalesce(sum(events) filter (where kind = 'whatsapp' and date >= p_from), 0) as whatsapp,
           coalesce(sum(events) filter (where kind = 'call' and date >= p_from), 0) as calls,
           coalesce(sum(events) filter (where kind = 'quote' and date >= p_from), 0) as quotes,
           coalesce(sum(events) filter (where kind = 'email' and date >= p_from), 0) as emails,
           coalesce(sum(events) filter (where date >= p_from), 0) as total,
           coalesce(sum(events) filter (where fallback and date >= p_from), 0) as from_event_page,
           coalesce(sum(events) filter (where date < p_from), 0) as prev_total
      from ev group by path
  ), sess as (
    select l.landing_path, sum(l.sessions)::bigint as sessions
      from public.ga4_daily_landing l
     where l.company_id = (select public.default_company_id()) and l.date between p_from and p_to
     group by l.landing_path
  )
  select a.path, a.page_id, p.locale, a.whatsapp, a.calls, a.quotes, a.emails, a.total, a.from_event_page,
         coalesce(s.sessions, 0), a.prev_total
    from agg a
    left join sess s on s.landing_path = a.path
    left join public.seo_pages p on p.id = a.page_id and p.company_id = (select public.default_company_id())
   where a.total > 0
   order by a.total desc, coalesce(s.sessions, 0) desc, a.path
   limit least(greatest(p_limit, 1), 500)
$function$
;

CREATE OR REPLACE FUNCTION public.ga4_key_events_by_service(p_from date, p_to date)
 RETURNS TABLE(group_key text, service_page_id uuid, path text, title text, whatsapp numeric, calls numeric, quotes numeric, emails numeric, total numeric, prev_total numeric, pages bigint)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with ev as (
    select coalesce(m.group_key, 'other') as group_key, m.service_page_id, g.page_id,
           public.ga4_event_kind(g.event_name) as kind, g.events, g.date
      from public.ga4_daily_events g
      left join public.page_service_map() m on m.page_id = g.page_id
     where g.company_id = (select public.default_company_id()) and public.ga4_event_kind(g.event_name) <> 'other'
       and g.date between p_from - (p_to - p_from + 1) and p_to
  ), agg as (
    select group_key, service_page_id,
           coalesce(sum(events) filter (where kind = 'whatsapp' and date >= p_from), 0) as whatsapp,
           coalesce(sum(events) filter (where kind = 'call' and date >= p_from), 0) as calls,
           coalesce(sum(events) filter (where kind = 'quote' and date >= p_from), 0) as quotes,
           coalesce(sum(events) filter (where kind = 'email' and date >= p_from), 0) as emails,
           coalesce(sum(events) filter (where date >= p_from), 0) as total,
           coalesce(sum(events) filter (where date < p_from), 0) as prev_total,
           count(distinct page_id) filter (where date >= p_from and events > 0) as pages
      from ev group by group_key, service_page_id
  )
  select a.group_key, a.service_page_id, s.path, coalesce(nullif(s.h1, ''), nullif(s.title, ''), s.path),
         a.whatsapp, a.calls, a.quotes, a.emails, a.total, a.prev_total, a.pages
    from agg a left join public.seo_pages s on s.id = a.service_page_id and s.company_id = (select public.default_company_id())
   where a.total > 0 or a.prev_total > 0
   order by a.total desc, a.prev_total desc, 4
$function$
;

CREATE OR REPLACE FUNCTION public.ga4_key_events_summary(p_from date, p_to date)
 RETURNS TABLE(event_name text, kind text, is_key_event boolean, events numeric, prev_events numeric, not_set_landing numeric)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  select g.event_name, public.ga4_event_kind(g.event_name), bool_or(g.is_key_event),
         coalesce(sum(g.events) filter (where g.date between p_from and p_to), 0),
         coalesce(sum(g.events) filter (where g.date between p_from - (p_to - p_from + 1) and p_from - 1), 0),
         coalesce(sum(g.events) filter (where g.date between p_from and p_to and g.landing_path = '(not set)'), 0)
    from public.ga4_daily_events g
   where g.company_id = (select public.default_company_id()) and g.date between p_from - (p_to - p_from + 1) and p_to
   group by g.event_name
   order by 4 desc, 1
$function$
;

CREATE OR REPLACE FUNCTION public.ga4_summary(p_from date, p_to date, p_channel text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with periods as (
    select 'cur' as period, p_from as d1, p_to as d2
    union all select 'prev', p_from - (p_to - p_from + 1), p_from - 1
  ), agg as (
    select pr.period, sum(g.sessions)::bigint as sessions, sum(g.engaged_sessions)::bigint as engaged,
           sum(g.total_users)::bigint as users, sum(g.key_events) as key_events
      from periods pr join public.ga4_daily_landing g on g.date between pr.d1 and pr.d2 and g.company_id = (select public.default_company_id())
     where p_channel is null or g.channel_group = p_channel
     group by pr.period
  )
  select jsonb_build_object(
    'sessions', coalesce((select sessions from agg where period = 'cur'), 0),
    'engaged_sessions', coalesce((select engaged from agg where period = 'cur'), 0),
    'users', coalesce((select users from agg where period = 'cur'), 0),
    'key_events', coalesce((select key_events from agg where period = 'cur'), 0),
    'prev', jsonb_build_object(
      'sessions', (select sessions from agg where period = 'prev'),
      'engaged_sessions', (select engaged from agg where period = 'prev'),
      'users', (select users from agg where period = 'prev'),
      'key_events', (select key_events from agg where period = 'prev')))
$function$
;

CREATE OR REPLACE FUNCTION public.ga4_timeseries(p_from date, p_to date, p_channel text DEFAULT NULL::text)
 RETURNS TABLE(date date, sessions bigint, key_events numeric)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  select d::date, coalesce(sum(g.sessions), 0)::bigint, coalesce(sum(g.key_events), 0)
    from generate_series(p_from, p_to, interval '1 day') d
    left join public.ga4_daily_landing g on g.date = d::date and g.company_id = (select public.default_company_id()) and (p_channel is null or g.channel_group = p_channel)
   group by 1 order by 1
$function$
;

CREATE OR REPLACE FUNCTION public.ga4_top_landing(p_from date, p_to date, p_channel text DEFAULT NULL::text, p_limit integer DEFAULT 50)
 RETURNS TABLE(landing_path text, page_id uuid, locale text, sessions bigint, engaged_sessions bigint, key_events numeric, prev_sessions bigint)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with cur as (
    select landing_path, max(page_id::text)::uuid as page_id, sum(sessions)::bigint as sessions,
           sum(engaged_sessions)::bigint as engaged, sum(key_events) as key_events
      from public.ga4_daily_landing
     where company_id = (select public.default_company_id())
       and date between p_from and p_to and (p_channel is null or channel_group = p_channel)
     group by landing_path
  ), prev as (
    select landing_path, sum(sessions)::bigint as sessions
      from public.ga4_daily_landing
     where company_id = (select public.default_company_id())
       and date between p_from - (p_to - p_from + 1) and p_from - 1 and (p_channel is null or channel_group = p_channel)
     group by landing_path
  )
  select c.landing_path, c.page_id, p.locale, c.sessions, c.engaged, c.key_events, coalesce(pv.sessions, 0)
    from cur c left join prev pv using (landing_path)
    left join public.seo_pages p on p.id = c.page_id and p.company_id = (select public.default_company_id())
   order by c.sessions desc
   limit least(greatest(p_limit, 1), 500)
$function$
;

CREATE OR REPLACE FUNCTION public.google_data_range()
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with s as (select min(date) as first, max(date) as latest from public.gsc_daily_site where company_id = (select public.default_company_id())),
  inc as (select incomplete_from from public.gsc_sync_state where company_id = (select public.default_company_id()))
  select jsonb_build_object(
    'gsc_first', s.first,
    'gsc_last', case when (select incomplete_from from inc) is not null and (select incomplete_from from inc) <= s.latest
                     then greatest(s.first, (select incomplete_from from inc) - 1) else s.latest end,
    'gsc_latest', s.latest,
    'gsc_incomplete_from', (select incomplete_from from inc),
    'ga4_first', (select min(date) from public.ga4_daily_landing where company_id = (select public.default_company_id())),
    'ga4_last',  (select max(date) from public.ga4_daily_landing where company_id = (select public.default_company_id())))
    from s
$function$
;

CREATE OR REPLACE FUNCTION public.growth_opportunities(p_from date, p_to date, p_min_impressions integer DEFAULT 10)
 RETURNS TABLE(query_id uuid, query text, locale text, clicks bigint, impressions bigint, avg_position numeric, page_id uuid, path text, url text, page_type text, page_count integer, in_title boolean, in_h1 boolean, in_text boolean, search_volume integer, difficulty numeric, status text, status_note text, status_updated_at timestamp with time zone)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with q as (
    select d.query_id, sum(d.clicks)::bigint as clicks, sum(d.impressions)::bigint as impressions,
           round(sum(d.position * d.impressions) / nullif(sum(d.impressions), 0), 1) as position
      from public.gsc_daily_query d
     where d.date between p_from and p_to
       and d.query_id in (select gq.id from public.gsc_queries gq where gq.company_id = (select public.default_company_id()))
     group by d.query_id
    having sum(d.impressions) >= greatest(p_min_impressions, 1)
  ), pp as (
    select d.query_id, coalesce(sp.redirect_target_id, d.page_id) as page_id, sum(d.impressions) as impressions
      from public.gsc_daily_query_page d join q on q.query_id = d.query_id
      left join public.seo_pages sp on sp.id = d.page_id and sp.company_id = (select public.default_company_id())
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
    join public.gsc_queries g on g.id = q.query_id and g.company_id = (select public.default_company_id())
    left join top t on t.query_id = q.query_id
    left join public.seo_pages p on p.id = t.page_id and p.company_id = (select public.default_company_id())
    left join public.page_content pc on pc.page_id = p.id
    left join cnt c on c.query_id = q.query_id
    left join public.seo_keywords k on k.normalized = lower(g.query) and k.locale = g.locale and k.company_id = (select public.default_company_id())
    left join public.seo_opportunity_status s on s.query_id = q.query_id and s.company_id = (select public.default_company_id())
   order by q.impressions desc, g.query
$function$
;

CREATE OR REPLACE FUNCTION public.gsc_ctr_by_position(p_from date, p_to date)
 RETURNS TABLE(pos integer, clicks bigint, impressions bigint)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  select least(greatest(round(d.position)::int, 1), 21) as pos, sum(d.clicks)::bigint, sum(d.impressions)::bigint
    from public.gsc_daily_query d
    join public.gsc_queries q on q.id = d.query_id and q.company_id = (select public.default_company_id())
   where d.date between p_from and p_to
   group by 1
   order by 1
$function$
;

CREATE OR REPLACE FUNCTION public.gsc_devices(p_from date, p_to date)
 RETURNS TABLE(device text, clicks bigint, impressions bigint, avg_position numeric)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  select device, sum(clicks)::bigint, sum(impressions)::bigint,
         case when sum(impressions) > 0 then round(sum(position * impressions) / sum(impressions), 1) end
    from public.gsc_daily_site where company_id = (select public.default_company_id()) and date between p_from and p_to
   group by device order by 2 desc
$function$
;

CREATE OR REPLACE FUNCTION public.gsc_summary(p_from date, p_to date, p_locale text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with periods as (
    select 'cur' as period, p_from as d1, p_to as d2
    union all select 'prev', p_from - (p_to - p_from + 1), p_from - 1
  ), rows as (
    select pr.period, s.clicks, s.impressions, s.position
      from periods pr join public.gsc_daily_site s on s.date between pr.d1 and pr.d2
     where p_locale is null and s.company_id = (select public.default_company_id())
    union all
    select pr.period, g.clicks, g.impressions, g.position
      from periods pr join public.gsc_daily_page g on g.date between pr.d1 and pr.d2
      join public.seo_pages p on p.id = g.page_id and p.locale = p_locale and p.company_id = (select public.default_company_id())
     where p_locale is not null
  ), agg as (
    select period, sum(clicks)::bigint as clicks, sum(impressions)::bigint as impressions,
           case when sum(impressions) > 0 then round(sum(position * impressions) / sum(impressions), 1) end as position
      from rows group by period
  )
  select jsonb_build_object(
    'clicks',      coalesce((select clicks from agg where period = 'cur'), 0),
    'impressions', coalesce((select impressions from agg where period = 'cur'), 0),
    'position',    (select position from agg where period = 'cur'),
    'prev', jsonb_build_object(
      'clicks',      (select clicks from agg where period = 'prev'),
      'impressions', (select impressions from agg where period = 'prev'),
      'position',    (select position from agg where period = 'prev')))
$function$
;

CREATE OR REPLACE FUNCTION public.gsc_timeseries(p_from date, p_to date, p_locale text DEFAULT NULL::text)
 RETURNS TABLE(date date, clicks bigint, impressions bigint, avg_position numeric)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  select d::date, coalesce(x.clicks, 0), coalesce(x.impressions, 0), x.position
    from generate_series(p_from, p_to, interval '1 day') d
    left join (
      select s.date, sum(s.clicks)::bigint as clicks, sum(s.impressions)::bigint as impressions,
             case when sum(s.impressions) > 0 then round(sum(s.position * s.impressions) / sum(s.impressions), 1) end as position
        from public.gsc_daily_site s where s.company_id = (select public.default_company_id()) and p_locale is null and s.date between p_from and p_to group by s.date
      union all
      select g.date, sum(g.clicks)::bigint, sum(g.impressions)::bigint,
             case when sum(g.impressions) > 0 then round(sum(g.position * g.impressions) / sum(g.impressions), 1) end
        from public.gsc_daily_page g join public.seo_pages p on p.id = g.page_id and p.locale = p_locale and p.company_id = (select public.default_company_id())
       where p_locale is not null and g.date between p_from and p_to group by g.date
    ) x on x.date = d::date
   order by 1
$function$
;

CREATE OR REPLACE FUNCTION public.gsc_top_pages(p_from date, p_to date, p_locale text DEFAULT NULL::text, p_limit integer DEFAULT 50)
 RETURNS TABLE(page_id uuid, url text, path text, locale text, page_type text, clicks bigint, impressions bigint, avg_position numeric, prev_clicks bigint)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with cur as (
    select page_id, sum(clicks)::bigint as clicks, sum(impressions)::bigint as impressions,
           case when sum(impressions) > 0 then round(sum(position * impressions) / sum(impressions), 1) end as position
      from public.gsc_daily_page where date between p_from and p_to
       and page_id in (select sp.id from public.seo_pages sp where sp.company_id = (select public.default_company_id()))
     group by page_id
  ), prev as (
    select page_id, sum(clicks)::bigint as clicks
      from public.gsc_daily_page where date between p_from - (p_to - p_from + 1) and p_from - 1
       and page_id in (select sp.id from public.seo_pages sp where sp.company_id = (select public.default_company_id()))
     group by page_id
  )
  select p.id, p.url, p.path, p.locale, p.page_type, c.clicks, c.impressions, c.position, coalesce(pv.clicks, 0)
    from cur c join public.seo_pages p on p.id = c.page_id
    left join prev pv on pv.page_id = c.page_id
   where p.company_id = (select public.default_company_id())
     and (p_locale is null or p.locale = p_locale)
   order by c.clicks desc, c.impressions desc
   limit least(greatest(p_limit, 1), 500)
$function$
;

CREATE OR REPLACE FUNCTION public.gsc_top_queries(p_from date, p_to date, p_locale text DEFAULT NULL::text, p_limit integer DEFAULT 50)
 RETURNS TABLE(query_id uuid, query text, locale text, clicks bigint, impressions bigint, avg_position numeric, prev_clicks bigint)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with cur as (
    select query_id, sum(clicks)::bigint as clicks, sum(impressions)::bigint as impressions,
           case when sum(impressions) > 0 then round(sum(position * impressions) / sum(impressions), 1) end as position
      from public.gsc_daily_query where date between p_from and p_to group by query_id
  ), prev as (
    select query_id, sum(clicks)::bigint as clicks
      from public.gsc_daily_query where date between p_from - (p_to - p_from + 1) and p_from - 1 group by query_id
  )
  select q.id, q.query, q.locale, c.clicks, c.impressions, c.position, coalesce(pv.clicks, 0)
    from cur c join public.gsc_queries q on q.id = c.query_id and q.company_id = (select public.default_company_id())
    left join prev pv on pv.query_id = c.query_id
   where p_locale is null or q.locale = p_locale
   order by c.clicks desc, c.impressions desc
   limit least(greatest(p_limit, 1), 500)
$function$
;

CREATE OR REPLACE FUNCTION public.indexing_overview()
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with live as (select * from public.seo_pages where company_id = (select public.default_company_id()) and removed_at is null and in_sitemap)
  select jsonb_build_object(
    'in_sitemap',     (select count(*) from live),
    'en',             (select count(*) from live where locale = 'en'),
    'ar',             (select count(*) from live where locale = 'ar'),
    'inspected',      (select count(*) from live where last_inspected_at is not null),
    'indexed',        (select count(*) from live where index_verdict = 'PASS'),
    'not_indexed',    (select count(*) from live where index_verdict is not null and index_verdict <> 'PASS'),
    'missing_pair',   (select count(*) from live where alternate_page_id is null),
    'not_in_sitemap_with_clicks', (select count(distinct p.id) from public.seo_pages p
                                     join public.gsc_daily_page g on g.page_id = p.id and g.date > current_date - 30
                                    where p.company_id = (select public.default_company_id())
                                      and not p.in_sitemap and p.removed_at is null),
    'by_coverage',    coalesce((select jsonb_agg(jsonb_build_object('state', s, 'count', n) order by n desc)
                                  from (select coalesce(index_coverage_state, 'Not inspected yet') s, count(*) n
                                          from live group by 1) x), '[]'::jsonb),
    'last_snapshot',  (select to_jsonb(s) - 'company_id' from public.sitemap_snapshots s
                        where s.company_id = (select public.default_company_id()) order by fetched_at desc limit 1))
$function$
;

CREATE OR REPLACE FUNCTION public.ingest_ads_keyword_metrics(p_rows jsonb)
 RETURNS integer
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare n integer; v_company uuid := public.default_company_id();
begin
  update public.seo_keywords k
     set search_volume = (r->>'search_volume')::numeric::int,
         ads_competition = nullif(r->>'competition', ''),
         ads_competition_index = (r->>'competition_index')::numeric::int,
         ads_low_bid = (r->>'low_bid')::numeric,
         ads_high_bid = (r->>'high_bid')::numeric,
         ads_currency = nullif(r->>'currency', ''),
         ads_monthly = r->'monthly',
         ads_updated_at = now(),
         metrics_source = 'google_ads:AE', metrics_updated_at = now()
    from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) r
   where k.id = (r->>'keyword_id')::uuid and k.company_id = v_company;
  get diagnostics n = row_count;
  return n;
end $function$
;

CREATE OR REPLACE FUNCTION public.ingest_competitor_link_pages(p_competitor_id uuid, p_rows jsonb, p_snapshot date)
 RETURNS integer
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare n integer; v_company uuid := public.default_company_id();
begin
  insert into public.competitor_link_pages (competitor_id, source_domain, source_url, source_title, target_url, anchor_text, nofollow,
                                            domain_authority, page_authority, spam_score, first_seen, last_seen, fetched_on)
  select distinct on (lower(r->>'source_domain')) p_competitor_id, lower(r->>'source_domain'), r->>'source_url',
         left(nullif(r->>'source_title', ''), 300), nullif(r->>'target_url', ''), left(nullif(r->>'anchor_text', ''), 300),
         coalesce((r->>'nofollow')::boolean, false), (r->>'domain_authority')::numeric, (r->>'page_authority')::numeric,
         (r->>'spam_score')::numeric, (r->>'first_seen')::date, (r->>'last_seen')::date, p_snapshot
    from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) r
   where r->>'source_domain' is not null and r->>'source_url' ~ '^https?://'
     and exists (select 1 from public.competitors c where c.id = p_competitor_id and c.company_id = v_company)
   order by lower(r->>'source_domain'), (r->>'page_authority')::numeric desc nulls last
  on conflict (competitor_id, source_domain) do update
     set source_url = excluded.source_url, source_title = excluded.source_title, target_url = excluded.target_url,
         anchor_text = excluded.anchor_text, nofollow = excluded.nofollow, domain_authority = excluded.domain_authority,
         page_authority = excluded.page_authority, spam_score = excluded.spam_score, first_seen = excluded.first_seen,
         last_seen = excluded.last_seen, fetched_on = excluded.fetched_on;
  get diagnostics n = row_count;
  delete from public.competitor_link_pages where competitor_id = p_competitor_id and fetched_on < p_snapshot - 90
     and competitor_id in (select c.id from public.competitors c where c.company_id = v_company);
  return n;
end $function$
;

CREATE OR REPLACE FUNCTION public.ingest_competitor_linking_domains(p_competitor_id uuid, p_rows jsonb, p_snapshot date)
 RETURNS integer
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare n integer; v_company uuid := public.default_company_id();
begin
  insert into public.competitor_linking_domains (competitor_id, domain, domain_authority, spam_score, last_seen_on)
  select distinct on (lower(r->>'domain')) p_competitor_id, lower(r->>'domain'), (r->>'domain_authority')::numeric,
         (r->>'spam_score')::numeric, p_snapshot
    from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) r where r->>'domain' is not null
     and exists (select 1 from public.competitors c where c.id = p_competitor_id and c.company_id = v_company)
  on conflict (competitor_id, domain) do update
     set domain_authority = excluded.domain_authority, spam_score = excluded.spam_score, last_seen_on = excluded.last_seen_on;
  get diagnostics n = row_count;
  return n;
end $function$
;

CREATE OR REPLACE FUNCTION public.ingest_keyword_metrics(p_rows jsonb)
 RETURNS integer
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare n integer; v_company uuid := public.default_company_id();
begin
  update public.seo_keywords k
     set search_volume = (r->>'search_volume')::numeric::int,
         difficulty = least(greatest((r->>'difficulty')::numeric, 0), 100),
         cpc_usd = coalesce((r->>'cpc_usd')::numeric, k.cpc_usd),
         metrics_source = 'moz' || coalesce(':' || nullif(r->>'locale', ''), ''), metrics_updated_at = now()
    from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) r
   where k.id = (r->>'keyword_id')::uuid and k.company_id = v_company;
  get diagnostics n = row_count;
  return n;
end $function$
;

CREATE OR REPLACE FUNCTION public.ingest_rankings(p_rows jsonb)
 RETURNS integer
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare n integer; v_company uuid := public.default_company_id();
begin
  insert into public.keyword_rank_history (keyword_id, checked_on, device, position, ranking_url, page_id, serp_features,
                                           local_pack_shown, local_pack_position, local_pack_top)
  select (r->>'keyword_id')::uuid, (r->>'checked_on')::date, coalesce(r->>'device', 'desktop'),
         (r->>'position')::int, r->>'ranking_url',
         (select p.id from public.seo_pages p where p.company_id = v_company and p.url = r->>'ranking_url'),
         coalesce((select array_agg(x) from jsonb_array_elements_text(r->'serp_features') x), '{}'),
         (r->>'local_pack_shown')::boolean, (r->>'local_pack_position')::int,
         coalesce((select array_agg(left(x, 200)) from jsonb_array_elements_text(r->'local_pack_top') x), '{}')
    from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) r
   where exists (select 1 from public.seo_keywords k where k.id = (r->>'keyword_id')::uuid and k.company_id = v_company)
  on conflict (keyword_id, checked_on, source, device) do update
     set position = excluded.position, ranking_url = excluded.ranking_url, page_id = excluded.page_id, serp_features = excluded.serp_features,
         local_pack_shown = excluded.local_pack_shown, local_pack_position = excluded.local_pack_position, local_pack_top = excluded.local_pack_top;
  get diagnostics n = row_count;

  insert into public.competitor_keyword_positions (competitor_id, keyword_id, checked_on, device, position, url)
  -- a competitor can rank with several URLs for one keyword: keep its best position per day and device
  select distinct on ((c->>'competitor_id')::uuid, (r->>'keyword_id')::uuid, (r->>'checked_on')::date, coalesce(r->>'device', 'desktop'))
         (c->>'competitor_id')::uuid, (r->>'keyword_id')::uuid, (r->>'checked_on')::date, coalesce(r->>'device', 'desktop'),
         (c->>'position')::int, c->>'url'
    from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) r, jsonb_array_elements(coalesce(r->'competitors', '[]'::jsonb)) c
   where exists (select 1 from public.competitors co where co.id = (c->>'competitor_id')::uuid and co.company_id = v_company)
     and exists (select 1 from public.seo_keywords k where k.id = (r->>'keyword_id')::uuid and k.company_id = v_company)
   order by (c->>'competitor_id')::uuid, (r->>'keyword_id')::uuid, (r->>'checked_on')::date, coalesce(r->>'device', 'desktop'), (c->>'position')::int
  on conflict (competitor_id, keyword_id, checked_on, device) do update set position = excluded.position, url = excluded.url;

  delete from public.serp_results s
   using jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) r
   where r ? 'results' and s.keyword_id = (r->>'keyword_id')::uuid and s.checked_on = (r->>'checked_on')::date
     and s.device = coalesce(r->>'device', 'desktop')
     and s.keyword_id in (select k.id from public.seo_keywords k where k.company_id = v_company);
  insert into public.serp_results (keyword_id, checked_on, device, position, url, domain, title, snippet, own)
  select distinct on ((r->>'keyword_id')::uuid, (r->>'checked_on')::date, coalesce(r->>'device', 'desktop'), (x->>'position')::int)
         (r->>'keyword_id')::uuid, (r->>'checked_on')::date, coalesce(r->>'device', 'desktop'), (x->>'position')::int,
         left(x->>'url', 2000), lower(x->>'domain'), nullif(left(x->>'title', 300), ''), nullif(left(x->>'snippet', 600), ''),
         coalesce((x->>'own')::boolean, false)
    from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) r, jsonb_array_elements(coalesce(r->'results', '[]'::jsonb)) x
   where (x->>'position')::int between 1 and 100 and length(x->>'url') >= 8 and length(coalesce(x->>'domain', '')) >= 3
     and exists (select 1 from public.seo_keywords k where k.id = (r->>'keyword_id')::uuid and k.company_id = v_company)
   order by 1, 2, 3, 4;
  delete from public.serp_results where checked_on < current_date - 120
     and keyword_id in (select k.id from public.seo_keywords k where k.company_id = v_company);
  return n;
end $function$
;

CREATE OR REPLACE FUNCTION public.internal_link_overview()
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with live as (select * from public.seo_pages where company_id = (select public.default_company_id()) and in_sitemap and removed_at is null and last_audited_at is not null),
  inbound as (select target_page_id, count(distinct source_page_id) as n from public.page_links
               where source_page_id in (select sp.id from public.seo_pages sp where sp.company_id = (select public.default_company_id()))
                 and target_page_id is not null and source_page_id <> target_page_id group by target_page_id),
  clicks as (select page_id, sum(impressions) as impressions from public.gsc_daily_page
              where page_id in (select sp.id from public.seo_pages sp where sp.company_id = (select public.default_company_id()))
                and date > current_date - 90 group by page_id)
  select jsonb_build_object(
    'pages', (select count(*) from live),
    'links', (select count(*) from public.page_links l join live p on p.id = l.source_page_id where l.target_page_id is not null),
    'suggestions_new', (select count(*) from public.internal_link_suggestions where company_id = (select public.default_company_id()) and status = 'new'),
    'suggestions_planned', (select count(*) from public.internal_link_suggestions where company_id = (select public.default_company_id()) and status = 'planned'),
    'weak', coalesce((select jsonb_agg(jsonb_build_object('page_id', p.id, 'path', p.path, 'locale', p.locale, 'page_type', p.page_type,
                                                          'inbound', coalesce(i.n, 0), 'impressions_90d', coalesce(c.impressions, 0))
                                       order by coalesce(i.n, 0), coalesce(c.impressions, 0) desc)
                        from live p left join inbound i on i.target_page_id = p.id left join clicks c on c.page_id = p.id
                       where p.page_type <> 'home' and coalesce(i.n, 0) < 3), '[]'))
$function$
;

CREATE OR REPLACE FUNCTION public.keyword_device_series(p_keyword_id uuid, p_from date, p_to date)
 RETURNS TABLE(date date, gsc_desktop_position numeric, gsc_mobile_position numeric, local_pack_shown boolean, local_pack_position integer)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  select d::date,
         (select x.position from public.gsc_keyword_device_daily x where x.keyword_id = p_keyword_id and x.date = d::date and x.device = 'DESKTOP' and x.impressions > 0
             and exists (select 1 from public.seo_keywords k where k.id = x.keyword_id and k.company_id = (select public.default_company_id()))),
         (select x.position from public.gsc_keyword_device_daily x where x.keyword_id = p_keyword_id and x.date = d::date and x.device = 'MOBILE' and x.impressions > 0
             and exists (select 1 from public.seo_keywords k where k.id = x.keyword_id and k.company_id = (select public.default_company_id()))),
         h.local_pack_shown, h.local_pack_position
    from generate_series(p_from, p_to, interval '1 day') d
    left join public.keyword_rank_history h on h.keyword_id = p_keyword_id and h.checked_on = d::date and h.device = 'desktop'
          and exists (select 1 from public.seo_keywords k where k.id = h.keyword_id and k.company_id = (select public.default_company_id()))
   order by 1
$function$
;

CREATE OR REPLACE FUNCTION public.keyword_overview(p_from date, p_to date)
 RETURNS TABLE(id uuid, keyword text, locale text, intent text, cluster text, tracked boolean, source text, target_page_id uuid, target_path text, search_volume integer, difficulty numeric, gsc_clicks bigint, gsc_impressions bigint, gsc_position numeric, rank integer, rank_checked_on date, rank_prev integer, ranking_url text, metrics_source text, ads_competition text, ads_competition_index integer, ads_low_bid numeric, ads_high_bid numeric, ads_currency text)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with gsc as (
    select q.query, sum(d.clicks)::bigint as clicks, sum(d.impressions)::bigint as impressions,
           case when sum(d.impressions) > 0 then round(sum(d.position * d.impressions) / sum(d.impressions), 1) end as position
      from public.gsc_daily_query d join public.gsc_queries q on q.id = d.query_id
     where q.company_id = (select public.default_company_id())
       and d.date between p_from and p_to group by q.query
  ), latest as (
    select distinct on (keyword_id) keyword_id, position, checked_on, ranking_url
      from public.keyword_rank_history where device = 'desktop'
       and keyword_id in (select sk.id from public.seo_keywords sk where sk.company_id = (select public.default_company_id()))
     order by keyword_id, checked_on desc
  ), prev as (
    select distinct on (h.keyword_id) h.keyword_id, h.position
      from public.keyword_rank_history h join latest l on l.keyword_id = h.keyword_id
     where h.device = 'desktop' and h.checked_on <= l.checked_on - 7
     order by h.keyword_id, h.checked_on desc
  )
  select k.id, k.keyword, k.locale, k.intent, k.cluster, k.tracked, k.source, k.target_page_id, p.path,
         k.search_volume, k.difficulty, g.clicks, g.impressions, g.position,
         l.position, l.checked_on, pv.position, l.ranking_url,
         k.metrics_source, k.ads_competition, k.ads_competition_index, k.ads_low_bid, k.ads_high_bid, k.ads_currency
    from public.seo_keywords k
    left join public.seo_pages p on p.id = k.target_page_id and p.company_id = (select public.default_company_id())
    left join gsc g on lower(g.query) = k.normalized
    left join latest l on l.keyword_id = k.id
    left join prev pv on pv.keyword_id = k.id
   where k.company_id = (select public.default_company_id())
   order by k.tracked desc, coalesce(g.impressions, 0) desc, k.keyword
$function$
;

CREATE OR REPLACE FUNCTION public.keyword_rank_compare(p_from date, p_to date)
 RETURNS TABLE(keyword_id uuid, rank integer, rank_checked_on date, ranking_url text, local_pack_shown boolean, local_pack_position integer, local_pack_top text[], gsc_desktop_position numeric, gsc_desktop_impressions bigint, gsc_desktop_clicks bigint, gsc_mobile_position numeric, gsc_mobile_impressions bigint, gsc_mobile_clicks bigint)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with latest as (
    select distinct on (keyword_id) keyword_id, position, checked_on, ranking_url, local_pack_shown, local_pack_position, local_pack_top
      from public.keyword_rank_history where device = 'desktop'
       and keyword_id in (select sk.id from public.seo_keywords sk where sk.company_id = (select public.default_company_id()))
     order by keyword_id, checked_on desc
  ), dev as (
    select d.keyword_id, d.device, sum(d.impressions)::bigint as impressions, sum(d.clicks)::bigint as clicks,
           case when sum(d.impressions) > 0 then round(sum(d.position * d.impressions) / sum(d.impressions), 1) end as position
      from public.gsc_keyword_device_daily d where d.date between p_from and p_to
       and d.keyword_id in (select sk.id from public.seo_keywords sk where sk.company_id = (select public.default_company_id()))
     group by d.keyword_id, d.device
  )
  select k.id, l.position, l.checked_on, l.ranking_url, l.local_pack_shown, l.local_pack_position, coalesce(l.local_pack_top, '{}'),
         dd.position, dd.impressions, dd.clicks, dm.position, dm.impressions, dm.clicks
    from public.seo_keywords k
    left join latest l on l.keyword_id = k.id
    left join dev dd on dd.keyword_id = k.id and dd.device = 'DESKTOP'
    left join dev dm on dm.keyword_id = k.id and dm.device = 'MOBILE'
   where k.company_id = (select public.default_company_id())
$function$
;

CREATE OR REPLACE FUNCTION public.keyword_rank_series(p_keyword_id uuid, p_from date, p_to date)
 RETURNS TABLE(date date, serp_position integer, gsc_position numeric, gsc_clicks bigint, gsc_impressions bigint)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  select d::date,
         (select h.position from public.keyword_rank_history h where h.keyword_id = p_keyword_id and h.checked_on = d::date and h.device = 'desktop'
           and exists (select 1 from public.seo_keywords k where k.id = h.keyword_id and k.company_id = (select public.default_company_id()))),
         g.position, g.clicks, g.impressions
    from generate_series(p_from, p_to, interval '1 day') d
    left join lateral (
      select round(sum(x.position * x.impressions) / nullif(sum(x.impressions), 0), 1) as position,
             sum(x.clicks)::bigint as clicks, sum(x.impressions)::bigint as impressions
        from public.gsc_daily_query x join public.gsc_queries q on q.id = x.query_id and q.company_id = (select public.default_company_id())
        join public.seo_keywords k on k.id = p_keyword_id and lower(q.query) = k.normalized and k.company_id = (select public.default_company_id())
       where x.date = d::date
    ) g on true
   order by 1
$function$
;

CREATE OR REPLACE FUNCTION public.link_gap(p_min_competitors integer DEFAULT 2, p_limit integer DEFAULT 200)
 RETURNS TABLE(domain text, competitor_count integer, competitors text[], domain_authority numeric, spam_score numeric, status text, notes text)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  select l.domain, count(distinct l.competitor_id)::int, array_agg(distinct c.domain order by c.domain),
         max(l.domain_authority), max(l.spam_score), coalesce(o.status, 'new'), o.notes
    from public.competitor_linking_domains l
    join public.competitors c on c.id = l.competitor_id and c.active and c.company_id = (select public.default_company_id())
    left join public.backlink_opportunities o on o.domain = l.domain and o.company_id = (select public.default_company_id())
    left join public.backlink_domain_reviews v on v.domain = l.domain and v.company_id = (select public.default_company_id())
   where not exists (select 1 from public.referring_domains r where r.company_id = (select public.default_company_id()) and r.domain = l.domain and r.lost_on is null)
     and v.decision is distinct from 'disavow'
   group by l.domain, o.status, o.notes, v.decision
  having count(distinct l.competitor_id) >= least(p_min_competitors, (select count(*) from public.competitors where active and company_id = (select public.default_company_id())))
     and (v.decision = 'keep'
          or cardinality(public.backlink_toxicity(l.domain, max(l.spam_score), max(l.domain_authority), null, count(distinct l.competitor_id)::int)) = 0)
   order by (coalesce(o.status, 'new') = 'rejected'), count(distinct l.competitor_id) desc, max(l.domain_authority) desc nulls last
   limit least(greatest(p_limit, 1), 1000)
$function$
;

CREATE OR REPLACE FUNCTION public.link_gap_excluded(p_min_competitors integer DEFAULT 2, p_limit integer DEFAULT 200)
 RETURNS TABLE(domain text, competitor_count integer, domain_authority numeric, spam_score numeric, reasons text[], decision text)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  select l.domain, count(distinct l.competitor_id)::int, max(l.domain_authority), max(l.spam_score),
         public.backlink_toxicity(l.domain, max(l.spam_score), max(l.domain_authority), null, count(distinct l.competitor_id)::int), v.decision
    from public.competitor_linking_domains l
    join public.competitors c on c.id = l.competitor_id and c.active and c.company_id = (select public.default_company_id())
    left join public.backlink_domain_reviews v on v.domain = l.domain and v.company_id = (select public.default_company_id())
   where not exists (select 1 from public.referring_domains r where r.domain = l.domain and r.lost_on is null and r.company_id = (select public.default_company_id()))
   group by l.domain, v.decision
  having count(distinct l.competitor_id) >= least(p_min_competitors, (select count(*) from public.competitors where active and company_id = (select public.default_company_id())))
     and (v.decision = 'disavow'
          or (v.decision is distinct from 'keep'
              and cardinality(public.backlink_toxicity(l.domain, max(l.spam_score), max(l.domain_authority), null, count(distinct l.competitor_id)::int)) > 0))
   order by count(distinct l.competitor_id) desc, l.domain
   limit least(greatest(p_limit, 1), 1000)
$function$
;

CREATE OR REPLACE FUNCTION public.moz_quota_status()
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  select jsonb_build_object(
    'used', coalesce((select sum(units) from public.api_usage where company_id = (select public.default_company_id()) and provider = 'moz'
                       and usage_date >= date_trunc('month', (now() at time zone 'Asia/Dubai'))::date), 0),
    'limit', (select moz_monthly_row_limit from public.seo_settings where company_id = (select public.default_company_id())))
$function$
;

CREATE OR REPLACE FUNCTION public.old_url_candidates(p_days integer DEFAULT 28, p_limit integer DEFAULT 300)
 RETURNS TABLE(page_id uuid, url text, impressions bigint, clicks bigint)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with last as (select max(gp.date) as d from public.gsc_daily_page gp
                 where gp.page_id in (select sp.id from public.seo_pages sp where sp.company_id = (select public.default_company_id()))),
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
$function$
;

CREATE OR REPLACE FUNCTION public.page_service_map()
 RETURNS TABLE(page_id uuid, service_page_id uuid, group_key text)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with pages as (
    select p.id, coalesce(en.path, p.path) as en_path, coalesce(en.page_type, p.page_type) as en_type
      from public.seo_pages p
      left join public.seo_pages en on p.locale = 'ar' and en.id = p.alternate_page_id and en.locale = 'en' and en.company_id = (select public.default_company_id())
     where p.company_id = (select public.default_company_id())
  ), svc as (
    select s.id, s.path, substring(s.path from '^/services/([^/]+)$') as slug
      from public.seo_pages s
     where s.company_id = (select public.default_company_id()) and s.locale = 'en' and s.removed_at is null
       and s.page_type in ('service', 'sub_service') and s.path ~ '^/services/[^/]+$'
  ), mapped as (
    select pg.id, pg.en_type,
           case
             when pg.en_type in ('service', 'sub_service') then (select s.id from svc s where s.path = pg.en_path limit 1)
             when pg.en_type = 'service_area' then (
               select s.id from svc s, lateral (select substring(pg.en_path from '^/areas/(.+?)-services-') as stem) x
                where x.stem is not null and (s.slug = x.stem or s.slug like x.stem || '-%')
                order by (s.slug = x.stem) desc, length(s.slug), s.path limit 1)
           end as service_page_id
      from pages pg
  )
  select m.id, m.service_page_id,
         case when m.service_page_id is not null then 'service'
              when m.en_type = 'home' then 'home'
              when m.en_type in ('area', 'service_area') then 'area'
              when m.en_type in ('blog', 'blog_index') then 'blog'
              else 'other' end
    from mapped m
$function$
;

CREATE OR REPLACE FUNCTION public.pagespeed_targets(p_from date, p_to date, p_limit integer DEFAULT 50)
 RETURNS TABLE(page_id uuid, url text, path text, locale text, page_type text, impressions bigint, clicks bigint, tested_at timestamp with time zone, performance_score numeric, lab_lcp_ms integer, lab_cls numeric, lab_tbt_ms integer, field_scope text, field_lcp_ms integer, field_cls numeric, field_inp_ms integer, field_category text)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with imp as (
    select page_id, sum(impressions)::bigint as impressions, sum(clicks)::bigint as clicks
      from public.gsc_daily_page where date between p_from and p_to
       and page_id in (select sp.id from public.seo_pages sp where sp.company_id = (select public.default_company_id()))
     group by page_id
  ), top as (
    select p.id, p.url, p.path, p.locale, p.page_type, coalesce(i.impressions, 0) as impressions, coalesce(i.clicks, 0) as clicks
      from public.seo_pages p left join imp i on i.page_id = p.id
     where p.company_id = (select public.default_company_id()) and p.in_sitemap and p.removed_at is null
     order by coalesce(i.impressions, 0) desc, p.page_type = 'home' desc, p.path
     limit least(greatest(p_limit, 1), 200)
  )
  select t.id, t.url, t.path, t.locale, t.page_type, t.impressions, t.clicks,
         r.tested_at, r.performance_score, r.lab_lcp_ms, r.lab_cls, r.lab_tbt_ms,
         r.field_scope, r.field_lcp_ms, r.field_cls, r.field_inp_ms, r.field_category
    from top t
    left join lateral (select * from public.pagespeed_results x where x.page_id = t.id and x.company_id = (select public.default_company_id()) order by x.tested_at desc limit 1) r on true
   order by t.impressions desc, t.path
$function$
;

CREATE OR REPLACE FUNCTION public.record_findings(p_codes text[], p_page_ids uuid[], p_issues jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare v_company uuid := public.default_company_id(); v_opened int; v_resolved int;
begin
  if p_codes is null or not (p_codes <@ public.audit_finding_codes()) then
    raise exception 'record_findings only takes finding codes' using errcode = 'P0001';
  end if;
  create temp table _f on commit drop as
  select distinct on ((i->>'page_id')::uuid, i->>'code') (i->>'page_id')::uuid as page_id, i->>'code' as code,
         i->>'severity' as severity, coalesce(i->'details', '{}'::jsonb) as details
    from jsonb_array_elements(coalesce(p_issues, '[]')) i
   where i->>'code' = any(p_codes) and (i->>'page_id')::uuid = any(coalesce(p_page_ids, '{}'))
     and (i->>'page_id')::uuid in (select sp.id from public.seo_pages sp where sp.company_id = v_company);

  update public.audit_issues a set last_seen_at = now(), severity = f.severity, details = f.details
    from _f f where a.page_id = f.page_id and a.issue_code = f.code and a.resolved_at is null;
  insert into public.audit_issues (page_id, issue_code, severity, details)
  select f.page_id, f.code, f.severity, f.details from _f f
   where not exists (select 1 from public.audit_issues a where a.page_id = f.page_id and a.issue_code = f.code and a.resolved_at is null);
  get diagnostics v_opened = row_count;
  update public.audit_issues a set resolved_at = now()
   where a.resolved_at is null and a.issue_code = any(p_codes) and a.page_id = any(coalesce(p_page_ids, '{}'))
     and a.page_id in (select sp.id from public.seo_pages sp where sp.company_id = v_company)
     and not exists (select 1 from _f f where f.page_id = a.page_id and f.code = a.issue_code);
  get diagnostics v_resolved = row_count;
  drop table _f;
  return jsonb_build_object('opened', v_opened, 'resolved', v_resolved);
end $function$
;

CREATE OR REPLACE FUNCTION public.record_nap_check(p_id uuid, p_status text, p_found jsonb, p_error text)
 RETURNS void
 LANGUAGE sql
 SET search_path TO 'public'
AS $function$
  update public.citation_sources
     set nap_status = p_status, nap_found = p_found, nap_error = left(p_error, 300), nap_checked_at = now()
   where id = p_id and company_id = (select public.default_company_id())
$function$
;

CREATE OR REPLACE FUNCTION public.record_old_url_checks(p_rows jsonb, p_days integer DEFAULT 28)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare v_company uuid := public.default_company_id(); v jsonb; v_stale int;
begin
  update public.seo_pages p
     set redirect_checked_at = now(),
         redirect_target_id = (select t.id from public.seo_pages t
                                where t.company_id = p.company_id and public.url_key(t.url) = public.url_key(r->>'final_url')
                                  and t.id <> p.id order by t.in_sitemap desc, t.created_at limit 1)
    from jsonb_array_elements(coalesce(p_rows, '[]')) r
   where p.id = (r->>'page_id')::uuid and p.company_id = v_company;

  v := public.record_findings(public.old_url_codes(),
         (select coalesce(array_agg((r->>'page_id')::uuid), '{}') from jsonb_array_elements(coalesce(p_rows, '[]')) r),
         (select coalesce(jsonb_agg(i || jsonb_build_object('page_id', r->>'page_id')), '[]'::jsonb)
            from jsonb_array_elements(coalesce(p_rows, '[]')) r cross join jsonb_array_elements(coalesce(r->'issues', '[]')) i));

  with last as (select max(date) as d from public.gsc_daily_page
                 where page_id in (select sp.id from public.seo_pages sp where sp.company_id = v_company))
  update public.audit_issues a set resolved_at = now()
    from public.seo_pages p, last
   where a.page_id = p.id and p.company_id = v_company and a.resolved_at is null and a.issue_code = any(public.old_url_codes())
     and (p.in_sitemap or p.removed_at is not null
          or not exists (select 1 from public.gsc_daily_page g where g.page_id = p.id and g.date > last.d - greatest(p_days, 1) and g.impressions > 0));
  get diagnostics v_stale = row_count;
  return v || jsonb_build_object('resolved_stale', v_stale);
end $function$
;

CREATE OR REPLACE FUNCTION public.record_page_audit(p_page_id uuid, p_audit jsonb, p_issues jsonb, p_links jsonb, p_content jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare v_company uuid := public.default_company_id(); v_opened int; v_resolved int;
begin
  insert into public.page_audits (page_id, http_status, final_url, redirect_chain, response_ms, html_bytes, indexable, robots,
                                  canonical_url, title, meta_description, h1, word_count, html_lang, html_dir, hreflang,
                                  schema_types, images_total, images_missing_alt, internal_links_out, error)
  select p_page_id, (p_audit->>'http_status')::int, p_audit->>'final_url', coalesce(p_audit->'redirect_chain', '[]'),
          (p_audit->>'response_ms')::int, (p_audit->>'html_bytes')::int, (p_audit->>'indexable')::boolean, p_audit->>'robots',
          p_audit->>'canonical_url', p_audit->>'title', p_audit->>'meta_description',
          coalesce((select array_agg(x) from jsonb_array_elements_text(p_audit->'h1') x), '{}'),
          (p_audit->>'word_count')::int, p_audit->>'html_lang', p_audit->>'html_dir', coalesce(p_audit->'hreflang', '{}'),
          coalesce((select array_agg(x) from jsonb_array_elements_text(p_audit->'schema_types') x), '{}'),
          (p_audit->>'images_total')::int, (p_audit->>'images_missing_alt')::int, (p_audit->>'internal_links_out')::int,
          p_audit->>'error'
   where exists (select 1 from public.seo_pages sp where sp.id = p_page_id and sp.company_id = v_company);

  update public.seo_pages
     set last_audited_at = now(), last_crawled_at = now(),
         http_status = (p_audit->>'http_status')::int, indexable = (p_audit->>'indexable')::boolean,
         canonical_url = coalesce(p_audit->>'canonical_url', canonical_url),
         title = coalesce(p_audit->>'title', title), meta_description = coalesce(p_audit->>'meta_description', meta_description),
         h1 = coalesce(p_audit->'h1'->>0, h1), word_count = coalesce((p_audit->>'word_count')::int, word_count),
         content_hash = coalesce(p_audit->>'content_hash', content_hash)
   where id = p_page_id and company_id = v_company;

  if p_content is not null and p_content ? 'text' then
    insert into public.page_content (page_id, text, headings, updated_at)
    select p_page_id, left(p_content->>'text', 30000), coalesce(p_content->'headings', '[]'), now()
     where exists (select 1 from public.seo_pages sp where sp.id = p_page_id and sp.company_id = v_company)
    on conflict (page_id) do update set text = excluded.text, headings = excluded.headings, updated_at = now();
  end if;

  if p_links is not null then
    delete from public.page_links where source_page_id = p_page_id and exists (select 1 from public.seo_pages sp where sp.id = p_page_id and sp.company_id = v_company);
    insert into public.page_links (source_page_id, target_url, target_page_id, anchor_text, nofollow)
    select distinct on (l->>'target_url') p_page_id, l->>'target_url',
           (select t.id from public.seo_pages t where t.company_id = public.default_company_id() and t.url = l->>'target_url'),
           left(l->>'anchor_text', 300), coalesce((l->>'nofollow')::boolean, false)
      from jsonb_array_elements(p_links) l where l->>'target_url' is not null and exists (select 1 from public.seo_pages sp where sp.id = p_page_id and sp.company_id = v_company);
  end if;

  update public.audit_issues a set last_seen_at = now(), severity = i->>'severity', details = coalesce(i->'details', '{}')
    from jsonb_array_elements(coalesce(p_issues, '[]')) i
   where a.page_id = p_page_id and a.resolved_at is null and a.issue_code = i->>'code' and exists (select 1 from public.seo_pages sp where sp.id = p_page_id and sp.company_id = v_company);
  insert into public.audit_issues (page_id, issue_code, severity, details)
  select p_page_id, i->>'code', i->>'severity', coalesce(i->'details', '{}')
    from jsonb_array_elements(coalesce(p_issues, '[]')) i
   where not exists (select 1 from public.audit_issues a where a.page_id = p_page_id and a.resolved_at is null and a.issue_code = i->>'code')
     and exists (select 1 from public.seo_pages sp where sp.id = p_page_id and sp.company_id = v_company);
  get diagnostics v_opened = row_count;
  update public.audit_issues a set resolved_at = now()
   where a.page_id = p_page_id and a.resolved_at is null and exists (select 1 from public.seo_pages sp where sp.id = p_page_id and sp.company_id = v_company)
     and a.issue_code <> all(public.audit_finding_codes())
     and not exists (select 1 from jsonb_array_elements(coalesce(p_issues, '[]')) i where i->>'code' = a.issue_code);
  get diagnostics v_resolved = row_count;
  return jsonb_build_object('opened', v_opened, 'resolved', v_resolved);
end $function$
;

CREATE OR REPLACE FUNCTION public.record_pagespeed(p_page_id uuid, p_result jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare v_company uuid := public.default_company_id();
begin
  update public.seo_pages
     set performance_score = (p_result->>'performance_score')::numeric, lcp_ms = (p_result->>'lcp_ms')::numeric::int,
         cls = (p_result->>'cls')::numeric, inp_ms = (p_result->>'inp_ms')::numeric::int,
         cwv_source = p_result->>'source', cwv_field_scope = p_result->'field'->>'scope', psi_tested_at = now()
   where id = p_page_id and company_id = v_company;
  insert into public.pagespeed_results (page_id, impressions, performance_score, lab_lcp_ms, lab_cls, lab_tbt_ms,
                                        field_scope, field_lcp_ms, field_cls, field_inp_ms, field_fcp_ms, field_category)
  select p_page_id, (p_result->>'impressions')::bigint, (p_result->>'performance_score')::numeric,
          (p_result->'lab'->>'lcp_ms')::numeric::int, (p_result->'lab'->>'cls')::numeric, (p_result->'lab'->>'tbt_ms')::numeric::int,
          p_result->'field'->>'scope', (p_result->'field'->>'lcp_ms')::numeric::int, (p_result->'field'->>'cls')::numeric,
          (p_result->'field'->>'inp_ms')::numeric::int, (p_result->'field'->>'fcp_ms')::numeric::int, p_result->'field'->>'category'
   where exists (select 1 from public.seo_pages s where s.id = p_page_id and s.company_id = v_company);
end $function$
;

CREATE OR REPLACE FUNCTION public.record_url_inspection(p_page_id uuid, p_result jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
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
    perform public.record_findings(array['google_canonical_other'], array[p_page_id],
      (select coalesce(jsonb_agg(i || jsonb_build_object('page_id', p_page_id)), '[]'::jsonb)
         from jsonb_array_elements(case when v_live then public.google_canonical_issue(v_url, p_result) else '[]'::jsonb end) i));
  end if;
end $function$
;

CREATE OR REPLACE FUNCTION public.replace_link_suggestions(p_rows jsonb)
 RETURNS integer
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare n int; v_company uuid := public.default_company_id();
begin
  delete from public.internal_link_suggestions where status = 'new' and company_id = v_company;
  insert into public.internal_link_suggestions (source_page_id, target_page_id, anchor_text, context, reason, score)
  select (r->>'source_page_id')::uuid, (r->>'target_page_id')::uuid, left(r->>'anchor_text', 200), left(r->>'context', 400),
         left(r->>'reason', 300), coalesce((r->>'score')::numeric, 0)
    from jsonb_array_elements(coalesce(p_rows, '[]')) r
   where (r->>'source_page_id') <> (r->>'target_page_id')
     and (r->>'source_page_id')::uuid in (select sp.id from public.seo_pages sp where sp.company_id = v_company)
     and (r->>'target_page_id')::uuid in (select tp.id from public.seo_pages tp where tp.company_id = v_company)
  on conflict (source_page_id, target_page_id, anchor_text) do nothing;
  get diagnostics n = row_count;
  return n;
end $function$
;

CREATE OR REPLACE FUNCTION public.site_issues()
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with live as (select * from public.seo_pages where company_id = (select public.default_company_id()) and in_sitemap and removed_at is null)
  select jsonb_build_object(
    'duplicate_titles', coalesce((select jsonb_agg(jsonb_build_object('value', v, 'locale', locale, 'paths', paths)) from (
        select min(title) as v, locale, array_agg(path order by path) as paths from live
         where title is not null and title <> '' group by lower(title), locale having count(*) > 1 limit 50) d), '[]'),
    'duplicate_meta', coalesce((select jsonb_agg(jsonb_build_object('value', v, 'locale', locale, 'paths', paths)) from (
        select min(meta_description) as v, locale, array_agg(path order by path) as paths from live
         where meta_description is not null and meta_description <> '' group by lower(meta_description), locale having count(*) > 1 limit 50) d), '[]'),
    'broken_links', coalesce((select jsonb_agg(jsonb_build_object('source', s.path, 'target', t.path, 'status', t.http_status, 'anchor', l.anchor_text)) from (
        select * from public.page_links
         where source_page_id in (select sp.id from public.seo_pages sp where sp.company_id = (select public.default_company_id())) limit 100000) l
        join public.seo_pages s on s.id = l.source_page_id join public.seo_pages t on t.id = l.target_page_id
       where t.http_status >= 400
         and s.company_id = (select public.default_company_id()) and t.company_id = (select public.default_company_id())), '[]'),
    'orphans', coalesce((select jsonb_agg(jsonb_build_object('page_id', p.id, 'path', p.path, 'locale', p.locale, 'page_type', p.page_type) order by p.path)
        from live p where p.last_audited_at is not null and p.page_type <> 'home'
         and not exists (select 1 from public.page_links l where l.target_page_id = p.id and l.source_page_id <> p.id)), '[]'),
    'hreflang_not_returned', coalesce((select jsonb_agg(jsonb_build_object('page', a.path, 'points_to', b.path)) from (
        select distinct on (p.id) p.*, x.value as alt_url from live p
          join lateral (select pa.hreflang from public.page_audits pa where pa.page_id = p.id order by pa.audited_at desc limit 1) la on true
          cross join lateral jsonb_each_text(la.hreflang) x
         where x.key not like 'x-%' and x.value <> p.url) a
        join public.seo_pages b on b.url = a.alt_url and b.company_id = (select public.default_company_id())
        join lateral (select pa.hreflang from public.page_audits pa where pa.page_id = b.id order by pa.audited_at desc limit 1) lb on true
       where not exists (select 1 from jsonb_each_text(lb.hreflang) y where y.value = a.url)), '[]'))
$function$
;

CREATE OR REPLACE FUNCTION public.start_run(p_module text, p_mode text DEFAULT NULL::text, p_trigger text DEFAULT 'cron'::text, p_dry_run boolean DEFAULT false, p_host text DEFAULT NULL::text, p_stale_minutes integer DEFAULT 35)
 RETURNS uuid
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare v uuid; v_company uuid := public.default_company_id();
begin
  update public.research_runs
     set status = 'timeout', finished_at = now(),
         duration_ms = (extract(epoch from now() - started_at) * 1000)::int,
         summary = coalesce(summary, 'Run did not finish and was closed automatically')
   where company_id = v_company and module = p_module and status = 'running'
     and started_at < now() - make_interval(mins => p_stale_minutes);
  begin
    insert into public.research_runs (module, mode, trigger, dry_run, host)
    values (p_module, p_mode, p_trigger, p_dry_run, p_host)
    returning id into v;
  exception when unique_violation then
    return null;
  end;
  return v;
end $function$
;

CREATE OR REPLACE FUNCTION public.technical_overview()
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with live as (select * from public.seo_pages where company_id = (select public.default_company_id()) and in_sitemap and removed_at is null),
  open_issues as (
    select a.* from public.audit_issues a join public.seo_pages p on p.id = a.page_id
     where p.company_id = (select public.default_company_id())
       and a.resolved_at is null and p.removed_at is null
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
                  and not exists (select 1 from public.page_links l where l.target_page_id = p.id and l.source_page_id <> p.id
                                     and l.source_page_id in (select sp.id from public.seo_pages sp where sp.company_id = (select public.default_company_id())))),
    'broken_links', (select count(*) from public.page_links l join public.seo_pages t on t.id = l.target_page_id
                      where t.company_id = (select public.default_company_id())
                        and l.source_page_id in (select sp.id from public.seo_pages sp where sp.company_id = (select public.default_company_id()))
                        and t.http_status >= 400),
    'inspected', (select count(*) from live where last_inspected_at is not null),
    'google_duplicates', (select count(*) from open_issues where issue_code = 'google_canonical_other'),
    'old_urls', (select count(distinct page_id) from open_issues where issue_code like 'old\_url\_%'))
$function$
;

CREATE OR REPLACE FUNCTION public.toxic_backlinks()
 RETURNS TABLE(domain text, domain_authority numeric, spam_score numeric, links_count integer, first_seen_on date, reasons text[], decision text, note text)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with comp as (
    select l.domain, count(distinct l.competitor_id)::int as n
      from public.competitor_linking_domains l join public.competitors c on c.id = l.competitor_id and c.active and c.company_id = (select public.default_company_id()) group by l.domain
  )
  select r.domain, r.domain_authority, r.spam_score, r.links_count, r.first_seen_on,
         public.backlink_toxicity(r.domain, r.spam_score, r.domain_authority, r.links_count, comp.n), v.decision, v.note
    from public.referring_domains r
    left join comp on comp.domain = r.domain
    left join public.backlink_domain_reviews v on v.company_id = r.company_id and v.domain = r.domain
   where r.company_id = (select public.default_company_id()) and r.lost_on is null
     and (cardinality(public.backlink_toxicity(r.domain, r.spam_score, r.domain_authority, r.links_count, comp.n)) > 0 or v.decision = 'disavow')
   order by (v.decision = 'keep') nulls first, r.spam_score desc nulls last, r.domain
$function$
;

CREATE OR REPLACE FUNCTION public.url_cluster_pages(p_days integer DEFAULT 28)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with last as (select max(date) as d from public.gsc_daily_page
                where page_id in (select sp.id from public.seo_pages sp where sp.company_id = (select public.default_company_id()))),
  imp as (
    select g.page_id, sum(g.impressions)::bigint as impressions, sum(g.clicks)::bigint as clicks
      from public.gsc_daily_page g, last where g.date > last.d - greatest(p_days, 1)
       and g.page_id in (select sp.id from public.seo_pages sp where sp.company_id = (select public.default_company_id())) group by g.page_id
  ),
  issues as (
    select a.page_id, jsonb_agg(jsonb_build_object('code', a.issue_code, 'severity', a.severity, 'details', a.details) order by a.issue_code) as list,
           array_agg(a.issue_code) as codes
      from public.audit_issues a where a.resolved_at is null
       and a.page_id in (select sp.id from public.seo_pages sp where sp.company_id = (select public.default_company_id())) group by a.page_id
  ),
  members as (
    select p.* from public.seo_pages p left join imp i on i.page_id = p.id left join issues s on s.page_id = p.id
     where p.company_id = (select public.default_company_id()) and not p.in_sitemap and p.removed_at is null
       and (coalesce(i.impressions, 0) > 0 or p.redirect_target_id is not null or s.codes && public.old_url_codes())
  ),
  inbound as (
    select l.target_page_id as page_id, count(distinct l.source_page_id) as n,
           (array_agg(distinct src.path))[1:5] as sources
      from public.page_links l join public.seo_pages src on src.id = l.source_page_id
     where src.company_id = (select public.default_company_id()) and src.in_sitemap and src.removed_at is null and l.target_page_id in (select id from members)
     group by l.target_page_id
  ),
  target_ids as (
    select distinct redirect_target_id as id from members where redirect_target_id is not null
    union select t.alternate_page_id from members m join public.seo_pages t on t.id = m.redirect_target_id where t.company_id = (select public.default_company_id()) and t.alternate_page_id is not null
  )
  select jsonb_build_object(
    'members', coalesce((select jsonb_agg(jsonb_build_object(
        'id', m.id, 'url', m.url, 'path', m.path, 'locale', m.locale, 'target_id', m.redirect_target_id,
        'checked_at', m.redirect_checked_at, 'impressions', coalesce(i.impressions, 0), 'clicks', coalesce(i.clicks, 0),
        'issues', coalesce((select jsonb_agg(x) from jsonb_array_elements(s.list) x where x->>'code' = any(public.old_url_codes())), '[]'::jsonb),
        'inbound', coalesce(b.n, 0), 'linked_from', coalesce(to_jsonb(b.sources), '[]'::jsonb)) order by coalesce(i.impressions, 0) desc, m.path)
      from members m left join imp i on i.page_id = m.id left join issues s on s.page_id = m.id left join inbound b on b.page_id = m.id), '[]'::jsonb),
    'targets', coalesce((select jsonb_agg(jsonb_build_object(
        'id', t.id, 'url', t.url, 'path', t.path, 'locale', t.locale, 'page_type', t.page_type, 'live', t.in_sitemap and t.removed_at is null,
        'alternate_id', t.alternate_page_id, 'impressions', coalesce(i.impressions, 0),
        'google_canonical', (select x->'details'->>'google_canonical' from jsonb_array_elements(s.list) x where x->>'code' = 'google_canonical_other' limit 1),
        'google_duplicate', coalesce('google_canonical_other' = any(s.codes), false),
        'near_duplicate', coalesce('near_duplicate' = any(s.codes), false)))
      from public.seo_pages t left join imp i on i.page_id = t.id left join issues s on s.page_id = t.id
     where t.company_id = (select public.default_company_id()) and t.id in (select id from target_ids)), '[]'::jsonb))
$function$
;

-- ----------------------------------------------------------------- row triggers: the row's own site
-- A trigger works on one row, so it uses that row's company_id rather than the request's site.

create or replace function public.change_request_guard() returns trigger
language plpgsql security definer set search_path = public as $function$
declare
  caller text := coalesce(nullif(current_setting('role', true), ''), 'none');
  is_server boolean := caller in ('service_role', 'none');
  r text := public.app_role();
  ok boolean;
  automation constant uuid := '00000000-0000-0000-0000-000000000a11';
  mode text;
begin
  if tg_op = 'INSERT' then
    if not is_server and (new.status <> 'draft' or new.created_by is distinct from auth.uid()) then
      raise exception 'a change request starts as a draft by its author' using errcode = '42501';
    end if;
    new.approved_by := null; new.approved_at := null;
    if not is_server then new.pr_number := null; new.pr_url := null; new.branch := null; new.merged_at := null; new.verified_at := null; end if;
    return new;
  end if;

  if new.company_id <> old.company_id or new.created_by <> old.created_by or new.kind <> old.kind or new.source <> old.source then
    raise exception 'these fields cannot change' using errcode = '42501';
  end if;
  mode := (select s.automation_mode from public.seo_settings s where s.company_id = new.company_id);
  -- the proposal itself can change only while it is a draft
  if (new.changes <> old.changes or new.title <> old.title or new.page_id is distinct from old.page_id) and old.status <> 'draft' then
    raise exception 'only a draft can be edited' using errcode = 'P0001';
  end if;
  if caller = 'anon' then raise exception 'not allowed' using errcode = '42501'; end if;
  if not is_server and (new.pr_number is distinct from old.pr_number or new.pr_url is distinct from old.pr_url
      or new.branch is distinct from old.branch or new.merged_at is distinct from old.merged_at
      or new.verified_at is distinct from old.verified_at or new.last_check is distinct from old.last_check
      or new.error is distinct from old.error or new.approved_by is distinct from old.approved_by) then
    raise exception 'publishing fields are set by the server only' using errcode = '42501';
  end if;

  if new.status <> old.status then
    ok := case
      -- people
      when not is_server and old.status = 'draft'            and new.status in ('pending_approval','closed') then r in ('admin','editor')
      when not is_server and old.status = 'pending_approval' and new.status = 'draft'                         then r in ('admin','editor')
      when not is_server and old.status = 'pending_approval' and new.status in ('approved','rejected')        then r = 'admin'
      when not is_server and old.status in ('rejected','failed') and new.status in ('draft','closed')         then r in ('admin','editor')
      -- the automation (only changes it wrote itself, only while it is switched on in that site's Settings)
      when is_server and old.created_by = automation and old.status = 'draft' and new.status in ('pending_approval','closed')
        then mode in ('draft','auto')
      when is_server and old.created_by = automation and old.status = 'pending_approval' and new.status = 'approved'
        then mode = 'auto'
      -- the server (publishing)
      when is_server and old.status = 'approved'  and new.status in ('pr_opened','failed','closed') then true
      when is_server and old.status = 'pr_opened' and new.status in ('merged','closed','failed') then true
      when is_server and old.status = 'merged'    and new.status in ('verified','failed') then true
      else false end;
    if not coalesce(ok, false) then
      raise exception 'not allowed: % → %', old.status, new.status using errcode = '42501';
    end if;
    if new.status = 'approved' then
      if old.created_by = auth.uid() and (select count(*) from public.profiles where role = 'admin') > 1 then
        raise exception 'another admin must approve your own change request' using errcode = '42501';
      end if;
      new.approved_by := auth.uid(); new.approved_at := now();
    end if;
  end if;
  new.updated_at := now();
  return new;
end $function$;

create or replace function public.change_request_log() returns trigger
language plpgsql security definer set search_path = public as $function$
declare
  caller text := coalesce(nullif(current_setting('role', true), ''), 'none');
begin
  if tg_op = 'INSERT' or new.status <> old.status then
    insert into public.approval_events (company_id, change_request_id, from_status, to_status, actor_type, actor_id, note)
    values (new.company_id, new.id, case when tg_op = 'UPDATE' then old.status end, new.status,
            case when caller in ('service_role', 'none') then 'system' else 'user' end, auth.uid(), new.status_note);
  end if;
  return null;
end $function$;

create or replace function public.log_settings_change() returns trigger
language plpgsql security definer set search_path = public as $function$
declare v_changes jsonb := '{}'::jsonb; k text; v_email text;
begin
  for k in select jsonb_object_keys(to_jsonb(new)) loop
    if k not in ('updated_at','updated_by') and (to_jsonb(old) -> k) is distinct from (to_jsonb(new) -> k) then
      v_changes := v_changes || jsonb_build_object(k, jsonb_build_object('from', to_jsonb(old) -> k, 'to', to_jsonb(new) -> k));
    end if;
  end loop;
  if v_changes <> '{}'::jsonb then
    select email into v_email from public.profiles where id = auth.uid();
    insert into public.activity_logs (company_id, actor_type, actor_id, actor_label, module, action, entity_type, details)
    values (new.company_id, case when auth.uid() is null then 'system' else 'user' end, auth.uid(), v_email,
            'settings', 'settings.updated', 'seo_settings', jsonb_build_object('changes', v_changes));
  end if;
  return new;
end $function$;

-- ----------------------------------------------------------------- isolation (row-level security)
-- RESTRICTIVE policies are ANDed with the existing role policies: a signed-in user still needs the role the
-- existing policies ask for, and now also only sees and writes rows of the current site.
-- Child tables without a company_id column belong to the site of their parent row.
-- The service role bypasses RLS; the functions below filter by site themselves.
create policy activity_logs_current_site on public.activity_logs as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy ai_conversations_current_site on public.ai_conversations as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy ai_readiness_checks_current_site on public.ai_readiness_checks as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy ai_visibility_checks_current_site on public.ai_visibility_checks as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy ai_visibility_prompts_current_site on public.ai_visibility_prompts as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy api_usage_current_site on public.api_usage as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy approval_events_current_site on public.approval_events as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy backlink_domain_reviews_current_site on public.backlink_domain_reviews as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy backlink_opportunities_current_site on public.backlink_opportunities as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy cannibalization_dismissals_current_site on public.cannibalization_dismissals as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy cannibalization_fixes_current_site on public.cannibalization_fixes as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy change_requests_current_site on public.change_requests as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy citation_sources_current_site on public.citation_sources as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy competitor_ignored_domains_current_site on public.competitor_ignored_domains as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy competitor_pages_current_site on public.competitor_pages as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy competitors_current_site on public.competitors as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy domain_metrics_history_current_site on public.domain_metrics_history as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy ga4_daily_events_current_site on public.ga4_daily_events as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy ga4_daily_landing_current_site on public.ga4_daily_landing as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy ga4_daily_notset_current_site on public.ga4_daily_notset as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy gbp_daily_metrics_current_site on public.gbp_daily_metrics as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy gbp_posts_current_site on public.gbp_posts as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy gbp_profile_current_site on public.gbp_profile as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy gbp_reviews_current_site on public.gbp_reviews as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy gsc_daily_site_current_site on public.gsc_daily_site as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy gsc_queries_current_site on public.gsc_queries as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy gsc_sync_state_current_site on public.gsc_sync_state as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy index_submissions_current_site on public.index_submissions as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy internal_link_suggestions_current_site on public.internal_link_suggestions as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy job_alerts_current_site on public.job_alerts as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy keyword_ideas_current_site on public.keyword_ideas as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy pagespeed_results_current_site on public.pagespeed_results as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy referring_domains_current_site on public.referring_domains as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy research_runs_current_site on public.research_runs as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy scheduled_tasks_current_site on public.scheduled_tasks as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy seo_keywords_current_site on public.seo_keywords as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy seo_opportunity_status_current_site on public.seo_opportunity_status as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy seo_pages_current_site on public.seo_pages as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy seo_recommendations_current_site on public.seo_recommendations as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy seo_reports_current_site on public.seo_reports as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy seo_settings_current_site on public.seo_settings as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy sitemap_snapshots_current_site on public.sitemap_snapshots as restrictive for all to authenticated, anon
  using (company_id = (select public.default_company_id()))
  with check (company_id = (select public.default_company_id()));
create policy ai_messages_current_site on public.ai_messages as restrictive for all to authenticated, anon
  using (exists (select 1 from public.ai_conversations p where p.id = ai_messages.conversation_id and p.company_id = (select public.default_company_id())))
  with check (exists (select 1 from public.ai_conversations p where p.id = ai_messages.conversation_id and p.company_id = (select public.default_company_id())));
create policy audit_issues_current_site on public.audit_issues as restrictive for all to authenticated, anon
  using (exists (select 1 from public.seo_pages p where p.id = audit_issues.page_id and p.company_id = (select public.default_company_id())))
  with check (exists (select 1 from public.seo_pages p where p.id = audit_issues.page_id and p.company_id = (select public.default_company_id())));
create policy competitor_analyses_current_site on public.competitor_analyses as restrictive for all to authenticated, anon
  using (exists (select 1 from public.seo_keywords p where p.id = competitor_analyses.keyword_id and p.company_id = (select public.default_company_id())))
  with check (exists (select 1 from public.seo_keywords p where p.id = competitor_analyses.keyword_id and p.company_id = (select public.default_company_id())));
create policy competitor_keyword_positions_current_site on public.competitor_keyword_positions as restrictive for all to authenticated, anon
  using (exists (select 1 from public.competitors p where p.id = competitor_keyword_positions.competitor_id and p.company_id = (select public.default_company_id())))
  with check (exists (select 1 from public.competitors p where p.id = competitor_keyword_positions.competitor_id and p.company_id = (select public.default_company_id())));
create policy competitor_link_pages_current_site on public.competitor_link_pages as restrictive for all to authenticated, anon
  using (exists (select 1 from public.competitors p where p.id = competitor_link_pages.competitor_id and p.company_id = (select public.default_company_id())))
  with check (exists (select 1 from public.competitors p where p.id = competitor_link_pages.competitor_id and p.company_id = (select public.default_company_id())));
create policy competitor_linking_domains_current_site on public.competitor_linking_domains as restrictive for all to authenticated, anon
  using (exists (select 1 from public.competitors p where p.id = competitor_linking_domains.competitor_id and p.company_id = (select public.default_company_id())))
  with check (exists (select 1 from public.competitors p where p.id = competitor_linking_domains.competitor_id and p.company_id = (select public.default_company_id())));
create policy content_drafts_current_site on public.content_drafts as restrictive for all to authenticated, anon
  using (exists (select 1 from public.seo_pages p where p.id = content_drafts.page_id and p.company_id = (select public.default_company_id())))
  with check (exists (select 1 from public.seo_pages p where p.id = content_drafts.page_id and p.company_id = (select public.default_company_id())));
create policy gsc_daily_page_current_site on public.gsc_daily_page as restrictive for all to authenticated, anon
  using (exists (select 1 from public.seo_pages p where p.id = gsc_daily_page.page_id and p.company_id = (select public.default_company_id())))
  with check (exists (select 1 from public.seo_pages p where p.id = gsc_daily_page.page_id and p.company_id = (select public.default_company_id())));
create policy gsc_daily_query_current_site on public.gsc_daily_query as restrictive for all to authenticated, anon
  using (exists (select 1 from public.gsc_queries p where p.id = gsc_daily_query.query_id and p.company_id = (select public.default_company_id())))
  with check (exists (select 1 from public.gsc_queries p where p.id = gsc_daily_query.query_id and p.company_id = (select public.default_company_id())));
create policy gsc_daily_query_page_current_site on public.gsc_daily_query_page as restrictive for all to authenticated, anon
  using (exists (select 1 from public.gsc_queries p where p.id = gsc_daily_query_page.query_id and p.company_id = (select public.default_company_id())))
  with check (exists (select 1 from public.gsc_queries p where p.id = gsc_daily_query_page.query_id and p.company_id = (select public.default_company_id())));
create policy gsc_keyword_device_daily_current_site on public.gsc_keyword_device_daily as restrictive for all to authenticated, anon
  using (exists (select 1 from public.seo_keywords p where p.id = gsc_keyword_device_daily.keyword_id and p.company_id = (select public.default_company_id())))
  with check (exists (select 1 from public.seo_keywords p where p.id = gsc_keyword_device_daily.keyword_id and p.company_id = (select public.default_company_id())));
create policy index_status_history_current_site on public.index_status_history as restrictive for all to authenticated, anon
  using (exists (select 1 from public.seo_pages p where p.id = index_status_history.page_id and p.company_id = (select public.default_company_id())))
  with check (exists (select 1 from public.seo_pages p where p.id = index_status_history.page_id and p.company_id = (select public.default_company_id())));
create policy keyword_rank_history_current_site on public.keyword_rank_history as restrictive for all to authenticated, anon
  using (exists (select 1 from public.seo_keywords p where p.id = keyword_rank_history.keyword_id and p.company_id = (select public.default_company_id())))
  with check (exists (select 1 from public.seo_keywords p where p.id = keyword_rank_history.keyword_id and p.company_id = (select public.default_company_id())));
create policy page_audits_current_site on public.page_audits as restrictive for all to authenticated, anon
  using (exists (select 1 from public.seo_pages p where p.id = page_audits.page_id and p.company_id = (select public.default_company_id())))
  with check (exists (select 1 from public.seo_pages p where p.id = page_audits.page_id and p.company_id = (select public.default_company_id())));
create policy page_content_current_site on public.page_content as restrictive for all to authenticated, anon
  using (exists (select 1 from public.seo_pages p where p.id = page_content.page_id and p.company_id = (select public.default_company_id())))
  with check (exists (select 1 from public.seo_pages p where p.id = page_content.page_id and p.company_id = (select public.default_company_id())));
create policy page_links_current_site on public.page_links as restrictive for all to authenticated, anon
  using (exists (select 1 from public.seo_pages p where p.id = page_links.source_page_id and p.company_id = (select public.default_company_id())))
  with check (exists (select 1 from public.seo_pages p where p.id = page_links.source_page_id and p.company_id = (select public.default_company_id())));
create policy serp_results_current_site on public.serp_results as restrictive for all to authenticated, anon
  using (exists (select 1 from public.seo_keywords p where p.id = serp_results.keyword_id and p.company_id = (select public.default_company_id())))
  with check (exists (select 1 from public.seo_keywords p where p.id = serp_results.keyword_id and p.company_id = (select public.default_company_id())));
