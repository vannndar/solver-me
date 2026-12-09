begin;

alter table public.chat_preferences
  add column default_reasoning jsonb not null default '{}' check (
    jsonb_typeof(default_reasoning) = 'object' and octet_length(default_reasoning::text) <= 16384),
  add column response_detail text not null default 'balanced' check (
    response_detail in ('concise','balanced','detailed','comprehensive')),
  add column web_mode text not null default 'auto' check (web_mode in ('auto','always','disabled')),
  add column time_zone text check (length(time_zone) <= 80);

alter table public.chat_threads
  add column composer_model text check (length(composer_model) <= 140);
alter table public.chat_messages
  add column response_metadata jsonb check (
    jsonb_typeof(response_metadata) = 'object' and octet_length(response_metadata::text) <= 4096);
grant update (response_metadata) on public.chat_messages to service_role;

create function public.chat_set_reasoning(p_model text, p_effort text)
returns public.chat_preferences language plpgsql security invoker set search_path = '' as $$
declare
  v_result public.chat_preferences;
begin
  if not public.chat_is_owner() then raise insufficient_privilege; end if;
  if p_model is null or length(p_model) not between 1 and 140 or
    (p_effort is not null and p_effort !~ '^[a-z][a-z0-9_]{0,31}$') then
    raise invalid_parameter_value;
  end if;
  insert into public.chat_preferences (user_id, default_reasoning)
  values (auth.uid(), case when p_effort is null then '{}'::jsonb else jsonb_build_object(p_model, p_effort) end)
  on conflict (user_id) do update
    set default_reasoning = case when p_effort is null then chat_preferences.default_reasoning - p_model
      else chat_preferences.default_reasoning || excluded.default_reasoning end
  returning * into v_result;
  return v_result;
end;
$$;
revoke all on function public.chat_set_reasoning(text,text) from public, anon;
grant execute on function public.chat_set_reasoning(text,text) to authenticated;

create function public.chat_start_response(
  p_thread uuid, p_parent uuid, p_prompt text, p_reuse boolean, p_request_id uuid, p_model text, p_options jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_title text;
  v_result jsonb;
  v_answer public.chat_messages;
  v_prompt text;
begin
  if not public.chat_is_owner() then raise insufficient_privilege; end if;
  select title into v_title from public.chat_threads where id = p_thread and user_id = auth.uid() for update;
  if not found then return '{"error":"thread"}'::jsonb; end if;
  v_result := public.chat_start_response(p_thread, p_parent, p_prompt, p_reuse, p_request_id, p_model);
  if v_result ? 'error' or v_result ? 'duplicate' then return v_result; end if;
  update public.chat_messages set response_metadata = p_options
    where thread_id = p_thread and id = (v_result #>> '{answer,id}')::uuid returning * into v_answer;
  if v_title = 'Chat baru' and not p_reuse then
    v_prompt := regexp_replace(trim(p_prompt), '[[:space:]]+', ' ', 'g');
    v_prompt := trim(regexp_replace(v_prompt, '^(tolong|please|bisakah (kamu|anda)|bisa (tolong|bantu)|can you|could you)[ ,]+', '', 'i'));
    if char_length(v_prompt) > 80 and strpos(left(v_prompt, 77), ' ') > 0 then
      v_prompt := regexp_replace(left(v_prompt, 77), ' [^ ]*$', '') || '…';
    end if;
  end if;
  update public.chat_threads set composer_model = p_model,
    title = coalesce(nullif(left(v_prompt, 80), ''), title)
    where id = p_thread returning title into v_title;
  return v_result || jsonb_build_object('answer', to_jsonb(v_answer), 'title', v_title);
end;
$$;
revoke all on function public.chat_start_response(uuid,uuid,text,boolean,uuid,text,jsonb) from public, anon;
grant execute on function public.chat_start_response(uuid,uuid,text,boolean,uuid,text,jsonb) to authenticated;

create function chat_private.clear_thread_draft() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  delete from public.chat_resources
    where user_id = old.user_id and kind = 'draft' and resource_key = old.id::text;
  return old;
end;
$$;
revoke all on function chat_private.clear_thread_draft() from public, anon, authenticated;
create trigger chat_clear_thread_draft after delete on public.chat_threads
  for each row execute function chat_private.clear_thread_draft();

commit;
