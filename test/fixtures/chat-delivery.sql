begin;

do $$
declare
  source_a text := repeat('a',64);
  source_b text := repeat('b',64);
begin
  assert not has_function_privilege('anon','public.chat_owner_login_allowed(text)','execute');
  assert not has_function_privilege('authenticated','public.chat_owner_login_allowed(text)','execute');
  assert has_function_privilege('service_role','public.chat_owner_login_allowed(text)','execute');
  for attempt in 1..5 loop
    assert public.chat_owner_login_allowed(source_a);
  end loop;
  assert not public.chat_owner_login_allowed(source_a);
  assert public.chat_owner_login_allowed(source_b);
  update chat_private.owner_login_sources set period = period - interval '1 hour' where source_digest = source_a;
  assert public.chat_owner_login_allowed(source_a);
  assert (select attempts from chat_private.owner_login_sources where source_digest = source_a) = 1;
end;
$$;

insert into chat_private.owner(singleton,user_id) values (true,'41ecd449-0000-4000-9000-863b73057667')
on conflict (singleton) do update set user_id=excluded.user_id;
set local role authenticated;
select set_config('request.jwt.claim.sub','41ecd449-0000-4000-9000-863b73057667',true);
insert into public.chat_resources(kind,name,resource_key,content) values ('draft','Draf','new','Pesan pertama');
do $$
declare
  v_thread uuid;
begin
  v_thread := (public.chat_create_thread(null,'Pesan pertama')->>'id')::uuid;
  assert exists (select 1 from public.chat_threads where id = v_thread);
  assert exists (select 1 from public.chat_resources where kind = 'draft'
    and resource_key = v_thread::text and content = 'Pesan pertama');
  assert not exists (select 1 from public.chat_resources where kind = 'draft' and resource_key = 'new');
  insert into public.chat_resources(kind,name,resource_key,content) values ('draft','Draf','new','Draf perangkat lain');
  perform public.chat_create_thread(null,'Pesan berikutnya');
  assert exists (select 1 from public.chat_resources where kind = 'draft'
    and resource_key = 'new' and content = 'Draf perangkat lain');
end;
$$;

select set_config('request.jwt.claim.sub','41ecd449-0000-4000-9000-863b73057668',true);
do $$
begin
  perform public.chat_create_thread(null,'Pesan non-pemilik');
  raise exception 'Non-owner was allowed to create a chat';
exception when insufficient_privilege then null;
end;
$$;

rollback;
