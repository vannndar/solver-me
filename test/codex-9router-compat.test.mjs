import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createCodexOAuth } from '../lib/codex-oauth.mjs';
import { MAX_REFRESH_AGE_MS, extractAccountMetadata } from '../lib/codex/credentials.mjs';
import { classifyOAuthRefreshError, extractUsageLimitResetMs, responseError } from '../lib/codex/errors.mjs';
import { buildResponsesPayload } from '../lib/codex/request.mjs';
import { normalizeResponseUsage, normalizeResponsesStream } from '../lib/codex/stream.mjs';
import { streamReply } from '../lib/chat-stream.mjs';
import { createChat } from '../lib/chat.mjs';

const origin = 'https://solver.example';
const owner = 'b786e638-50f5-427a-b576-81674868be53';
const config = {
  OPENAI_CODEX_CLIENT_ID: 'oaiapp_solver_compat',
  OPENAI_CODEX_CLIENT_SECRET: 'fixture-confidential-secret',
  OPENAI_CODEX_STORAGE_KEY: randomBytes(32).toString('base64url'),
  OPENAI_CODEX_REDIRECT_URI: origin + '/api/chat/codex/callback',
};

test('extracts non-sensitive Codex account metadata and propagates ChatGPT-Account-ID header', async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const key = { ...(await exportJWK(publicKey)), kid: 'compat-k1', alg: 'RS256' };
  const account = 'https://auth.openai.com';
  let nonce, pending, saved;
  const seenAccountHeaders = [];

  const meta = extractAccountMetadata({
    email: 'developer@example.com',
    'https://api.openai.com/auth': {
      chatgpt_account_id: 'acct_chatgpt_99',
      chatgpt_plan_type: 'plus',
    },
  });
  assert.deepEqual(meta, {
    accountId: 'acct_chatgpt_99',
    planType: 'plus',
    accountLabel: 'de***@example.com',
  });

  const upstream = async (url, options) => {
    const href = String(url);
    if (href === account + '/.well-known/jwks.json') return Response.json({ keys: [key] });
    if (href === account + '/api/accounts/oauth/token') {
      const idToken = await new SignJWT({
        nonce,
        email: 'developer@example.com',
        'https://api.openai.com/auth': {
          chatgpt_account_id: 'acct_chatgpt_99',
          chatgpt_plan_type: 'plus',
        },
      }).setProtectedHeader({ alg: 'RS256', kid: key.kid })
        .setIssuer(account).setAudience(config.OPENAI_CODEX_CLIENT_ID).setSubject('sub-compat-1')
        .setIssuedAt().setExpirationTime('5m').sign(privateKey);
      return Response.json({
        token_type: 'Bearer', access_token: 'acc-meta-1', refresh_token: 'ref-meta-1',
        expires_in: 3600, scope: 'openid chatgpt.tokens.use.direct', id_token: idToken,
      });
    }
    if (href === 'https://api.openai.com/v1/models') {
      seenAccountHeaders.push(options.headers['ChatGPT-Account-ID']);
      return Response.json({ data: [{ id: 'gpt-5.1-codex', supported_reasoning_efforts: ['medium'] }] });
    }
    if (href === 'https://api.openai.com/v1/responses') {
      seenAccountHeaders.push(options.headers['ChatGPT-Account-ID']);
      return new Response('data: {"type":"response.output_text.delta","delta":"OK"}\n\ndata: {"type":"response.completed"}\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    assert.fail('Unexpected URL: ' + href);
  };

  const rpc = async (name, input) => {
    if (name === 'chat_codex_pending') {
      if (input.p_value) { pending = input.p_value; return 'started'; }
      const val = pending; pending = null; return val;
    }
    if (input.p_action === 'get') return saved;
    if (input.p_action === 'save') return saved = { value: input.p_value, refreshAt: input.p_refresh_at };
    return saved;
  };

  const oauth = createCodexOAuth(config, upstream);
  const session = oauth.forOwner({ owner, sessionDigest: 'digest-meta', rpc });
  const { authorizationUrl } = await session.start();
  const parsed = new URL(authorizationUrl);
  nonce = parsed.searchParams.get('nonce');
  await session.finish(config.OPENAI_CODEX_REDIRECT_URI + '?code=c1&state=' + parsed.searchParams.get('state'));

  const signal = new AbortController().signal;
  await session.models(signal);
  for await (const _ev of session.stream({ model: 'gpt-5.1-codex', messages: [{ role: 'user', content: 'Hi' }], signal })) { /* drain */ }
  assert.deepEqual(seenAccountHeaders, ['acct_chatgpt_99', 'acct_chatgpt_99']);

  const evidence = await session.evidence();
  assert.equal(evidence.accountLabel, 'de***@example.com');
  assert.equal(evidence.planType, 'plus');
  assert.equal(JSON.stringify(evidence).includes('developer@example.com'), false);

  // Verify /codex/status exposes sanitized account metadata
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
      return Response.json(await rpc(url.pathname.slice('/rest/v1/rpc/'.length), JSON.parse(options.body)));
    },
  });
  const statusRes = await app(new Request(origin + '/api/chat/codex/status', {
    headers: { cookie: '__Host-solver-session=test.jwt.owner' },
  }));
  assert.equal(statusRes.status, 200);
  const statusJson = await statusRes.json();
  assert.deepEqual(statusJson.account, {
    label: 'de***@example.com',
    planType: 'plus',
    lastRefreshAt: evidence.lastRefreshAt,
  });
});

