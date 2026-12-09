
import assert from 'node:assert/strict';
import test from 'node:test';
import { createChat } from '../lib/chat.mjs';
import { completedContext } from '../lib/chat-stream.mjs';
import { readSseData } from '../web/stream.mjs';

const owner = '41ecd449-0000-4000-9000-863b73057667';
const other = '41ecd449-0000-4000-9000-863b73057668';
const requestId = '41ecd449-0000-4000-9000-863b73057669';
const origin = 'https://solver.example';
const token = 'test.jwt.owner';
const ownerPassword = 'owner-password-fixture';
const env = { SUPABASE_URL: 'https://solver-test.supabase.co', SUPABASE_SECRET_KEY: 'sb_secret_fixture',
  SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_fixture', OWNER_USER_ID: owner,
  OWNER_AUTH_EMAIL: 'owner@example.test', OWNER_AUTH_PASSWORD: 'internal-password-fixture-with-32-plus-characters',
  OWNER_LOGIN_PASSWORD: ownerPassword };

function makeRequest(path, { access, method = 'GET', body, source = origin, peer } = {}) {
  const headers = new Headers({ origin: source });
  if (access) headers.set('cookie', '__Host-solver-session=' + access);
  if (peer) headers.set('x-vercel-forwarded-for', peer);
  return new Request(origin + '/api/chat' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

function harness({ provider, changes, onDatabase, authUser = owner } = {}) {
  let live = false;
  const attempts = new Map();
  const calls = [];
  const handler = createChat({ env: { ...env, ...changes }, provider, fetchImpl: async (url, init) => {
    const path = url.pathname;
    calls.push(path);
    assert.equal(url.hostname, 'solver-test.supabase.co');
    if (path === '/auth/v1/token') {
      assert.equal(init.headers.get('apikey'), env.SUPABASE_PUBLISHABLE_KEY);
      const value = JSON.parse(init.body);
      assert.deepEqual(value, { email: env.OWNER_AUTH_EMAIL, password: env.OWNER_AUTH_PASSWORD });
      return Response.json({ access_token: token, expires_in: 3600, user: { id: authUser } });
    }
    if (path === '/auth/v1/user') {
      const access = init.headers.get('authorization');
      if (access === 'Bearer ' + token) return Response.json({ id: owner });
      if (access === 'Bearer test.jwt.other') return Response.json({ id: other });
      return new Response(null, { status: 401 });
    }
    if (path === '/auth/v1/logout') return new Response(null, { status: 204 });
    if (path === '/rest/v1/rpc/chat_owner_login_allowed') {
      assert.equal(init.headers.get('apikey'), env.SUPABASE_SECRET_KEY);
      const { p_source: source } = JSON.parse(init.body);
      assert.match(source, /^[a-f0-9]{64}$/);
      attempts.set(source, (attempts.get(source) || 0) + 1);
      return Response.json(attempts.get(source) <= 5);
    }
    if (path === '/rest/v1/rpc/chat_session_action') {
      assert.equal(init.headers.get('apikey'), env.SUPABASE_SECRET_KEY);
      const body = JSON.parse(init.body);
      assert.equal(body.p_user_id, owner);
      assert.match(body.p_digest, /^[a-f0-9]{64}$/);
      if (body.p_action === 'start') live = true;
      if (body.p_action === 'logout') { live = false; return Response.json(true); }
      return Response.json(live);
    }
    assert.equal(init.headers.get('authorization'), 'Bearer ' + token);
    assert.equal(init.headers.get('apikey'), env.SUPABASE_PUBLISHABLE_KEY);
    return onDatabase ? onDatabase(url, init) : Response.json([]);
  } });
  const login = (password = ownerPassword, peer) => handler(makeRequest('/login', { method: 'POST', body: { password }, peer }));
  return { handler, login, calls };
}

test('creating a chat accepts an empty request stream and rejects malformed JSON', async () => {
  const thread = { id: requestId, title: 'Chat baru' };
  const h = harness({ onDatabase(url, init) {
    assert.equal(url.pathname, '/rest/v1/chat_threads');
    assert.equal(init.method, 'POST');
    assert.deepEqual(JSON.parse(init.body), { user_id: owner });
    return Response.json([thread], { status: 201 });
  } });
  await h.login();
  const options = { method: 'POST', headers: { origin, cookie: '__Host-solver-session=' + token } };
  const empty = new ReadableStream({ start(controller) { controller.close(); } });
  for (const body of [undefined, empty, '{}']) {
    const response = await h.handler(new Request(origin + '/api/chat/threads', { ...options, body, duplex: 'half' }));
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), { thread });
  }
  for (const body of [' ', '{', '[]']) {
    const response = await h.handler(new Request(origin + '/api/chat/threads', { ...options, body }));
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.message, 'Format data tidak valid.');
  }
  assert.equal(h.calls.filter(path => path === '/rest/v1/chat_threads').length, 3);
});

