import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomBytes } from 'node:crypto';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createCodexOAuth } from '../lib/codex-oauth.mjs';
import { createChat } from '../lib/chat.mjs';

const origin = 'https://solver.example';
const config = {
  OPENAI_CODEX_CLIENT_ID: 'oaiapp_solver_test',
  OPENAI_CODEX_CLIENT_SECRET: 'fixture-confidential-secret',
  OPENAI_CODEX_STORAGE_KEY: randomBytes(32).toString('base64url'),
  OPENAI_CODEX_REDIRECT_URI: origin + '/api/chat/codex/callback',
};
const owner = 'b786e638-50f5-427a-b576-81674868be53';
const stateHash = value => createHash('sha256').update(value).digest('hex');

test('OAuth requires an issued client and an exact HTTPS callback', async () => {
  assert.throws(() => createCodexOAuth({}), { code: 'OAUTH_NOT_CONFIGURED' });
  assert.throws(() => createCodexOAuth({ ...config, OPENAI_CODEX_CLIENT_ID: 'dynamic_agent_client' }), { code: 'OAUTH_CLIENT_INVALID' });
  assert.throws(() => createCodexOAuth({ ...config, OPENAI_CODEX_REDIRECT_URI: 'http://localhost:1455/auth/callback' }), { code: 'CALLBACK_MISMATCH' });
  assert.throws(() => createCodexOAuth({ ...config, CODEX_AUTH_MODE: 'loopback' }), { code: 'APP_ORIGIN_INVALID' });
  assert.throws(() => createCodexOAuth({ ...config, APP_ORIGIN: 'https://other.example' }), { code: 'CALLBACK_MISMATCH' });
  const app = createChat({ env: config, fetchImpl: () => assert.fail('request escaped the check') });
  const reply = await app(new Request(config.OPENAI_CODEX_REDIRECT_URI + '?code=private-code&state=private-state'));
  assert.equal(reply.status, 200);
  assert.doesNotMatch(await reply.text(), /private-code|private-state/);
  assert.equal(reply.headers.get('referrer-policy'), 'no-referrer');
  assert.equal((await app(new Request(origin + '/api/chat/codex/connect', { method: 'POST' }))).status, 401);
  assert.equal((await app(new Request(origin + '/api/chat/codex/complete', { method: 'POST' }))).status, 401);
});

