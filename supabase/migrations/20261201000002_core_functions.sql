-- Top Tier SEO: core functions (Phase 1)

-- ------------------------------------------------------------ activity logging
-- Called by signed-in users (through server actions). The actor is always taken from the session,
-- never from the arguments, so a user cannot write log entries in someone else's name.
create or replace function public.log_activity(
  p_module text, p_action text, p_entity_type text default null, p_entity_id uuid default null,
  p_details jsonb default '{}'::jsonb
) returns uuid
language plpgsql security definer set search_path = public as $$
declare v uuid; v_email text;
begin
  if public.app_role() is null then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select email into v_email from public.profiles where id = auth.uid();
  insert into public.activity_logs (actor_type, actor_id, actor_label, module, action, entity_type, entity_id, details)
  values ('user', auth.uid(), v_email, p_module, p_action, p_entity_type, p_entity_id, coalesce(p_details, '{}'::jsonb))
  returning id into v;
  return v;
end $$;

-- Every change to the settings row is logged automatically (who, which fields, old and new values).
create or replace function public.log_settings_change() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_changes jsonb := '{}'::jsonb; k text; v_email text;
begin
  for k in select jsonb_object_keys(to_jsonb(new)) loop
    if k not in ('updated_at','updated_by') and (to_jsonb(old) -> k) is distinct from (to_jsonb(new) -> k) then
      v_changes := v_changes || jsonb_build_object(k, jsonb_build_object('from', to_jsonb(old) -> k, 'to', to_jsonb(new) -> k));
    end if;
  end loop;
  if v_changes <> '{}'::jsonb then
    select email into v_email from public.profiles where id = auth.uid();
    insert into public.activity_logs (actor_type, actor_id, actor_label, module, action, entity_type, details)
    values (case when auth.uid() is null then 'system' else 'user' end, auth.uid(), v_email,
            'settings', 'settings.updated', 'seo_settings', jsonb_build_object('changes', v_changes));
  end if;
  return new;
end $$;
create trigger trg_seo_settings_log after update on public.seo_settings
  for each row execute function public.log_settings_change();

-- ------------------------------------------------------------------- user roles
-- Admin-only. Refuses to demote the last remaining admin. Logged.
create or replace function public.set_user_role(p_user uuid, p_role text) returns void
language plpgsql security definer set search_path = public as $$
declare v_old text; v_email text;
begin
  if public.app_role() is distinct from 'admin' then
    raise exception 'only an admin can change roles' using errcode = '42501';
  end if;
  if p_role not in ('admin','editor','viewer') then
    raise exception 'invalid role %', p_role using errcode = 'P0001';
  end if;
  perform pg_advisory_xact_lock(hashtext('top-tier-seo:first-admin'));
  select role, email into v_old, v_email from public.profiles where id = p_user for update;
  if not found then
    raise exception 'user not found' using errcode = 'P0001';
  end if;
  if v_old = p_role then return; end if;
  if v_old = 'admin' and (select count(*) from public.profiles where role = 'admin') <= 1 then
    raise exception 'cannot remove the last admin' using errcode = 'P0001';
  end if;
  update public.profiles set role = p_role where id = p_user;
  insert into public.activity_logs (actor_type, actor_id, actor_label, module, action, entity_type, entity_id, details)
  values ('user', auth.uid(), (select email from public.profiles where id = auth.uid()),
          'users', 'user.role_changed', 'profile', p_user,
          jsonb_build_object('email', v_email, 'from', v_old, 'to', p_role));
end $$;

-- ------------------------------------------------------------------- job runs
-- Server side only (service role). Returns NULL when a real run of the same module is already active.
-- A run that died without finishing (Hostinger stops cron jobs after 30 minutes) is closed as 'timeout'.
create or replace function public.start_run(
  p_module text, p_mode text default null, p_trigger text default 'cron', p_dry_run boolean default false,
  p_host text default null, p_stale_minutes int default 35
) returns uuid
language plpgsql set search_path = public as $$
declare v uuid;
begin
  update public.research_runs
     set status = 'timeout', finished_at = now(),
         duration_ms = (extract(epoch from now() - started_at) * 1000)::int,
         summary = coalesce(summary, 'Run did not finish and was closed automatically')
   where module = p_module and status = 'running'
     and started_at < now() - make_interval(mins => p_stale_minutes);
  begin
    insert into public.research_runs (module, mode, trigger, dry_run, host)
    values (p_module, p_mode, p_trigger, p_dry_run, p_host)
    returning id into v;
  exception when unique_violation then
    return null;
  end;
  return v;
