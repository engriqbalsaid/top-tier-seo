-- P4: scheduled job failures. Additive.
-- * seo_settings: whether to email when a job fails several times in a row, and after how many failures.
-- * job_alerts: every alert the runner decided to send (emailed or not, and why), so Settings can show it and the
--   runner sends at most one alert per job per day. Written only by the server (service role); readable by every role.

alter table public.seo_settings
  add column failure_alerts_enabled boolean not null default true,
  add column failure_alert_after    integer not null default 3 check (failure_alert_after between 2 and 10);

create table public.job_alerts (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null default public.default_company_id() references public.companies(id),
  task_key    text not null check (task_key ~ '^[a-z0-9_]+$'),
  run_id      uuid references public.research_runs(id) on delete set null,
  failures    integer not null check (failures > 0),
  reason      text not null check (reason ~ '^[a-z_]+$'),
  emailed     boolean not null default false,
  recipients  integer not null default 0 check (recipients >= 0),
  note        text check (note is null or length(note) <= 500),
  sent_at     timestamptz not null default now()
);
create index job_alerts_task_idx on public.job_alerts (task_key, sent_at desc);

alter table public.job_alerts enable row level security;
create policy job_alerts_read on public.job_alerts for select to authenticated using (public.app_role() is not null);
-- no insert/update/delete policies: only the service role (runner) writes alerts
