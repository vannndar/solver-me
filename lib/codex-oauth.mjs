import { createHash, randomBytes } from 'node:crypto';
import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose';
import { account, codexConfig, issuer, opaqueValue, resource } from './codex/config.mjs';
import { CodexOAuthError, classifyOAuthRefreshError, responseError } from './codex/errors.mjs';
import { extractAccountMetadata, ownerCredentials } from './codex/credentials.mjs';
import { createCodexCaller } from './codex/caller.mjs';

const permission = 'chatgpt.tokens.use.direct';
const scopes = 'openid profile email offline_access resource.invoke ' + permission;
const random = () => randomBytes(32).toString('base64url');
const sha256Base64url = state => createHash('sha256').update(state).digest('base64url');
const bearer = value => typeof value === 'string' && value.length > 0 && value.length <= 16_384 && /^[\x21-\x7e]+$/.test(value);

export function createCodexOAuth(env, fetchImpl = fetch) {
  const { id, secret, key, redirect, origin, callbackMode } = codexConfig(env);
  const caller = createCodexCaller(fetchImpl);
  const jwks = createRemoteJWKSet(new URL(issuer + '/.well-known/jwks.json'), {
    [customFetch]: fetchImpl, timeoutDuration: 5000,
  });
  const form = value => new URLSearchParams({ value }).toString().slice(6);
  const post = (path, body) => fetchImpl(account + path, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: {
      'content-type': 'application/x-www-form-urlencoded', accept: 'application/json',
      ...(secret && { authorization: 'Basic ' + Buffer.from(form(id) + ':' + form(secret)).toString('base64') }),
    },
    body: new URLSearchParams({ ...body, client_id: id }),
  });
  async function exchange(body) {
    const response = await post('/oauth/token', { ...body, resource }).catch(() => {
      throw new CodexOAuthError(502, 'Server login OpenAI belum dapat dihubungi. Coba lagi.', 'OAUTH_EXCHANGE_FAILED');
    });
    const result = await response.json().catch(() => null);
    if (!response.ok) {
      const status = response.status;
      const code = result?.error;
      const refreshClassification = classifyOAuthRefreshError(result, status);
      if (refreshClassification.permanent) {
        throw new CodexOAuthError(409, 'Sesi OAuth sudah berakhir. Mulai login lagi.', 'RECONNECT_REQUIRED', status);
      }
      if (code === 'invalid_client' || code === 'unauthorized_client') {
        throw new CodexOAuthError(502, 'OpenAI menolak client Solver.me. Periksa registrasi dan secret OAuth.', 'OAUTH_CLIENT_INVALID', status);
      }
      if (code === 'redirect_uri_mismatch') {
        throw new CodexOAuthError(502, 'Alamat callback tidak cocok dengan registrasi OpenAI.', 'CALLBACK_MISMATCH', status);
      }
      if (['insufficient_scope', 'invalid_scope'].includes(code) || status === 429) {
        throw responseError(status, code, 'inference', result);
      }
      throw new CodexOAuthError(502, 'OpenAI belum dapat menyelesaikan login Codex.', 'OAUTH_EXCHANGE_FAILED', status);
    }
    if (!result || typeof result !== 'object') {
      throw new CodexOAuthError(502, 'OpenAI mengirim respons login yang tidak valid.', 'OAUTH_EXCHANGE_FAILED', response.status);
    }
    return result;
  }
  const grant = (result, previous) => {
    const scope = result.scope ?? previous?.scope;
    const refresh = result.refresh_token ?? previous?.refresh;
    if (typeof scope !== 'string' || !scope.split(/\s+/).includes(permission)) {
      throw new CodexOAuthError(422, 'Izin penggunaan paket ChatGPT belum diberikan.', 'PLAN_PERMISSION_MISSING');
    }
    if (!bearer(result.access_token) || !bearer(refresh) || !/^bearer$/i.test(result.token_type || '') ||
      !Number.isFinite(result.expires_in) || result.expires_in <= 0 || result.expires_in > 604_800) {
      throw new CodexOAuthError(502, 'OpenAI belum memberikan sesi Codex yang dapat dipakai.');
    }
    return { access: result.access_token, refresh, scope, expiresAt: Date.now() + result.expires_in * 1000 };
  };


  function forOwner({ owner, sessionDigest, rpc }) {
    const credentials = ownerCredentials({ id, key, owner, sessionDigest, rpc, post, exchange, grant });
    return {
      connected: credentials.connected,
      evidence: credentials.evidence,
      disconnect: credentials.disconnect,
      async start() {
        const state = random(), nonce = random(), verifier = random();
        if (!await credentials.begin(state, { nonce, verifier, redirectUri: redirect.href, callbackMode })) {
          throw new CodexOAuthError(409, 'Putuskan koneksi Codex yang aktif atau masuk kembali.');
        }
        const authorize = new URL(account + '/authorize');
        authorize.search = new URLSearchParams({
          client_id: id, redirect_uri: redirect.href, scope: scopes, resource, state, nonce,
          response_type: 'code', code_challenge_method: 'S256', code_challenge: sha256Base64url(verifier),
        });
        return { transactionId: sha256Base64url(state), authorizationUrl: authorize.href, callbackMode, expiresIn: 600 };
      },
      async finish(callback, transactionId) {
        const url = URL.parse(callback);
        const states = url?.searchParams.getAll('state');
        const state = states?.[0];
        const code = url?.searchParams.get('code');
        const declined = url?.searchParams.has('error');
        if (url?.origin !== redirect.origin || url.pathname !== redirect.pathname || url.hash || url.username || url.password ||
          states.length !== 1 || !opaqueValue.test(state) ||
          (callbackMode === 'manual' && transactionId === undefined) ||
          (transactionId !== undefined && transactionId !== sha256Base64url(state)) ||
          (url.searchParams.has('client_id') && url.searchParams.get('client_id') !== id) ||
          (url.searchParams.has('iss') && url.searchParams.get('iss') !== issuer) ||
          (!declined && (!bearer(code) || url.searchParams.getAll('code').length !== 1))) {
          throw new CodexOAuthError(400, 'Gunakan URL callback dan transaksi login yang dimulai di Solver.me.', 'CALLBACK_MISMATCH');
        }

        const saved = await credentials.consume(state);
        if (!saved) throw new CodexOAuthError(409, 'Login ini sudah dipakai atau kedaluwarsa. Mulai lagi.', 'OAUTH_TRANSACTION_EXPIRED');
        if ((saved.callbackMode ?? 'automatic') !== callbackMode || (saved.redirectUri ?? redirect.href) !== redirect.href) {
          throw new CodexOAuthError(409, 'Konfigurasi OAuth berubah saat login. Mulai lagi.', 'CALLBACK_MISMATCH');
        }
        if (declined) throw new CodexOAuthError(422, 'OpenAI belum memberikan akses. Mulai login lagi.', 'OAUTH_AUTHORIZATION_DENIED');

        let tokens, payload;
        try {
          const result = await exchange({
            grant_type: 'authorization_code', code, redirect_uri: redirect.href, code_verifier: saved.verifier,
          });
          tokens = grant(result);
          ({ payload } = await jwtVerify(result.id_token, jwks, {
            issuer, audience: id, algorithms: ['RS256'], requiredClaims: ['exp', 'sub', 'nonce'],
          }).catch(() => { throw new CodexOAuthError(422, 'Identitas OpenAI tidak dapat diverifikasi.', 'OAUTH_IDENTITY_INVALID'); }));
          if (payload.nonce !== saved.nonce || typeof payload.sub !== 'string' || !payload.sub ||
            ((payload.azp !== undefined || Array.isArray(payload.aud) && payload.aud.length > 1) && payload.azp !== id)) {
            throw new CodexOAuthError(422, 'Identitas OpenAI tidak cocok dengan sesi login.', 'OAUTH_IDENTITY_INVALID');
          }
        } catch (error) {
          if (error instanceof CodexOAuthError) error.stage = 'exchange';
          throw error;
        }
        const accountMeta = extractAccountMetadata(payload);
        if (!await credentials.store({
          ...tokens,
          subject: payload.sub,
          ...accountMeta,
          lastRefreshAt: Date.now(),
          version: 1,
        })) {
          await credentials.revoke(tokens.refresh);
          throw new CodexOAuthError(409, 'Sesi koneksi sudah berubah. Coba lagi.');
        }
      },
      async models(signal, { fresh = false } = {}) {
        const ctx = await credentials.accessContext();
        try {
          return await caller.models(ctx?.access ?? null, signal, fresh, ctx?.accountId);
        } catch (error) {
          if (ctx?.access && error instanceof CodexOAuthError && error.httpStatus === 401 && ['RECONNECT_REQUIRED', 'TOKEN_EXPIRED'].includes(error.code)) {
            const renewed = await credentials.accessContext({ forceRefresh: true, failedAccess: ctx.access });
            return caller.models(renewed?.access ?? null, signal, true, renewed?.accountId);
          }
          throw error;
        }
      },
      async *stream(request) {
        const ctx = await credentials.accessContext();
        let emitted = false;
        try {
          for await (const event of caller.stream(ctx?.access ?? null, { ...request, accountId: ctx?.accountId })) {
            emitted = true;
            yield event;
          }
        } catch (error) {
          if (!emitted && ctx?.access && error instanceof CodexOAuthError && error.httpStatus === 401 && ['RECONNECT_REQUIRED', 'TOKEN_EXPIRED'].includes(error.code)) {
            const renewed = await credentials.accessContext({ forceRefresh: true, failedAccess: ctx.access });
            yield* caller.stream(renewed?.access ?? null, { ...request, accountId: renewed?.accountId });
            return;
          }
          throw error;
        }
      },
    };
  }
  return { origin, redirectOrigin: redirect.origin, callbackMode, forOwner };
}
