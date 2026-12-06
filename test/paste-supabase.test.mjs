
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createPasteGateway } from '../lib/paste.mjs';
import { env, member, note, request, room } from './fixtures/paste-api.mjs';

const roomHash = createHash('sha256').update(room).digest('hex');

test('authorized room selects metadata only, supports cursor and ETag, and lazily loads a scoped body', async () => {
  const date = new Date().toISOString();
  const record = { id: note, subject: 'Memo', text_preview: 'cuplikan', text_bytes: 400,
    created_at: date, expires_at: new Date(Date.now() + 80_000).toISOString() };
  const calls = [];
  const handler = createPasteGateway({ env, fetchImpl: member(async (url, init) => {
    calls.push(url);
    assert.equal(init.headers.get('apikey'), env.SUPABASE_SECRET_KEY);
    assert.equal(url.searchParams.get('room_hash'), 'eq.' + roomHash);
    if (url.searchParams.has('id')) return Response.json([{ ...record, text: 'Isi lengkap' }]);
    assert.match(url.searchParams.get('select'), /text_preview,text_bytes/);
    assert(!url.searchParams.get('select').split(',').includes('text'));
    return Response.json(Array.from({ length: 21 }, (_, index) => ({ ...record, id: note.slice(0, -3) + String(index).padStart(3, '0') })));
  }) });
  const response = await handler(request('GET'));
  const body = await response.json();
  assert.equal(body.notes.length, 20);
  assert.equal(body.notes[0].preview, 'cuplikan');
  assert.equal(body.notes[0].text, undefined);
  assert(body.nextCursor);
  assert.equal((await handler(request('GET', '', undefined, { 'if-none-match': response.headers.get('etag') }))).status, 304);
  assert.equal((await handler(request('GET', '?cursor=' + body.nextCursor))).status, 200);
  assert.match(calls.at(-1).searchParams.get('and'), /created_at\.lt\./);
  const detail = await (await handler(request('GET', '/notes/' + note))).json();
  assert.equal(detail.note.text, 'Isi lengkap');
  assert.equal(calls.at(-1).searchParams.get('id'), 'eq.' + note);
});

test('text writes use UTF-8 size, validated TTL, scoped room digest and idempotency key', async () => {
  const handler = createPasteGateway({ env, fetchImpl: member(async (url, init) => {
    assert.equal(url.pathname, '/rest/v1/rpc/paste_write_once');
    const data = JSON.parse(init.body);
    assert.equal(data.p_room_hash, roomHash);
    assert.equal(data.p_id, note);
    assert.equal(Buffer.byteLength(data.p_text), 1_000_000);
    return Response.json({ note: { id: note } });
  }) });
  assert.equal((await handler(request('POST', '', { text: '🌿'.repeat(250_000), ttlSeconds: 600 }))).status, 201);
  assert.equal((await handler(request('POST', '', { text: '🌿'.repeat(250_001) }))).status, 413);
  assert.equal((await handler(request('POST', '', { text: 'valid', ttlSeconds: 42 }))).status, 400);
  assert.equal((await handler(request('POST', '', { text: 'valid' }, { 'idempotency-key': '' }))).status, 400);
});

test('revoked membership cannot read, write, delete or obtain an object URL', async () => {
  const gateway = createPasteGateway({ env, fetchImpl: member(() => assert.fail('cross-room note access'), { status: 404 }) });
  for (const [method,path] of [['GET',''],['GET','/notes/' + note],['POST',''],['DELETE','/notes/' + note],['GET','/files/' + note + '/download']]) {
    assert.equal((await gateway(request(method, path))).status, 404);
  }
});
