begin;

alter table public.paste_notes
  drop constraint paste_notes_check,
  add constraint paste_notes_check check (
    expires_at - created_at in (interval '10 minutes', interval '1 hour', interval '4 hours', interval '24 hours')
  ),
  drop constraint paste_attachment_check,
  add constraint paste_attachment_check check (
    (file_status is null and storage_path is null and file_name is null and file_size is null and file_type is null
      and file_ttl_seconds is null and upload_deadline is null and upload_token_expires_at is null)
    or
    (file_status in ('pending','ready') and file_status is not null and file_name is not null
      and char_length(file_name) between 1 and 180 and file_size is not null and file_size between 1 and 5000000
      and file_type is not null and storage_path is not null and storage_path = room_hash || '/' || id::text
      and file_ttl_seconds is not null and file_ttl_seconds in (600,3600,14400,86400)
      and upload_deadline is not null and upload_token_expires_at is not null)
  ),
  add column memo_id uuid,
  add column attachment_index smallint,
  add column attachment_count smallint,
  add constraint paste_notes_id_room_unique unique (id,room_hash),
  add constraint paste_attachment_memo_fk foreign key (memo_id,room_hash)
    references public.paste_notes(id,room_hash) on delete cascade,
  add constraint paste_attachment_group_check check (
    (memo_id is null and attachment_index is null and
      (attachment_count is null or (attachment_count between 2 and 5 and file_status is not null)))
    or (memo_id is not null and memo_id <> id and attachment_count is null
      and attachment_index is not null and attachment_index between 2 and 5 and file_status is not null)
  );

create unique index paste_attachment_order on public.paste_notes (memo_id,attachment_index) where memo_id is not null;

create or replace function public.paste_note_add(
  p_room_hash text, p_text text, p_ttl_seconds integer, p_subject text
) returns jsonb
language plpgsql security invoker set search_path = ''
as $$
declare
  v_now timestamptz := statement_timestamp();
  v_note public.paste_notes%rowtype;
  v_subject text;
begin
  if p_room_hash is null or p_room_hash !~ '^[a-f0-9]{64}$' then
    return jsonb_build_object('status', 400, 'error', jsonb_build_object('message', 'Tautan ruang tidak valid.'));
  end if;
  if p_text is null or p_text !~ '[^[:space:]]' then
    return jsonb_build_object('status', 400, 'error', jsonb_build_object('message', 'Masukkan teks terlebih dahulu.'));
  end if;
  if octet_length(p_text) > 1000000 then
    return jsonb_build_object('status', 413, 'error', jsonb_build_object('message', 'Teks terlalu panjang. Maksimal 1 MB.'));
  end if;
  if p_ttl_seconds is null or p_ttl_seconds not in (600, 3600, 14400, 86400) then
    return jsonb_build_object('status', 400, 'error', jsonb_build_object('message', 'Masa berlaku tidak valid.'));
  end if;

  if p_subject is null or char_length(btrim(p_subject)) > 120 then
    return jsonb_build_object('status', 400, 'error', jsonb_build_object('message', 'Subject maksimal 120 karakter.'));
  end if;

  -- A transaction lock makes the room and total limits atomic.
  perform pg_advisory_xact_lock(75192034618);
  delete from public.paste_notes where expires_at <= v_now;
  delete from paste_private.rate_limits where window_started_at <= v_now - interval '1 minute';
  if exists (select 1 from paste_private.rate_limits where room_hash = p_room_hash and write_count >= 20) then
    return jsonb_build_object('status', 429, 'error', jsonb_build_object('message', 'Terlalu banyak kiriman. Tunggu sebentar.'));
  end if;
  if (select count(*) from public.paste_notes where room_hash = p_room_hash) >= 25 then
    return jsonb_build_object('status', 409, 'error', jsonb_build_object('message', 'Ruang penuh. Hapus salah satu teks terlebih dahulu.'));
  end if;
  if (select count(*) from public.paste_notes) >= 1000 then
    return jsonb_build_object('status', 503, 'error', jsonb_build_object('message', 'Papan teks sedang penuh. Coba lagi nanti.'));
  end if;

  v_subject := btrim(p_subject);
  if v_subject = '' then
    select 'Memo ' || (coalesce(max(substring(subject from '^Memo ([0-9]+)$')::numeric), 0) + 1)::text
      into v_subject from public.paste_notes where room_hash = p_room_hash and memo_id is null;
  end if;
  insert into public.paste_notes (room_hash, subject, text, created_at, expires_at)
    values (p_room_hash, v_subject, p_text, v_now, v_now + make_interval(secs => p_ttl_seconds))
    returning * into v_note;
  insert into paste_private.rate_limits (room_hash, window_started_at, write_count)
    values (p_room_hash, v_now, 1)
    on conflict (room_hash) do update set write_count = rate_limits.write_count + 1;
  return jsonb_build_object('note', jsonb_build_object(
    'id', v_note.id, 'subject', v_note.subject, 'text', v_note.text,
    'createdAt', floor(extract(epoch from v_note.created_at) * 1000)::bigint,
    'expiresAt', floor(extract(epoch from v_note.expires_at) * 1000)::bigint
  ));
