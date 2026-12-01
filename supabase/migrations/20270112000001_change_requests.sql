-- Phase 6: approval center. A change request proposes a website change (for now: page titles and meta
-- descriptions, English and Arabic together). It becomes a pull request on engriqbalsaid/top-tier only after an
-- admin approves it; a person merges the pull request on GitHub; the dashboard then checks the live pages.
--
--   draft → pending_approval → approved (admin) → pr_opened → merged → verified
--   pending_approval → rejected (admin) | draft (withdrawn)       draft | rejected | failed → closed
--   approved | pr_opened | merged → failed (server)               pr_opened → closed (pull request closed unmerged)
--   rejected | failed → draft (to rework)
--
-- The trigger below enforces these steps and who may take each one, and writes every step to approval_events
-- (append-only). The server (service role) takes the publishing steps; people can never set them directly.

create table public.change_requests (
  id            uuid primary key default gen_random_uuid(),
  company_id    uuid not null default public.default_company_id() references public.companies(id),
  kind          text not null default 'meta' check (kind in ('meta')),
  status        text not null default 'draft' check (status in
                  ('draft','pending_approval','approved','pr_opened','merged','verified','rejected','failed','closed')),
  title         text not null check (length(title) between 3 and 200),
  reason        text not null default '' check (length(reason) <= 4000),
  page_id       uuid references public.seo_pages(id) on delete set null,   -- the main page (EN, or the page it started from)
  -- [{"page_id","path","url","locale","current":{"title","description"},"proposed":{"title","description"}}]
  changes       jsonb not null check (jsonb_typeof(changes) = 'array' and jsonb_array_length(changes) between 1 and 10),
  source        text not null default 'manual' check (source in ('manual','content_draft','ai')),
  content_draft_id  uuid references public.content_drafts(id) on delete set null,
  recommendation_id uuid references public.seo_recommendations(id) on delete set null,
  created_by    uuid not null default auth.uid(),
  approved_by   uuid,
  approved_at   timestamptz,
  status_note   text check (length(status_note) <= 2000),    -- the note for the latest step (copied to approval_events)
  branch        text,
  pr_number     integer,
  pr_url        text,
  merged_at     timestamptz,
  verified_at   timestamptz,
  last_check_at timestamptz,
  last_check    jsonb,
  error         text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index change_requests_status_idx on public.change_requests (company_id, status, updated_at desc);
-- One open change request per page, so two pull requests never fight over the same title.
create unique index change_requests_one_open_per_page on public.change_requests (page_id)
  where status in ('draft','pending_approval','approved','pr_opened','merged');

create table public.approval_events (
  id                uuid primary key default gen_random_uuid(),
  company_id        uuid not null default public.default_company_id() references public.companies(id),
  change_request_id uuid not null references public.change_requests(id) on delete cascade,
  from_status       text,
  to_status         text not null,
  actor_type        text not null check (actor_type in ('user','system')),
  actor_id          uuid,
  note              text,
  created_at        timestamptz not null default now()
);
create index approval_events_cr_idx on public.approval_events (change_request_id, created_at);

-- ------------------------------------------------------------------ workflow guard
-- The caller's API role comes from the 'role' setting that PostgREST sets per request:
-- service_role = the server; 'none' = a direct database session (migrations, SQL editor).
create or replace function public.change_request_guard() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  caller text := coalesce(nullif(current_setting('role', true), ''), 'none');
  is_server boolean := caller in ('service_role', 'none');
  r text := public.app_role();
  ok boolean;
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
      -- the server (publishing)
      when is_server and old.status = 'approved'  and new.status in ('pr_opened','failed') then true
      when is_server and old.status = 'pr_opened' and new.status in ('merged','closed','failed') then true
      when is_server and old.status = 'merged'    and new.status in ('verified','failed') then true
      else false end;
    if not ok then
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
end $$;

create trigger trg_change_request_guard before insert or update on public.change_requests
  for each row execute function public.change_request_guard();

-- Logs every status step (after the row is written). security definer: users cannot write approval_events.
create or replace function public.change_request_log() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  caller text := coalesce(nullif(current_setting('role', true), ''), 'none');
begin
  if tg_op = 'INSERT' or new.status <> old.status then
    insert into public.approval_events (change_request_id, from_status, to_status, actor_type, actor_id, note)
    values (new.id, case when tg_op = 'UPDATE' then old.status end, new.status,
            case when caller in ('service_role', 'none') then 'system' else 'user' end, auth.uid(), new.status_note);
  end if;
  return null;
end $$;
create trigger trg_change_request_log after insert or update on public.change_requests
  for each row execute function public.change_request_log();

-- approval_events is append-only
create or replace function public.approval_events_append_only() returns trigger
language plpgsql as $$ begin raise exception 'approval events cannot be changed or deleted' using errcode = '42501'; end $$;
create trigger trg_approval_events_append_only before update or delete on public.approval_events
  for each row execute function public.approval_events_append_only();

-- ------------------------------------------------------------------ RLS
alter table public.change_requests enable row level security;
alter table public.approval_events enable row level security;

create policy change_requests_read   on public.change_requests for select to authenticated using (public.app_role() is not null);
create policy change_requests_insert on public.change_requests for insert to authenticated
  with check (public.app_role() in ('admin','editor') and created_by = auth.uid());
create policy change_requests_update on public.change_requests for update to authenticated
  using (public.app_role() in ('admin','editor')) with check (public.app_role() in ('admin','editor'));
-- no delete policy: change requests are closed, never deleted (audit trail)

create policy approval_events_read on public.approval_events for select to authenticated using (public.app_role() is not null);
-- approval_events rows are written only by the change_requests trigger (security definer)

revoke all on public.change_requests, public.approval_events from anon;
grant select, insert, update on public.change_requests to authenticated;
grant select on public.approval_events to authenticated;
grant all on public.change_requests, public.approval_events to service_role;

-- Opens pull requests for approved changes, follows them to merge and checks the live pages.
insert into public.scheduled_tasks (task_key, module, description, schedule)
values ('change_requests', 'approvals', 'Open pull requests for approved changes, track merges, verify live pages (every 15 min)', '*/15 * * * *')
on conflict (company_id, task_key) do nothing;
