begin;

create or replace function public.paste_room_action(
  p_action text, p_room_id uuid, p_token_hash text, p_new_hash text,
  p_pair_hash text, p_ip_hash text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_token paste_private.access_tokens%rowtype;
  v_room paste_private.rooms%rowtype;
  v_now timestamptz := statement_timestamp();
  v_expiry timestamptz;
  v_pair_expiry timestamptz;
begin
  if p_action = 'create' then
    if not paste_private.record_room_attempt('create:all', 300)
       or not paste_private.record_room_attempt('create:' || p_ip_hash, 15) then
      return '{"status":429}'::jsonb;
    end if;
    v_expiry := v_now + interval '7 days';
    v_pair_expiry := v_now + interval '5 minutes';
    delete from paste_private.access_tokens where token_hash = p_pair_hash and expires_at <= v_now;
    if exists (select 1 from paste_private.access_tokens where token_hash = p_pair_hash) then
      return '{"status":409}'::jsonb;
    end if;
    insert into paste_private.rooms values (p_room_id, v_expiry);
    insert into paste_private.access_tokens values
      (p_new_hash, p_room_id, 'owner', v_expiry),
      (p_pair_hash, p_room_id, 'pair', v_pair_expiry);
    return jsonb_build_object('roomId', p_room_id, 'expiresAt', v_expiry, 'pairingExpiresAt', v_pair_expiry, 'owner', true);
  end if;

  if p_action in ('pair','exchange') then
    if p_action = 'pair' and (
       not paste_private.record_room_attempt('pair:all', 1000)
       or not paste_private.record_room_attempt('pair:ip:' || p_ip_hash, 5)
       or not paste_private.record_room_attempt('pair:code:' || p_token_hash, 10)
    ) then return '{"status":429}'::jsonb; end if;
    select * into v_token from paste_private.access_tokens
      where token_hash = p_token_hash and expires_at > v_now
      and kind = case when p_action = 'pair' then 'pair' else 'share' end;
    if not found then return '{"status":404}'::jsonb; end if;
    select * into v_room from paste_private.rooms where id = v_token.room_id and expires_at > v_now for update;
    if not found then return '{"status":404}'::jsonb; end if;
    delete from paste_private.access_tokens where token_hash = p_token_hash and room_id = v_room.id
      and kind = case when p_action = 'pair' then 'pair' else 'share' end and expires_at > v_now;
    if not found then return '{"status":404}'::jsonb; end if;
    insert into paste_private.access_tokens values (p_new_hash, v_room.id, 'member', v_room.expires_at);
    return jsonb_build_object('roomId', v_room.id, 'expiresAt', v_room.expires_at, 'owner', false);
  end if;

  select * into v_token from paste_private.access_tokens where token_hash = p_token_hash
    and room_id = p_room_id and kind in ('owner','member') and expires_at > v_now;
  if not found then return '{"status":404}'::jsonb; end if;
  if p_action = 'verify' then
    select * into v_room from paste_private.rooms where id = v_token.room_id and expires_at > v_now;
  else
    select * into v_room from paste_private.rooms where id = v_token.room_id and expires_at > v_now for update;
  end if;
  if not found then return '{"status":404}'::jsonb; end if;
  if p_action = 'verify' then
    return jsonb_build_object('roomId', v_room.id, 'expiresAt', v_room.expires_at, 'owner', v_token.kind = 'owner',
      'pairingCodeActive', exists (
        select 1 from paste_private.access_tokens where token_hash = p_pair_hash
          and room_id = v_room.id and kind = 'pair' and expires_at > v_now
      ));
  end if;
  -- The room lock serializes code changes and revocation. Recheck the session under that lock.
  if not exists (select 1 from paste_private.access_tokens where token_hash = p_token_hash
      and room_id = v_room.id and kind = v_token.kind and expires_at > v_now) then
    return '{"status":404}'::jsonb;
  end if;
  if v_token.kind <> 'owner' and p_action <> 'new-code' then return '{"status":403}'::jsonb; end if;
  if p_action = 'share' then
    v_expiry := least(v_room.expires_at, v_now + interval '1 hour');
    insert into paste_private.access_tokens values (p_new_hash, v_room.id, 'share', v_expiry);
    return jsonb_build_object('expiresAt', v_expiry);
  end if;
  if p_action = 'revoke' then
    delete from paste_private.access_tokens where room_id = v_room.id and kind <> 'owner';
    return '{}'::jsonb;
  end if;
  if p_action = 'new-code' then
    delete from paste_private.access_tokens where token_hash = p_pair_hash and expires_at <= v_now;
    if exists (select 1 from paste_private.access_tokens where token_hash = p_pair_hash) then
      return '{"status":409}'::jsonb;
    end if;
    delete from paste_private.access_tokens where room_id = v_room.id and kind = 'pair';
    v_expiry := least(v_room.expires_at, v_now + interval '5 minutes');
    insert into paste_private.access_tokens values (p_pair_hash, v_room.id, 'pair', v_expiry);
    return jsonb_build_object('pairingExpiresAt', v_expiry);
  end if;
  return '{"status":404}'::jsonb;
exception when unique_violation then
  return '{"status":409}'::jsonb;
end;
$$;

commit;
