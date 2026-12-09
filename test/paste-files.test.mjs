
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createPasteGateway } from '../lib/paste.mjs';
import { env, member, note, request, room } from './fixtures/paste-api.mjs';

const hash = createHash('sha256').update(room).digest('hex');
const path = hash + '/' + note;
const metadata = { fileName: 'Tangkapan.png', fileSize: 8, text: '', ttlSeconds: 600 };

test('file reservation validates metadata and returns a same-origin scoped upload URL', async () => {
  let upstream = 0, hostile = false;
  let reservedInput;
  const gateway = createPasteGateway({ env, fetchImpl: member(async (url, init) => {
    upstream++;
    if (url.pathname.endsWith('/paste_write_once')) {
      reservedInput = JSON.parse(init.body);
      assert.equal(reservedInput.p_room_hash, hash);
      return Response.json({ id: note, storage_path: path });
    }
    assert.match(url.pathname, /object\/upload\/sign\/paste-files/);
    return Response.json({ url: hostile ? 'https://other.example/upload' : '/object/upload/sign/paste-files/' + path + '?token=opaque' });
  }) });
  for (const [body, status] of [[{ ...metadata, fileName: '../x.png' }, 400],
    [{ ...metadata, fileSize: 10_000_001 }, 413], [null, 400]]) {
    assert.equal((await gateway(request('POST', '/files', body))).status, status);
  }
  assert.equal(upstream, 0);
  const upload = await gateway(request('POST', '/files', metadata));
  assert.equal(upload.status, 201);
  const value = await upload.json();
  assert.equal(value.contentType, 'image/png');
  assert.equal(new URL(value.uploadUrl).origin, env.SUPABASE_URL);
  assert.doesNotMatch(JSON.stringify(value), /sb_secret/);
  for (const name of ['backup.ZIP', 'archive.rar', 'setup.exe', 'app.apk', 'data.json', 'schema.sql', 'video.mp4',
    'data.unknown', 'README', 'pdf', 'file.constructor', 'test.html', ' cafe\u0301.html ']) {
    const response = await gateway(request('POST', '/files', { ...metadata, fileName: name, fileSize: 10_000_000 }));
    assert.equal(response.status, 201, name);
    assert.equal(reservedInput.p_file_name, name);
    assert.equal(reservedInput.p_file_size, 10_000_000);
    assert.equal(reservedInput.p_file_type, 'application/octet-stream');
    assert.equal((await response.json()).contentType, 'application/octet-stream');
  }
  hostile = true;
  assert.equal((await gateway(request('POST', '/files', metadata))).status, 502);
});

test('file completion validates actual size, content type and image signature; ready files use bounded private links', async () => {
  const expires = new Date(Date.now() + 100_000).toISOString();
  const row = { id: note, file_name: metadata.fileName, file_size: 8, file_type: 'image/png',
    storage_path: path, file_status: 'pending', expires_at: expires, upload_deadline: expires };
  let valid = false, size = 7, mimetype = 'image/png';
  const gateway = createPasteGateway({ env, fetchImpl: member(async (url, init) => {
    if (url.pathname.endsWith('/paste_notes')) {
      assert.equal(url.searchParams.get('room_hash'), 'eq.' + hash);
      return Response.json([row]);
    }
    if (url.pathname.includes('/object/info/')) return Response.json({ metadata: { size, mimetype } });
    if (url.pathname.includes('/object/sign/')) {
      assert(JSON.parse(init.body).expiresIn <= 40);
      return Response.json({ signedURL: '/object/sign/paste-files/' + path + '?token=opaque' });
    }
    if (url.pathname.includes('/object/paste-files/')) {
      assert.equal(init.headers.get('range'), 'bytes=0-15');
      return new Response(valid ? Buffer.from('89504e470d0a1a0a', 'hex') : 'fake-png');
    }
    assert(url.pathname.endsWith('/paste_file_complete'));
    row.file_status = 'ready';
    return Response.json({ note: { id: note } });
  }) });
  const complete = () => gateway(request('POST', '/files/' + note + '/complete'));
  assert.equal((await gateway(request('GET', '/files/' + note + '/download'))).status, 404);
  assert.equal((await complete()).status, 400);
  size = 8; mimetype = 'application/pdf';
  assert.equal((await complete()).status, 400);
  mimetype = 'image/png';
  assert.equal((await complete()).status, 400);
  valid = true;
  assert.equal((await complete()).status, 200);
  assert.equal((await complete()).status, 200);
  const response = await gateway(request('GET', '/files/' + note + '/download'));
  assert.equal(response.status, 200);
  assert.equal(new URL((await response.json()).url).searchParams.get('download'), metadata.fileName);
});

test('one memo reserves and verifies multiple attachments before becoming ready', async () => {
  const child = '23456789-2345-4234-8234-23456789abcd';
  const second = hash + '/' + child;
  const expires = new Date(Date.now() + 100_000).toISOString();
  const rows = [
    { id: note, storage_path: path, memo_id: null, attachment_count: 2 },
    { id: child, storage_path: second, memo_id: note },
  ].map(row => ({ ...row, file_size: 3, file_type: 'text/plain', file_status: 'pending',
    expires_at: expires, upload_deadline: expires }));
  let fileSize = 2, completed = 0;
  const gateway = createPasteGateway({ env, fetchImpl: member(async (url, init) => {
    if (url.pathname.endsWith('/paste_batch_begin')) {
      const input = JSON.parse(init.body);
      assert.equal(input.p_ttl_seconds, 14400);
      assert.deepEqual(input.p_files.map(file => file.name), ['a.txt','b.txt']);
      return Response.json({ id: note, uploads: [{ storage_path: path }, { storage_path: second }] });
    }
    if (url.pathname.includes('/object/upload/sign/')) return Response.json({ url: url.pathname + '?token=opaque' });
    if (url.pathname.endsWith('/paste_notes')) return Response.json(url.searchParams.has('memo_id') ? [rows[1]]
      : url.searchParams.get('id') === 'eq.' + child ? [rows[1]] : [rows[0]]);
    if (url.pathname.includes('/object/info/')) return Response.json({ metadata: { size: url.pathname.endsWith(child) ? fileSize : 3 } });
    assert(url.pathname.endsWith('/paste_batch_complete'));
    completed++;
    return Response.json({ note: { id: note } });
  }) });
  const reserved = await gateway(request('POST','/files',{ ttlSeconds: 14400, text: 'One memo',
    files: [{ fileName: 'a.txt', fileSize: 3 }, { fileName: 'b.txt', fileSize: 3 }] }));
  assert.equal(reserved.status,201);
  const batch = await reserved.json();
  assert.equal(batch.noteId,note);
  assert.equal(batch.uploads.length,2);
  assert.equal((await gateway(request('POST','/files/' + child + '/complete'))).status,404);
  assert.equal((await gateway(request('POST','/files/' + note + '/complete'))).status,400);
  assert.equal(completed,0);
  fileSize = 3;
  assert.equal((await gateway(request('POST','/files/' + note + '/complete'))).status,200);
  assert.equal(completed,1);
});
