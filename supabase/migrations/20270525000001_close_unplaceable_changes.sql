-- P5: an approved internal-link change whose links can all not be placed automatically (for example, every phrase is
-- in a page template rather than a data file) is closed by the server with the reasons, instead of failing.
-- Only change: the server may move a change request from approved to closed. Everything else is as before.

create or replace function public.change_request_guard() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  caller text := coalesce(nullif(current_setting('role', true), ''), 'none');
  is_server boolean := caller in ('service_role', 'none');
  r text := public.app_role();
  ok boolean;
  automation constant uuid := '00000000-0000-0000-0000-000000000a11';
  mode text := (select automation_mode from public.seo_settings limit 1);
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
      -- the automation (only changes it wrote itself, only while it is switched on in Settings)
      when is_server and old.created_by = automation and old.status = 'draft' and new.status in ('pending_approval','closed')
        then mode in ('draft','auto')
      when is_server and old.created_by = automation and old.status = 'pending_approval' and new.status = 'approved'
        then mode = 'auto'
      -- the server (publishing)
      when is_server and old.status = 'approved'  and new.status in ('pr_opened','failed','closed') then true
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
