begin;
alter table public.chat_resources drop constraint chat_resources_kind_check;
alter table public.chat_resources add constraint chat_resources_kind_check
  check (kind in ('project','folder','file','artifact','prompt','memory','draft','favorite','skill'));
commit;
