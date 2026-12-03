-- Internal links as change requests: approved link suggestions become a pull request on the website (the same
-- draft → approval → pull request → merged → verified workflow as titles). One change request holds 1-10 links,
-- possibly on several pages, so page_id stays empty for these (the one-open-change-per-page rule is for titles).
alter table public.change_requests drop constraint change_requests_kind_check;
alter table public.change_requests add constraint change_requests_kind_check check (kind in ('meta', 'internal_link'));
