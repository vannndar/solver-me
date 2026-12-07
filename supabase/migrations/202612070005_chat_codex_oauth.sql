begin;

create table chat_private.codex_pending (
  user_id uuid primary key,
  session_digest text not null,
  state_digest text not null,
  credential text not null,
  expires_at timestamptz not null
);
create table chat_private.codex_connection (
  user_id uuid primary key,
  credential text not null,
  refresh_at timestamptz not null,
  claim uuid,
  lease_until timestamptz
);
alter table chat_private.codex_pending enable row level security;
alter table chat_private.codex_connection enable row level security;

create function public.chat_codex_pending(p_user_id uuid,p_session text,p_state text,p_value text default null)
returns text language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz := statement_timestamp();
  v_credential text;
begin
  if not public.chat_session_action('verify',p_user_id,p_session) then return null; end if;
  if p_value is not null then
    if exists (select 1 from chat_private.codex_connection where user_id=p_user_id) then return null; end if;
    insert into chat_private.codex_pending values (p_user_id,p_session,p_state,p_value,v_now + interval '10 minutes')
    on conflict (user_id) do update set session_digest=excluded.session_digest,state_digest=excluded.state_digest,
      credential=excluded.credential,expires_at=excluded.expires_at;
    return 'started';
  end if;
  delete from chat_private.codex_pending where user_id=p_user_id and expires_at>v_now
    and session_digest=p_session and state_digest=p_state returning credential into v_credential;
  return v_credential;
end;
$$;

create function public.chat_codex_connection(
  p_user_id uuid,p_action text,p_value text default null,p_claim uuid default null,p_refresh_at timestamptz default null
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz := statement_timestamp();
  v_row chat_private.codex_connection%rowtype;
begin
  if not exists (select 1 from chat_private.owner where user_id=p_user_id) then return null; end if;
  case p_action
    when 'get' then
      select * into v_row from chat_private.codex_connection where user_id=p_user_id;
    when 'save' then
      insert into chat_private.codex_connection (user_id,credential,refresh_at) values (p_user_id,p_value,p_refresh_at)
        on conflict (user_id) do nothing returning * into v_row;
    when 'claim' then
      if p_claim is null then return null; end if;
      update chat_private.codex_connection set claim=p_claim,lease_until=v_now + interval '60 seconds'
        where user_id=p_user_id and refresh_at<=v_now and (claim is null or lease_until<=v_now) returning * into v_row;
    when 'commit' then
      update chat_private.codex_connection set credential=p_value,refresh_at=p_refresh_at,claim=null,lease_until=null
        where user_id=p_user_id and claim=p_claim returning * into v_row;
    when 'release' then
      update chat_private.codex_connection set claim=null,lease_until=null
        where user_id=p_user_id and claim=p_claim returning * into v_row;
    when 'remove' then
      delete from chat_private.codex_connection where user_id=p_user_id and (p_claim is null or claim=p_claim)
        returning * into v_row;
    else return null;
  end case;
  if v_row.user_id is null then return null; end if;
  return jsonb_build_object('value',v_row.credential,'refreshAt',v_row.refresh_at);
end;
$$;

revoke all on function public.chat_codex_pending(uuid,text,text,text) from public, anon, authenticated;
revoke all on function public.chat_codex_connection(uuid,text,text,uuid,timestamptz) from public, anon, authenticated;
grant execute on function public.chat_codex_pending(uuid,text,text,text) to service_role;
grant execute on function public.chat_codex_connection(uuid,text,text,uuid,timestamptz) to service_role;
notify pgrst, 'reload schema';
commit;