test('transforms requests like 9Router CodexExecutor (system->developer, strips server IDs, enforces allowlist)', () => {
  const payload = buildResponsesPayload({
    model: 'gpt-5.1-codex',
    reasoning: 'high',
    instructions: 'Be concise.',
    messages: [
      { role: 'system', content: 'Internal system context' },
      { type: 'item_reference', id: 'rs_should_drop' },
      'fc_string_ref',
      { id: 'msg_123', role: 'user', content: 'Hello' },
      { id: 'resp_456', role: 'assistant', content: 'Hi' },
      { id: 'keep_custom_id', role: 'user', content: 'Next' },
    ],
    extraParams: {
      temperature: 0.9,
      max_tokens: 100,
      max_output_tokens: 200,
      previous_response_id: 'resp_prev',
      user: 'leak',
    },
  });

  assert.deepEqual(payload, {
    model: 'gpt-5.1-codex',
    input: [
      { role: 'developer', content: 'Internal system context' },
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'Hi' },
      { id: 'keep_custom_id', role: 'user', content: 'Next' },
    ],
    instructions: 'Be concise.',
    store: false,
    stream: true,
    reasoning: { effort: 'high' },
  });
});

test('classifies permanent 9Router refresh errors, triggers 8-day stale refresh, and prevents redundant refreshes on stale HTTP 401', async () => {
  for (const marker of ['refresh_token_expired', 'refresh_token_reused', 'refresh_token_invalidated', 'invalid_grant']) {
    assert.equal(classifyOAuthRefreshError({ error: marker }, 400).permanent, true);
    assert.equal(classifyOAuthRefreshError({ error: 'oauth_error', error_description: `Token error: ${marker}` }, 400).permanent, true);
  }
  assert.equal(classifyOAuthRefreshError({ error: 'temporarily_unavailable' }, 503).permanent, false);

  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const key = { ...(await exportJWK(publicKey)), kid: 'compat-k2', alg: 'RS256' };
  const account = 'https://auth.openai.com';
  let nonce, pending, saved, claim;
  let refreshCount = 0;
  let refreshErrorCode = null;
  let failAllWith401ForTokenA = false;

  const upstream = async (url, options) => {
    const href = String(url);
    if (href === account + '/.well-known/jwks.json') return Response.json({ keys: [key] });
    if (href === account + '/api/accounts/oauth/token') {
      if (options.body.get('grant_type') === 'refresh_token') {
        refreshCount++;
        if (refreshErrorCode) {
          return Response.json({ error: refreshErrorCode }, { status: refreshErrorCode === 'temporarily_unavailable' ? 503 : 400 });
        }
        await new Promise(resolve => setTimeout(resolve, 40));
        return Response.json({
          token_type: 'Bearer',
          access_token: 'tokenB-' + refreshCount,
          refresh_token: 'refreshB-' + refreshCount,
          expires_in: 3600,
        });
      }
      const idToken = await new SignJWT({ nonce }).setProtectedHeader({ alg: 'RS256', kid: key.kid })
        .setIssuer(account).setAudience(config.OPENAI_CODEX_CLIENT_ID).setSubject('sub-refresh')
        .setIssuedAt().setExpirationTime('5m').sign(privateKey);
      return Response.json({
        token_type: 'Bearer', access_token: 'tokenA', refresh_token: 'refreshA',
        expires_in: 3600, scope: 'openid chatgpt.tokens.use.direct', id_token: idToken,
      });
    }
    if (href === 'https://api.openai.com/v1/models') {
      const auth = options.headers.authorization;
      if (failAllWith401ForTokenA && auth === 'Bearer tokenA') {
        return Response.json({ error: { code: 'token_expired' } }, { status: 401 });
      }
      return Response.json({ data: [{ id: 'gpt-5.1-codex' }] });
    }
    assert.fail('Unexpected URL: ' + href);
  };

  const rpc = async (name, input) => {
    if (name === 'chat_codex_pending') {
      if (input.p_value) { pending = input.p_value; return 'started'; }
      const val = pending; pending = null; return val;
    }
    if (input.p_action === 'get') return saved;
    if (input.p_action === 'claim') { if (claim) return null; claim = input.p_claim; return saved; }
    if (['save', 'commit'].includes(input.p_action)) {
      claim = undefined;
      return saved = { value: input.p_value, refreshAt: input.p_refresh_at };
    }
    if (input.p_action === 'release') {
      if (claim === input.p_claim) claim = undefined;
      return true;
    }
    if (input.p_action === 'remove') {
      const prev = saved;
      saved = null;
      claim = undefined;
      return prev;
    }
    return saved;
  };

  const oauth = createCodexOAuth(config, upstream);
  const s1 = oauth.forOwner({ owner, sessionDigest: 's1', rpc });
  const s2 = oauth.forOwner({ owner, sessionDigest: 's2', rpc });
  const { authorizationUrl } = await s1.start();
  const parsed = new URL(authorizationUrl);
  nonce = parsed.searchParams.get('nonce');
  await s1.finish(config.OPENAI_CODEX_REDIRECT_URI + '?code=c2&state=' + parsed.searchParams.get('state'));

  // Concurrent stale 401s with tokenA must trigger only ONE refresh exchange!
  failAllWith401ForTokenA = true;
  const signal = new AbortController().signal;
  const [m1, m2] = await Promise.all([s1.models(signal, { fresh: true }), s2.models(signal, { fresh: true })]);
  assert.equal(refreshCount, 1, 'second stale 401 must reuse committed tokenB without redundant refresh');
  assert.equal(m1[0].id, 'gpt-5.1-codex');
  assert.equal(m2[0].id, 'gpt-5.1-codex');

  // Verify 8-day maxRefreshAgeMs triggers proactive refresh even when refreshAt is still in future
  const realDateNow = Date.now;
  try {
    const baseNow = realDateNow();
    Date.now = () => baseNow + MAX_REFRESH_AGE_MS + 1000;
    saved.refreshAt = new Date(baseNow + MAX_REFRESH_AGE_MS + 600_000).toISOString();
    await s1.models(signal, { fresh: true });
    assert.equal(refreshCount, 2, 'must refresh proactively after 8-day maxRefreshAgeMs');
  } finally {
    Date.now = realDateNow;
  }

  // Transient 503 during forced refresh must release lock and keep credentials intact
  saved.refreshAt = '2000-01-01T00:00:00Z';
  refreshErrorCode = 'temporarily_unavailable';
  await assert.rejects(s1.models(signal, { fresh: true }), { code: 'OAUTH_EXCHANGE_FAILED' });
  assert.equal(await s1.connected(), true, 'transient refresh error must not delete credentials');
  assert.equal(claim, undefined, 'lease must be released');

  // Permanent refresh_token_reused error must clear credentials and require reconnect
  refreshErrorCode = 'refresh_token_reused';
  await assert.rejects(s1.models(signal, { fresh: true }), { status: 409, code: 'codex_reconnect_required' });
  assert.equal(await s1.connected(), false, 'permanent refresh error must clear credentials');
});

