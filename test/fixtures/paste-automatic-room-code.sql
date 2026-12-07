begin;

do $$
declare
  room_id uuid := gen_random_uuid();
  prefix text := replace(gen_random_uuid()::text,'-','');
  owner_hash text := prefix || repeat('1',32);
  laptop_hash text := prefix || repeat('2',32);
  phone_hash text := prefix || repeat('3',32);
  first_code text := prefix || repeat('4',32);
  second_code text := prefix || repeat('5',32);
  ip_hash text := prefix || repeat('6',32);
  initial_seed text := repeat('A',43);
  next_seed text := repeat('B',43);
  result jsonb;
begin
  result := public.paste_room_display_code('create',room_id,null,owner_hash,first_code,ip_hash,initial_seed);
  assert result->>'pairingSeed' = initial_seed;
  assert public.paste_room_display_code('new-code',room_id,owner_hash,null,second_code,ip_hash,next_seed)
    ->>'pairingSeed' = initial_seed;
  assert public.paste_room_action('pair',null,first_code,laptop_hash,null,ip_hash)->>'roomId' = room_id::text;

  result := public.paste_room_display_code('new-code',room_id,laptop_hash,null,second_code,ip_hash,next_seed);
  assert result->>'pairingSeed' = next_seed;
  assert public.paste_room_display_code('new-code',room_id,owner_hash,null,first_code,ip_hash,initial_seed) = result;
  assert public.paste_room_action('pair',null,second_code,phone_hash,null,ip_hash)->>'roomId' = room_id::text;
  assert public.paste_room_action('pair',null,second_code,phone_hash,null,ip_hash)->>'status' = '404';
  assert public.paste_room_display_code('new-code',room_id,phone_hash,null,first_code,ip_hash,initial_seed)
    ->>'pairingSeed' = initial_seed;
  assert public.paste_room_action('revoke',room_id,owner_hash,null,null,ip_hash) = '{}'::jsonb;
  assert public.paste_room_display_code('new-code',room_id,laptop_hash,null,first_code,ip_hash,next_seed)->>'status' = '404';
  assert not has_function_privilege('anon','public.paste_room_display_code(text,uuid,text,text,text,text,text)','execute');
end;
$$;

rollback;
