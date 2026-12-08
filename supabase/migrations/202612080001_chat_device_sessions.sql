begin;

create or replace function public.chat_session_action(
  p_action text, p_user_id uuid, p_digest text, p_expires_at timestamptz default null
) returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from chat_private.owner where user_id = p_user_id) then return false; end if;
  if p_action in ('start', 'start_device') then
    if p_action = 'start_device' then
      p_expires_at := statement_timestamp() + interval '720 hours';
    elsif p_expires_at is null or p_expires_at <= statement_timestamp()
       or p_expires_at > statement_timestamp() + interval '24 hours' then return false;
    end if;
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

commit;
