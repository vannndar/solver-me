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
  assert.equal(createCodexOAuth({}), null);
  assert.equal(createCodexOAuth({ ...config, OPENAI_CODEX_CLIENT_ID: 'dynamic_agent_client' }), null);
  assert.equal(createCodexOAuth({ ...config, OPENAI_CODEX_REDIRECT_URI: 'http://localhost:1455/auth/callback' }), null);
  const app = createChat({ env: config, fetchImpl: () => assert.fail('request escaped the check') });
  const reply = await app(new Request(config.OPENAI_CODEX_REDIRECT_URI + '?code=private-code&state=private-state'));
  assert.equal(reply.status, 200);
  assert.doesNotMatch(await reply.text(), /private-code|private-state/);
  assert.equal(reply.headers.get('referrer-policy'), 'no-referrer');
  assert.equal((await app(new Request(origin + '/api/chat/codex/connect', { method: 'POST' }))).status, 401);
  assert.equal((await app(new Request(origin + '/api/chat/codex/complete', { method: 'POST' }))).status, 401);
});

test('owner callback enforces PKCE, state and plan permission, then streams with protected credentials', async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const key = { ...(await exportJWK(publicKey)), kid: 'test-key', alg: 'RS256' };
  const account = 'https://auth.openai.com';
  const permission = 'chatgpt.tokens.use.direct';
  let nonce, challenge, grantScope = 'openid', pending, saved, refreshCount = 0, refreshRevoked, exchangeCount = 0;
  let refreshDenied = false;
  const access = 'fixture-access-private', refresh = 'fixture-refresh-private';
  const oauth = createCodexOAuth(config, async (url, options) => {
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
      assert.equal(options.body.get('redirect_uri'), config.OPENAI_CODEX_REDIRECT_URI);
      assert.equal(createHash('sha256').update(options.body.get('code_verifier')).digest('base64url'), challenge);
      const idToken = await new SignJWT({ nonce }).setProtectedHeader({ alg: 'RS256', kid: key.kid })
        .setIssuer(account).setAudience(config.OPENAI_CODEX_CLIENT_ID).setSubject('owner-fixture')
        .setIssuedAt().setExpirationTime('5m').sign(privateKey);
      return Response.json({ token_type: 'Bearer', access_token: access, refresh_token: refresh, expires_in: 3600, scope: grantScope, id_token: idToken });
    }
    if (endpoint === 'https://api.openai.com/v1/models') {
      assert.equal(options.headers.authorization, 'Bearer ' + access + '-renewed');
      return Response.json({ models: [
        { slug: 'fixture-hidden', visibility: 'hidden' },
        { slug: 'fixture-codex', display_name: 'Fixture Codex', visibility: 'list' },
      ] });
    }
    if (endpoint === 'https://api.openai.com/v1/responses') {
      assert.equal(options.headers.authorization, 'Bearer ' + access + '-renewed');
      assert.deepEqual(JSON.parse(options.body), { model: 'fixture-codex', input: [{ role: 'user', content: 'Halo' }], store: false, stream: true });
      return new Response('data: {"type":"response.output_text.delta","delta":"Hai"}\n\ndata: {"type":"response.completed"}\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    assert.equal(endpoint, account + '/api/accounts/oauth/revoke');
    refreshRevoked = options.body.get('token');
    return new Response('');
  });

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
    const url = new URL(await session.start());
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
  assert.deepEqual(await session.models(signal), [{ id: 'fixture-codex', label: 'Fixture Codex' }]);
  const events = [];
  for await (const event of session.stream({ model: 'fixture-codex', messages: [{ role: 'user', content: 'Halo' }], signal })) {
    events.push(event);
  }
  assert.deepEqual(events, [{ type: 'text.delta', delta: 'Hai' }, { type: 'response.completed' }]);
  assert.equal(refreshCount, 1);
  assert(await session.disconnect());
  assert.equal(refreshRevoked, refresh + '-renewed');
  assert(!await session.connected());

  await session.finish(await start());
  saved.refreshAt = '2000-01-01T00:00:00Z';
  refreshDenied = true;
  await assert.rejects(session.models(signal), { status: 409, code: 'codex_reconnect_required' });
  assert(!await session.connected());
});
