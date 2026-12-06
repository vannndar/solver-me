begin;

do $$
declare
  test_room uuid := gen_random_uuid();
  other_room uuid := gen_random_uuid();
  secret text := replace(gen_random_uuid()::text,'-','');
  owner_hash text := secret || repeat('1',32);
  first_code text := secret || repeat('2',32);
  laptop_hash text := secret || repeat('3',32);
  next_code text := secret || repeat('4',32);
  phone_hash text := secret || repeat('5',32);
  ip_hash text := secret || repeat('6',32);
  other_owner text := secret || repeat('7',32);
  other_code text := secret || repeat('8',32);
begin
  assert (public.paste_room_action('create',test_room,null,owner_hash,first_code,ip_hash)->>'roomId')::uuid = test_room;
  assert (public.paste_room_action('verify',test_room,owner_hash,null,first_code,ip_hash)->>'pairingCodeActive')::boolean;
  assert (public.paste_room_action('pair',null,first_code,laptop_hash,null,ip_hash)->>'roomId')::uuid = test_room;
  assert not (public.paste_room_action('verify',test_room,owner_hash,null,first_code,ip_hash)->>'pairingCodeActive')::boolean;

  assert public.paste_room_action('new-code',test_room,laptop_hash,null,next_code,ip_hash) ? 'pairingExpiresAt';
  assert (public.paste_room_action('verify',test_room,laptop_hash,null,next_code,ip_hash)->>'pairingCodeActive')::boolean;
  assert (public.paste_room_action('create',other_room,null,other_owner,other_code,ip_hash)->>'roomId')::uuid = other_room;
  assert not (public.paste_room_action('verify',other_room,other_owner,null,next_code,ip_hash)->>'pairingCodeActive')::boolean;
  assert public.paste_room_action('new-code',other_room,laptop_hash,null,first_code,ip_hash)->>'status' = '404';
  assert public.paste_room_action('share',test_room,laptop_hash,next_code,null,ip_hash)->>'status' = '403';
  assert (public.paste_room_action('pair',null,next_code,phone_hash,null,ip_hash)->>'roomId')::uuid = test_room;
  assert public.paste_room_action('pair',null,next_code,owner_hash,null,ip_hash)->>'status' = '404';

  assert public.paste_room_action('new-code',test_room,laptop_hash,null,first_code,ip_hash) ? 'pairingExpiresAt';
  assert public.paste_room_action('revoke',test_room,owner_hash,null,null,ip_hash) = '{}'::jsonb;
  assert public.paste_room_action('new-code',test_room,laptop_hash,null,first_code,ip_hash)->>'status' = '404';
  assert public.paste_room_action('pair',null,first_code,laptop_hash,null,ip_hash)->>'status' = '404';
  assert not has_function_privilege('anon','public.paste_room_action(text,uuid,text,text,text,text)','execute');
end;
$$;

rollback;
