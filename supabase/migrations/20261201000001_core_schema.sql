-- Top Tier SEO: core schema (Phase 1)
-- Single company today. company_id is carried on every table so a second site/company can be added later
-- without reshaping tables. Secrets (API keys, tokens) are NEVER stored in the database: they live in
-- server-side environment variables only.

create or replace function public.set_updated_at() returns trigger
language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end $$;

-- ------------------------------------------------------------------ companies
create table public.companies (
  id         uuid primary key default gen_random_uuid(),
  name       text not null,
  website    text not null check (website ~ '^https://'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create trigger trg_companies_updated before update on public.companies
  for each row execute function public.set_updated_at();

insert into public.companies (id, name, website)
values ('00000000-0000-0000-0000-000000000001', 'Top Tier Technical Services LLC', 'https://www.toptiertechservices.com/');

create or replace function public.default_company_id() returns uuid
language sql immutable as $$ select '00000000-0000-0000-0000-000000000001'::uuid $$;

-- ------------------------------------------------------------------- profiles
-- Roles: admin (everything, incl. approvals and settings) | editor (manage keywords, competitors,
-- recommendations) | viewer (read only). Sign-ups are disabled in Supabase; users are created by an admin.
-- The first user ever created becomes admin, every later user starts as viewer.
create table public.profiles (
  id         uuid primary key references auth.users(id) on delete cascade,
  email      text,
  full_name  text,
  role       text not null default 'viewer' check (role in ('admin','editor','viewer')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create trigger trg_profiles_updated before update on public.profiles
  for each row execute function public.set_updated_at();

create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  -- serialise concurrent sign-ups so only one of them can become the first admin
  perform pg_advisory_xact_lock(hashtext('top-tier-seo:first-admin'));
  insert into public.profiles (id, email, role)
  values (
    new.id, new.email,
    case when exists (select 1 from public.profiles where role = 'admin') then 'viewer' else 'admin' end
  );
  return new;
end $$;

create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- Role of the calling user, NULL for anonymous callers or users without a profile.
create or replace function public.app_role() returns text
language sql stable security definer set search_path = public as $$
  select role from public.profiles where id = auth.uid()
$$;

-- --------------------------------------------------------------- seo_settings
create table public.seo_settings (
  company_id              uuid primary key default public.default_company_id() references public.companies(id),
  site_url                text not null default 'https://www.toptiertechservices.com/' check (site_url ~ '^https://'),
  gsc_site_url            text check (gsc_site_url is null or gsc_site_url ~ '^(sc-domain:[a-z0-9.-]+|https://.+)$'),
  ga4_property_id         text check (ga4_property_id is null or ga4_property_id ~ '^[0-9]{6,15}$'),
  locales                 text[] not null default '{en,ar}',
  primary_locale          text not null default 'en' check (primary_locale in ('en','ar')),
  target_country          text not null default 'AE' check (target_country ~ '^[A-Z]{2}$'),
  target_location         text not null default 'Dubai, United Arab Emirates',
  timezone                text not null default 'Asia/Dubai',
  ai_monthly_budget_usd   numeric(10,2) not null default 100 check (ai_monthly_budget_usd >= 0),
  moz_monthly_row_limit   integer check (moz_monthly_row_limit is null or moz_monthly_row_limit > 0),
  report_recipients       text[] not null default '{}',
  daily_report_enabled    boolean not null default true,
  weekly_report_enabled   boolean not null default true,
  updated_by              uuid references public.profiles(id) on delete set null,
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now(),
  constraint seo_settings_locales check (locales <@ array['en','ar']::text[] and cardinality(locales) > 0)
);
create trigger trg_seo_settings_updated before update on public.seo_settings
  for each row execute function public.set_updated_at();

insert into public.seo_settings (company_id, gsc_site_url)
values (public.default_company_id(), 'sc-domain:toptiertechservices.com');

-- ------------------------------------------------------------------ seo_pages
-- Inventory of the website's pages (EN + AR). Filled by the sitemap/crawler jobs (server side).
create table public.seo_pages (
  id                      uuid primary key default gen_random_uuid(),
  company_id              uuid not null default public.default_company_id() references public.companies(id),
  url                     text not null check (url ~ '^https?://'),
  path                    text not null check (path ~ '^/'),
  locale                  text not null check (locale in ('en','ar')),
  alternate_page_id       uuid references public.seo_pages(id) on delete set null,  -- EN <-> AR counterpart
  page_type               text not null default 'other' check (page_type in
    ('home','service','sub_service','area','service_area','blog','blog_index','project','static','other')),
  title                   text,
  meta_description        text,
  h1                      text,
  canonical_url           text,
  word_count              integer check (word_count is null or word_count >= 0),
  http_status             integer,
  indexable               boolean,
  in_sitemap              boolean not null default false,
  content_hash            text,
  first_seen_at           timestamptz not null default now(),
  last_crawled_at         timestamptz,
  last_seen_in_sitemap_at timestamptz,
  removed_at              timestamptz,
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now(),
  constraint seo_pages_url_unique unique (company_id, url)
);
create index seo_pages_type_idx   on public.seo_pages (company_id, page_type);
create index seo_pages_locale_idx on public.seo_pages (company_id, locale);
create index seo_pages_alt_idx    on public.seo_pages (alternate_page_id) where alternate_page_id is not null;
create trigger trg_seo_pages_updated before update on public.seo_pages
  for each row execute function public.set_updated_at();

-- --------------------------------------------------------------- seo_keywords
create table public.seo_keywords (
  id                 uuid primary key default gen_random_uuid(),
  company_id         uuid not null default public.default_company_id() references public.companies(id),
  keyword            text not null check (length(btrim(keyword)) between 1 and 200),
  normalized         text not null,
  locale             text not null default 'en' check (locale in ('en','ar')),
  intent             text check (intent is null or intent in ('informational','commercial','transactional','navigational','local')),
  cluster            text,
  tracked            boolean not null default false,
  target_page_id     uuid references public.seo_pages(id) on delete set null,
  search_volume      integer check (search_volume is null or search_volume >= 0),
  difficulty         numeric(5,2) check (difficulty is null or (difficulty >= 0 and difficulty <= 100)),
  cpc_usd            numeric(10,2) check (cpc_usd is null or cpc_usd >= 0),
  metrics_source     text,
  metrics_updated_at timestamptz,
  source             text not null default 'manual' check (source in ('manual','gsc','moz','ai','import')),
  notes              text,
  created_by         uuid references public.profiles(id) on delete set null,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  constraint seo_keywords_unique unique (company_id, normalized, locale),
  constraint seo_keywords_normalized check (normalized <> '' and normalized = lower(btrim(normalized)))
);
create index seo_keywords_tracked_idx on public.seo_keywords (company_id) where tracked;
create index seo_keywords_cluster_idx on public.seo_keywords (company_id, cluster);
create index seo_keywords_target_idx  on public.seo_keywords (target_page_id) where target_page_id is not null;

-- normalized is always derived from keyword (lower case, trimmed, single spaces), so duplicates such as
-- "AC Repair  Dubai" and "ac repair dubai" collide on the unique constraint.
create or replace function public.normalize_keyword() returns trigger
language plpgsql as $$
begin
  new.keyword = regexp_replace(btrim(new.keyword), '\s+', ' ', 'g');
  new.normalized = lower(new.keyword);
  return new;
end $$;
create trigger trg_seo_keywords_normalize before insert or update of keyword on public.seo_keywords
  for each row execute function public.normalize_keyword();
create trigger trg_seo_keywords_updated before update on public.seo_keywords
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------- competitors
create table public.competitors (
  id         uuid primary key default gen_random_uuid(),
  company_id uuid not null default public.default_company_id() references public.companies(id),
  domain     text not null check (domain = lower(domain) and domain !~ '^www\.' and domain ~ '^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$'),
  name       text,
  notes      text,
  active     boolean not null default true,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint competitors_unique unique (company_id, domain)
);
create trigger trg_competitors_updated before update on public.competitors
  for each row execute function public.set_updated_at();

-- -------------------------------------------------------------- activity_logs
-- Append-only audit trail of every human, AI, system and scheduled action.
-- actor_id is deliberately not a foreign key, so deleting a user never rewrites history.
create table public.activity_logs (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null default public.default_company_id() references public.companies(id),
  created_at  timestamptz not null default now(),
  actor_type  text not null check (actor_type in ('user','ai','system','cron')),
  actor_id    uuid,
  actor_label text,
  module      text not null,
  action      text not null,
  entity_type text,
  entity_id   uuid,
  details     jsonb not null default '{}'::jsonb
);
create index activity_logs_created_idx on public.activity_logs (company_id, created_at desc);
create index activity_logs_entity_idx  on public.activity_logs (entity_type, entity_id, created_at desc) where entity_id is not null;
create index activity_logs_module_idx  on public.activity_logs (module, created_at desc);

create or replace function public.forbid_mutation() returns trigger
language plpgsql as $$
begin
  raise exception '% is append-only', tg_table_name using errcode = 'P0001';
end $$;
create trigger trg_activity_logs_append_only before update or delete on public.activity_logs
  for each row execute function public.forbid_mutation();

-- -------------------------------------------------------------- research_runs
-- One row per job run (data syncs, audits, research, reports): used for the run history, resumable
-- cursors for long jobs, and the "one active run per module" lock.
create table public.research_runs (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null default public.default_company_id() references public.companies(id),
  module      text not null check (module ~ '^[a-z0-9_]+$'),
  mode        text,
  trigger     text not null check (trigger in ('cron','manual','api','test')),
  status      text not null default 'running' check (status in ('running','succeeded','partial','failed','timeout','skipped')),
  dry_run     boolean not null default false,
  started_at  timestamptz not null default now(),
  finished_at timestamptz,
  duration_ms integer check (duration_ms is null or duration_ms >= 0),
  cursor      jsonb not null default '{}'::jsonb,
  counts      jsonb not null default '{}'::jsonb,
  errors      jsonb not null default '[]'::jsonb,
  summary     text,
  cost_usd    numeric(12,4) not null default 0 check (cost_usd >= 0),
  host        text,
  created_by  uuid,
  constraint research_runs_finished check ((status = 'running') = (finished_at is null)),
  constraint research_runs_order    check (finished_at is null or finished_at >= started_at)
);
create unique index research_runs_one_active on public.research_runs (company_id, module)
  where status = 'running' and not dry_run;
create index research_runs_module_idx  on public.research_runs (module, started_at desc);
create index research_runs_started_idx on public.research_runs (company_id, started_at desc);

-- ------------------------------------------------------------ scheduled_tasks
-- What the Hostinger cron jobs run and when (cron expressions are in UTC; Dubai = UTC+4).
-- Every task starts disabled: an admin switches it on once its integration is configured.
create table public.scheduled_tasks (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null default public.default_company_id() references public.companies(id),
  task_key    text not null check (task_key ~ '^[a-z0-9_]+$'),
  module      text not null,
  description text not null,
  schedule    text not null,
  enabled     boolean not null default false,
  params      jsonb not null default '{}'::jsonb,
  last_run_id uuid references public.research_runs(id) on delete set null,
  last_run_at timestamptz,
  last_status text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  constraint scheduled_tasks_unique unique (company_id, task_key)
);
create trigger trg_scheduled_tasks_updated before update on public.scheduled_tasks
  for each row execute function public.set_updated_at();

insert into public.scheduled_tasks (task_key, module, description, schedule) values
  ('gsc_sync',         'search_console',  'Import Search Console data (05:30 Dubai)',            '30 1 * * *'),
  ('ga4_sync',         'analytics',       'Import Google Analytics 4 data (05:45 Dubai)',        '45 1 * * *'),
  ('rank_tracking',    'keywords',        'Check tracked keyword positions (06:00 Dubai)',       '0 2 * * *'),
  ('index_inspection', 'indexing',        'Sitemap check and URL inspection (07:00 Dubai)',      '0 3 * * *'),
  ('technical_audit',  'technical_audit', 'Crawl and audit the site in chunks (weekends)',       '0 */2 * * 6,0'),
  ('moz_weekly',       'backlinks',       'Moz authority, links and competitors (Sun 09:00 Dubai)', '0 5 * * 0'),
  ('ai_visibility',    'ai_search',       'AI search visibility checks (Wed 09:00 Dubai)',       '0 5 * * 3'),
  ('report_daily',     'reports',         'Daily SEO report (21:00 Dubai)',                      '0 17 * * *'),
  ('report_weekly',    'reports',         'Weekly SEO report (Mon 08:00 Dubai)',                 '0 4 * * 1');

-- ------------------------------------------------------------------ api_usage
-- Daily usage and cost per external provider (quota tracking and the AI budget cap).
create table public.api_usage (
  company_id uuid not null default public.default_company_id() references public.companies(id),
  usage_date date not null,
  provider   text not null check (provider in
    ('anthropic','moz','serper','google_gsc','google_ga4','google_psi','github','resend')),
  operation  text not null default 'default',
  requests   integer not null default 0 check (requests >= 0),
  units      bigint  not null default 0 check (units >= 0),
  cost_usd   numeric(12,4) not null default 0 check (cost_usd >= 0),
  updated_at timestamptz not null default now(),
  primary key (company_id, usage_date, provider, operation)
);
