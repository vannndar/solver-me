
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
  const gateway = createPasteGateway({ env, fetchImpl: member(async (url, init) => {
    upstream++;
    if (url.pathname.endsWith('/paste_write_once')) {
      assert.equal(JSON.parse(init.body).p_room_hash, hash);
      return Response.json({ id: note, storage_path: path });
    }
    assert.match(url.pathname, /object\/upload\/sign\/paste-files/);
    return Response.json({ url: hostile ? 'https://other.example/upload' : '/object/upload/sign/paste-files/' + path + '?token=opaque' });
  }) });
  for (const [body, status] of [[{ ...metadata, fileName: '../x.png' }, 400],
    [{ ...metadata, fileName: 'test.html' }, 400], [{ ...metadata, fileSize: 5_000_001 }, 413], [null, 400]]) {
    assert.equal((await gateway(request('POST', '/files', body))).status, status);
  }
  assert.equal(upstream, 0);
  const upload = await gateway(request('POST', '/files', metadata));
  assert.equal(upload.status, 201);
  const value = await upload.json();
  assert.equal(new URL(value.uploadUrl).origin, env.SUPABASE_URL);
  assert.doesNotMatch(JSON.stringify(value), /sb_secret/);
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
