import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { capability, env, note, origin, request, room } from './fixtures/paste-api.mjs';
import { PasteStore } from '../clipboard/store.mjs';
import { createPasteGateway } from '../lib/paste.mjs';

const roomA = '012345';
const roomB = 'ABCDEFGHIJKLMNOPQRSTUV';

test('SQLite paste store isolates rooms, enforces limits, and expires content', () => {
  let now = Date.now();
  const store = new PasteStore(':memory:', { now: () => now, maxPerRoom: 2 });
  try {
    const first = store.add(roomA, 'temporary note', 600);
    store.add(roomB, 'other room', 3600);
    assert.equal(store.list(roomA).length, 1);
    store.remove(roomB, first.id);
    assert.equal(store.list(roomA).length, 1, 'a different room must not delete this note');
    assert.equal(store.list(roomB)[0].text, 'other room');
    store.add(roomA, 'second', 600);
    assert.throws(() => store.add(roomA, 'third'), /Ruang penuh/);
    assert.throws(() => store.add(roomA, 'x'.repeat(1_000_001)), /1 MB/);
    assert.throws(() => store.add(roomA, 'bad ttl', 2), /Masa berlaku/);
    assert.throws(() => store.list('../another-room'), /tidak valid/);
    for (const value of ['12345', '1234567', 'abcdef', '123 456']) {
      assert.throws(() => store.list(value), /tidak valid/);
    }
    now += 600_001;
    assert.equal(store.list(roomA).length, 0);
    assert.equal(store.list(roomB).length, 1);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM notes').get().n, 1);
    assert.notEqual(store.db.prepare('SELECT room_hash FROM notes').get().room_hash, roomB);
  } finally { store.close(); }
});

test('SQLite keeps unexpired content across a backend restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-paste-test-'));
  const path = join(dir, 'paste.sqlite');
  let store = new PasteStore(path);
  try {
    store.add(roomA, 'survives restart');
    store.close();
    store = new PasteStore(path);
    assert.equal(store.list(roomA)[0].text, 'survives restart');
  } finally {
    store.close();
    unlinkSync(path);
    rmdirSync(dir);
  }
});

test('old short and long links cannot read notes or files directly', async () => {
  const gateway = createPasteGateway({ env, fetchImpl: () => assert.fail('legacy request reached the database') });
  for (const value of [roomA, roomB]) for (const suffix of ['', '/notes/' + note, '/files/' + note + '/download']) {
    assert.equal((await gateway(request('GET', suffix, undefined, { 'x-paste-room': value }))).status, 410);
  }
  assert.equal((await gateway(request('GET', '', undefined, { 'x-paste-capability': '' }))).status, 404);
  assert.equal((await gateway(request('GET', '', undefined, { origin: 'https://other.example' }))).status, 403);
});

test('pairing and exchange use hashed secrets, fresh random membership, and server-side rate limits', async () => {
  const operations = [];
  const gateway = createPasteGateway({ env, fetchImpl: async (url, init) => {
    assert.equal(init.headers.get('apikey'), env.SUPABASE_SECRET_KEY);
    const input = JSON.parse(init.body);
    assert.equal(url.pathname, '/rest/v1/rpc/' + (input.p_seed ? 'paste_room_display_code' : 'paste_room_action'));
    operations.push(input);
    assert.match(input.p_ip_hash, /^[a-f0-9]{64}$/);
    for (const value of [input.p_token_hash,input.p_new_hash,input.p_pair_hash].filter(Boolean)) assert.match(value, /^[a-f0-9]{64}$/);
    if (input.p_action === 'pair' && operations.filter(item => item.p_action === 'pair').length > 1) return Response.json({ status: 429 });
    return Response.json({ roomId: input.p_room_id || room, expiresAt: new Date(Date.now() + 100_000).toISOString(),
      ...(input.p_seed && { pairingSeed: input.p_seed }) });
  } });
  const created = await (await gateway(request('POST', '/rooms'))).json();
  assert.match(created.capability, /^[\w-]{43}$/);
  assert.match(created.pairingCode, /^\d{6}$/);
  assert.equal(created.pairingSeed, undefined);
  const joined = await (await gateway(request('POST', '/pair', { code: created.pairingCode }))).json();
  assert.notEqual(joined.capability, created.capability);
  const limited = await gateway(request('POST', '/pair', { code: created.pairingCode }));
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '300');
  const shared = await (await gateway(request('POST', '/rooms/' + room + '/share'))).json();
  await gateway(request('POST', '/exchange', { exchangeToken: shared.exchangeToken }));
  assert(!JSON.stringify(operations).includes(created.capability));
  assert(!JSON.stringify(operations).includes(shared.exchangeToken));
});

