-- Top Tier SEO: Row Level Security and function grants (Phase 1)
--
-- Model:
--   * anonymous callers: no access to anything
--   * any signed-in user with a role (viewer/editor/admin): read
--   * editor/admin: manage keywords and competitors
--   * admin: settings, scheduled tasks, roles (through set_user_role), deletes
--   * service role (server jobs only, never the browser): bypasses RLS to write synced data and logs

alter table public.companies       enable row level security;
alter table public.profiles        enable row level security;
alter table public.seo_settings    enable row level security;
alter table public.seo_pages       enable row level security;
alter table public.seo_keywords    enable row level security;
alter table public.competitors     enable row level security;
alter table public.activity_logs   enable row level security;
alter table public.research_runs   enable row level security;
alter table public.scheduled_tasks enable row level security;
alter table public.api_usage       enable row level security;

-- read access for every signed-in user with a role
create policy companies_read       on public.companies       for select to authenticated using (public.app_role() is not null);
create policy settings_read        on public.seo_settings    for select to authenticated using (public.app_role() is not null);
create policy pages_read           on public.seo_pages       for select to authenticated using (public.app_role() is not null);
create policy keywords_read        on public.seo_keywords    for select to authenticated using (public.app_role() is not null);
create policy competitors_read     on public.competitors     for select to authenticated using (public.app_role() is not null);
create policy activity_read        on public.activity_logs   for select to authenticated using (public.app_role() is not null);
create policy runs_read            on public.research_runs   for select to authenticated using (public.app_role() is not null);
create policy tasks_read           on public.scheduled_tasks for select to authenticated using (public.app_role() is not null);
create policy api_usage_read       on public.api_usage       for select to authenticated using (public.app_role() is not null);
-- a user can always see their own profile (even before a role is assigned); staff can see the team list
create policy profiles_read        on public.profiles        for select to authenticated
  using (id = auth.uid() or public.app_role() is not null);

-- settings and schedules: admin only
create policy settings_update on public.seo_settings for update to authenticated
  using (public.app_role() = 'admin') with check (public.app_role() = 'admin');
create policy tasks_update    on public.scheduled_tasks for update to authenticated
  using (public.app_role() = 'admin') with check (public.app_role() = 'admin');

-- keywords and competitors: editors and admins create/edit, admins delete
create policy keywords_insert on public.seo_keywords for insert to authenticated
  with check (public.app_role() in ('admin','editor'));
create policy keywords_update on public.seo_keywords for update to authenticated
  using (public.app_role() in ('admin','editor')) with check (public.app_role() in ('admin','editor'));
create policy keywords_delete on public.seo_keywords for delete to authenticated
  using (public.app_role() = 'admin');

create policy competitors_insert on public.competitors for insert to authenticated
  with check (public.app_role() in ('admin','editor'));
create policy competitors_update on public.competitors for update to authenticated
  using (public.app_role() in ('admin','editor')) with check (public.app_role() in ('admin','editor'));
create policy competitors_delete on public.competitors for delete to authenticated
  using (public.app_role() = 'admin');

-- No insert/update/delete policies exist for profiles (roles change only through set_user_role),
-- seo_pages, research_runs, api_usage and activity_logs (written by the server or by RPCs).

-- ----------------------------------------------------------------- functions
-- Supabase lets PUBLIC execute new functions by default: lock everything down, then grant explicitly.
revoke execute on function public.log_activity(text, text, text, uuid, jsonb)            from public, anon;
revoke execute on function public.set_user_role(uuid, text)                              from public, anon;
revoke execute on function public.start_run(text, text, text, boolean, text, int)        from public, anon, authenticated;
revoke execute on function public.finish_run(uuid, text, jsonb, jsonb, text, numeric, jsonb) from public, anon, authenticated;
revoke execute on function public.record_api_usage(text, text, int, bigint, numeric, date) from public, anon, authenticated;
revoke execute on function public.ai_budget_status()                                     from public, anon;
revoke execute on function public.dashboard_overview()                                   from public, anon;
revoke execute on function public.handle_new_user()                                      from public, anon, authenticated;

grant execute on function public.log_activity(text, text, text, uuid, jsonb)             to authenticated;
grant execute on function public.set_user_role(uuid, text)                               to authenticated;
grant execute on function public.ai_budget_status()                                      to authenticated, service_role;
grant execute on function public.dashboard_overview()                                    to authenticated, service_role;
grant execute on function public.start_run(text, text, text, boolean, text, int)         to service_role;
grant execute on function public.finish_run(uuid, text, jsonb, jsonb, text, numeric, jsonb) to service_role;
grant execute on function public.record_api_usage(text, text, int, bigint, numeric, date) to service_role;
