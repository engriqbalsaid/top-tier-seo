-- Index submissions: every time the dashboard asks a search engine to (re)crawl a page or a sitemap.
-- Uses only channels search engines allow for ordinary pages:
--   google_sitemap: Search Console API sitemaps.submit (Google re-reads the sitemap)
--   indexnow:       IndexNow (Bing, Yandex, Seznam, Naver; the key file is on the website)
-- Google's Indexing API is deliberately not used: Google allows it only for JobPosting / BroadcastEvent pages.
-- Rows are written by the server job only (service role) and are read-only for signed-in users.

create table public.index_submissions (
  id           uuid primary key default gen_random_uuid(),
  company_id   uuid not null default public.default_company_id() references public.companies(id),
  page_id      uuid references public.seo_pages(id) on delete set null,
  url          text not null,
  channel      text not null check (channel in ('google_sitemap', 'indexnow')),
  status       text not null check (status in ('sent', 'failed')),
  http_status  integer,
  message      text,
  run_id       uuid references public.research_runs(id) on delete set null,
  submitted_at timestamptz not null default now()
);
create index index_submissions_page_idx on public.index_submissions (page_id, submitted_at desc);
create index index_submissions_time_idx on public.index_submissions (company_id, submitted_at desc);

alter table public.index_submissions enable row level security;
create policy index_submissions_read on public.index_submissions for select to authenticated using (public.app_role() is not null);

revoke all on public.index_submissions from anon;
grant select on public.index_submissions to authenticated;
grant all on public.index_submissions to service_role;

-- Runs after the daily URL inspection (07:30 Dubai). Disabled until an admin turns it on; "Run now" works either way
-- for admins from Settings or the Sitemap & indexing page.
insert into public.scheduled_tasks (task_key, module, description, schedule)
values ('index_submit', 'indexing', 'Resubmit the sitemap to Google and send unindexed pages to IndexNow (07:30 Dubai)', '30 3 * * *')
on conflict (company_id, task_key) do nothing;
