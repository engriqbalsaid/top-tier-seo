-- SQL 16: publishing title and description changes to the English-only websites.
--
-- Rapid Plumbers Dubai and AC Experts Dubai take one kind of change from the dashboard: the title and meta description
-- of one English page, written to the website's lib/seo-overrides.json through a pull request a person merges.
-- Top Tier (English + Arabic) keeps every kind of change it has today.
--
-- This migration only tightens the database guard; it does NOT switch publishing on for the new websites. Do that
-- yourself once their "SEO overrides" pull requests are merged and the GitHub App can reach their repositories:
--
--   update public.companies set publishing_enabled = true where slug in ('rapid-plumbers-dubai', 'ac-experts-dubai');
--
-- Safe to run more than once.

create or replace function public.change_request_site_publishing() returns trigger
language plpgsql security definer set search_path = public as $function$
begin
  if not coalesce((select c.publishing_enabled from public.companies c where c.id = new.company_id), false) then
    raise exception 'Publishing changes is not set up for this website yet.' using errcode = 'P0001';
  end if;
  -- a website published in one language takes one English page's title and description only
  if coalesce((select cardinality(s.locales) from public.seo_settings s where s.company_id = new.company_id), 2) < 2 then
    if new.kind <> 'meta' then
      raise exception 'Only title and description changes can be published to this website.' using errcode = 'P0001';
    end if;
    if jsonb_typeof(new.changes) <> 'array' or jsonb_array_length(new.changes) <> 1
       or exists (select 1 from jsonb_array_elements(new.changes) c
                   where c ->> 'locale' is distinct from 'en'
                      or (c -> 'proposed') ?| array['h1', 'intro', 'sections', 'faqs']) then
      raise exception 'A change on this website is the title and description of one English page.' using errcode = 'P0001';
    end if;
  end if;
  return new;
end $function$;
revoke execute on function public.change_request_site_publishing() from public, anon, authenticated;

-- also check edits of a draft (its changes or kind), not only new change requests
drop trigger if exists trg_change_request_site_publishing on public.change_requests;
create trigger trg_change_request_site_publishing before insert or update of kind, changes on public.change_requests
  for each row execute function public.change_request_site_publishing();
