begin;

insert into chat_private.owner(singleton,user_id) values (true,'41ecd449-0000-4000-9000-863b73057667')
on conflict (singleton) do update set user_id=excluded.user_id;
set local role authenticated;
select set_config('request.jwt.claim.sub','41ecd449-0000-4000-9000-863b73057667',true);

insert into public.chat_resources(id,kind,name)
values ('50000000-0000-4000-9000-000000000010','project','Workspace project');
insert into public.chat_threads(id,title,collection_id)
values ('50000000-0000-4000-9000-000000000011','Build notes','50000000-0000-4000-9000-000000000010');
select public.chat_start_response('50000000-0000-4000-9000-000000000011',null,'Lampiran membahas sirkulasi air',false,
  '50000000-0000-4000-9000-000000000012','fixture-model');
do $$
begin
  assert (select count(*) from public.chat_search_threads('sirkulasi',0,false,null)) = 1;
  assert (select count(*) from public.chat_search_threads('sirkulasi',0,true,null)) = 0;
  assert (select count(*) from public.chat_search_threads('sirkulasi',0,false,'50000000-0000-4000-9000-000000000010')) = 1;
  assert not has_table_privilege('authenticated','public.chat_usage_events','insert');
end;
$$;

select set_config('request.jwt.claim.sub','41ecd449-0000-4000-9000-863b73057668',true);
do $$
begin
  assert (select count(*) from public.chat_search_threads('sirkulasi',0,false,null)) = 0;
  assert (select count(*) from public.chat_resources) = 0;
end;
$$;

rollback;