end;
$$;

create function public.paste_batch_begin(
  p_room_hash text,p_id uuid,p_text text,p_ttl_seconds integer,p_subject text,p_files jsonb
) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  batch_id uuid;
  file jsonb;
  result jsonb;
  response jsonb;
  uploads jsonb := '[]';
  slot integer := 0;
begin
  if jsonb_typeof(p_files) is distinct from 'array' then
    return '{"status":400,"error":{"message":"Select two to five files."}}'::jsonb;
  end if;
  if p_id is null or jsonb_array_length(p_files) not between 2 and 5 then
    return '{"status":400,"error":{"message":"Select two to five files."}}'::jsonb;
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_room_hash || p_id::text || 'file', 0));
  select m.result into response from paste_private.mutations m
    where room_hash=p_room_hash and mutation_id=p_id and kind='file';
  if found then
    if response ? 'uploads' then return response; end if;
    return '{"status":409,"error":{"message":"This upload was already reserved."}}'::jsonb;
  end if;

  begin
    for file in select value from jsonb_array_elements(p_files) loop
      slot := slot + 1;
      result := public.paste_file_begin(p_room_hash,file->>'name',(file->>'size')::bigint,file->>'type',
        case when slot=1 then p_text else '' end,case when slot=1 then p_subject else 'Attachment' end,p_ttl_seconds);
      if result ? 'error' then raise exception 'Failed to reserve all attachments'; end if;
      if slot=1 then
        batch_id := (result->>'id')::uuid;
        update public.paste_notes set attachment_count=jsonb_array_length(p_files) where id=batch_id;
      else
        update public.paste_notes set memo_id=batch_id,attachment_index=slot where id=(result->>'id')::uuid;
      end if;
      uploads := uploads || jsonb_build_array(result || jsonb_build_object('type',file->>'type'));
    end loop;
    response := jsonb_build_object('id',batch_id,'uploads',uploads);
    insert into paste_private.mutations (room_hash,mutation_id,kind,result) values (p_room_hash,p_id,'file',response);
    return response;
  exception when raise_exception then
    if result ? 'error' then return result; end if;
    raise;
  end;
end;
$$;

create function public.paste_batch_complete(p_room_hash text,p_note_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  root public.paste_notes%rowtype;
  changed integer;
  now_at timestamptz := statement_timestamp();
begin
  select * into root from public.paste_notes where id=p_note_id and room_hash=p_room_hash
    and memo_id is null and attachment_count is not null and expires_at>now_at for update;
  if not found then return '{"status":404,"error":{"message":"Upload not found."}}'::jsonb; end if;
  if root.file_status='ready' then return jsonb_build_object('note',jsonb_build_object('id',p_note_id)); end if;
  begin
    update public.paste_notes set file_status='ready',created_at=now_at,expires_at=now_at+make_interval(secs=>file_ttl_seconds)
    where room_hash=p_room_hash and (id=p_note_id or memo_id=p_note_id)
      and file_status='pending' and upload_deadline>now_at and expires_at>now_at;
    get diagnostics changed=row_count;
    if changed<>root.attachment_count then raise exception 'Upload set expired'; end if;
  exception when raise_exception then
    return '{"status":409,"error":{"message":"The upload expired. Attach the files again."}}'::jsonb;
  end;
  return jsonb_build_object('note',jsonb_build_object('id',p_note_id));
end;
$$;

revoke all on function public.paste_batch_begin(text,uuid,text,integer,text,jsonb) from public, anon, authenticated;
revoke all on function public.paste_batch_complete(text,uuid) from public, anon, authenticated;
grant execute on function public.paste_batch_begin(text,uuid,text,integer,text,jsonb) to service_role;
grant execute on function public.paste_batch_complete(text,uuid) to service_role;

notify pgrst, 'reload schema';
commit;
