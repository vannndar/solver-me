
begin;

create schema chat_private;
revoke all on schema chat_private from public, anon, authenticated;

create table chat_private.owner (
  singleton boolean primary key default true check (singleton),
  user_id uuid not null
);
create table chat_private.sessions (
  digest text primary key check (digest ~ '^[a-f0-9]{64}$'),
  user_id uuid not null,
  expires_at timestamptz not null
);
alter table chat_private.owner enable row level security;
alter table chat_private.sessions enable row level security;

create function public.chat_is_owner() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from chat_private.owner where user_id = auth.uid());
$$;
revoke all on function public.chat_is_owner() from public, anon;
grant execute on function public.chat_is_owner() to authenticated;

create function public.chat_session_action(
  p_action text, p_user_id uuid, p_digest text, p_expires_at timestamptz default null
) returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from chat_private.owner where user_id = p_user_id) then return false; end if;
  if p_action = 'start' then
    if p_expires_at is null or p_expires_at <= statement_timestamp()
       or p_expires_at > statement_timestamp() + interval '24 hours' then return false; end if;
    delete from chat_private.sessions where expires_at <= statement_timestamp();
    insert into chat_private.sessions values (p_digest, p_user_id, p_expires_at)
      on conflict (digest) do nothing;
    return true;
  end if;
  if p_action = 'logout' then
    delete from chat_private.sessions where digest = p_digest and user_id = p_user_id;
    return true;
  end if;
  return p_action = 'verify' and exists (
    select 1 from chat_private.sessions
    where digest = p_digest and user_id = p_user_id and expires_at > statement_timestamp()
  );
end;
$$;
revoke all on function public.chat_session_action(text,uuid,text,timestamptz) from public, anon, authenticated;
grant execute on function public.chat_session_action(text,uuid,text,timestamptz) to service_role;

