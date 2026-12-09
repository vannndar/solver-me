begin;
do $$
declare
  test_room text := replace(gen_random_uuid()::text || gen_random_uuid()::text,'-','');
  quota_room text := replace(gen_random_uuid()::text || gen_random_uuid()::text,'-','');
  file_set jsonb;
  reservation jsonb;
  memo uuid;
begin
  assert (select not public and file_size_limit = 10000000 and allowed_mime_types is null
    from storage.buckets where id = 'paste-files');
  assert (select not public and file_size_limit = 5000000 from storage.buckets where id = 'chat-attachments');

  reservation := public.paste_write_once(quota_room,gen_random_uuid(),'',3600,'',
    'archive.zip',10000001,'application/octet-stream');
  assert (reservation->>'status')::int = 413, reservation::text;
  reservation := public.paste_write_once(quota_room,gen_random_uuid(),'',3600,'',
    'README',10000000,'application/octet-stream');
  assert (reservation->>'id') is not null, reservation::text;
  begin
    update public.paste_notes set file_size=10000001 where id=(reservation->>'id')::uuid;
    raise exception 'Expected the attachment constraint to reject an oversized file';
  exception when check_violation then
    null;
  end;

  select jsonb_agg(jsonb_build_object('name',name,'size',10000000,'type','application/octet-stream'))
    into file_set from unnest(array['backup.zip','install.apk','file.unknown','report.json','README']) as name;
  reservation := public.paste_batch_begin(test_room,gen_random_uuid(),'Five files',3600,'',file_set);
  assert jsonb_array_length(reservation->'uploads') = 5, reservation::text;
  memo := (reservation->>'id')::uuid;
  assert (select sum(file_size) from public.paste_notes where id=memo or memo_id=memo) = 50000000;
  assert (public.paste_batch_complete(test_room,memo)#>>'{note,id}')::uuid = memo;

  -- Small pending files each reserve the full bucket limit until completion.
  for slot in 1..15 loop
    reservation := public.paste_file_begin(quota_room,'quota',1,'application/octet-stream','','',3600);
    assert (reservation->>'id') is not null, reservation::text;
  end loop;
  reservation := public.paste_batch_begin(test_room,gen_random_uuid(),'Over quota',3600,'',file_set);
  assert (reservation->>'status')::int = 503, reservation::text;
  assert (select count(*) from public.paste_notes where room_hash=test_room) = 5;

  assert (public.paste_file_complete(quota_room,memo)->>'status')::int = 409;
  update public.paste_notes set created_at=created_at-interval '2 hours',expires_at=expires_at-interval '2 hours'
    where room_hash=test_room;
  assert (select count(*) from public.paste_file_cleanup_candidates() where storage_path like test_room || '/%') = 5;
  assert (select count(*) from public.paste_notes where room_hash=test_room) = 0;
end;
$$;
rollback;
