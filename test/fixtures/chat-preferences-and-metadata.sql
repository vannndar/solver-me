begin;

insert into chat_private.owner(singleton,user_id) values (true,'41ecd449-0000-4000-9000-863b73057667')
on conflict (singleton) do update set user_id=excluded.user_id;
set local role authenticated;
select set_config('request.jwt.claim.sub','41ecd449-0000-4000-9000-863b73057667',true);

select public.chat_set_reasoning('model-a','high');
select public.chat_set_reasoning('model-b','low');
select public.chat_set_reasoning('model-a',null);
insert into public.chat_threads(id) values ('50000000-0000-4000-9000-000000000041');
insert into public.chat_resources(kind, name, resource_key)
values ('draft','Draf','50000000-0000-4000-9000-000000000041'), ('draft','Draf baru','new');
select public.chat_start_response('50000000-0000-4000-9000-000000000041',null,'Tolong ringkas laporan cuaca',false,
  '50000000-0000-4000-9000-000000000042','model-b','{"requestedReasoning":"low"}');

do $$
begin
  assert (select default_reasoning from public.chat_preferences) = '{"model-b":"low"}'::jsonb;
  assert (select title from public.chat_threads where id = '50000000-0000-4000-9000-000000000041') = 'ringkas laporan cuaca';
  assert (select response_metadata->>'requestedReasoning' from public.chat_messages
    where request_id = '50000000-0000-4000-9000-000000000042') = 'low';
end;
$$;

select set_config('request.jwt.claim.sub','41ecd449-0000-4000-9000-863b73057668',true);
delete from public.chat_threads;
do $$
begin
  perform public.chat_set_reasoning('model-a','high');
  raise exception 'Non-owner was allowed to set reasoning';
exception when insufficient_privilege then null;
end;
$$;

select set_config('request.jwt.claim.sub','41ecd449-0000-4000-9000-863b73057667',true);
do $$
begin
  assert (select count(*) from public.chat_threads where id = '50000000-0000-4000-9000-000000000041') = 1;
end;
$$;
delete from public.chat_threads where id = '50000000-0000-4000-9000-000000000041';
do $$
begin
  assert (select count(*) from public.chat_resources where kind = 'draft') = 1;
  assert exists (select 1 from public.chat_resources where kind = 'draft' and resource_key = 'new');
end;
$$;

rollback;
