-- Fixing cannibalization from the dashboard: a person picks the page that should rank for a query, and the dashboard
-- drafts change requests (links from the competing pages to it, optionally refocused titles for the competing pages).
-- Change requests still go through the approval workflow; nothing here changes the website.

create table public.cannibalization_fixes (
  id                 uuid primary key default gen_random_uuid(),
  company_id         uuid not null default public.default_company_id() references public.companies(id),
  query_id           uuid not null references public.gsc_queries(id) on delete cascade,
  primary_page_id    uuid references public.seo_pages(id) on delete set null,
  change_request_ids uuid[] not null default '{}',
  notes              text[] not null default '{}',
  created_by         uuid references public.profiles(id) on delete set null,
  created_at         timestamptz not null default now()
);
create index cannibalization_fixes_query_idx on public.cannibalization_fixes (query_id, created_at desc);

alter table public.cannibalization_fixes enable row level security;
create policy cfix_read   on public.cannibalization_fixes for select to authenticated using (public.app_role() is not null);
create policy cfix_insert on public.cannibalization_fixes for insert to authenticated
  with check (public.app_role() in ('admin','editor') and created_by = auth.uid());

-- Editors may add internal-link suggestions themselves (until now only the crawler wrote them), so a cannibalization
-- fix can propose "link the competing page to the main page" through the normal link change requests.
create policy ils_insert on public.internal_link_suggestions for insert to authenticated with check (public.app_role() in ('admin','editor'));
