begin;

create table public.chat_resources (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid(),
  kind text not null check (kind in ('project','folder','file','artifact','prompt','memory','draft','favorite')),
  name text not null check (char_length(name) between 1 and 160),
  content text not null default '' check (octet_length(content) <= 256000),
  parent_id uuid references public.chat_resources(id) on delete set null,
  resource_key text,
  format text,
  bytes integer check (bytes between 1 and 5000000),
  updated_at timestamptz not null default now(),
  unique (user_id, kind, resource_key)
);
alter table public.chat_resources enable row level security;
revoke all on public.chat_resources from public, anon, authenticated;
grant select, insert, update, delete on public.chat_resources to authenticated;
create policy chat_resources_owner on public.chat_resources to authenticated
  using (user_id = (select auth.uid()) and (select public.chat_is_owner()))
  with check (user_id = (select auth.uid()) and (select public.chat_is_owner()));
create index chat_resources_owner_kind on public.chat_resources(user_id, kind, updated_at desc);

alter table public.chat_threads add column collection_id uuid references public.chat_resources(id) on delete set null;
alter table public.chat_preferences add column memory_enabled boolean not null default false;
create index chat_threads_collection on public.chat_threads(collection_id) where collection_id is not null;
alter table public.chat_messages add column usage jsonb;
alter table public.chat_messages add column reasoning_summary text;
alter table public.chat_messages add column sources jsonb;
alter table public.chat_messages add column attachments jsonb;
grant select on public.chat_messages to service_role;
grant update (usage, reasoning_summary, sources, attachments) on public.chat_messages to service_role;

create table public.chat_usage_events (
  request_id uuid primary key,
  user_id uuid not null default auth.uid(),
  thread_id uuid references public.chat_threads(id) on delete set null,
  message_id uuid references public.chat_messages(id) on delete set null,
  model text not null,
  reasoning text,
  status text not null check (status in ('completed','partial','failed','stopped')),
  usage jsonb,
  first_token_ms integer,
  duration_ms integer not null,
  retries integer not null default 0,
  error_code text,
  created_at timestamptz not null default now()
);
alter table public.chat_usage_events enable row level security;
revoke all on public.chat_usage_events from public, anon, authenticated;
grant select on public.chat_usage_events to authenticated;
grant select, insert on public.chat_usage_events to service_role;
create policy chat_usage_owner on public.chat_usage_events for select to authenticated
  using (user_id = (select auth.uid()) and (select public.chat_is_owner()));
create index chat_usage_recent on public.chat_usage_events(user_id, created_at desc);

create index chat_messages_full_text on public.chat_messages using gin (to_tsvector('simple', content));
create index chat_threads_full_text on public.chat_threads using gin (to_tsvector('simple', title));

create function public.chat_search_threads(p_query text, p_page integer, p_archive boolean, p_collection uuid default null)
returns setof public.chat_threads language sql stable security invoker set search_path = '' as $$
  with term as (select websearch_to_tsquery('simple', left(p_query, 120)) as value)
  select t.* from public.chat_threads t cross join term
  where (p_archive is null or (t.archived_at is not null) = p_archive)
    and (p_collection is null or t.collection_id = p_collection)
    and (to_tsvector('simple', t.title) @@ term.value
      or strpos(lower(t.title), lower(left(p_query, 120))) > 0
      or exists (select 1 from public.chat_messages m where m.thread_id = t.id
        and to_tsvector('simple', m.content) @@ term.value))
  order by t.pinned desc, t.updated_at desc, t.id desc
  limit 51 offset least(greatest(p_page, 0), 10000) * 50;
$$;
revoke all on function public.chat_search_threads(text,integer,boolean,uuid) from public, anon;
grant execute on function public.chat_search_threads(text,integer,boolean,uuid) to authenticated;

commit;