test('creating a conversation with a first draft uses one atomic operation', async () => {
  const thread = { id: requestId, title: 'Chat baru' };
  const h = harness({ onDatabase(url, init) {
    assert.equal(url.pathname, '/rest/v1/rpc/chat_create_thread');
    assert.deepEqual(JSON.parse(init.body), { p_collection: null, p_draft: 'Draf pesan' });
    return Response.json(thread);
  } });
  await h.login();
  const response = await h.handler(makeRequest('/threads', { access: token, method: 'POST', body: { draft: 'Draf pesan' } }));
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), { thread });
  assert(!h.calls.includes('/rest/v1/chat_threads'));
});

test('all private chat surfaces deny anonymous and authenticated non-owner requests before data or inference', async () => {
  const h = harness({ provider: { models: () => assert.fail('must not discover models'), stream: () => assert.fail('must not infer') } });
  const routes = [['/session'], ['/threads'], ['/threads/' + owner + '/messages'], ['/preferences'], ['/models'], ['/codex/status'],
    ['/attachments', 'POST'], ['/attachments/' + owner], ['/codex/connect', 'POST'], ['/codex/callback'], ['/codex/disconnect', 'POST'],
    ['/codex/diagnostics'], ['/codex/test', 'POST'],
    ['/respond', 'POST'], ['/messages/' + owner + '/regenerate', 'POST'], ['/logout', 'POST']];
  for (const [path, method] of routes) {
    assert.equal((await h.handler(makeRequest(path, { method }))).status, 401, path);
    assert.equal((await h.handler(makeRequest(path, { method, access: 'test.jwt.other', body: method ? { userId: owner } : undefined }))).status, 403, path);
  }
  assert.equal((await h.handler(new Request(origin + '/api/chat/respond', { method: 'POST' }))).status, 401);
  assert(h.calls.every(path => path.startsWith('/auth/')));
  const wrongIdentity = harness({ authUser: other });
  const denied = await wrongIdentity.login();
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get('set-cookie'), null);
});

test('diagnostics reports missing OAuth without making a provider request', async () => {
  const h = harness({ provider: { models: () => assert.fail('must not discover models'), stream: () => assert.fail('must not infer') } });
  await h.login();
  const diagnostics = await h.handler(makeRequest('/codex/diagnostics', { access: token }));
  const result = await diagnostics.json();
  assert.equal(diagnostics.status, 200);
  assert.equal(result.error.code, 'OAUTH_NOT_CONFIGURED');
  assert.equal(result.steps.owner, 'passed');
  assert.equal(result.steps.supabase, 'passed');
  assert.equal(result.steps.oauth, 'failed');
  assert.equal(result.steps.streaming, 'pending');
  assert.equal(result.ready, false);
  const crossSite = await h.handler(makeRequest('/codex/test', { access: token, method: 'POST', body: {}, source: 'https://other.example' }));
  assert.equal(crossSite.status, 403);

  const unavailable = harness({ onDatabase: () => new Response(null, { status: 503 }) });
  await unavailable.login();
  const status = await unavailable.handler(makeRequest('/codex/diagnostics', { access: token }));
  const offline = await status.json();
  assert.equal(offline.steps.supabase, 'failed');
  assert.equal(offline.error.code, 'SUPABASE_UNAVAILABLE');
  assert.equal(offline.error.httpStatus, 503);

  const unconfigured = harness({ changes: { CODEX_AUTH_MODE: 'loopback' } });
  await unconfigured.login();
  const blocked = await unconfigured.handler(makeRequest('/codex/connect', { access: token, method: 'POST' }));
  assert.equal(blocked.status, 503);
  assert.equal((await blocked.json()).error.code, 'OAUTH_NOT_CONFIGURED');
});

