begin;

create table chat_private.owner_login_sources (
  source_digest text primary key check (source_digest ~ '^[a-f0-9]{64}$'),
  period timestamptz not null,
  attempts integer not null check (attempts between 1 and 5)
);
alter table chat_private.owner_login_sources enable row level security;
create index chat_owner_login_sources_period on chat_private.owner_login_sources(period);

create function public.chat_owner_login_allowed(p_source text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  v_period timestamptz := date_trunc('hour', statement_timestamp());
begin
  delete from chat_private.owner_login_sources where period < v_period;
  insert into chat_private.owner_login_sources as source (source_digest,period,attempts)
    values (p_source,v_period,1)
    on conflict (source_digest) do update
    set attempts = case when source.period = v_period then source.attempts + 1 else 1 end, period = v_period
    where source.period < v_period or (source.period = v_period and source.attempts < 5);
  return found;
end;
$$;
revoke all on function public.chat_owner_login_allowed(text) from public, anon, authenticated;
grant execute on function public.chat_owner_login_allowed(text) to service_role;

create function public.chat_create_thread(p_collection uuid, p_draft text)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  v_thread public.chat_threads;
begin
  if not public.chat_is_owner() then raise insufficient_privilege; end if;
  if p_collection is not null and not exists (select 1 from public.chat_resources
    where id = p_collection and kind in ('project','folder')) then raise invalid_parameter_value; end if;
  if p_draft is null or octet_length(p_draft) not between 1 and 65536 then raise invalid_parameter_value; end if;
  insert into public.chat_threads(collection_id) values (p_collection) returning * into v_thread;
  insert into public.chat_resources(kind,name,resource_key,content)
    values ('draft','Draf',v_thread.id::text,p_draft);
  delete from public.chat_resources where user_id = auth.uid()
    and kind = 'draft' and resource_key = 'new' and content = p_draft;
  return to_jsonb(v_thread);
end;
$$;
revoke all on function public.chat_create_thread(uuid,text) from public, anon;
grant execute on function public.chat_create_thread(uuid,text) to authenticated;
notify pgrst, 'reload schema';
commit;
