import { createHash, randomBytes } from 'node:crypto';
import { createRemoteJWKSet, customFetch, decodeJwt, jwtVerify } from 'jose';
import { account, codexCli, codexConfig, issuer, opaqueValue, resource } from './codex/config.mjs';
import { CodexOAuthError, classifyOAuthRefreshError, responseError } from './codex/errors.mjs';
import { extractAccountMetadata, ownerCredentials } from './codex/credentials.mjs';
import { createCodexCaller } from './codex/caller.mjs';

const permission = 'chatgpt.tokens.use.direct';
const scopes = 'openid profile email offline_access resource.invoke ' + permission;
const random = () => randomBytes(32).toString('base64url');
const sha256Base64url = state => createHash('sha256').update(state).digest('base64url');
const bearer = value => typeof value === 'string' && value.length > 0 && value.length <= 16_384 && /^[\x21-\x7e]+$/.test(value);

export function createCodexOAuth(env, fetchImpl = fetch) {
  const { id, secret, key, redirect, origin, callbackMode, loopback } = codexConfig(env);
  const caller = createCodexCaller(fetchImpl, loopback);
  const jwks = createRemoteJWKSet(new URL(issuer + '/.well-known/jwks.json'), {
    [customFetch]: fetchImpl, timeoutDuration: 5000,
  });
  const form = value => new URLSearchParams({ value }).toString().slice(6);
  const authBase = loopback ? issuer : account;
  const post = (path, body) => {
    const params = { ...body, client_id: id };
    const json = loopback && body.grant_type !== 'authorization_code';
    return fetchImpl(authBase + path, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: {
        'content-type': json ? 'application/json' : 'application/x-www-form-urlencoded',
        accept: 'application/json',
        ...(secret && { authorization: 'Basic ' + Buffer.from(form(id) + ':' + form(secret)).toString('base64') }),
      },
      body: json ? JSON.stringify(params) : new URLSearchParams(params),
    });
  };
  async function exchange(body) {
    const response = await post('/oauth/token', loopback ? body : { ...body, resource }).catch(() => {
      throw new CodexOAuthError(502, 'Server login OpenAI belum dapat dihubungi. Coba lagi.', 'OAUTH_EXCHANGE_FAILED');
    });
    const result = await response.json().catch(() => null);
    if (!response.ok) {
      const status = response.status;
      const refreshClassification = classifyOAuthRefreshError(result, status);
      const code = refreshClassification.code;
      if (refreshClassification.permanent) {
        throw new CodexOAuthError(409, 'Sesi OAuth sudah berakhir. Mulai login lagi.', 'RECONNECT_REQUIRED', status);
      }
      if (code === 'invalid_client' || code === 'unauthorized_client') {
        throw new CodexOAuthError(502, 'OpenAI menolak client OAuth yang digunakan.', 'OAUTH_CLIENT_INVALID', status);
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
    const scope = result.scope ?? previous?.scope ?? (loopback ? codexCli.scope : undefined);
    const refresh = result.refresh_token ?? previous?.refresh;
    if (!loopback && (typeof scope !== 'string' || !scope.split(/\s+/).includes(permission))) {
      throw new CodexOAuthError(422, 'Izin penggunaan paket ChatGPT belum diberikan.', 'PLAN_PERMISSION_MISSING');
    }
    const now = Date.now();
    let expiresAt = Number.isFinite(result.expires_in) ? now + result.expires_in * 1000 : NaN;
    // The CLI also reads exp from the access token. This only schedules refresh.
    if (loopback && result.expires_in == null && bearer(result.access_token)) {
      try { expiresAt = Number(decodeJwt(result.access_token).exp) * 1000; } catch { /* Validated below. */ }
    }
    if (!bearer(result.access_token) || !bearer(refresh) ||
      !/^bearer$/i.test(result.token_type ?? (loopback ? 'bearer' : '')) ||
      !Number.isFinite(expiresAt) || expiresAt <= now || expiresAt - now > (loopback ? 2_592_000_000 : 604_800_000)) {
      throw new CodexOAuthError(502, 'OpenAI belum memberikan sesi Codex yang dapat dipakai.');
    }
    return { access: result.access_token, refresh, scope, expiresAt };
  };


  function forOwner({ owner, sessionDigest, rpc }) {
    const credentials = ownerCredentials({ id, key, owner, sessionDigest, rpc, post, exchange, grant });
    return {
      connected: credentials.connected,
      evidence: credentials.evidence,
      disconnect: credentials.disconnect,
      async quota(signal) {
        const ctx = await credentials.accessContext();
        return caller.quota(ctx?.access, signal, ctx?.accountId);
      },
      ...(loopback && {
        async image(prompt, signal) {
          const ctx = await credentials.accessContext();
          return caller.image(ctx?.access, prompt, AbortSignal.any([signal, AbortSignal.timeout(200_000)]), ctx?.accountId);
        },
      }),
      async start() {
        const state = random(), nonce = loopback ? undefined : random(), verifier = random();
        if (!await credentials.begin(state, { nonce, verifier, redirectUri: redirect.href, callbackMode })) {
          throw new CodexOAuthError(409, 'Putuskan koneksi Codex yang aktif atau masuk kembali.');
        }
        const authorize = new URL(authBase + (loopback ? '/oauth/authorize' : '/authorize'));
        const params = new URLSearchParams({
          client_id: id, redirect_uri: redirect.href, state,
          response_type: 'code', code_challenge_method: 'S256', code_challenge: sha256Base64url(verifier),
          ...(loopback ? {
            scope: codexCli.scope, id_token_add_organizations: 'true', codex_cli_simplified_flow: 'true',
            originator: codexCli.originator,
          } : { scope: scopes, resource, nonce }),
        });
        authorize.search = loopback ? params.toString().replaceAll('+', '%20') : params;
        return { transactionId: sha256Base64url(state), authorizationUrl: authorize.href, callbackMode, expiresIn: 600,
          ...(loopback && { redirectUri: redirect.href }) };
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
            issuer, audience: id, algorithms: ['RS256'], requiredClaims: loopback ? ['exp', 'sub'] : ['exp', 'sub', 'nonce'],
          }).catch(() => { throw new CodexOAuthError(422, 'Identitas OpenAI tidak dapat diverifikasi.', 'OAUTH_IDENTITY_INVALID'); }));
          if ((!loopback && payload.nonce !== saved.nonce) || typeof payload.sub !== 'string' || !payload.sub ||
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
