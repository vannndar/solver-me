import { createHash } from 'node:crypto';
import { supabaseConnection } from './paste-supabase-config.mjs';
import { removeStoredFiles } from './paste-files.mjs';

const errorResponse = (message, status, extra = {}) => Response.json({ error: { message } }, {
  status, headers: { 'cache-control': 'no-store', ...extra },
});

const notesEtag = (notes, codeActive) => `"${createHash('sha256').update(codeActive === false ? 'used-code:' : '').update(JSON.stringify(notes.map(note => [note.id, note.subject || '',
  note.expiresAt ?? Date.parse(note.expires_at), note.file?.name ?? note.file_name ?? null, note.file?.size ?? note.file_size ?? null,
  note.files ?? null]))).digest('hex').slice(0, 24)}"`;

function notesResponse(notes, headers) {
  // Stream each memo so a room with several large memos stays within the hosting response contract.
  const encoder = new TextEncoder();
  function* parts() {
    yield '{"notes":[';
    for (let index = 0; index < notes.length; index++) yield `${index ? ',' : ''}${JSON.stringify(notes[index])}`;
    yield `],"serverTime":${Date.now()}}`;
  }
  const iterator = parts();
  return new Response(new ReadableStream({ pull(controller) {
    const part = iterator.next();
    if (part.done) controller.close();
    else controller.enqueue(encoder.encode(part.value));
  }, cancel() { iterator.return(); } }), { headers: { ...headers, 'content-type': 'application/json; charset=utf-8' } });
}

