begin;
do $$
declare
  test_room text := replace(gen_random_uuid()::text,'-','') || replace(gen_random_uuid()::text,'-','');
  reservation jsonb;
  file_set jsonb := '[{"name":"hello.txt","size":7,"type":"text/plain"},{"name":"world.txt","size":11,"type":"text/plain"}]';
  mutation uuid := gen_random_uuid();
  memo uuid;
begin
  reservation := public.paste_note_add(test_room,'Release verification',14400,'Four hours');
  assert (reservation#>>'{note,id}') is not null, reservation::text;
  assert (reservation#>>'{note,expiresAt}')::bigint-(reservation#>>'{note,createdAt}')::bigint = 14400000;

  reservation := public.paste_batch_begin(test_room,gen_random_uuid(),'Rollback',14400,'',
    jsonb_set(file_set,'{1,size}','0'));
  assert (reservation->>'status')::int = 413, reservation::text;
  assert (select count(*) from public.paste_notes where room_hash=test_room) = 1;

  reservation := public.paste_batch_begin(test_room,mutation,'Both attached',14400,'',file_set);
  assert jsonb_array_length(reservation->'uploads') = 2, reservation::text;
  assert public.paste_batch_begin(test_room,mutation,'Both attached',14400,'',file_set) = reservation;
  memo := (reservation->>'id')::uuid;
  assert (select count(*) from public.paste_notes where room_hash=test_room and file_status='pending') = 2;
  assert (select count(*) from public.paste_notes where memo_id=memo and attachment_index=2) = 1;
  assert (public.paste_batch_complete(test_room,memo)#>>'{note,id}')::uuid = memo;
  assert (select count(*) from public.paste_notes where (id=memo or memo_id=memo)
    and file_status='ready' and expires_at-created_at=interval '4 hours') = 2;

  delete from public.paste_notes where id=memo;
  assert (select count(*) from public.paste_notes where id=memo or memo_id=memo) = 0;
  assert (select count(*) from paste_private.file_cleanup where storage_path like test_room || '/%') = 2;
end;
$$;
rollback;
