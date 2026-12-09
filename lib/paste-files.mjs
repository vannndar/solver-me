import { createHash } from 'node:crypto';
import { extname } from 'node:path';
import { supabaseConnection } from './paste-supabase-config.mjs';

export const MAX_FILE_BYTES = 10_000_000;
export const FILE_TYPES = {
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  pdf: 'application/pdf', txt: 'text/plain', csv: 'text/csv', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  webp: 'image/webp', gif: 'image/gif',
};
const BUCKET = 'paste-files';
const json = (value, status = 200) => Response.json(value, { status, headers: { 'cache-control': 'no-store' } });
const error = (message, status) => json({ error: { message } }, status);

export async function removeStoredFiles(paths, { base, headers, fetchImpl = fetch }) {
  const response = await fetchImpl(new URL(`/storage/v1/object/${BUCKET}`, base), {
    method: 'DELETE', headers: new Headers([...headers, ['content-type', 'application/json']]),
    body: JSON.stringify({ prefixes: paths }), redirect: 'manual', signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error('Storage deletion failed');
  await response.body?.cancel();
}

const binarySignature = {
  'image/png': bytes => bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')),
  'image/jpeg': bytes => bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')),
  'image/gif': bytes => ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString()),
  'image/webp': bytes => bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP',
  'application/pdf': bytes => bytes.subarray(0, 5).toString() === '%PDF-',
};
const zipSignature = bytes => bytes.subarray(0, 4).equals(Buffer.from('504b0304', 'hex'));
const oleSignature = bytes => bytes.subarray(0, 8).equals(Buffer.from('d0cf11e0a1b11ae1', 'hex'));
const fileColumns = 'id,file_name,file_size,file_type,storage_path,file_status,expires_at,upload_deadline,memo_id,attachment_count';

export async function supabaseFiles(request, { room, roomExpiresAt = Infinity, mutationId, noteId, action, env, fetchImpl }) {
  let connection;
  try { connection = supabaseConnection(env); }
  catch { return error('Penyimpanan file belum dikonfigurasi.', 503); }
  const { base, headers } = connection;
  const roomHash = createHash('sha256').update(room).digest('hex');
  const call = async (path, method = 'GET', body) => {
    const outgoing = new Headers(headers);
    if (body !== undefined) outgoing.set('content-type', 'application/json');
    const response = await fetchImpl(new URL(path, base), { method, headers: outgoing, redirect: 'manual',
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(20_000)]),
    });
    if (!response.ok) { await response.body?.cancel(); throw new Error('File service request failed'); }
    return response.status === 204 ? null : response.json();
  };
  const rpc = (name, body) => call(`/rest/v1/rpc/${name}`, 'POST', body);
  const scopedNote = async () => {
    const query = new URLSearchParams({ select: fileColumns,
      id: `eq.${noteId}`, room_hash: `eq.${roomHash}`, expires_at: `gt.${new Date().toISOString()}`, limit: '1' });
    return (await call(`/rest/v1/paste_notes?${query}`))[0];
  };
  const signedUrl = (value, expected) => {
    const url = new URL(value.startsWith('/object/') ? `/storage/v1${value}` : value, base);
    if (url.origin !== base.origin || url.pathname !== expected || url.username || url.password) throw new Error('Invalid signed URL');
    return url;
  };
  let reservation;
  try {
    if (!noteId) {
      const bytes = await request.arrayBuffer();
      if (bytes.byteLength > 4_000_000) return error('Teks terlalu panjang. Maksimal 1 MB.', 413);
      let body;
      try { body = JSON.parse(new TextDecoder().decode(bytes)); } catch { return error('Data file tidak valid.', 400); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return error('Data file tidak valid.', 400);
      const batch = body.files !== undefined;
      if (batch && (!mutationId || !Array.isArray(body.files) || body.files.length < 2 || body.files.length > 5)) {
        return error('Select two to five files.', 400);
      }
      const attachments = [];
      for (const file of batch ? body.files : [body]) {
        const name = typeof file?.fileName === 'string' ? file.fileName : '';
        if (!name.trim() || [...name].length > 180 || /[\x00-\x1f\x7f/\\]/.test(name)) return error('Nama file tidak valid. Maksimal 180 karakter.', 400);
        const extension = extname(name).slice(1).toLowerCase();
        const type = Object.hasOwn(FILE_TYPES, extension) ? FILE_TYPES[extension] : 'application/octet-stream';
        const size = file.fileSize;
        if (!Number.isSafeInteger(size) || size < 1 || size > MAX_FILE_BYTES) return error('Ukuran file harus antara 1 byte dan 10 MB.', 413);
        attachments.push({ name, type, size });
      }
      const text = body.text ?? '', subject = body.subject ?? '', ttl = body.ttlSeconds ?? 3600;
      if (typeof text !== 'string' || text.includes('\0')) return error('Teks tidak valid.', 400);
      if (Buffer.byteLength(text, 'utf8') > 1_000_000) return error('Teks terlalu panjang. Maksimal 1 MB.', 413);
      if (typeof subject !== 'string' || [...subject.trim()].length > 120) return error('Subject maksimal 120 karakter.', 400);
      if (![600, 3600, 14400, 86400].includes(ttl)) return error('Masa berlaku tidak valid.', 400);
      const fields = { p_room_hash: roomHash, p_text: text, p_subject: subject.trim(), p_ttl_seconds: ttl };
      const [{ name, size, type }] = attachments;
      const result = batch ? await rpc('paste_batch_begin', { ...fields, p_id: mutationId, p_files: attachments })
        : mutationId
          ? await rpc('paste_write_once', { ...fields, p_id: mutationId, p_file_name: name, p_file_size: size, p_file_type: type })
          : await rpc('paste_file_begin', { ...fields, p_name: name, p_size: size, p_type: type });
      if (result.error) return error(result.error.message, result.status);
      reservation = result;
      if (batch ? result.uploads?.length !== attachments.length : !result.storage_path) return error('Invalid upload reservation.', 409);
      const uploads = await Promise.all((batch ? result.uploads : [result]).map(async (file, index) => {
        const uploadPath = `/storage/v1/object/upload/sign/${BUCKET}/${file.storage_path}`;
        const signed = await call(uploadPath, 'POST', { upsert: false });
        return { uploadUrl: signedUrl(signed.url, uploadPath).href, contentType: attachments[index].type };
      }));
      return json({ noteId: result.id, ...(batch ? { uploads } : uploads[0]) }, 201);
    }

    const note = await scopedNote();
    if (!note?.storage_path) return error('File tidak ditemukan atau sudah kedaluwarsa.', 404);
    if (action === 'complete') {
      if (note.memo_id) return error('Upload set not found.', 404);
      if (note.file_status === 'ready') return json({ note: { id: note.id } });
      if (note.file_status !== 'pending' || Date.parse(note.upload_deadline) <= Date.now()) return error('Unggahan sudah berakhir. Pilih file dan coba lagi.', 409);
      const files = [note];
      if (note.attachment_count) {
        const query = new URLSearchParams({ select: fileColumns, memo_id: 'eq.' + note.id, room_hash: 'eq.' + roomHash });
        files.push(...await call('/rest/v1/paste_notes?' + query));
        if (files.length !== note.attachment_count || files.some(file => file.file_status !== 'pending' ||
          Date.parse(file.upload_deadline) <= Date.now())) return error('The upload expired. Attach the files again.', 409);
      }
      const checks = await Promise.all(files.map(verifyUploaded));
      const failed = checks.find(Boolean);
      if (failed) return failed;
      const result = await rpc(note.attachment_count ? 'paste_batch_complete' : 'paste_file_complete', { p_room_hash: roomHash, p_note_id: note.id });
      if (result.error) return error(result.error.message, result.status);
      return json({ note: result.note });
    }
    if (note.file_status !== 'ready') return error('File belum selesai diunggah.', 404);
    const expiresIn = Math.min(60, Math.floor((Math.min(roomExpiresAt, Date.parse(note.expires_at)) - Date.now()) / 1000));
    if (expiresIn < 1) return error('File sudah kedaluwarsa.', 404);
    const downloadPath = `/storage/v1/object/sign/${BUCKET}/${note.storage_path}`;
    const signed = await call(downloadPath, 'POST', { expiresIn });
    const url = signedUrl(signed.signedURL ?? signed.signedUrl, downloadPath);
    url.searchParams.set('download', note.file_name);
    return json({ url: url.href, fileName: note.file_name, expiresIn });
  } catch {
    if (reservation && !mutationId) {
      try { await call(`/rest/v1/paste_notes?id=eq.${reservation.id}&room_hash=eq.${roomHash}`, 'DELETE'); } catch { /* Expiry cleanup will retry. */ }
    }
    return error('Layanan file belum terhubung. Coba lagi sebentar.', 502);
  }

  async function verifyUploaded(note) {
    const info = await call(`/storage/v1/object/info/${BUCKET}/${note.storage_path}`);
    const actualSize = Number(info.metadata?.size ?? info.size);
    if (actualSize !== note.file_size || actualSize > MAX_FILE_BYTES) return error('Ukuran file tidak cocok. Unggah ulang file.', 400);
    const declared = info.metadata?.mimetype?.split(';')[0];
    if (declared && declared !== note.file_type) return error('Tipe file tidak cocok.', 400);
    const verifySignature = binarySignature[note.file_type] ||
      (note.file_type.startsWith('application/vnd.openxmlformats-officedocument.') ? zipSignature :
        [FILE_TYPES.doc,FILE_TYPES.xls,FILE_TYPES.ppt].includes(note.file_type) ? oleSignature : null);
    if (Number.isFinite(roomExpiresAt) && verifySignature) {
      const reading = new Headers(headers);
      reading.set('range', 'bytes=0-15');
      const sample = await fetchImpl(new URL('/storage/v1/object/' + BUCKET + '/' + note.storage_path, base), {
        headers: reading, redirect: 'error', signal: AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]),
      });
      if (!sample.ok || !sample.body) { await sample.body?.cancel(); return error('Isi file belum dapat diperiksa.', 502); }
      const reader = sample.body.getReader();
      const prefix = Buffer.alloc(16);
      let length = 0;
      try {
        while (length < prefix.length) {
          const { value, done } = await reader.read();
          if (done) break;
          length += Buffer.from(value).copy(prefix, length);
        }
      } finally { await reader.cancel().catch(() => {}); }
      if (!verifySignature(prefix.subarray(0, length))) return error('Isi file tidak sesuai dengan formatnya.', 400);
    }
    return null;
  }
}
