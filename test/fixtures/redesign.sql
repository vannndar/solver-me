
begin;

do $room_test$
declare
  room_id uuid := gen_random_uuid();
  owner_hash text := repeat('a',64);
  code_hash text := repeat('b',64);
  member_hash text := repeat('c',64);
  share_hash text := repeat('e',64);
  ip_hash text := repeat('f',64);
  result jsonb;
  mutation uuid := gen_random_uuid();
  memo text;
begin
  result := public.paste_room_action('create',room_id,null,owner_hash,code_hash,ip_hash);
  assert result->>'roomId' = room_id::text;
  result := public.paste_room_action('pair',null,code_hash,member_hash,null,ip_hash);
  assert result->>'roomId' = room_id::text and result->>'owner' = 'false';
  result := public.paste_room_action('pair',null,code_hash,repeat('d',64),null,ip_hash);
  assert result->>'status' = '404';
  result := public.paste_room_action('share',room_id,member_hash,share_hash,null,ip_hash);
  assert result->>'status' = '403';
  result := public.paste_room_action('share',room_id,owner_hash,share_hash,null,ip_hash);
  assert result ? 'expiresAt';
  result := public.paste_room_action('exchange',null,share_hash,repeat('d',64),null,ip_hash);
  assert result->>'roomId' = room_id::text;
  result := public.paste_room_action('exchange',null,share_hash,repeat('d',64),null,ip_hash);
  assert result->>'status' = '404';
  result := public.paste_room_action('revoke',room_id,owner_hash,null,null,ip_hash);
  assert result = '{}'::jsonb;
  result := public.paste_room_action('verify',room_id,member_hash,null,null,ip_hash);
  assert result->>'status' = '404';
  result := public.paste_room_action('new-code',room_id,owner_hash,null,code_hash,ip_hash);
  assert result ? 'pairingExpiresAt';
  update paste_private.access_tokens set expires_at = now() - interval '1 second' where token_hash = code_hash;
  result := public.paste_room_action('pair',null,code_hash,member_hash,null,ip_hash);
  assert result->>'status' = '404';
  for i in 1..3 loop result := public.paste_room_action('pair',null,code_hash,member_hash,null,ip_hash); end loop;
  assert result->>'status' = '429';
  result := public.paste_write_once(owner_hash,mutation,'one memo',600,'Test');
  memo := result#>>'{note,id}';
  result := public.paste_write_once(owner_hash,mutation,'retry does not make a second note',600,'Test');
  assert result#>>'{note,id}' = memo;
  assert (select count(*) from public.paste_notes where room_hash = owner_hash) = 1;
  assert (select text_preview from public.paste_notes where id = memo::uuid) = 'one memo';
  assert not has_function_privilege('anon','public.paste_room_action(text,uuid,text,text,text,text)','execute');
  assert not has_function_privilege('authenticated','public.paste_write_once(text,uuid,text,integer,text,text,bigint,text)','execute');
  assert (select count(*) from storage.buckets where id in ('paste-files','chat-attachments') and public = false) = 2;
end;
$room_test$;

insert into chat_private.owner(user_id) values ('41ecd449-0000-4000-9000-863b73057667');
insert into storage.objects(bucket_id) values ('chat-attachments'),('paste-files'),('other-bucket');

set local role service_role;
do $sessions$
declare
  actor uuid := '41ecd449-0000-4000-9000-863b73057667';
  digest text := repeat('7',64);
begin
  assert public.chat_session_action('start', actor, digest, now() + interval '1 hour');
  assert public.chat_session_action('verify', actor, digest);
  assert public.chat_session_action('logout', actor, digest);
  assert not public.chat_session_action('verify', actor, digest);
end;
$sessions$;

set local role authenticated;
set local request.jwt.claim.sub = '41ecd449-0000-4000-9000-863b73057667';

insert into public.chat_threads(id,title) values ('50000000-0000-4000-9000-000000000001','Owner fixture');
insert into public.chat_preferences(custom_instruction) values ('Private instruction');

do $owner_test$
declare
  thread_id uuid := '50000000-0000-4000-9000-000000000001';
  request_id uuid := gen_random_uuid();
  first jsonb;
  retry jsonb;
begin
  assert public.chat_is_owner();
  first := public.chat_start_response(thread_id,null,'Question',false,request_id,'fixture');
  retry := public.chat_start_response(thread_id,null,'Question',false,request_id,'fixture');
  assert retry->>'duplicate' = 'true';
  assert first#>>'{answer,id}' = retry#>>'{answer,id}';
  assert public.chat_save_response(thread_id,(first#>>'{answer,id}')::uuid,'stopped','Partial');
  assert not public.chat_save_response(thread_id,(first#>>'{answer,id}')::uuid,'completed','Late');
  assert (select count(*) from public.chat_messages) = 2;
  assert (select count(*) from public.chat_branch(thread_id,(first#>>'{answer,id}')::uuid)) = 2;
end;
$owner_test$;

set local request.jwt.claim.sub = '41ecd449-0000-4000-9000-863b73057668';

do $non_owner$
begin
  assert not public.chat_is_owner();
  assert (select count(*) from public.chat_threads) = 0;
  assert (select count(*) from public.chat_messages) = 0;
  assert (select count(*) from public.chat_preferences) = 0;
  assert (select count(*) from storage.objects) = 1;
  update public.chat_threads set title = 'Wrong account';
  assert not found;
  delete from public.chat_threads;
  assert not found;
  begin
    insert into public.chat_threads(user_id,title) values ('41ecd449-0000-4000-9000-863b73057667','Wrong account');
    raise exception 'non-owner inserted';
  exception when insufficient_privilege then null; end;
  begin
    perform public.chat_start_response('50000000-0000-4000-9000-000000000001',null,'Wrong account',false,gen_random_uuid(),'fixture');
    raise exception 'non-owner started generation';
  exception when insufficient_privilege then null; end;
end;
$non_owner$;

set local role anon;
do $anonymous$
begin
  assert not has_table_privilege('anon','public.chat_threads','select');
  assert not has_table_privilege('anon','public.chat_preferences','insert');
  assert not has_function_privilege('anon','public.chat_start_response(uuid,uuid,text,boolean,uuid,text)','execute');
  assert (select count(*) from storage.objects) = 1;
end;
$anonymous$;

set local role authenticated;
set local request.jwt.claim.sub = '41ecd449-0000-4000-9000-863b73057667';
delete from public.chat_threads where id = '50000000-0000-4000-9000-000000000001';
set constraints all immediate;
do $$ begin assert (select count(*) from public.chat_messages) = 0; end; $$;

rollback;
