-- Top Tier SEO: several websites in one portal (multi-site, part 3: per-site settings)
--
-- * seo_settings.business_summary: what the business does, in a few sentences. The AI assistant and the AI writers
--   use it as their description of the website (it replaces the text that was built in for Top Tier). Admins edit it
--   in Settings, per site; changes are logged like every other setting.
-- * companies.publishing_enabled: whether approved change requests can be published to the site's GitHub repository.
--   On for Top Tier only. Rapid Plumbers Dubai and AC Experts Dubai are English-only websites with a different file
--   layout; their publishing is added in a later migration. Until then a change request for them is refused here, so
--   no path (portal, AI assistant or runner) can send one of their changes to another site's repository.

alter table public.seo_settings
  add column if not exists business_summary text
    constraint seo_settings_business_summary_length check (business_summary is null or length(business_summary) <= 2000);

update public.seo_settings set business_summary =
'Top Tier Technical Services LLC is a property maintenance company in Dubai, UAE (https://www.toptiertechservices.com/):
AC maintenance and installation, plumbing, electrical, painting, waterproofing, renovation, tiling and epoxy flooring,
carpentry and general maintenance for villas, apartments and commercial properties. The website is bilingual: English at
the root and Arabic under /ar with Arabic URL slugs; every page should exist in both languages, linked with hreflang.
Customers search on Google in English and Arabic, mostly on mobile, often with an area name (Jumeirah, Dubai Marina,
Al Barsha...). Leads come from the quote form, WhatsApp and phone calls (GA4 key events).'
where company_id = '00000000-0000-0000-0000-000000000001' and business_summary is null;

update public.seo_settings set business_summary =
'Rapid Plumbers Dubai is a plumbing service in Dubai, UAE (https://rapidplumbersdubai.com/), operated by Top Tier
Technical Services: emergency and hourly plumbers, blocked drains, leak repair and leak detection, taps and mixers,
shower heads, toilets, jet sprays (shattaf), water heater installation, repair and replacement, and water pumps, for
homes and businesses across Dubai, open 8 AM to 8 PM every day. The website is in English only, with service pages and
area pages. Customers search on Google in English, mostly on mobile and often for urgent problems or with an area name
(Dubai Marina, JVC, Downtown, Business Bay...). Leads come from phone calls, WhatsApp and the contact form.'
where company_id = '00000000-0000-0000-0000-000000000002' and business_summary is null;

update public.seo_settings set business_summary =
'AC Experts Dubai is an air-conditioning service in Dubai, UAE (https://acexpertsdubai.com/), operated by Top Tier
Technical Services LLC: AC repair, maintenance, installation, cleaning and gas refilling, and HVAC services, for homes
and businesses across Dubai, open 8 AM to 8 PM every day. The website is in English only, with service pages and area
pages (Palm Jumeirah, Downtown Dubai, Dubai Marina, JVC, JLT...). Customers search on Google in English, mostly on
mobile, often with an area name. Leads come from phone calls, WhatsApp and the contact form.'
where company_id = '00000000-0000-0000-0000-000000000003' and business_summary is null;

alter table public.companies add column if not exists publishing_enabled boolean not null default false;
update public.companies set publishing_enabled = true where id = '00000000-0000-0000-0000-000000000001';

create or replace function public.change_request_site_publishing() returns trigger
language plpgsql security definer set search_path = public as $function$
begin
  if not coalesce((select c.publishing_enabled from public.companies c where c.id = new.company_id), false) then
    raise exception 'Publishing changes is not set up for this website yet.' using errcode = 'P0001';
  end if;
  return new;
end $function$;
revoke execute on function public.change_request_site_publishing() from public, anon, authenticated;

create trigger trg_change_request_site_publishing before insert on public.change_requests
  for each row execute function public.change_request_site_publishing();
