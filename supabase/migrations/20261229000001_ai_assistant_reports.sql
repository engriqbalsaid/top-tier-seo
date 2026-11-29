-- Top Tier SEO, phase 5: Claude AI assistant, recommendations, content drafts (EN + AR) and daily / weekly reports.
-- Additive only. The AI never changes the website: it can read SEO data and save *drafts* and *recommendations*.

-- -------------------------------------------------------------- conversations
create table public.ai_conversations (
  id         uuid primary key default gen_random_uuid(),
  company_id uuid not null default public.default_company_id() references public.companies(id),
  user_id    uuid not null references public.profiles(id) on delete cascade,
  title      text not null default 'New conversation' check (length(title) <= 200),
  archived   boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index ai_conversations_user_idx on public.ai_conversations (user_id, updated_at desc);
create trigger trg_ai_conversations_updated before update on public.ai_conversations
  for each row execute function public.set_updated_at();

-- Every message, with the full content blocks sent to / received from Claude (replayed on the next turn),
-- the plain text for display, tool calls, token usage and cost. Written by the server only.
create table public.ai_messages (
  id                 uuid primary key default gen_random_uuid(),
  conversation_id    uuid not null references public.ai_conversations(id) on delete cascade,
  role               text not null check (role in ('user','assistant')),
  content            jsonb not null,
  text               text not null default '',
  model              text,
  input_tokens       integer not null default 0,
  output_tokens      integer not null default 0,
  cache_read_tokens  integer not null default 0,
  cache_write_tokens integer not null default 0,
  cost_usd           numeric(12,6) not null default 0,
  tool_calls         jsonb not null default '[]'::jsonb,
  stop_reason        text,
  created_at         timestamptz not null default now()
);
create index ai_messages_conversation_idx on public.ai_messages (conversation_id, created_at);

-- ------------------------------------------------------------- recommendations
create table public.seo_recommendations (
  id            uuid primary key default gen_random_uuid(),
  company_id    uuid not null default public.default_company_id() references public.companies(id),
  source        text not null check (source in ('ai','user','system')),
  module        text not null default 'general',
  title         text not null check (length(title) between 3 and 200),
  rationale     text not null default '' check (length(rationale) <= 4000),
  page_id       uuid references public.seo_pages(id) on delete set null,
  keyword_id    uuid references public.seo_keywords(id) on delete set null,
  impact        smallint not null default 3 check (impact between 1 and 5),
  effort        smallint not null default 3 check (effort between 1 and 5),
  status        text not null default 'open' check (status in ('open','accepted','done','dismissed')),
  dedupe_key    text not null,
  created_by    uuid references public.profiles(id) on delete set null,
  ai_message_id uuid references public.ai_messages(id) on delete set null,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  constraint seo_recommendations_dedupe unique (company_id, dedupe_key)
);
create index seo_recommendations_status_idx on public.seo_recommendations (status, impact desc, created_at desc);
create trigger trg_seo_recommendations_updated before update on public.seo_recommendations
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------- content drafts
-- AI-written improvement drafts for one page, in English and Arabic. Phase 6 turns approved drafts into a
-- pull request on the website; until then they are suggestions only.
create table public.content_drafts (
  id          uuid primary key default gen_random_uuid(),
  page_id     uuid not null references public.seo_pages(id) on delete cascade,
  status      text not null default 'draft' check (status in ('draft','ready','discarded')),
  focus_query text,
  rationale   text not null default '',
  en          jsonb not null,   -- {title, meta_description, h1, intro, sections:[{heading, summary}], faqs:[{question, answer}]}
  ar          jsonb not null,
  model       text,
  cost_usd    numeric(12,6) not null default 0,
  created_by  uuid references public.profiles(id) on delete set null,
  updated_by  uuid references public.profiles(id) on delete set null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index content_drafts_page_idx on public.content_drafts (page_id, created_at desc);
create trigger trg_content_drafts_updated before update on public.content_drafts
  for each row execute function public.set_updated_at();

-- ------------------------------------------------------------------- reports
create table public.seo_reports (
  id           uuid primary key default gen_random_uuid(),
  company_id   uuid not null default public.default_company_id() references public.companies(id),
  period_type  text not null check (period_type in ('daily','weekly')),
  period_start date not null,
  period_end   date not null,
  data         jsonb not null default '{}'::jsonb,   -- the figures the report was written from
  summary      jsonb not null default '{}'::jsonb,   -- {headline, highlights[], concerns[], actions[]}
  model        text,
  cost_usd     numeric(12,6) not null default 0,
  delivered_at timestamptz,
  delivery     jsonb not null default '{}'::jsonb,
  created_at   timestamptz not null default now(),
  constraint seo_reports_unique unique (company_id, period_type, period_start),
  constraint seo_reports_period check (period_end >= period_start)
);
create index seo_reports_created_idx on public.seo_reports (company_id, period_start desc);

-- ------------------------------------------------------------------------ RLS
alter table public.ai_conversations    enable row level security;
alter table public.ai_messages         enable row level security;
alter table public.seo_recommendations enable row level security;
alter table public.content_drafts      enable row level security;
alter table public.seo_reports         enable row level security;

-- conversations are private to their owner; admins can read all of them (audit)
create policy conv_read   on public.ai_conversations for select to authenticated
  using (user_id = auth.uid() and public.app_role() is not null or public.app_role() = 'admin');
create policy conv_insert on public.ai_conversations for insert to authenticated
  with check (user_id = auth.uid() and public.app_role() is not null);
create policy conv_update on public.ai_conversations for update to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy conv_delete on public.ai_conversations for delete to authenticated using (user_id = auth.uid());

create policy msg_read on public.ai_messages for select to authenticated
  using (exists (select 1 from public.ai_conversations c where c.id = conversation_id
                  and (c.user_id = auth.uid() and public.app_role() is not null or public.app_role() = 'admin')));
-- no insert/update/delete policies: messages are written by the server (service role), so the record of what
-- the AI was asked and answered cannot be edited by users

create policy rec_read   on public.seo_recommendations for select to authenticated using (public.app_role() is not null);
create policy rec_insert on public.seo_recommendations for insert to authenticated
  with check (public.app_role() in ('admin','editor') and source = 'user');
create policy rec_update on public.seo_recommendations for update to authenticated
  using (public.app_role() in ('admin','editor')) with check (public.app_role() in ('admin','editor'));
create policy rec_delete on public.seo_recommendations for delete to authenticated using (public.app_role() = 'admin');

create policy drafts_read   on public.content_drafts for select to authenticated using (public.app_role() is not null);
create policy drafts_update on public.content_drafts for update to authenticated
  using (public.app_role() in ('admin','editor')) with check (public.app_role() in ('admin','editor'));
-- drafts are created by the server after a Claude call (service role); editors change their status

create policy reports_read on public.seo_reports for select to authenticated using (public.app_role() is not null);

grant select, insert, update, delete on public.ai_conversations, public.ai_messages, public.seo_recommendations,
  public.content_drafts, public.seo_reports to authenticated;
grant all on public.ai_conversations, public.ai_messages, public.seo_recommendations,
  public.content_drafts, public.seo_reports to service_role;

-- AI spend per day and feature (from api_usage) for the Settings / dashboard view.
create or replace function public.ai_usage_by_feature(p_days int default 30)
returns table (feature text, requests bigint, cost_usd numeric)
language sql stable set search_path = public as $$
  select operation, sum(requests)::bigint, round(sum(cost_usd), 4)
    from public.api_usage
   where provider = 'anthropic' and usage_date > (now() at time zone 'Asia/Dubai')::date - p_days
   group by operation order by 3 desc
$$;
revoke execute on function public.ai_usage_by_feature(int) from public, anon;
grant  execute on function public.ai_usage_by_feature(int) to authenticated, service_role;