test('password-only login limits repeated attempts before contacting Supabase Auth', async () => {
  const h = harness();
  for (let attempt = 0; attempt < 5; attempt++) assert.equal((await h.login('wrong-password')).status, 401);
  const limited = await h.login();
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '3600');
  assert(!h.calls.some(path => path.startsWith('/auth/')));
});

test('a Vercel network limit leaves a separate network able to sign in', async () => {
  const h = harness({ changes: { VERCEL: '1' } });
  for (let attempt = 1; attempt <= 5; attempt++) {
    assert.equal((await h.login('wrong-password', '2001:db8:1::' + attempt)).status, 401);
  }
  assert.equal((await h.login(ownerPassword, '2001:db8:1:0:aaaa::1')).status, 429);
  assert(!h.calls.some(path => path.startsWith('/auth/')));
  assert.equal((await h.login(ownerPassword, '2001:db8:2::1')).status, 200);
});

test('owner cookie is private, session fails closed, mutation Origin is checked and logout revokes replay', async () => {
  const h = harness();
  const login = await h.login();
  const cookie = login.headers.get('set-cookie');
  assert.match(cookie, /^__Host-solver-session=/);
  assert.match(cookie, /HttpOnly; SameSite=Strict; Secure/);
  assert.equal(login.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await login.json(), { owner: true });
  assert.equal((await h.handler(makeRequest('/session', { access: token }))).status, 200);
  assert.equal((await h.handler(makeRequest('/threads', { access: token, method: 'POST', source: 'https://other.example' }))).status, 403);
  const models = await h.handler(makeRequest('/models', { access: token }));
  assert.deepEqual(await models.json(), { models: [] });
  assert.equal((await h.handler(makeRequest('/respond', { access: token, method: 'POST', body: {} }))).status, 503);
  assert.equal((await h.handler(makeRequest('/codex/callback', { access: token }))).status, 503);
  const logout = await h.handler(makeRequest('/logout', { access: token, method: 'POST' }));
  assert.match(logout.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await h.handler(makeRequest('/threads', { access: token }))).status, 401);
  const missing = harness({ changes: { OWNER_USER_ID: '' } });
  assert.equal((await missing.login()).status, 503);
  const inactive = await missing.handler(makeRequest('/session'));
  assert.equal(inactive.status, 503);
  assert.equal((await inactive.json()).error.message, 'Akses pemilik Chat AI belum diaktifkan.');
  assert.equal((await missing.handler(makeRequest('/models'))).status, 401);
  assert.deepEqual(missing.calls, []);
});

