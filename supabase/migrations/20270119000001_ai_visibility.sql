-- Phase 7: AI search visibility. Tracked questions (English and Arabic) that customers ask AI assistants; the
-- ai_visibility job asks each one to Claude with live web search (located in Dubai) and records whether Top Tier is
-- mentioned, whether toptiertechservices.com is cited, which competitors and sites appear. Plus an "AI readiness"
-- check of the website (llms.txt, AI crawler rules in robots.txt, Organization/LocalBusiness structured data).

create table public.ai_visibility_prompts (
  id         uuid primary key default gen_random_uuid(),
  company_id uuid not null default public.default_company_id() references public.companies(id),
  prompt     text not null check (length(trim(prompt)) between 5 and 500),
  locale     text not null check (locale in ('en','ar')),
  topic      text check (length(topic) <= 80),
  active     boolean not null default true,
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now(),
  constraint ai_visibility_prompts_unique unique (company_id, prompt)
);

create table public.ai_visibility_checks (
  id                    uuid primary key default gen_random_uuid(),
  company_id            uuid not null default public.default_company_id() references public.companies(id),
  prompt_id             uuid not null references public.ai_visibility_prompts(id) on delete cascade,
  checked_at            timestamptz not null default now(),
  checked_on            date not null default (now() at time zone 'Asia/Dubai')::date,
  model                 text,
  answer                text not null default '' check (length(answer) <= 20000),
  brand_mentioned       boolean not null default false,
  site_cited            boolean not null default false,
  cited_urls            text[] not null default '{}',
  cited_domains         text[] not null default '{}',
  competitors_mentioned text[] not null default '{}',
  searches              integer not null default 0,
  cost_usd              numeric(10,4) not null default 0,
  error                 text,
  run_id                uuid references public.research_runs(id) on delete set null,
  constraint ai_visibility_checks_daily unique (prompt_id, checked_on)
);
create index ai_visibility_checks_time_idx on public.ai_visibility_checks (company_id, checked_at desc);

create table public.ai_readiness_checks (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null default public.default_company_id() references public.companies(id),
  checked_at  timestamptz not null default now(),
  llms_txt    jsonb not null default '{}'::jsonb,   -- {"status": 200, "bytes": 1234, "has_title": true}
  robots      jsonb not null default '{}'::jsonb,   -- {"GPTBot": "allowed", "ClaudeBot": "blocked", ...}
  schema      jsonb not null default '{}'::jsonb    -- {"home_types": [...], "has_organization": true, ...}
);
create index ai_readiness_checks_time_idx on public.ai_readiness_checks (company_id, checked_at desc);

-- Starter questions (edit them in AI search visibility).
insert into public.ai_visibility_prompts (prompt, locale, topic, created_by) values
  ('What is the best AC maintenance company in Dubai?', 'en', 'AC', null),
  ('Who can repair my AC in Dubai today? Recommend a reliable company.', 'en', 'AC', null),
  ('Recommend a villa painting company in Dubai.', 'en', 'Painting', null),
  ('I need a reliable plumber in Dubai. Which company should I call?', 'en', 'Plumbing', null),
  ('Best technical services and home maintenance company in Dubai for villas', 'en', 'General', null),
  ('Which company offers annual maintenance contracts for villas in Dubai?', 'en', 'Contracts', null),
  ('ما هي أفضل شركة صيانة مكيفات في دبي؟', 'ar', 'AC', null),
  ('أريد شركة دهان فلل موثوقة في دبي، بماذا تنصحني؟', 'ar', 'Painting', null),
  ('أفضل شركة خدمات فنية وصيانة منازل في دبي', 'ar', 'General', null)
on conflict do nothing;

-- Mention and citation rates per week, top cited sites and competitor mentions for the last p_days days.
create or replace function public.ai_visibility_overview(p_days int default 90) returns jsonb
language sql stable set search_path = public as $$
  with c as (select * from public.ai_visibility_checks where error is null and checked_at > now() - make_interval(days => p_days))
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
    'cost_usd',      (select coalesce(sum(cost_usd), 0) from public.ai_visibility_checks where checked_at > now() - make_interval(days => p_days)))
$$;

-- ------------------------------------------------------------------ RLS
alter table public.ai_visibility_prompts enable row level security;
alter table public.ai_visibility_checks  enable row level security;
alter table public.ai_readiness_checks   enable row level security;

create policy ai_prompts_read   on public.ai_visibility_prompts for select to authenticated using (public.app_role() is not null);
create policy ai_prompts_insert on public.ai_visibility_prompts for insert to authenticated with check (public.app_role() in ('admin','editor'));
create policy ai_prompts_update on public.ai_visibility_prompts for update to authenticated
  using (public.app_role() in ('admin','editor')) with check (public.app_role() in ('admin','editor'));
create policy ai_prompts_delete on public.ai_visibility_prompts for delete to authenticated using (public.app_role() = 'admin');
create policy ai_checks_read    on public.ai_visibility_checks  for select to authenticated using (public.app_role() is not null);
create policy ai_ready_read     on public.ai_readiness_checks   for select to authenticated using (public.app_role() is not null);

revoke all on public.ai_visibility_prompts, public.ai_visibility_checks, public.ai_readiness_checks from anon;
grant select, insert, update, delete on public.ai_visibility_prompts to authenticated;
grant select on public.ai_visibility_checks, public.ai_readiness_checks to authenticated;
grant all on public.ai_visibility_prompts, public.ai_visibility_checks, public.ai_readiness_checks to service_role;
revoke execute on function public.ai_visibility_overview(int) from public, anon;
grant execute on function public.ai_visibility_overview(int) to authenticated, service_role;