test('switching rooms clears authorized drafts and rejects late responses from the old room', async () => {
  const html = readFileSync(new URL('../web/paste.html', import.meta.url), 'utf8');
  const source = readFileSync(new URL('../web/paste.mjs', import.meta.url), 'utf8');
  const dom = new JSDOM(html, { url: origin + '/paste', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom, get = id => window.document.getElementById(id);
  const waits = [];
  window.TextEncoder = TextEncoder;
  window.Headers = Headers;
  window.AbortController = AbortController;
  window.AbortSignal = AbortSignal;
  window.confirm = () => true;
  window.sessionStorage.setItem('solver-paste-room', JSON.stringify({ roomId: room, capability,
    expiresAt: new Date(Date.now() + 60_000).toISOString() }));
  window.fetch = async (path, init) => {
    if (init.method === 'POST' && path === '/api/paste') {
      return new Promise(resolve => waits.push({ init, resolve }));
    }
    return Response.json({ notes: [] });
  };
  const submit = id => get(id).dispatchEvent(new window.Event('submit', { cancelable: true }));
  try {
    window.eval(source);
    get('pasteInput').value = 'Ruang A';
    get('pasteSubject').value = 'A';
    submit('pasteForm');
    assert.equal(waits.length, 1);
    get('leaveRoom').click();
    assert.equal(get('pasteInput').value, '');
    assert.equal(get('pasteSubject').value, '');
    assert.equal(waits[0].init.signal.aborted, true);
    waits[0].resolve(Response.json({ note: { id: note } }));
    await new Promise(setImmediate);
    assert.doesNotMatch(get('pasteNotice').textContent, /terkirim/);
    assert.equal(window.sessionStorage.getItem('solver-paste-room'), null);
  } finally {
    window.dispatchEvent(new window.Event('pagehide'));
    window.close();
  }
});

test('the file picker sends five 10 MB files directly and downloads an extensionless file as an attachment', async () => {
  const html = readFileSync(new URL('../web/paste.html', import.meta.url), 'utf8');
  const source = readFileSync(new URL('../web/paste.mjs', import.meta.url), 'utf8');
  const dom = new JSDOM(html, { url: origin + '/paste', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom, get = id => window.document.getElementById(id);
  Object.assign(window, { TextEncoder, Headers, AbortController, AbortSignal });
  const expiresAt = Date.now() + 60_000;
  window.sessionStorage.setItem('solver-paste-room', JSON.stringify({ roomId: room, capability,
    expiresAt: new Date(expiresAt).toISOString() }));

  const bytes = Buffer.alloc(10_000_000, 0xa5);
  bytes[0] = 0;
  bytes[bytes.length - 1] = 0xff;
  const names = ['README', 'backup.zip', 'app.apk', 'video.mp4', 'data.unknown'];
  const files = names.map(name => new File([bytes], name));
  const attachments = files.map(file => ({ fileName: file.name, fileSize: file.size }));
  const storageUrl = 'https://test-project.supabase.co/object/';
  const type = 'application/octet-stream';
  const uploaded = new Map();
  let completed = false;
  let download;
  window.HTMLAnchorElement.prototype.click = function () {
    download = { url: new URL(this.href), name: this.download };
  };
  window.fetch = async (path, init) => {
    if (path.startsWith(storageUrl)) {
      assert.equal(init.method, 'PUT');
      assert.equal(init.headers['content-type'], type);
      uploaded.set(path, init.body);
      return new Response(null, { status: 200 });
    }
    if (path === '/api/paste/files') {
      assert.deepEqual(JSON.parse(init.body).files, attachments);
      return Response.json({ noteId: note, uploads: files.map((_, index) => ({
        uploadUrl: storageUrl + index, contentType: type,
      })) });
    }
    if (path.endsWith('/complete')) {
      assert.equal(uploaded.size, files.length);
      completed = true;
      return Response.json({ note: { id: note } });
    }
    if (path === '/api/paste/files/0/download') return Response.json({
      url: storageUrl + '0?download=README', fileName: 'README',
    });
    const listedFiles = files.map((file, index) => ({ id: String(index), name: file.name, size: file.size }));
    return Response.json({ notes: completed ? [{ id: note, expiresAt, files: listedFiles }] : [] });
  };

  try {
    window.eval(source);
    const picker = get('pasteFile');
    assert.equal(picker.hasAttribute('accept'), false);
    Object.defineProperty(picker, 'files', { value: [
      new File([bytes, new Uint8Array(1)], 'too-large.bin'), ...files, new File(['sixth'], 'extra'),
    ] });
    picker.dispatchEvent(new window.Event('change'));
    assert.equal(get('selectedFiles').children.length, 5);
    assert.match(get('pasteNotice').textContent, /10 MB/);
    get('pasteForm').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await new Promise(setImmediate);
    assert.equal(get('pasteNotice').textContent, 'Memo sent.');
    assert.deepEqual([...uploaded.values()], files);

    window.document.querySelector('[aria-label="Download README"]').click();
    await new Promise(setImmediate);
    assert.equal(download.name, 'README');
    assert.equal(download.url.searchParams.get('download'), 'README');
    const downloaded = new Response(uploaded.get(download.url.origin + download.url.pathname));
    assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), bytes);
  } finally {
    window.dispatchEvent(new window.Event('pagehide'));
    window.close();
  }
});

test('a connected laptop shows a six-digit code and refreshes used codes automatically', async () => {
  const html = readFileSync(new URL('../web/paste.html', import.meta.url), 'utf8');
  const source = readFileSync(new URL('../web/paste.mjs', import.meta.url), 'utf8');
  const dom = new JSDOM(html, { url: origin + '/paste', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom, get = id => window.document.getElementById(id);
  const codes = ['012345', '067890'];
  let issued = 0;
  window.TextEncoder = TextEncoder;
  window.Headers = Headers;
  window.AbortController = AbortController;
  window.AbortSignal = AbortSignal;
  window.sessionStorage.setItem('solver-paste-room', JSON.stringify({ roomId: room, capability, owner: false,
    joinedCode: '012000', expiresAt: new Date(Date.now() + 60_000).toISOString() }));
  window.fetch = async (path, init) => {
    if (path.endsWith('/new-code')) {
      assert.equal(init.headers.get('x-paste-capability'), capability);
      return Response.json({ pairingCode: codes[issued++], pairingExpiresAt: new Date(Date.now() + 30_000).toISOString() });
    }
    if (init.headers.has('x-paste-pair-code')) {
      assert.equal(init.headers.get('x-paste-pair-code'), codes[0]);
      return new Response(null, { status: 304, headers: { 'x-paste-code-active': '0' } });
    }
    return Response.json({ notes: [] });
  };
  try {
    window.eval(source);
    await new Promise(setImmediate);
    assert.equal(get('copyCode').hidden, false);
    assert.equal(get('pairingCode').textContent, codes[0]);
    get('refreshPaste').click();
    await new Promise(setImmediate);
    assert.equal(get('pairingCode').textContent, codes[1]);
    assert.equal(JSON.parse(window.sessionStorage.getItem('solver-paste-room')).pairingCode, codes[1]);
  } finally {
    window.dispatchEvent(new window.Event('pagehide'));
    window.close();
  }
});

test('a consumed pairing code changes the memo list ETag even when memos stay the same', async () => {
  let active = true;
  const gateway = createPasteGateway({ env, fetchImpl: async (url, init) => {
    if (url.pathname.endsWith('/paste_room_action')) {
      assert.match(JSON.parse(init.body).p_pair_hash, /^[a-f0-9]{64}$/);
      return Response.json({ roomId: room, expiresAt: new Date(Date.now() + 60_000), pairingCodeActive: active });
    }
    assert.equal(url.pathname, '/rest/v1/paste_notes');
    return Response.json([]);
  } });
  const headers = { 'x-paste-pair-code': '012345' };
  const initial = await gateway(request('GET', '', undefined, headers));
  assert.equal(initial.headers.get('x-paste-code-active'), '1');
  headers['if-none-match'] = initial.headers.get('etag');
  assert.equal((await gateway(request('GET', '', undefined, headers))).status, 304);

  active = false;
  const used = await gateway(request('GET', '', undefined, headers));
  assert.equal(used.status, 200);
  assert.equal(used.headers.get('x-paste-code-active'), '0');
  assert.notEqual(used.headers.get('etag'), headers['if-none-match']);
});
