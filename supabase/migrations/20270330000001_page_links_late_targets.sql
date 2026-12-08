-- Internal links to pages that joined the sitemap after the linking page was crawled.
--
-- record_page_audit matches each link to a page (page_links.target_page_id) at crawl time only. A link to a page that
-- was not in the sitemap yet stayed unmatched until the linking page was crawled again, so the dashboard counted too
-- few links to new pages and suggested links that already exist (and then failed to place them: "already a link").
-- Now a page joining the sitemap (or changing its URL) claims the links that point at it, and existing rows are fixed.

create or replace function public.claim_page_links() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  update public.page_links l set target_page_id = new.id
   where l.target_page_id is null and l.target_url = new.url
     and exists (select 1 from public.seo_pages s where s.id = l.source_page_id and s.company_id = new.company_id);
  return null;
end $$;

revoke execute on function public.claim_page_links() from public, anon, authenticated;

create trigger trg_seo_pages_claim_links after insert or update of url on public.seo_pages
  for each row execute function public.claim_page_links();

-- one-time catch-up for links recorded before this change
update public.page_links l set target_page_id = p.id
  from public.seo_pages p, public.seo_pages s
 where l.target_page_id is null and p.url = l.target_url and s.id = l.source_page_id and p.company_id = s.company_id;