test('owner refresh survives an expired access cookie and logout revokes only its device', async () => {
  const sessions = new Set();
  const deviceIds = [owner, other];
  let passwordLogins = 0, refreshes = 0;
  const access = (id, rotation) => 'e30.' +
    Buffer.from(JSON.stringify({ session_id: id, rotation })).toString('base64url') + '.fixture';
  const session = (id, rotation) => Response.json({
    user: { id: owner }, expires_in: 3600, access_token: access(id, rotation),
    refresh_token: 'refresh-' + id + '-' + rotation,
  });
  const handler = createChat({ env, fetchImpl: async (url, init) => {
    const path = url.pathname;
    if (path === '/auth/v1/token' && url.searchParams.get('grant_type') === 'password') {
      return session(deviceIds[passwordLogins++], 0);
    }
    if (path === '/auth/v1/token') {
      assert.deepEqual(JSON.parse(init.body), { refresh_token: 'refresh-' + owner + '-0' });
      refreshes++;
      return session(owner, 1);
    }
    if (path === '/auth/v1/user') return Response.json({ id: owner });
    if (path === '/auth/v1/logout') {
      assert.equal(url.searchParams.get('scope'), 'local');
      return new Response(null, { status: 204 });
    }
    if (path.endsWith('/chat_owner_login_allowed')) return Response.json(true);
    if (path.endsWith('/chat_session_action')) {
      const { p_action: action, p_digest: key } = JSON.parse(init.body);
      if (action === 'start_device') return Response.json(Boolean(sessions.add(key)));
      if (action === 'logout') return Response.json(sessions.delete(key));
      assert.equal(action, 'verify');
      return Response.json(sessions.has(key));
    }
    assert.equal(path, '/rest/v1/chat_threads');
    const bearer = init.headers.get('authorization');
    assert(['Bearer ' + access(owner, 1), 'Bearer ' + access(other, 0)].includes(bearer));
    return Response.json([{ id: requestId, title: 'Percakapan tersimpan' }]);
  } });
  const login = () => handler(makeRequest('/login', { method: 'POST', body: { password: ownerPassword } }));
  const cookiePair = response => response.headers.getSetCookie().map(value => value.split(';')[0]);
  const call = (path, cookies, method = 'GET') => handler(new Request(origin + '/api/chat' + path, {
    method, headers: { origin, cookie: cookies.join('; ') },
  }));

  const first = await login();
  const second = await login();
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(sessions.size, 2);
  assert.match(first.headers.getSetCookie()[1], /^__Host-solver-session-refresh=.*; Path=\/; Max-Age=2592000; HttpOnly; SameSite=Strict; Secure$/);
  assert.equal((await call('/session', cookiePair(first))).status, 200);

  const renewed = await call('/threads', [cookiePair(first)[1]]);
  assert.equal(renewed.status, 200);
  assert.equal((await renewed.json()).threads[0].id, requestId);
  assert.match(cookiePair(renewed)[1], /-1$/);
  assert.equal(refreshes, 1);

  const logout = await call('/logout', cookiePair(renewed), 'POST');
  assert.equal(logout.status, 200);
  assert.equal(logout.headers.getSetCookie().filter(value => value.includes('Max-Age=0')).length, 2);
  assert.equal((await call('/session', [cookiePair(first)[1]])).status, 401);
  assert.equal(refreshes, 1);
  assert.equal((await call('/threads', cookiePair(second))).status, 200);
});

test('temporary inference streams incrementally without storing messages, even after cancellation', async () => {
  let used;
  let aborted;
  const provider = {
    models: () => [{ id: 'fixture-model' }],
    async *stream(input) {
      used = input;
      yield { type: 'text.delta', delta: 'Halo' };
      await new Promise(resolve => {
        if (input.signal.aborted) resolve();
        else input.signal.addEventListener('abort', resolve, { once: true });
      });
      aborted = input.signal.aborted;
    },
  };
  const h = harness({ provider, onDatabase: url => {
    assert.equal(url.pathname, '/rest/v1/chat_preferences');
    return Response.json([{ custom_instruction: 'Ringkas', web_mode: 'disabled' }]);
  } });
  await h.login();
  const res = await h.handler(makeRequest('/respond', { access: token, method: 'POST', body: {
    requestId, modelId: 'fixture-model', temporary: true, content: 'Pertanyaan',
  } }));
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  for await (const data of readSseData(res.body)) {
    if (JSON.parse(data).type === 'text.delta') break;
  }
  for (let i = 0; i < 10 && aborted === undefined; i++) await new Promise(setImmediate);
  assert.equal(aborted, true);
  assert.match(used.instructions, /Tanggal saat ini \d{4}-\d{2}-\d{2} \(UTC\)/);
  assert.match(used.instructions, /\n\nRingkas$/);
  assert.deepEqual(used.messages, [{ role: 'user', content: 'Pertanyaan' }]);
  assert(!h.calls.some(path => /chat_(start|save|messages|threads)/.test(path)));
});

