
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { createApplication } from '../lib/web.mjs';
import { readSseData } from '../web/stream.mjs';
import { promptBytes, requestBytes } from '../web/chat-limits.mjs';
import { commands } from '../web/chat-commands.mjs';

test('serves distinct tool pages and assets without private cookies or third-party scripts', async () => {
  const app = createApplication({ chat: () => assert.fail('public page must not read chat data') });
  for (const [path, type, marker] of [['/', 'text/html','id="board"'], ['/chat','text/html','id="chatGate"'],
    ['/paste','text/html','id="pastePanel"'], ['/shared.css','text/css'], ['/chat.mjs','text/javascript'],
    ['/stream.mjs','text/javascript'], ['/solver-image-worker.mjs','text/javascript']]) {
    const response = await app(new Request('https://solver.example' + path));
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), new RegExp(type));
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('set-cookie'), null);
    assert.match(response.headers.get('content-security-policy'), /connect-src 'self'/);
    const source = await response.text();
    assert.doesNotMatch(source, /sb_secret_|UPSTREAM_API_KEY|RELAY_API_KEY/);
    if (marker) {
      assert(source.includes(marker));
      assert.match(source, /<html\b[^>]*\bdata-assets="\/static\/[a-f0-9]{20}"/);
      assert.doesNotMatch(source, /<script[^>]+src="https?:/);
      assert.equal((source.match(/class="site-header"/g) || []).length, 1);
    }
  }
  assert.equal((await app(new Request('https://solver.example/chat', { method: 'HEAD' }))).body, null);
  assert.equal((await app(new Request('https://solver.example/', { method: 'POST' }))).status, 405);
  const home = await (await app(new Request('https://solver.example/'))).text();
  const [versioned] = home.match(/\/static\/[a-f0-9]+\/solver\.mjs/);
  const asset = await app(new Request('https://solver.example' + versioned, { method: 'HEAD' }));
  assert.equal(asset.body, null);
  assert.match(asset.headers.get('cache-control'), /max-age=31536000, immutable/);
  assert.equal((await app(new Request('https://solver.example' + versioned.replace(/[a-f0-9]{20}/, '0'.repeat(20))))).status, 404);
  assert.deepEqual(await (await app(new Request('https://solver.example/health'))).json(), { ok: true });
});

test('SSE decoding handles split UTF-8, split CRLF, multiline data, and a final event without a separator', async () => {
  const bytes = new TextEncoder().encode(': heartbeat\r\n\r\ndata: {"text":"Halo 🌿"}\r\n\r\ndata: {"n":\r\ndata: 2}\r\n\r\ndata: [DONE]');
  const stream = new ReadableStream({ start(controller) {
    for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
    controller.close();
  } });
  const events = [];
  for await (const data of readSseData(stream)) events.push(data);
  assert.deepEqual(events, ['{"text":"Halo 🌿"}', '{"n":\n2}', '[DONE]']);
});

test('leaving the SSE reader cancels the network stream', async () => {
  let cancelled = false;
  const stream = new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode('data: first\n\n'));
  }, cancel() { cancelled = true; } });
  for await (const _data of readSseData(stream)) break;
  assert.equal(cancelled, true);
});

test('a fresh device restores the newest chat, uses model defaults, and can start a new chat', async () => {
  const [html, source] = await Promise.all(['chat.html', 'chat.mjs'].map(file =>
    readFile(new URL('../web/' + file, import.meta.url), 'utf8')));
  const { window } = new JSDOM(html, { url: 'https://solver.example/chat', runScripts: 'outside-only' });
  const get = id => window.document.getElementById(id);
  const recent = { id: 'recent', title: 'Terbaru', active_leaf_id: 'answer', updated_at: '2026-12-08T19:00:00Z' };
  const created = { id: 'created', title: 'Chat baru' };
  const posts = [];
  const routes = {
    '/session': { owner: true },
    '/preferences': { preferences: {} },
    '/codex/status': { connected: true },
    '/models': { models: [
      { id: 'sol', reasoning: ['low', 'medium'], defaultReasoning: 'medium' },
      { id: 'astra', reasoning: ['low', 'medium'], defaultReasoning: 'low' },
    ] },
    '/threads': { threads: [
      { ...recent, id: 'pinned', pinned: true, updated_at: '2026-12-07T19:00:00Z' },
      { ...recent, id: 'archived', archived_at: '2026-12-08T20:00:00Z', updated_at: '2026-12-08T20:00:00Z' },
      recent,
    ] },
    '/threads/recent/messages': { thread: recent, messages: [] },
    '/workspace': { items: [] },
  };
  window.matchMedia = () => ({ matches: false, addEventListener() {} });
  Object.assign(window, { readSseData, promptBytes, requestBytes, commands, TextEncoder });
  window.fetch = async (path, options) => {
    const route = path.split('?')[0].slice('/api/chat'.length);
    if (options?.method === 'POST' && route === '/threads') {
      posts.push({ route, body: options.body, contentType: options.headers?.['content-type'] });
      return Response.json({ thread: created }, { status: 201 });
    }
    if (route === '/respond') {
      const body = JSON.parse(options.body);
      posts.push({ route, threadId: body.threadId, content: body.content });
      const user = { id: 'user', role: 'user', content: body.content };
      const answer = { id: 'answer', parent_id: user.id };
      const events = [{ type: 'response.started', user, answer }, { type: 'text.delta', delta: 'Halo!' },
        { type: 'response.completed', status: 'completed', saved: true }];
      return new Response(events.map(event => 'data: ' + JSON.stringify({ ...event, requestId: body.requestId }) + '\n\n').join(''));
    }
    assert(routes[route], 'Unexpected Chat AI route ' + route);
    return Response.json(routes[route]);
  };
  try {
    window.eval(source.replace(/^import .*;$/gm, ''));
    for (let i = 0; i < 10 && get('threadTitle').textContent !== recent.title; i++) await new Promise(setImmediate);
    assert.equal(get('threadTitle').textContent, recent.title);
    assert.equal(get('chatReasoning').selectedOptions[0].textContent, 'Bawaan (medium)');
    get('chatReasoning').value = 'medium';
    get('chatModel').value = 'astra';
    get('chatModel').dispatchEvent(new window.Event('change'));
    assert.equal(get('chatReasoning').selectedOptions[0].textContent, 'Bawaan (low)');
    get('newThread').click();
    get('chatPrompt').value = 'test';
    get('chatForm').requestSubmit();
    for (let i = 0; i < 10 && get('chatPrompt').readOnly; i++) await new Promise(setImmediate);
    assert.deepEqual(posts, [
      { route: '/threads', body: '{"draft":"test"}', contentType: 'application/json' },
      { route: '/respond', threadId: created.id, content: 'test' },
    ]);
    assert.equal(get('threadTitle').textContent, 'test');
    assert.match(get('messages').textContent, /Halo!/);
  } finally { window.close(); }
});
