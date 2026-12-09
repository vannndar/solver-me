begin;

update storage.buckets
set file_size_limit = 10000000, allowed_mime_types = null
where id = 'paste-files';

alter table public.paste_notes
  drop constraint paste_attachment_check,
  add constraint paste_attachment_check check (
    (file_status is null and storage_path is null and file_name is null and file_size is null and file_type is null
      and file_ttl_seconds is null and upload_deadline is null and upload_token_expires_at is null)
    or
    (file_status in ('pending','ready') and file_status is not null and file_name is not null
      and char_length(file_name) between 1 and 180 and file_size is not null and file_size between 1 and 10000000
      and file_type is not null and storage_path is not null and storage_path = room_hash || '/' || id::text
      and file_ttl_seconds is not null and file_ttl_seconds in (600,3600,14400,86400)
      and upload_deadline is not null and upload_token_expires_at is not null)
  );

create or replace function public.paste_file_begin(p_room_hash text,p_name text,p_size bigint,p_type text,
  p_text text,p_subject text,p_ttl_seconds integer) returns jsonb
language plpgsql security invoker set search_path='' as $$
declare
  result jsonb;
  note_id uuid;
  object_path text;
  max_file_bytes constant bigint := 10000000;
begin
  if p_name is null or char_length(p_name) not between 1 and 180 or p_name ~ '[[:cntrl:]/\\]' then
    return jsonb_build_object('status',400,'error',jsonb_build_object('message','Nama file tidak valid.'));
  end if;
  if p_size is null or p_size not between 1 and max_file_bytes then
    return jsonb_build_object('status',413,'error',jsonb_build_object('message','Maksimal 10 MB per file.'));
  end if;
  if p_text is null or octet_length(p_text)>1000000 then
    return jsonb_build_object('status',413,'error',jsonb_build_object('message','Maksimal 1 MB per teks.'));
  end if;
  if p_type is null or btrim(p_type) = '' then
    return jsonb_build_object('status',400,'error',jsonb_build_object('message','Tipe file tidak valid.'));
  end if;
  perform pg_advisory_xact_lock(75192034618);
  delete from public.paste_notes where expires_at<=statement_timestamp();
  -- Reserve the full upload allowance until finalization, even if a smaller size was declared.
  if (select coalesce(sum(case when file_status='pending' then max_file_bytes else file_size end),0)
      from public.paste_notes where storage_path is not null)+max_file_bytes>250000000 then
    return jsonb_build_object('status',503,'error',jsonb_build_object('message','Penyimpanan file sedang penuh.'));
  end if;
  result:=public.paste_note_add(p_room_hash,case when p_text ~ '[^[:space:]]' then p_text else 'Lampiran' end,p_ttl_seconds,p_subject);
  if result ? 'error' then return result; end if;
  note_id:=(result#>>'{note,id}')::uuid;
  object_path:=p_room_hash||'/'||note_id::text;
  update public.paste_notes set text=p_text,file_name=p_name,file_size=p_size,file_type=p_type,
    storage_path=object_path,file_status='pending',file_ttl_seconds=p_ttl_seconds,
    upload_deadline=statement_timestamp()+interval '10 minutes',
    upload_token_expires_at=statement_timestamp()+interval '2 hours'
    where id=note_id;
  return jsonb_build_object('id',note_id,'storage_path',object_path);
end;
$$;

notify pgrst,'reload schema';
commit;
