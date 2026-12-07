begin;

do $$
declare
  v_owner uuid;
  v_session text := replace(gen_random_uuid()::text,'-','') || replace(gen_random_uuid()::text,'-','');
  v_claim uuid := gen_random_uuid();
  v_other uuid := gen_random_uuid();
begin
  select user_id into v_owner from chat_private.owner;
  if v_owner is null then
    v_owner := gen_random_uuid();
    insert into chat_private.owner values (true,v_owner);
  end if;
  assert public.chat_session_action('start',v_owner,v_session,statement_timestamp() + interval '1 hour');
  assert public.chat_codex_pending(v_owner,v_session,'first','sealed proof') = 'started';
  assert public.chat_codex_pending(v_owner,'incorrect','first') is null;
  assert public.chat_codex_pending(v_owner,v_session,'wrong') is null;
  assert public.chat_codex_pending(v_owner,v_session,'first') = 'sealed proof';
  assert public.chat_codex_pending(v_owner,v_session,'first') is null;

  assert public.chat_codex_connection(v_owner,'save','sealed old',null,statement_timestamp() - interval '1 minute')->>'value' = 'sealed old';
  assert public.chat_codex_connection(v_owner,'claim',null,v_claim)->>'value' = 'sealed old';
  assert public.chat_codex_connection(v_owner,'claim',null,v_other) is null;
  assert public.chat_codex_connection(v_owner,'commit','sealed wrong',v_other,statement_timestamp() + interval '1 hour') is null;
  assert public.chat_codex_connection(v_owner,'commit','sealed new',v_claim,statement_timestamp() + interval '1 hour')->>'value' = 'sealed new';
  assert public.chat_codex_connection(v_other,'get') is null;
  assert public.chat_codex_connection(v_owner,'remove')->>'value' = 'sealed new';
  assert public.chat_codex_connection(v_owner,'get') is null;

  assert not has_function_privilege('authenticated','public.chat_codex_pending(uuid,text,text,text)','execute');
  assert not has_function_privilege('anon','public.chat_codex_connection(uuid,text,text,uuid,timestamptz)','execute');
end;
$$;

rollback;