export async function supabasePaste(request, { room, noteId, mutationId, compact = false, codeActive, env, fetchImpl }) {
  let connection;
  try {
    connection = supabaseConnection(env);
  } catch { return errorResponse('Papan teks sedang disiapkan. Coba lagi sebentar.', 503); }
  const { base, headers } = connection;

  const roomHash = createHash('sha256').update(room).digest('hex');
  const upstream = new URL('/rest/v1/paste_notes', base);
  const init = { method: request.method, headers, redirect: 'manual',
    signal: AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]) };

  if (request.method === 'POST') {
    const bytes = await request.arrayBuffer();
    if (bytes.byteLength > 4_000_000) return errorResponse('Teks terlalu panjang. Maksimal 1 MB.', 413);
    let body;
    try { body = JSON.parse(new TextDecoder().decode(bytes)); }
    catch { return errorResponse('Format teks tidak valid.', 400); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return errorResponse('Format teks tidak valid.', 400);
    if (typeof body.text !== 'string' || !body.text.trim() || body.text.includes('\0')) return errorResponse('Masukkan teks yang valid.', 400);
    if (Buffer.byteLength(body.text, 'utf8') > 1_000_000) return errorResponse('Teks terlalu panjang. Maksimal 1 MB.', 413);
    const subject = body.subject ?? '';
    if (typeof subject !== 'string' || [...subject.trim()].length > 120) return errorResponse('Subject maksimal 120 karakter.', 400);
    const ttl = body.ttlSeconds ?? 3600;
    if (![600, 3600, 14400, 86400].includes(ttl)) return errorResponse('Masa berlaku tidak valid.', 400);
    upstream.pathname = '/rest/v1/rpc/' + (mutationId ? 'paste_write_once' : 'paste_note_add');
    headers.set('content-type', 'application/json');
    init.body = JSON.stringify({ p_room_hash: roomHash, p_text: body.text, p_ttl_seconds: ttl, p_subject: subject.trim(),
      ...(mutationId && { p_id: mutationId }) });
  } else {
    upstream.searchParams.set('room_hash', `eq.${roomHash}`);
    upstream.searchParams.set('memo_id', 'is.null');
    if (request.method === 'DELETE') {
      upstream.searchParams.set('id', `eq.${noteId}`);
    } else {
      const textColumns = compact && !noteId ? 'text_preview,text_bytes' : 'text';
      upstream.searchParams.set('select', 'id,subject,' + textColumns + ',created_at,expires_at,file_name,file_size,file_type,attachment_count');
      upstream.searchParams.set('or', '(file_status.is.null,file_status.eq.ready)');
      upstream.searchParams.set('expires_at', `gt.${new Date().toISOString()}`);
      upstream.searchParams.set('order', 'created_at.desc,id.desc');
      upstream.searchParams.set('limit', noteId ? '1' : compact ? '21' : '25');
      if (noteId) upstream.searchParams.set('id', 'eq.' + noteId);
      const cursor = new URL(request.url).searchParams.get('cursor');
      if (compact && !noteId && cursor) {
        const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
        const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|\+00:00))\|([a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/.exec(decoded);
        if (cursor.length > 100 || !match || !Number.isFinite(Date.parse(match[1]))) return errorResponse('Kursor memo tidak valid.', 400);
        const [, date, id] = match;
        upstream.searchParams.set('and', '(or(created_at.lt.' + date + ',and(created_at.eq.' + date + ',id.lt.' + id + ')))');
      }
    }
  }

  try {
    let storedFiles = [];
    if (request.method === 'DELETE') {
      const lookup = new URL(upstream);
      lookup.searchParams.set('select', 'id,memo_id,storage_path');
      lookup.searchParams.delete('id');
      lookup.searchParams.delete('memo_id');
      lookup.searchParams.set('or', '(id.eq.' + noteId + ',memo_id.eq.' + noteId + ')');
      const existing = await fetchImpl(lookup, { ...init, method: 'GET' });
      if (!existing.ok) { await existing.body?.cancel(); return errorResponse('File belum bisa dihapus. Coba lagi.', 502); }
      const files = await existing.json();
      if (files.some(file => file.id === noteId && !file.memo_id)) storedFiles = files.map(file => file.storage_path).filter(Boolean);
    }
    const previous = (request.headers.get('if-none-match') || '').split(',').map(tag => tag.trim().replace(/^W\//, ''));
    if (request.method === 'GET' && !compact && previous.some(Boolean)) {
      const metadataUrl = new URL(upstream);
      metadataUrl.searchParams.set('select', 'id,subject,created_at,expires_at,file_name,file_size,file_type');
      const metadata = await fetchImpl(metadataUrl, init);
      if (!metadata.ok) { await metadata.body?.cancel(); return errorResponse('Papan teks belum terhubung. Coba lagi sebentar.', 502); }
      const etag = notesEtag(await metadata.json());
      if (previous.includes(etag)) return new Response(null, { status: 304, headers: { 'cache-control': 'no-store', etag } });
    }
    const response = await fetchImpl(upstream, init);
    if (!response.ok) {
      await response.body?.cancel();
      return errorResponse('Papan teks belum terhubung. Coba lagi sebentar.', 502);
    }
    if (request.method === 'DELETE') {
      if (storedFiles.length) {
        try { await removeStoredFiles(storedFiles, { ...connection, fetchImpl }); } catch { /* The durable cleanup queue retries. */ }
      }
      return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
    }
    const payload = await response.json();
    if (request.method === 'POST') {
      if (payload.error) return errorResponse(payload.error.message, payload.status, payload.status === 429 ? { 'retry-after': '60' } : {});
      return Response.json(payload, { status: 201, headers: { 'cache-control': 'no-store' } });
    }
    const page = compact && !noteId ? payload.slice(0, 20) : payload;
    const groupIds = page.filter(note => note.attachment_count).map(note => note.id);
    let attachments = [];
    if (groupIds.length) {
      const filesUrl = new URL('/rest/v1/paste_notes', base);
      filesUrl.search = new URLSearchParams({ select: 'id,memo_id,file_name,file_size,file_type', room_hash: 'eq.' + roomHash,
        memo_id: 'in.(' + groupIds.join(',') + ')', file_status: 'eq.ready', order: 'attachment_index.asc' });
      const files = await fetchImpl(filesUrl, init);
      if (!files.ok) { await files.body?.cancel(); return errorResponse('Lampiran belum dapat dimuat.', 502); }
      attachments = await files.json();
    }
    const fileDetails = note => ({ name: note.file_name, size: note.file_size, type: note.file_type });
    const notes = page.map(note => ({ id: note.id, subject: note.subject || '',
      ...(compact && !noteId ? { preview: note.text_preview, bytes: note.text_bytes } : { text: note.text }),
      createdAt: Date.parse(note.created_at), expiresAt: Date.parse(note.expires_at),
      ...(note.file_name ? { file: fileDetails(note) } : {}),
      ...(note.attachment_count ? { files: [note, ...attachments.filter(file => file.memo_id === note.id)]
        .map(file => ({ id: file.id, ...fileDetails(file) })) } : {}) }));
    if (compact && noteId) return notes.length ? Response.json({ note: notes[0] }, { headers: { 'cache-control': 'no-store' } })
      : errorResponse('Memo tidak ditemukan atau sudah kedaluwarsa.', 404);
    const etag = notesEtag(notes, codeActive);
    const outgoing = { 'cache-control': 'no-store', etag };
    if (previous.includes(etag)) return new Response(null, { status: 304, headers: outgoing });
    if (compact) {
      const last = payload[19];
      const nextCursor = payload.length > 20 ? Buffer.from(last.created_at + '|' + last.id).toString('base64url') : null;
      return Response.json({ notes, nextCursor, serverTime: Date.now() }, { headers: outgoing });
    }
    return notesResponse(notes, outgoing);
  } catch { return errorResponse('Papan teks belum terhubung. Coba lagi sebentar.', 502); }
}
