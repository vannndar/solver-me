
begin;

create table paste_private.rooms (
  id uuid primary key,
  expires_at timestamptz not null
);

create table paste_private.access_tokens (
  token_hash text primary key check (token_hash ~ '^[a-f0-9]{64}$'),
  room_id uuid not null references paste_private.rooms on delete cascade,
  kind text not null check (kind in ('owner','member','share','pair')),
  expires_at timestamptz not null
);
create index paste_access_room on paste_private.access_tokens (room_id);
create index paste_access_expiry on paste_private.access_tokens (expires_at);
create index paste_room_expiry on paste_private.rooms (expires_at);

create table paste_private.room_attempts (
  scope text not null,
  window_id bigint not null,
  attempts integer not null check (attempts > 0),
  primary key (scope, window_id)
);

create table paste_private.mutations (
  room_hash text not null,
  mutation_id uuid not null,
  kind text not null check (kind in ('text','file')),
  result jsonb not null,
  expires_at timestamptz not null default now() + interval '24 hours',
  primary key (room_hash, mutation_id, kind)
);

alter table paste_private.rooms enable row level security;
alter table paste_private.access_tokens enable row level security;
alter table paste_private.room_attempts enable row level security;
alter table paste_private.mutations enable row level security;

create function paste_private.record_room_attempt(p_scope text, p_limit integer)
returns boolean language plpgsql security invoker set search_path = '' as $$
declare
  v_window bigint := floor(extract(epoch from statement_timestamp()) / 300);
  v_count integer;
begin
  insert into paste_private.room_attempts as attempt (scope, window_id, attempts)
  values (p_scope, v_window, 1)
  on conflict (scope, window_id) do update set attempts = attempt.attempts + 1
  where attempt.attempts < p_limit
  returning attempts into v_count;
  return v_count is not null;
end;
$$;