test('persistent stream records a completed branch and excludes previously stopped turns', async () => {
  const previous = [
    { id: 'q1', role: 'user', content: 'Pertama', parent_id: null },
    { id: 'a1', role: 'assistant', content: 'Lengkap', status: 'completed', parent_id: 'q1' },
    { id: 'q2', role: 'user', content: 'Kedua', parent_id: 'a1' },
    { id: other, role: 'assistant', content: 'Potongan rahasia', status: 'stopped', parent_id: 'q2' },
  ];
  const saved = [];
  const h = harness({ provider: {
    models: () => [{ id: 'fixture-model', reasoning: ['low'], defaultReasoning: 'low' }],
    async *stream(input) {
      assert.deepEqual(input.messages.map(message => message.content), ['Pertama', 'Lengkap', 'Ketiga']);
      assert.equal(input.reasoning, 'low');
      yield { type: 'text.delta', delta: 'a' };
      yield { type: 'text.delta', delta: 'b' };
      yield { type: 'response.completed' };
    },
  }, onDatabase: (url, init) => {
    if (url.pathname.endsWith('chat_preferences')) return Response.json([{ web_mode: 'disabled' }]);
    if (url.pathname.endsWith('chat_messages')) return Response.json(previous.filter(message => url.searchParams.get('id') === 'eq.' + message.id));
    if (url.pathname.endsWith('chat_branch')) return Response.json(previous);
    if (url.pathname.endsWith('chat_start_response')) {
      const value = JSON.parse(init.body);
      assert.equal(value.p_parent, other);
      assert.equal(value.p_prompt, 'Ketiga');
      return Response.json({ answer: { id: requestId, thread_id: owner }, user: { id: 'q3', role: 'user', status: 'completed', content: 'Ketiga' } });
    }
    if (url.pathname.endsWith('chat_save_response')) {
      saved.push(JSON.parse(init.body)); return Response.json(true);
    }
    return Response.json([]);
  } });
  await h.login();
  const res = await h.handler(makeRequest('/respond', { access: token, method: 'POST', body: {
    requestId, modelId: 'fixture-model', threadId: owner, parentId: other, content: 'Ketiga',
  } }));
  const events = [];
  for await (const data of readSseData(res.body)) events.push(JSON.parse(data));
  assert.deepEqual(events.map(event => event.type), ['response.started','text.delta','text.delta','response.completed']);
  assert.equal(events.at(-1).saved, true);
  assert.equal(saved.at(-1).p_status, 'completed');
  assert.equal(saved.at(-1).p_content, 'ab');
  assert.deepEqual(completedContext(previous, other).map(value => value.content), ['Pertama','Lengkap']);
});

test('saved reasoning reaches the provider, while a continuation keeps the original text and records reported metadata', async () => {
  const question = { id: '50000000-0000-4000-9000-000000000011', role: 'user', content: 'Laporan hari ini', parent_id: null };
  const answer = { id: other, role: 'assistant', status: 'partial', parent_id: question.id, content: 'Awal. ' };
  const saves = [];
  const h = harness({ provider: {
    models: () => [{ id: 'fixture-model', reasoning: ['low', 'high'], defaultReasoning: 'low' }],
    async *stream(input) {
      assert.equal(input.reasoning, 'high');
      assert.equal(input.webSearch, false);
      assert.match(input.instructions, /Asia\/Jakarta/);
      assert.match(input.instructions, /Jelaskan alasan/);
      assert.equal(input.messages[1].content, answer.content);
      yield { type: 'text.delta', delta: 'Lanjutan.' };
      yield { type: 'response.completed', metadata: { providerModel: 'actual-model', providerReasoning: 'high' } };
    },
  }, onDatabase: (url, init) => {
    if (url.pathname.endsWith('chat_preferences')) {
      return Response.json([{ default_reasoning: { 'fixture-model': 'high' }, response_detail: 'detailed', web_mode: 'disabled' }]);
    }
    if (url.pathname.endsWith('chat_messages')) return Response.json([question, answer]
      .filter(message => url.searchParams.get('id') === 'eq.' + message.id));
    if (url.pathname.endsWith('chat_start_response')) {
      const submitted = JSON.parse(init.body);
      assert.equal(submitted.p_parent, question.id);
      assert.equal(submitted.p_options.requestedReasoning, 'high');
      assert.equal(submitted.p_reuse, true);
      return Response.json({ answer: { id: requestId, thread_id: owner }, user: question });
    }
    if (url.pathname.endsWith('chat_save_response')) {
      saves.push(JSON.parse(init.body)); return Response.json(true);
    }
    return Response.json([]);
  } });
  await h.login();
  const response = await h.handler(makeRequest('/messages/' + other + '/continue', { access: token, method: 'POST', body: {
    requestId, modelId: 'fixture-model', threadId: owner, timeZone: 'Asia/Jakarta',
  } }));
  const events = (await Array.fromAsync(readSseData(response.body))).map(JSON.parse);
  assert.equal(events[0].prefix, answer.content);
  assert.equal(events.at(-1).metadata.providerReasoning, 'high');
  assert.equal(events.at(-1).metadata.providerModel, 'actual-model');
  assert.equal(saves.at(-1).p_content, 'Awal. Lanjutan.');
  assert.equal(saves.at(-1).p_status, 'completed');
});