test('owner OAuth profiles validate callbacks, persist credentials, refresh and stream', async t => {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const key = { ...(await exportJWK(publicKey)), kid: 'test-key', alg: 'RS256' };
  const account = 'https://auth.openai.com';
  const permission = 'chatgpt.tokens.use.direct';
  let nonce, challenge, grantScope = 'openid', pending, saved, refreshCount = 0, refreshRevoked, exchangeCount = 0;
  let refreshDenied = false, responses = 0, catalogRequests = 0, upstreamStatus = 200, interrupted = false;
  let expectedRedirect = config.OPENAI_CODEX_REDIRECT_URI;
  const access = 'fixture-access-private', refresh = 'fixture-refresh-private';
  const upstream = async (url, options) => {
    assert.notEqual(options.redirect, 'follow');
    const endpoint = String(url);
    if (endpoint === account + '/.well-known/jwks.json') return Response.json({ keys: [key] });
    if (endpoint === account + '/api/accounts/oauth/token') {
      assert.match(options.headers.authorization, /^Basic /);
      assert.equal(options.body.get('resource'), 'https://api.openai.com/v1');
      assert.equal(options.body.get('client_id'), config.OPENAI_CODEX_CLIENT_ID);
      if (options.body.get('grant_type') === 'refresh_token') {
        refreshCount++;
        assert.equal(options.body.get('refresh_token'), refresh);
        if (refreshDenied) return Response.json({ error: 'invalid_grant' }, { status: 400 });
        return Response.json({ token_type: 'Bearer', access_token: access + '-renewed', refresh_token: refresh + '-renewed', expires_in: 3600 });
      }
      exchangeCount++;
      assert.equal(options.body.get('redirect_uri'), expectedRedirect);
      assert.equal(createHash('sha256').update(options.body.get('code_verifier')).digest('base64url'), challenge);
      const idToken = await new SignJWT({ nonce }).setProtectedHeader({ alg: 'RS256', kid: key.kid })
        .setIssuer(account).setAudience(config.OPENAI_CODEX_CLIENT_ID).setSubject('owner-fixture')
        .setIssuedAt().setExpirationTime('5m').sign(privateKey);
      return Response.json({ token_type: 'Bearer', access_token: access, refresh_token: refresh, expires_in: 3600, scope: grantScope, id_token: idToken });
    }
    if (endpoint === 'https://api.openai.com/v1/models') {
      catalogRequests++;
      assert.equal(options.headers.authorization, 'Bearer ' + access + '-renewed');
      return Response.json({ models: [
        { slug: 'fixture-hidden', visibility: 'hidden' },
        { slug: 'fixture-codex', display_name: 'Fixture Codex', visibility: 'list',
          supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'high' }, { unexpected: 'ignore' }, { effort: 'medium' }],
          input_modalities: ['text', 'image'], context_window: 10_000 },
        { slug: 'fixture-no-metadata', visibility: 'list' },
      ] });
    }
    if (endpoint === 'https://api.openai.com/v1/responses') {
      assert.equal(options.headers.authorization, 'Bearer ' + access + '-renewed');
      const chat = responses++ === 0;
      assert.deepEqual(JSON.parse(options.body), {
        model: 'fixture-codex', input: [{ role: 'user', content: chat ? 'Halo' : 'Balas dengan satu kata: OK.' }],
        store: false, stream: true, ...(chat && { reasoning: { effort: 'medium' } }),
      });
      if (upstreamStatus !== 200) return Response.json({ error: { message: 'private-upstream-error' } }, { status: upstreamStatus });
      const end = interrupted ? '' : 'data: {"type":"response.completed"}\n\n';
      return new Response('data: {"type":"response.output_text.delta","delta":"Hai"}\n\n' + end, {
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    assert.equal(endpoint, account + '/api/accounts/oauth/revoke');
    refreshRevoked = options.body.get('token');
    return new Response('');
  };
  const oauth = createCodexOAuth(config, upstream);

  let claim;
  const rpc = async (name, input, options) => {
    assert.equal(options.service, true);
    assert.equal(input.p_user_id, owner);
    if (name === 'chat_codex_pending') {
      if (input.p_value) { pending = input; return 'started'; }
      if (!pending || pending.p_session !== input.p_session || pending.p_state !== input.p_state) return null;
      const value = pending.p_value;
      pending = null;
      return value;
    }
    assert.equal(name, 'chat_codex_connection');
    if (input.p_action === 'get') return saved;
    if (input.p_action === 'claim') {
      if (claim) return null;
      claim = input.p_claim;
      return saved;
    }
    if (['save','commit'].includes(input.p_action)) {
      if (input.p_action === 'commit') assert.equal(claim, input.p_claim);
      claim = undefined;
      return saved = { value: input.p_value, refreshAt: input.p_refresh_at };
    }
    assert.equal(input.p_action, 'remove');
    if (input.p_claim) assert.equal(claim, input.p_claim);
    const result = saved;
    saved = null;
    claim = undefined;
    return result;
  };
  const session = oauth.forOwner({ owner, sessionDigest: 'session-fixture', rpc });
  const other = oauth.forOwner({ owner, sessionDigest: 'different-session', rpc });
  const start = async () => {
    const { authorizationUrl, callbackMode, transactionId, expiresIn } = await session.start();
    assert.equal(callbackMode, 'automatic');
    assert.equal(expiresIn, 600);
    assert.match(transactionId, /^[A-Za-z0-9_-]{43}$/);
    const url = new URL(authorizationUrl);
    assert.equal(url.origin, account);
    assert.equal(url.searchParams.get('redirect_uri'), config.OPENAI_CODEX_REDIRECT_URI);
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert(url.searchParams.get('scope').split(' ').includes(permission));
    assert(!url.href.includes(config.OPENAI_CODEX_CLIENT_SECRET));
    nonce = url.searchParams.get('nonce');
    challenge = url.searchParams.get('code_challenge');
    const state = url.searchParams.get('state');
    assert.equal(pending.p_state, stateHash(state));
    assert(!pending.p_value.includes(nonce));
    return config.OPENAI_CODEX_REDIRECT_URI + '?code=fixture-code&state=' + state;
  };
  const fallback = await start();
  await assert.rejects(session.finish(fallback.replace(origin, 'https://other.example')), { status: 400 });
  await assert.rejects(other.finish(fallback), { status: 409 });
  assert.equal(exchangeCount, 0);
  await assert.rejects(session.finish(fallback), { status: 422 });
  assert.equal(saved, undefined);
  grantScope = 'openid ' + permission;
  const callback = await start();
  await session.finish(callback);
  await assert.rejects(session.finish(callback), { status: 409 });
  assert(await session.connected());
  assert(!saved.value.includes(access) && !saved.value.includes(refresh));
  saved.refreshAt = '2000-01-01T00:00:00Z';
  const signal = new AbortController().signal;
  const models = await session.models(signal);
  assert.deepEqual(models, [
    { id: 'fixture-codex', label: 'Fixture Codex', reasoning: ['medium', 'high'], contextWindow: 10_000,
      capabilities: { streaming: true, imageInput: true, fileInput: null, tools: null } },
    { id: 'fixture-no-metadata', label: 'fixture-no-metadata', reasoning: [], contextWindow: null,
      capabilities: { streaming: true, imageInput: null, fileInput: null, tools: null } },
  ]);
  assert.deepEqual(await session.models(signal), models);
  assert.equal(catalogRequests, 1);
  assert.deepEqual(await session.models(signal, { fresh: true }), models);
  assert.equal(catalogRequests, 2);
  const events = [];
  for await (const event of session.stream({ model: 'fixture-codex', reasoning: 'medium', messages: [{ role: 'user', content: 'Halo' }], signal })) {
    events.push(event);
  }
  assert.deepEqual(events, [{ type: 'text.delta', delta: 'Hai' }, { type: 'response.completed' }]);
  assert.equal(refreshCount, 1);

  const sessionToken = 'test.jwt.owner';
  const makeApp = (profile, provider = upstream) => createChat({ env: {
    ...profile, SUPABASE_URL: 'https://solver-test.supabase.co', SUPABASE_SECRET_KEY: 'sb_secret_fixture',
    SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_fixture', OWNER_USER_ID: owner, OWNER_AUTH_EMAIL: 'owner@example.test',
    OWNER_AUTH_PASSWORD: 'internal-password-fixture-with-32-plus-characters', OWNER_LOGIN_PASSWORD: 'owner-password-fixture',
  }, fetchImpl: async (url, options) => {
    if (!String(url).startsWith('https://solver-test.supabase.co/')) return provider(url, options);
    if (url.pathname === '/auth/v1/user') {
      assert(['Bearer ' + sessionToken, 'Bearer test.jwt.other'].includes(options.headers.get('authorization')));
      return Response.json({ id: owner });
    }
    if (url.pathname === '/rest/v1/rpc/chat_session_action') return Response.json(true);
    if (url.pathname === '/rest/v1/chat_messages') {
      assert.equal(options.method, 'GET');
      assert.equal(url.searchParams.get('status'), 'eq.completed');
      return Response.json([{ id: 'existing-assistant-fixture' }]);
    }
    assert.equal(options.headers.get('apikey'), 'sb_secret_fixture');
    return Response.json(await rpc(url.pathname.slice('/rest/v1/rpc/'.length), JSON.parse(options.body), { service: true }));
  } });
  const app = makeApp(config);
  const diagnose = async (method, data) => {
    const path = method === 'POST' ? '/test' : '/diagnostics';
    const result = await app(new Request(origin + '/api/chat/codex' + path, {
      method, headers: { origin, cookie: '__Host-solver-session=' + sessionToken },
      body: data === undefined ? undefined : JSON.stringify(data),
    }));
    assert.equal(result.status, 200);
    const payload = await result.text();
    assert(!payload.includes('private-upstream-error') && !payload.includes(access) && !payload.includes(refresh));
    return JSON.parse(payload);
  };
  const before = await diagnose('GET');
  assert(before.connected && !before.ready);
  assert.equal(before.steps.inference, 'pending');
  assert.equal(responses, 1);
  const ready = await diagnose('POST', { modelId: 'fixture-codex' });
  assert(ready.connected && ready.ready);
  assert.equal(ready.model, 'fixture-codex');
  assert(Object.values(ready.steps).every(step => step === 'passed'));
  const unavailable = await diagnose('POST', { modelId: 'fixture-hidden' });
  assert.equal(unavailable.error.stage, 'models');
  assert.equal(unavailable.error.code, 'MODEL_UNAVAILABLE');
  assert.equal(responses, 2);
  for (const [status, code] of [[403, 'PROVIDER_AUTHORIZATION_FAILED'], [429, 'USAGE_LIMIT_REACHED']]) {
    upstreamStatus = status;
    const denied = await diagnose('POST', {});
    assert(!denied.ready);
    assert.equal(denied.error.stage, 'inference');
    assert.equal(denied.error.code, code);
    assert.equal(denied.error.httpStatus, status);
    assert.equal(denied.steps.streaming, 'pending');
  }
  upstreamStatus = 200;
  interrupted = true;
  const partial = await diagnose('POST', {});
  assert(!partial.ready);
  assert.equal(partial.steps.inference, 'passed');
  assert.equal(partial.error.stage, 'streaming');
  assert.equal(partial.error.code, 'STREAM_INTERRUPTED');

  assert(await session.disconnect());
  assert.equal(refreshRevoked, refresh + '-renewed');
  assert(!await session.connected());

  await session.finish(await start());
  saved.refreshAt = '2000-01-01T00:00:00Z';
  refreshDenied = true;
  await assert.rejects(session.models(signal), { status: 409, code: 'codex_reconnect_required' });
  assert(!await session.connected());

  expectedRedirect = 'https://callback.solver.example/api/chat/codex/callback';
  const manualConfig = { ...config, APP_ORIGIN: origin, CODEX_AUTH_MODE: 'manual', OPENAI_CODEX_REDIRECT_URI: expectedRedirect };
  const manual = makeApp(manualConfig);
  const call = (path, source = origin, body) => manual(new Request(source + '/api/chat/codex/' + path, {
    method: 'POST', headers: { origin: source, cookie: '__Host-solver-session=' + sessionToken },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
  assert.equal((await manual(new Request(config.OPENAI_CODEX_REDIRECT_URI))).status, 401);
  assert.equal((await call('connect', 'https://callback.solver.example')).status, 503);
  const started = await call('connect');
  assert.equal(started.status, 200);
  const manualStart = await started.json();
  assert.equal(manualStart.callbackMode, 'manual');
  const url = new URL(manualStart.authorizationUrl);
  nonce = url.searchParams.get('nonce');
  challenge = url.searchParams.get('code_challenge');
  const state = url.searchParams.get('state');
  const manualCallback = expectedRedirect + '?code=fixture-code&state=' + state;
  const manualPage = await manual(new Request(manualCallback));
  assert.equal(manualPage.status, 200);
  const callbackMarkup = await manualPage.text();
  assert.match(callbackMarkup, /Salin URL lengkap/);
  assert.doesNotMatch(callbackMarkup, /fixture-code|<script/);
  assert.equal(manualPage.headers.get('referrer-policy'), 'no-referrer');
  const countBeforeExchange = exchangeCount;
  assert.equal((await call('complete', origin, { callbackUrl: manualCallback })).status, 400);
  assert.equal((await call('complete', origin, { transactionId: 'wrong', callbackUrl: manualCallback })).status, 400);
  assert.equal((await call('complete', origin, {
    transactionId: manualStart.transactionId, callbackUrl: manualCallback.replace('/codex/callback', '/codex/wrong'),
  })).status, 400);
  assert.equal((await call('complete', origin, {
    transactionId: manualStart.transactionId, callbackUrl: manualCallback + '&state=' + state,
  })).status, 400);
  assert.equal(exchangeCount, countBeforeExchange);
  const input = { transactionId: manualStart.transactionId, callbackUrl: manualCallback };
  assert.equal((await call('complete', origin, input)).status, 200);
  assert.equal((await call('complete', origin, input)).status, 409);
  assert(await createCodexOAuth(manualConfig, upstream).forOwner({ owner, sessionDigest: 'fresh-instance', rpc }).connected());

  await t.test('Vercel loopback uses the Codex grant, model catalog and Responses dialect', async () => {
    assert.equal((await call('disconnect')).status, 200);
    const clientId = 'app_EMoamEEZ73f0CkXaXp7hrann';
    const redirectUri = 'http://localhost:1455/auth/callback';
    const backend = 'https://chatgpt.com/backend-api/codex';
    const accountId = 'fixture-account';
    const model = 'gpt-6.2-sol';
    const loopback = {
      OPENAI_CODEX_STORAGE_KEY: config.OPENAI_CODEX_STORAGE_KEY,
      OPENAI_CODEX_REDIRECT_URI: config.OPENAI_CODEX_REDIRECT_URI,
      VERCEL_ENV: 'production', VERCEL_PROJECT_PRODUCTION_URL: new URL(origin).host,
    };
    let codeChallenge, exchanges = 0, rotations = 0;
    const provider = async (url, options) => {
      const endpoint = String(url);
      if (endpoint === account + '/.well-known/jwks.json') return Response.json({ keys: [key] });
      if (endpoint === account + '/oauth/token') {
        assert(!options.headers.authorization);
        if (options.headers['content-type'] === 'application/json') {
          rotations++;
          assert.deepEqual(JSON.parse(options.body), {
            client_id: clientId, grant_type: 'refresh_token', refresh_token: refresh,
          });
          return Response.json({ access_token: access + '-renewed', refresh_token: refresh + '-renewed', expires_in: 3600 });
        }
        exchanges++;
        assert.equal(options.body.get('resource'), null);
        assert.equal(options.body.get('client_id'), clientId);
        assert.equal(options.body.get('grant_type'), 'authorization_code');
        assert.equal(options.body.get('redirect_uri'), redirectUri);
        assert.equal(options.body.get('code'), 'fixture-loopback-code');
        assert.equal(createHash('sha256').update(options.body.get('code_verifier')).digest('base64url'), codeChallenge);
        const idToken = await new SignJWT({ 'https://api.openai.com/auth': {
          chatgpt_account_id: accountId, chatgpt_plan_type: 'plus',
        }, email: 'owner@example.test' }).setProtectedHeader({ alg: 'RS256', kid: key.kid })
          .setIssuer(account).setAudience(clientId).setSubject('owner-fixture').setExpirationTime('5m').sign(privateKey);
        return Response.json({ access_token: access, refresh_token: refresh, expires_in: 864_000, id_token: idToken });
      }
      assert(options.signal instanceof AbortSignal);
      assert.equal(options.headers['ChatGPT-Account-ID'], accountId);
      assert.equal(options.headers.originator, 'codex_cli_rs');
      if (endpoint === backend + '/models?client_version=0.167.1') {
        if (options.headers.authorization === 'Bearer ' + access) return Response.json({ error: { code: 'token_expired' } }, { status: 401 });
        assert.equal(options.headers.authorization, 'Bearer ' + access + '-renewed');
        return Response.json({ models: [{ slug: model, visibility: 'list', default_reasoning_level: 'high',
          supported_reasoning_levels: [{ effort: 'high' }] },
          { slug: 'hidden', visibility: 'hide' }] });
      }
      assert.equal(endpoint, backend + '/responses');
      assert.equal(options.headers.authorization, 'Bearer ' + access + '-renewed');
      assert.equal(options.headers['x-openai-internal-codex-responses-lite'], 'true');
      const data = JSON.parse(options.body);
      assert.equal(data.model, model);
      assert.equal(data.instructions, '');
      assert.equal(data.store, false);
      assert.equal(data.stream, true);
      assert.deepEqual(data.input[0], { type: 'additional_tools', role: 'developer', tools: [] });
      assert.deepEqual(data.input.at(-1).content, [{ type: 'input_text', text: 'Halo' }]);
      assert.deepEqual(data.reasoning, { effort: 'high', context: 'all_turns' });
      return new Response(new TextEncoder().encode(
        'event: response.output_text.delta\ndata: {"delta":"Hai"}\n\n' +
        'data: {"event":"response.done","data":{"response":{"usage":{"input_tokens":3,"output_tokens":1}}}}\n\n',
      ));
    };
    const handler = makeApp(loopback, provider);
    const request = (path, method = 'GET', body = undefined, cookie = sessionToken) => new Request(origin + '/api/chat/' + path, {
      method, headers: { origin, cookie: '__Host-solver-session=' + cookie },
      body: body && JSON.stringify(body),
    });
    const started = await handler(request('codex/connect', 'POST'));
    assert.equal(started.status, 200);
    const login = await started.json();
    assert.equal(login.callbackMode, 'manual');
    assert.equal(login.redirectUri, redirectUri);
    const authorize = new URL(login.authorizationUrl);
    assert.equal(authorize.origin + authorize.pathname, account + '/oauth/authorize');
    assert.equal(authorize.searchParams.get('client_id'), clientId);
    assert.equal(authorize.searchParams.get('scope'), 'openid profile email offline_access');
    assert.equal(authorize.searchParams.get('codex_cli_simplified_flow'), 'true');
    assert.equal(authorize.searchParams.get('resource'), null);
    codeChallenge = authorize.searchParams.get('code_challenge');
    const data = { transactionId: login.transactionId,
      callbackUrl: redirectUri + '?code=fixture-loopback-code&state=' + authorize.searchParams.get('state') };
    const complete = details => handler(request('codex/complete', 'POST', details));
    assert.equal((await complete({ ...data, transactionId: 'wrong' })).status, 400);
    assert.equal((await complete({ ...data, callbackUrl: data.callbackUrl.replace(':1455', ':1456') })).status, 400);
    assert.equal((await handler(request('codex/complete', 'POST', data, 'test.jwt.other'))).status, 409);
    assert.equal(exchanges, 0);
    assert.equal((await complete(data)).status, 200);
    assert.equal((await complete(data)).status, 409);
    assert.equal(exchanges, 1);
    assert(!saved.value.includes(access) && !saved.value.includes(refresh));

    const reloaded = makeApp(loopback, provider);
    const status = await (await reloaded(request('codex/status'))).json();
    assert.equal(status.account.label, 'ow***@example.test');
    assert.equal(status.account.planType, 'plus');
    const catalog = await (await reloaded(request('models'))).json();
    assert.deepEqual(catalog.models.map(entry => [entry.id, entry.reasoning]), [[model, ['high']]]);
    assert.equal(catalog.models[0].defaultReasoning, 'high');
    assert.equal(rotations, 1);
    const session = createCodexOAuth(loopback, provider).forOwner({ owner, sessionDigest: 'new-process', rpc });
    const events = await Array.fromAsync(session.stream({
      model, messages: [{ role: 'user', content: 'Halo' }], reasoning: 'high', signal,
    }));
    assert.deepEqual(events, [
      { type: 'text.delta', delta: 'Hai' },
      { type: 'response.completed', usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 } },
    ]);
  });
});

test('model discovery supports standard OpenAI data[] catalog, reactive 401 refresh, and partial stream normalization', async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const key = { ...(await exportJWK(publicKey)), kid: 'test-key-2', alg: 'RS256' };
  const account = 'https://auth.openai.com';
  let nonce, pending, saved, claim, refreshCount = 0, modelCalls = 0, streamCalls = 0;

  const upstream = async (url, options) => {
    const endpoint = String(url);
    if (endpoint === account + '/.well-known/jwks.json') return Response.json({ keys: [key] });
    if (endpoint === account + '/api/accounts/oauth/token') {
      if (options.body.get('grant_type') === 'refresh_token') {
        refreshCount++;
        return Response.json({
          token_type: 'Bearer', access_token: 'fresh-reactive-access-' + refreshCount,
          refresh_token: 'fresh-reactive-refresh-' + refreshCount, expires_in: 3600,
        });
      }
      const idToken = await new SignJWT({ nonce }).setProtectedHeader({ alg: 'RS256', kid: key.kid })
        .setIssuer(account).setAudience(config.OPENAI_CODEX_CLIENT_ID).setSubject('owner-fixture')
        .setIssuedAt().setExpirationTime('5m').sign(privateKey);
      return Response.json({
        token_type: 'Bearer', access_token: 'stale-unexpired-access', refresh_token: 'initial-refresh',
        expires_in: 3600, scope: 'openid chatgpt.tokens.use.direct', id_token: idToken,
      });
    }
    if (endpoint === 'https://api.openai.com/v1/models') {
      modelCalls++;
      if (options.headers.authorization === 'Bearer stale-unexpired-access') {
        return Response.json({ error: { code: 'token_expired' } }, { status: 401 });
      }
      assert.equal(options.headers.authorization, 'Bearer fresh-reactive-access-1');
      return Response.json({
        data: [
          { id: 'gpt-5.1-codex', supported_reasoning_efforts: ['low', 'medium', 'high'] },
          { id: 'o3-mini' },
          { id: 'gpt-4o' },
          { id: 'text-embedding-3-large' },
        ],
      });
    }
    if (endpoint === 'https://api.openai.com/v1/responses') {
      streamCalls++;
      if (streamCalls === 1) {
        return new Response(
          'data: {"type":"response.output_text.delta","delta":"Sebagian"}\n\ndata: {"type":"response.incomplete","response":{"incomplete_details":{"reason":"max_output_tokens"}}}\n\n',
          { headers: { 'content-type': 'text/event-stream' } },
        );
      }
      return new Response(
        'data: {"type":"response.completed","response":{"output":[{"content":[{"type":"output_text","text":"Lengkap tanpa delta"}]}]}}\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      );
    }
    assert.fail('Unexpected upstream endpoint: ' + endpoint);
  };

  const rpc = async (name, input) => {
    if (name === 'chat_codex_pending') {
      if (input.p_value) { pending = input; return 'started'; }
      const value = pending?.p_value ?? null;
      pending = null;
      return value;
    }
    if (input.p_action === 'get') return saved;
    if (input.p_action === 'claim') { if (claim) return null; claim = input.p_claim; return saved; }
    if (['save', 'commit'].includes(input.p_action)) {
      claim = undefined;
      return saved = { value: input.p_value, refreshAt: input.p_refresh_at };
    }
    claim = undefined;
    return saved;
  };

  const oauth = createCodexOAuth(config, upstream);
  const session = oauth.forOwner({ owner, sessionDigest: 'reactive-session', rpc });
  const { authorizationUrl } = await session.start();
  const parsed = new URL(authorizationUrl);
  nonce = parsed.searchParams.get('nonce');
  await session.finish(config.OPENAI_CODEX_REDIRECT_URI + '?code=ok-code&state=' + parsed.searchParams.get('state'));

  // Access token has future refreshAt, yet upstream returns 401 -> must refresh reactively once!
  const signal = new AbortController().signal;
  const models = await session.models(signal);
  assert.equal(refreshCount, 1);
  assert.equal(modelCalls, 2);
  assert.deepEqual(models.map(m => [m.id, m.reasoning]), [
    ['gpt-5.1-codex', ['low', 'medium', 'high']],
    ['o3-mini', []],
    ['gpt-4o', []],
  ]);

  // response.incomplete yields partial marker cleanly
  const partialEvents = [];
  for await (const ev of session.stream({ model: 'gpt-5.1-codex', messages: [{ role: 'user', content: 'Hi' }], signal })) {
    partialEvents.push(ev);
  }
  assert.deepEqual(partialEvents, [
    { type: 'text.delta', delta: 'Sebagian' },
    { type: 'response.incomplete', reason: 'max_output_tokens' },
  ]);

  // response.completed without prior deltas still emits output text cleanly
  const fallbackEvents = [];
  for await (const ev of session.stream({ model: 'gpt-5.1-codex', messages: [{ role: 'user', content: 'Hi' }], signal })) {
    fallbackEvents.push(ev);
  }
  assert.deepEqual(fallbackEvents, [
    { type: 'text.delta', delta: 'Lengkap tanpa delta' },
    { type: 'response.completed' },
  ]);
});

test('diagnostics requires verified persistence before reporting ready, and concurrent refreshes coalesce onto one exchange', async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const key = { ...(await exportJWK(publicKey)), kid: 'test-key-3', alg: 'RS256' };
  const account = 'https://auth.openai.com';
  let nonce, pending, saved, claim, refreshCount = 0;

  const upstream = async (url, options) => {
    const endpoint = String(url);
    if (endpoint === account + '/.well-known/jwks.json') return Response.json({ keys: [key] });
    if (endpoint === account + '/api/accounts/oauth/token') {
      if (options.body.get('grant_type') === 'refresh_token') {
        refreshCount++;
        // Simulate real upstream latency so the second concurrent caller hits the lock.
        await new Promise(resolve => setTimeout(resolve, 60));
        return Response.json({
          token_type: 'Bearer', access_token: 'coalesced-access-' + refreshCount,
          refresh_token: 'coalesced-refresh-' + refreshCount, expires_in: 3600,
        });
      }
      const idToken = await new SignJWT({ nonce }).setProtectedHeader({ alg: 'RS256', kid: key.kid })
        .setIssuer(account).setAudience(config.OPENAI_CODEX_CLIENT_ID).setSubject('owner-fixture')
        .setIssuedAt().setExpirationTime('5m').sign(privateKey);
      return Response.json({
        token_type: 'Bearer', access_token: 'expired-access', refresh_token: 'initial-refresh',
        expires_in: 1, scope: 'openid chatgpt.tokens.use.direct', id_token: idToken,
      });
    }
    if (endpoint === 'https://api.openai.com/v1/models') {
      assert.equal(options.headers.authorization, 'Bearer coalesced-access-1');
      return Response.json({ data: [{ id: 'gpt-5.1-codex', supported_reasoning_efforts: ['medium'] }] });
    }
    if (endpoint === 'https://api.openai.com/v1/responses') {
      assert.equal(options.headers.authorization, 'Bearer coalesced-access-1');
      return new Response(
        'data: {"type":"response.output_text.delta","delta":"OK"}\n\ndata: {"type":"response.completed"}\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      );
    }
    assert.fail('Unexpected upstream endpoint: ' + endpoint);
  };

  const rpc = async (name, input) => {
    if (name === 'chat_codex_pending') {
      if (input.p_value) { pending = input; return 'started'; }
      const value = pending?.p_value ?? null;
      pending = null;
      return value;
    }
    if (input.p_action === 'get') return saved;
    if (input.p_action === 'claim') { if (claim) return null; claim = input.p_claim; return saved; }
    if (['save', 'commit'].includes(input.p_action)) {
      claim = undefined;
      return saved = { value: input.p_value, refreshAt: input.p_refresh_at };
    }
    claim = undefined;
    return saved;
  };

  const oauth = createCodexOAuth(config, upstream);
  const sessionA = oauth.forOwner({ owner, sessionDigest: 'concurrent-session-a', rpc });
  const sessionB = oauth.forOwner({ owner, sessionDigest: 'concurrent-session-b', rpc });
  const { authorizationUrl } = await sessionA.start();
  const parsed = new URL(authorizationUrl);
  nonce = parsed.searchParams.get('nonce');
  await sessionA.finish(config.OPENAI_CODEX_REDIRECT_URI + '?code=ok-code&state=' + parsed.searchParams.get('state'));

  // Force both refreshAt AND expiresAt into the past so concurrent callers cannot use the stale token.
  saved.refreshAt = '2000-01-01T00:00:00Z';
  await new Promise(resolve => setTimeout(resolve, 1100));

  const signal = new AbortController().signal;
  const [modelsA, modelsB] = await Promise.all([
    sessionA.models(signal, { fresh: true }),
    sessionB.models(signal, { fresh: true }),
  ]);
  assert.equal(refreshCount, 1, 'concurrent refresh requests must coalesce onto a single token exchange');
  assert.equal(modelsA[0].id, 'gpt-5.1-codex');
  assert.equal(modelsB[0].id, 'gpt-5.1-codex');

  // Verify diagnostics does NOT report ready: true when no completed assistant message is persisted yet.
  const sessionToken = 'test.jwt.owner';
  const app = createChat({
    env: {
      ...config, SUPABASE_URL: 'https://solver-test.supabase.co', SUPABASE_SECRET_KEY: 'sb_secret_fixture',
      SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_fixture', OWNER_USER_ID: owner, OWNER_AUTH_EMAIL: 'owner@example.test',
      OWNER_AUTH_PASSWORD: 'internal-password-fixture-with-32-plus-characters', OWNER_LOGIN_PASSWORD: 'owner-password-fixture',
    },
    fetchImpl: async (url, options) => {
      if (!String(url).startsWith('https://solver-test.supabase.co/')) return upstream(url, options);
      if (url.pathname === '/auth/v1/user') return Response.json({ id: owner });
      if (url.pathname === '/rest/v1/rpc/chat_session_action') return Response.json(true);
      if (url.pathname === '/rest/v1/chat_messages') return Response.json([]); // No persisted history yet!
      return Response.json(await rpc(url.pathname.slice('/rest/v1/rpc/'.length), JSON.parse(options.body)));
    },
  });

  const probeResponse = await app(new Request(origin + '/api/chat/codex/test', {
    method: 'POST',
    headers: { origin, cookie: '__Host-solver-session=' + sessionToken },
    body: JSON.stringify({ modelId: 'gpt-5.1-codex' }),
  }));
  assert.equal(probeResponse.status, 200);
  const diagnosis = await probeResponse.json();
  assert.equal(diagnosis.steps.models, 'passed');
  assert.equal(diagnosis.steps.inference, 'passed');
  assert.equal(diagnosis.steps.streaming, 'passed');
  assert.equal(diagnosis.steps.persistence, 'pending');
  assert.equal(diagnosis.ready, false, 'diagnostics must NOT report ready: true while persistence is pending');
});
