begin;

alter table paste_private.access_tokens add column pairing_seed text
  check (pairing_seed is null or (kind = 'pair' and pairing_seed ~ '^[A-Za-z0-9_-]{43}$'));

create function public.paste_room_display_code(
  p_action text, p_room_id uuid, p_token_hash text, p_new_hash text,
  p_pair_hash text, p_ip_hash text, p_seed text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_result jsonb;
  v_code paste_private.access_tokens%rowtype;
begin
  if p_action = 'new-code' then
    -- All authenticated tabs in a room share one code until it is used or expires.
    perform 1 from paste_private.rooms r
      join paste_private.access_tokens t on t.room_id = r.id and t.token_hash = p_token_hash
      where r.id = p_room_id and r.expires_at > statement_timestamp()
        and t.kind in ('owner','member') and t.expires_at > statement_timestamp()
      for update of r;
    if not found then return '{"status":404}'::jsonb; end if;
    v_result := public.paste_room_action('verify',p_room_id,p_token_hash,null,null,p_ip_hash);
    if v_result ? 'status' then return v_result; end if;
    select * into v_code from paste_private.access_tokens
      where room_id = p_room_id and kind = 'pair' and expires_at > statement_timestamp() and pairing_seed is not null;
    if found then
      return jsonb_build_object('pairingSeed', v_code.pairing_seed, 'pairingExpiresAt', v_code.expires_at);
    end if;
  elsif p_action <> 'create' then
    return '{"status":404}'::jsonb;
  end if;

  v_result := public.paste_room_action(p_action,p_room_id,p_token_hash,p_new_hash,p_pair_hash,p_ip_hash);
  if v_result ? 'status' then return v_result; end if;
  update paste_private.access_tokens set pairing_seed = p_seed where token_hash = p_pair_hash and room_id = p_room_id;
  return v_result || jsonb_build_object('pairingSeed', p_seed);
end;
$$;

revoke all on function public.paste_room_display_code(text,uuid,text,text,text,text,text) from public, anon, authenticated;
grant execute on function public.paste_room_display_code(text,uuid,text,text,text,text,text) to service_role;
notify pgrst, 'reload schema';
commit;