create table public.chat_threads (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid(),
  title text not null default 'Chat baru' check (length(trim(title)) between 1 and 120),
  pinned boolean not null default false,
  archived_at timestamptz,
  active_leaf_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index chat_thread_history on public.chat_threads (user_id, pinned desc, updated_at desc, id desc);

create table public.chat_messages (
  id uuid primary key default gen_random_uuid(),
  thread_id uuid not null references public.chat_threads on delete cascade,
  parent_id uuid,
  role text not null check (role in ('user','assistant')),
  status text not null check (status in ('pending','streaming','completed','partial','failed','stopped')),
  content text not null default '' check (octet_length(content) <= 262144),
  model_id text,
  request_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (thread_id, id),
  unique (thread_id, request_id),
  foreign key (thread_id, parent_id) references public.chat_messages (thread_id, id),
  check (role <> 'assistant' or parent_id is not null)
);
create index chat_message_tree on public.chat_messages (thread_id,parent_id);
create index chat_message_history on public.chat_messages (thread_id,created_at,id);
alter table public.chat_threads add foreign key (id,active_leaf_id)
  references public.chat_messages (thread_id,id) deferrable initially deferred;

create table public.chat_preferences (
  user_id uuid primary key default auth.uid(),
  custom_instruction text not null default '' check (octet_length(custom_instruction) <= 8192),
  default_model text check (length(default_model) <= 140)
);

alter table public.chat_threads enable row level security;
alter table public.chat_messages enable row level security;
alter table public.chat_preferences enable row level security;
revoke all on public.chat_threads, public.chat_messages, public.chat_preferences from public, anon, authenticated;
grant select, insert, update, delete on public.chat_threads, public.chat_preferences to authenticated;
grant select on public.chat_messages to authenticated;

create policy chat_owner_threads on public.chat_threads to authenticated using
  (user_id = (select auth.uid()) and (select public.chat_is_owner()));
create policy chat_owner_messages on public.chat_messages for select to authenticated using
  ((select public.chat_is_owner()) and exists (
    select 1 from public.chat_threads where id = thread_id and user_id = (select auth.uid())
  ));
create policy chat_owner_preferences on public.chat_preferences to authenticated using
  (user_id = (select auth.uid()) and (select public.chat_is_owner()));

create function public.chat_branch(p_thread uuid, p_leaf uuid)
returns setof public.chat_messages language sql stable security invoker set search_path = '' as $$
  with recursive branch as (
    select message, 1 as depth from public.chat_messages message where thread_id = p_thread and id = p_leaf
    union all
    select parent, child.depth + 1 from branch child
      join public.chat_messages parent on parent.id = (child.message).parent_id and parent.thread_id = p_thread
      where child.depth < 256
  )
  select (message).* from branch order by depth desc;
$$;
revoke all on function public.chat_branch(uuid,uuid) from public, anon;
grant execute on function public.chat_branch(uuid,uuid) to authenticated;

create function public.chat_start_response(
  p_thread uuid, p_parent uuid, p_prompt text, p_reuse boolean, p_request_id uuid, p_model text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_thread public.chat_threads%rowtype;
  v_parent public.chat_messages%rowtype;
  v_answer public.chat_messages%rowtype;
begin
  if not public.chat_is_owner() then raise insufficient_privilege; end if;
  select * into v_thread from public.chat_threads
    where id = p_thread and user_id = auth.uid() for update;
  if not found then return '{"error":"thread"}'::jsonb; end if;
  select * into v_answer from public.chat_messages where thread_id = p_thread and request_id = p_request_id;
  if found then return jsonb_build_object('answer', to_jsonb(v_answer), 'duplicate', true); end if;
  if p_parent is not null then
    select * into v_parent from public.chat_messages
      where thread_id = p_thread and id = p_parent and role = case when p_reuse then 'user' else 'assistant' end;
    if not found then return '{"error":"parent"}'::jsonb; end if;
  elsif p_reuse then return '{"error":"parent"}'::jsonb;
  end if;
  if not p_reuse then
    insert into public.chat_messages(thread_id,parent_id,role,status,content)
      values (p_thread,p_parent,'user','completed',p_prompt)
      returning * into v_parent;
  end if;
  insert into public.chat_messages(thread_id,parent_id,role,status,model_id,request_id)
    values (p_thread,v_parent.id,'assistant','pending',p_model,p_request_id)
    returning * into v_answer;
  update public.chat_threads
    set active_leaf_id = v_answer.id,
        title = case when title = 'Chat baru' then left(regexp_replace(trim(v_parent.content), '[[:space:]]+', ' ', 'g'), 80) else title end,
        updated_at = statement_timestamp()
    where id = p_thread;
  return jsonb_build_object('answer',to_jsonb(v_answer),'user',to_jsonb(v_parent));
end;
$$;

create function public.chat_save_response(
  p_thread uuid, p_id uuid, p_status text, p_content text
) returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if not public.chat_is_owner() then raise insufficient_privilege; end if;
  update public.chat_messages
    set status = p_status, content = p_content, updated_at = statement_timestamp()
    where id = p_id and thread_id = p_thread and role = 'assistant' and status in ('pending','streaming')
    and exists (select 1 from public.chat_threads where id = p_thread and user_id = auth.uid());
  return found;
end;
$$;
revoke all on function public.chat_start_response(uuid,uuid,text,boolean,uuid,text) from public, anon;
revoke all on function public.chat_save_response(uuid,uuid,text,text) from public, anon;
grant execute on function public.chat_start_response(uuid,uuid,text,boolean,uuid,text) to authenticated;
grant execute on function public.chat_save_response(uuid,uuid,text,text) to authenticated;

insert into storage.buckets (id,name,public,file_size_limit)
values ('chat-attachments','chat-attachments',false,5000000);

create policy solver_signed_storage_only on storage.objects as restrictive
  for all to anon, authenticated
  using (bucket_id not in ('paste-files','chat-attachments'))
  with check (bucket_id not in ('paste-files','chat-attachments'));

commit;
