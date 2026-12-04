-- AI search visibility → action. Each tracked question gets the page that should answer it (matched automatically
-- from the question's words, or chosen by a person). The ai_visibility job then knows whether that page is cited,
-- and the nightly automation works on pages that are not cited (or lost their citation) first.
alter table public.ai_visibility_prompts
  add column target_page_id uuid references public.seo_pages(id) on delete set null,
  add column target_method  text check (target_method in ('auto','manual'));
create index ai_visibility_prompts_target_idx on public.ai_visibility_prompts (target_page_id);
-- Existing RLS applies: everyone signed in reads, editors and admins change, admins delete.
