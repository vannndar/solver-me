begin;

do $$
begin
  assert not has_function_privilege('anon','public.chat_owner_login_allowed()','execute');
  assert not has_function_privilege('authenticated','public.chat_owner_login_allowed()','execute');
  assert has_function_privilege('service_role','public.chat_owner_login_allowed()','execute');
  for attempt in 1..5 loop
    assert public.chat_owner_login_allowed();
  end loop;
  assert not public.chat_owner_login_allowed();
  update chat_private.owner_login_attempts set period = period - interval '1 hour';
  assert public.chat_owner_login_allowed();
  assert (select attempts from chat_private.owner_login_attempts) = 1;
end;
$$;

rollback;