test('a new chat gives the provider automatic web search in the same response request', async () => {
  const calls = [];
  const h = harness({ provider: {
    models: () => [{ id: 'fixture-model' }],
    async *stream(input) {
      calls.push(input);
      yield { type: 'text.delta', delta: 'Halo!' };
      yield { type: 'response.completed' };
    },
  } });
  await h.login();
  const response = await h.handler(makeRequest('/respond', { access: token, method: 'POST', body: {
    requestId, modelId: 'fixture-model', temporary: true, content: 'Halo',
  } }));
  assert.equal(response.status, 200);
  await response.text();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].webSearch, 'auto');
});

test('automatic or explicit web lookup uses the current message and returns sources to a private answer', async () => {
  const question = { id: requestId, role: 'user', content: 'Private chat question', parent_id: null };
  const answer = { id: other, role: 'assistant', status: 'completed', parent_id: question.id, content: 'Private chat answer' };
  const calls = [];
  const h = harness({ provider: {
    models: () => [{ id: 'fixture-model' }],
    async *stream(input) {
      calls.push(input);
      if (input.webSearch) {
        yield { type: 'tool.started', tool: 'web' };
        yield { type: 'source', source: { title: 'Sumber publik', url: 'https://example.org/data' } };
      }
      yield { type: 'text.delta', delta: input.webSearch ? 'Temuan publik' : 'Jawaban lengkap' };
      yield { type: 'response.completed', usage: { totalTokens: 5 } };
    },
  }, onDatabase(url) {
    if (url.pathname.endsWith('/chat_preferences')) return Response.json([{ web_mode: 'always', custom_instruction: 'Private instructions' }]);
    if (url.pathname.endsWith('/chat_messages')) return Response.json([answer]);
    if (url.pathname.endsWith('/chat_branch')) return Response.json([question, answer]);
    if (url.pathname.endsWith('/chat_start_response')) return Response.json({ answer: { id: requestId, thread_id: owner } });
    if (url.pathname.endsWith('/chat_save_response')) return Response.json(true);
    if (url.pathname.endsWith('/chat_resources')) {
      if (url.searchParams.get('kind') === 'eq.memory') return Response.json([{ name: 'Private memory', content: 'Private note' }]);
      const id = url.searchParams.get('id').slice(3);
      if (id === owner) return Response.json([{ id, kind: 'project', name: 'Private project', content: 'Private project instructions' }]);
      return Response.json([{ id, kind: 'file', name: 'Private file', format: 'text/plain', content: 'Private file contents' }]);
    }
    assert.fail('Unexpected access to saved context ' + url.pathname);
  } });
  await h.login();
  const send = async values => {
    const response = await h.handler(makeRequest('/respond', { access: token, method: 'POST', body: {
      requestId, modelId: 'fixture-model', threadId: owner, parentId: other, content: 'Cari data hari ini', ...values,
    } }));
    assert.equal(response.status, 200);
    return (await Array.fromAsync(readSseData(response.body))).map(JSON.parse);
  };
  const automatic = await send({});
  const explicit = await send({ tool: 'web', memory: true, collectionId: owner, attachmentIds: [other] });
  assert.deepEqual(calls.map(call => call.webSearch), ['auto', false, 'required', false]);
  for (const call of [calls[0], calls[2]]) {
    assert.deepEqual(call.messages, [{ role: 'user', content: 'Cari data hari ini' }]);
    assert.doesNotMatch(call.instructions, /Private/);
  }
  assert.match(calls[3].messages.at(-1).content, /Private file contents/);
  assert.match(calls[3].messages.at(-1).content, /Private memory/);
  assert.match(calls[3].messages.at(-1).content, /Temuan publik/);
  assert.match(calls[3].instructions, /Private project instructions/);
  for (const events of [automatic, explicit]) {
    assert.equal(events.find(event => event.type === 'source').source.url, 'https://example.org/data');
    assert.equal(events.at(-1).status, 'completed');
    assert.equal(events.at(-1).usage.totalTokens, 10);
  }
});