test('normalizes Responses token usage (9Router shape) and propagates usage + overload/limit errors through streamReply', async () => {
  // Zeroed placeholder must be ignored
  assert.equal(normalizeResponseUsage({ input_tokens: 0, output_tokens: 0, total_tokens: 0 }), null);

  // Inconsistent total_tokens is derived from input + output
  assert.deepEqual(normalizeResponseUsage({
    input_tokens: 300,
    output_tokens: 20,
    total_tokens: 999,
    input_tokens_details: { cached_tokens: 100 },
    output_tokens_details: { reasoning_tokens: 5 },
  }), {
    inputTokens: 300,
    outputTokens: 20,
    totalTokens: 320,
    cachedTokens: 100,
    reasoningTokens: 5,
  });

  // 429 usage_limit_reached reset parsing
  const fixedNow = 1_700_000_000_000;
  assert.equal(extractUsageLimitResetMs({ error: { type: 'usage_limit_reached', resets_in_seconds: 120 } }, fixedNow), fixedNow + 120_000);
  const limitErr = responseError(429, 'usage_limit_reached', 'inference', { error: { type: 'usage_limit_reached', resets_in_seconds: 120 } });
  assert.equal(limitErr.status, 429);
  assert.equal(limitErr.code, 'USAGE_LIMIT_REACHED');
  assert(limitErr.resetsAt > Date.now());

  // In-stream overload classification
  const overloadSse = new ReadableStream({
    start(ctrl) {
      ctrl.enqueue(new TextEncoder().encode('data: {"type":"error","error":{"code":"server_is_overloaded","message":"busy"}}\n\n'));
      ctrl.close();
    },
  });
  await assert.rejects(async () => {
    for await (const _e of normalizeResponsesStream(overloadSse, 200)) { /* drain */ }
  }, { status: 503, code: 'SERVICE_UNAVAILABLE' });

  // End-to-end streamReply emits normalized usage in final SSE event
  const response = streamReply({
    request: new Request(origin + '/api/chat/respond', { method: 'POST' }),
    provider: {
      async *stream() {
        yield { type: 'text.delta', delta: 'Halo' };
        yield {
          type: 'response.completed',
          usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150, cachedTokens: 40 },
        };
      },
    },
    model: 'gpt-5.1-codex',
    messages: [{ role: 'user', content: 'Hi' }],
    save: async () => true,
    reservation: { answer: { id: 'ans-1', thread_id: 'thr-1' }, user: { id: 'usr-1', content: 'Hi' } },
    requestId: 'req-usage-1',
    headers: { 'cache-control': 'no-store' },
  });

  const text = await response.text();
  const packets = text.split('\n\n').filter(Boolean).map(line => JSON.parse(line.replace(/^data: /, '')));
  const completed = packets.find(p => p.type === 'response.completed');
  assert.deepEqual(completed.usage, {
    inputTokens: 120,
    outputTokens: 30,
    totalTokens: 150,
    cachedTokens: 40,
  });
});