create function public.paste_room_action(
  p_action text, p_room_id uuid, p_token_hash text, p_new_hash text,
  p_pair_hash text, p_ip_hash text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_token paste_private.access_tokens%rowtype;
  v_room paste_private.rooms%rowtype;
  v_now timestamptz := statement_timestamp();
  v_expiry timestamptz;
  v_pair_expiry timestamptz;
begin
  if p_action = 'create' then
    if not paste_private.record_room_attempt('create:all', 300)
       or not paste_private.record_room_attempt('create:' || p_ip_hash, 15) then
      return '{"status":429}'::jsonb;
    end if;
    v_expiry := v_now + interval '7 days';
    v_pair_expiry := v_now + interval '5 minutes';
    delete from paste_private.access_tokens where token_hash = p_pair_hash and expires_at <= v_now;
    if exists (select 1 from paste_private.access_tokens where token_hash = p_pair_hash) then
      return '{"status":409}'::jsonb;
    end if;
    insert into paste_private.rooms values (p_room_id, v_expiry);
    insert into paste_private.access_tokens values
      (p_new_hash, p_room_id, 'owner', v_expiry),
      (p_pair_hash, p_room_id, 'pair', v_pair_expiry);
    return jsonb_build_object('roomId', p_room_id, 'expiresAt', v_expiry, 'pairingExpiresAt', v_pair_expiry, 'owner', true);
  end if;

  if p_action in ('pair','exchange') then
    if p_action = 'pair' and (
       not paste_private.record_room_attempt('pair:all', 1000)
       or not paste_private.record_room_attempt('pair:ip:' || p_ip_hash, 5)
       or not paste_private.record_room_attempt('pair:code:' || p_token_hash, 10)
    ) then return '{"status":429}'::jsonb; end if;
    select * into v_token from paste_private.access_tokens
      where token_hash = p_token_hash and expires_at > v_now
      and kind = case when p_action = 'pair' then 'pair' else 'share' end;
    if not found then return '{"status":404}'::jsonb; end if;
    select * into v_room from paste_private.rooms where id = v_token.room_id and expires_at > v_now for update;
    if not found then return '{"status":404}'::jsonb; end if;
    delete from paste_private.access_tokens where token_hash = p_token_hash and room_id = v_room.id
      and kind = case when p_action = 'pair' then 'pair' else 'share' end and expires_at > v_now;
    if not found then return '{"status":404}'::jsonb; end if;
    insert into paste_private.access_tokens values (p_new_hash, v_room.id, 'member', v_room.expires_at);
    return jsonb_build_object('roomId', v_room.id, 'expiresAt', v_room.expires_at, 'owner', false);
  end if;

  select * into v_token from paste_private.access_tokens where token_hash = p_token_hash
    and room_id = p_room_id and kind in ('owner','member') and expires_at > v_now;
  if not found then return '{"status":404}'::jsonb; end if;
  if p_action = 'verify' then
    select * into v_room from paste_private.rooms where id = v_token.room_id and expires_at > v_now;
  else
    select * into v_room from paste_private.rooms where id = v_token.room_id and expires_at > v_now for update;
  end if;
  if not found then return '{"status":404}'::jsonb; end if;
  if p_action = 'verify' then
    return jsonb_build_object('roomId', v_room.id, 'expiresAt', v_room.expires_at, 'owner', v_token.kind = 'owner');
  end if;
  if v_token.kind <> 'owner' then return '{"status":403}'::jsonb; end if;
  if p_action = 'share' then
    v_expiry := least(v_room.expires_at, v_now + interval '1 hour');
    insert into paste_private.access_tokens values (p_new_hash, v_room.id, 'share', v_expiry);
    return jsonb_build_object('expiresAt', v_expiry);
  end if;
  if p_action = 'revoke' then
    delete from paste_private.access_tokens where room_id = v_room.id and kind <> 'owner';
    return '{}'::jsonb;
  end if;
  if p_action = 'new-code' then
    delete from paste_private.access_tokens where token_hash = p_pair_hash and expires_at <= v_now;
    if exists (select 1 from paste_private.access_tokens where token_hash = p_pair_hash) then
      return '{"status":409}'::jsonb;
    end if;
    delete from paste_private.access_tokens where room_id = v_room.id and kind = 'pair';
    v_expiry := least(v_room.expires_at, v_now + interval '5 minutes');
    insert into paste_private.access_tokens values (p_pair_hash, v_room.id, 'pair', v_expiry);
    return jsonb_build_object('pairingExpiresAt', v_expiry);
  end if;
  return '{"status":404}'::jsonb;
exception when unique_violation then
  return '{"status":409}'::jsonb;
end;
$$;

alter table public.paste_notes
  add column text_preview text generated always as (left(text, 200)) stored,
  add column text_bytes integer generated always as (octet_length(text)) stored;

create function public.paste_write_once(
  p_room_hash text, p_id uuid, p_text text, p_ttl_seconds integer, p_subject text,
  p_file_name text default null, p_file_size bigint default null, p_file_type text default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_kind text := case when p_file_name is null then 'text' else 'file' end;
  v_result jsonb;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_room_hash || p_id::text || v_kind, 0));
  select result into v_result from paste_private.mutations
    where room_hash = p_room_hash and mutation_id = p_id and kind = v_kind;
  if found then return v_result; end if;
  if v_kind = 'text' then
    v_result := public.paste_note_add(p_room_hash, p_text, p_ttl_seconds, p_subject);
  else
    v_result := public.paste_file_begin(p_room_hash, p_file_name, p_file_size, p_file_type, p_text, p_subject, p_ttl_seconds);
  end if;
  if not v_result ? 'error' then
    -- Keep the idempotency result compact and free of memo text.
    v_result := v_result #- '{note,text}';
    insert into paste_private.mutations (room_hash, mutation_id, kind, result)
      values (p_room_hash, p_id, v_kind, v_result);
  end if;
  return v_result;
end;
$$;

create function paste_private.cleanup_rooms()
returns void language sql security definer set search_path = '' as $$
  delete from paste_private.rooms where expires_at <= now();
  delete from paste_private.access_tokens where expires_at <= now();
  delete from paste_private.room_attempts where window_id < floor(extract(epoch from now()) / 300) - 1;
  delete from paste_private.mutations where expires_at <= now();
$$;

revoke all on function paste_private.record_room_attempt(text,integer) from public, anon, authenticated;
revoke all on function public.paste_room_action(text,uuid,text,text,text,text) from public, anon, authenticated;
revoke all on function public.paste_write_once(text,uuid,text,integer,text,text,bigint,text) from public, anon, authenticated;
revoke all on function paste_private.cleanup_rooms() from public, anon, authenticated;
grant execute on function public.paste_room_action(text,uuid,text,text,text,text) to service_role;
grant execute on function public.paste_write_once(text,uuid,text,integer,text,text,bigint,text) to service_role;

do $schedule$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule('paste-room-cleanup', '*/5 * * * *', 'select paste_private.cleanup_rooms();');
  end if;
end;
$schedule$;

commit;