test('a follow-up can use a generated file from its own branch alongside a new upload', async () => {
  const outputId = '50000000-0000-4000-9000-000000000071';
  const inputId = '50000000-0000-4000-9000-000000000072';
  const question = { id: requestId, role: 'user', content: '/excel Contoh', parent_id: null };
  const answer = { id: other, role: 'assistant', status: 'completed', parent_id: question.id, content: 'Selesai.',
    attachments: [{ id: outputId }] };
  let providerInput;
  const h = harness({ provider: {
    models: () => [{ id: 'fixture-model' }],
    async *stream(input) {
      providerInput = input;
      yield { type: 'text.delta', delta: 'Diperbarui' };
      yield { type: 'response.completed' };
    },
  }, onDatabase(url) {
    if (url.pathname.endsWith('/chat_messages')) return Response.json([answer]);
    if (url.pathname.endsWith('/chat_branch')) return Response.json([question, answer]);
    if (url.pathname.endsWith('/chat_start_response')) return Response.json({ answer: { id: requestId, thread_id: owner } });
    if (url.pathname.endsWith('/chat_save_response')) return Response.json(true);
    if (url.pathname.endsWith('/chat_resources')) {
      const id = url.searchParams.get('id').slice(3);
      return Response.json([{ id, kind: 'file', name: id === outputId ? 'Laporan.xlsx' : 'Catatan.txt', format: 'text/plain',
        content: id === outputId ? 'Angka laporan 83' : 'Catatan baru 9' }]);
    }
    return Response.json([]);
  } });
  await h.login();
  const response = await h.handler(makeRequest('/respond', { access: token, method: 'POST', body: {
    requestId, modelId: 'fixture-model', threadId: owner, parentId: other, attachmentIds: [inputId], content: 'Bandingkan kedua file',
  } }));
  assert.equal(response.status, 200);
  await response.text();
  assert.match(providerInput.messages.at(-1).content, /Angka laporan 83/);
  assert.match(providerInput.messages.at(-1).content, /Catatan baru 9/);
  assert.equal(providerInput.webSearch, false);
});

test('bulk conversation actions require explicit scope and target only owner rows', async () => {
  const actions = [];
  const h = harness({ onDatabase(url, init) {
    assert.equal(url.searchParams.get('user_id'), 'eq.' + owner);
    actions.push([init.method, url.searchParams.get('archived_at')]);
    return new Response(null, { status: 204 });
  } });
  await h.login();
  for (const method of ['PATCH', 'DELETE']) {
    assert.equal((await h.handler(makeRequest('/threads', { access: token, method, body: {} }))).status, 400);
    assert.equal((await h.handler(makeRequest('/threads', { access: token, method, body: { scope: 'all', archived: true } }))).status, 204);
  }
  assert.deepEqual(actions, [['PATCH', 'is.null'], ['DELETE', null]]);
});