end $$;

create or replace function public.finish_run(
  p_id uuid, p_status text, p_counts jsonb default '{}'::jsonb, p_errors jsonb default '[]'::jsonb,
  p_summary text default null, p_cost_usd numeric default 0, p_cursor jsonb default null
) returns void
language plpgsql set search_path = public as $$
declare v_module text; v_task text;
begin
  if p_status not in ('succeeded','partial','failed','timeout','skipped') then
    raise exception 'invalid final status %', p_status using errcode = 'P0001';
  end if;
  update public.research_runs
     set status = p_status, finished_at = now(),
         duration_ms = (extract(epoch from now() - started_at) * 1000)::int,
         counts = coalesce(p_counts, '{}'::jsonb), errors = coalesce(p_errors, '[]'::jsonb),
         summary = p_summary, cost_usd = coalesce(p_cost_usd, 0), cursor = coalesce(p_cursor, cursor)
   where id = p_id and status = 'running'
  returning module, mode into v_module, v_task;
  if not found then
    raise exception 'run % is not running', p_id using errcode = 'P0001';
  end if;
  -- the runner passes the scheduled task key as the run's mode
  update public.scheduled_tasks
     set last_run_id = p_id, last_run_at = now(), last_status = p_status
   where task_key = v_task;
end $$;

-- ------------------------------------------------------------------ API usage
create or replace function public.record_api_usage(
  p_provider text, p_operation text default 'default', p_requests int default 1,
  p_units bigint default 0, p_cost_usd numeric default 0, p_date date default null
) returns void
language plpgsql set search_path = public as $$
begin
  insert into public.api_usage as u (usage_date, provider, operation, requests, units, cost_usd)
  values (coalesce(p_date, (now() at time zone 'Asia/Dubai')::date), p_provider, coalesce(p_operation, 'default'),
          greatest(p_requests, 0), greatest(p_units, 0), greatest(p_cost_usd, 0))
  on conflict (company_id, usage_date, provider, operation) do update
     set requests = u.requests + excluded.requests,
         units    = u.units + excluded.units,
         cost_usd = u.cost_usd + excluded.cost_usd,
         updated_at = now();
end $$;

-- AI spend in the current calendar month (Dubai time) against the configured cap.
create or replace function public.ai_budget_status() returns jsonb
language sql stable set search_path = public as $$
  select jsonb_build_object(
    'month_start', date_trunc('month', (now() at time zone 'Asia/Dubai'))::date,
    'spent_usd',   coalesce((select sum(cost_usd) from public.api_usage
                              where provider = 'anthropic'
                                and usage_date >= date_trunc('month', (now() at time zone 'Asia/Dubai'))::date), 0),
    'budget_usd',  (select ai_monthly_budget_usd from public.seo_settings where company_id = public.default_company_id())
  )
$$;

-- ------------------------------------------------------------- dashboard data
-- Security invoker: runs with the caller's rights, so RLS applies.
create or replace function public.dashboard_overview() returns jsonb
language sql stable set search_path = public as $$
  select jsonb_build_object(
    'pages',            (select count(*) from public.seo_pages where removed_at is null),
    'pages_en',         (select count(*) from public.seo_pages where removed_at is null and locale = 'en'),
    'pages_ar',         (select count(*) from public.seo_pages where removed_at is null and locale = 'ar'),
    'keywords',         (select count(*) from public.seo_keywords),
    'tracked_keywords', (select count(*) from public.seo_keywords where tracked),
    'competitors',      (select count(*) from public.competitors where active),
    'tasks_enabled',    (select count(*) from public.scheduled_tasks where enabled),
    'runs_failed_7d',   (select count(*) from public.research_runs
                          where status in ('failed','timeout') and started_at > now() - interval '7 days'),
    'last_runs',        coalesce((select jsonb_agg(r order by r.started_at desc) from (
                          select distinct on (module) module, status, started_at, finished_at, summary
                            from public.research_runs where not dry_run
                           order by module, started_at desc) r), '[]'::jsonb)
  )
$$;
