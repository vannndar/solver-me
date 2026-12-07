import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose';
import { readSseData } from '../web/stream.mjs';

const issuer = 'https://auth.openai.com';
const account = issuer + '/api/accounts';
const resource = 'https://api.openai.com/v1';
const permission = 'chatgpt.tokens.use.direct';
const scopes = 'openid profile email offline_access resource.invoke ' + permission;
const random = () => randomBytes(32).toString('base64url');
const digest = value => createHash('sha256').update(value);
const codePattern = /^[A-Za-z0-9_-]{43}$/;
const bearer = value => typeof value === 'string' && value.length > 0 && value.length <= 16_384 && /^[\x21-\x7e]+$/.test(value);

export class CodexOAuthError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function createCodexOAuth(env, fetchImpl = fetch) {
  const id = env.OPENAI_CODEX_CLIENT_ID;
  const secret = env.OPENAI_CODEX_CLIENT_SECRET;
  const rawKey = env.OPENAI_CODEX_STORAGE_KEY;
  if (!/^oaiapp_[A-Za-z0-9_-]+$/.test(id || '') || !codePattern.test(rawKey || '')) return null;
  const key = Buffer.from(rawKey, 'base64url');
  let redirect;
  try { redirect = new URL(env.OPENAI_CODEX_REDIRECT_URI); } catch { return null; }
  if (redirect.protocol !== 'https:' || redirect.pathname !== '/api/chat/codex/callback' ||
    redirect.search || redirect.hash || redirect.username || redirect.password) return null;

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
    const response = await post('/oauth/token', { ...body, resource });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new CodexOAuthError(result.error === 'invalid_grant' ? 409 : 502,
        result.error === 'invalid_grant' ? 'Sesi OAuth sudah berakhir. Mulai login lagi.' : 'OpenAI belum dapat menyelesaikan login Codex.');
      error.invalidGrant = result.error === 'invalid_grant';
      throw error;
    }
    return result;
  }
  const grant = (result, previous) => {
    const scope = result.scope ?? previous?.scope;
    const refresh = result.refresh_token ?? previous?.refresh;
    if (typeof scope !== 'string' || !scope.split(/\s+/).includes(permission)) {
      throw new CodexOAuthError(422, 'Izin penggunaan paket ChatGPT belum diberikan.');
    }
    if (!bearer(result.access_token) || !bearer(refresh) || !/^bearer$/i.test(result.token_type || '') ||
      !Number.isFinite(result.expires_in) || result.expires_in <= 0 || result.expires_in > 604_800) {
      throw new CodexOAuthError(502, 'OpenAI belum memberikan sesi Codex yang dapat dipakai.');
    }
    return { access: result.access_token, refresh, scope, expiresAt: Date.now() + result.expires_in * 1000 };
  };

  function forOwner({ owner, sessionDigest, rpc }) {
    const binding = type => Buffer.from('solver-me:' + id + ':' + owner + ':' + type);
    function seal(value, type) {
      const iv = randomBytes(12);
      const encrypt = createCipheriv('aes-256-gcm', key, iv);
      encrypt.setAAD(binding(type));
      const cipher = Buffer.concat([encrypt.update(JSON.stringify(value), 'utf8'), encrypt.final()]);
      return Buffer.concat([iv, encrypt.getAuthTag(), cipher]).toString('base64url');
    }
    function open(cipher, type) {
      const bytes = Buffer.from(cipher, 'base64url');
      const decrypt = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      decrypt.setAAD(binding(type));
      decrypt.setAuthTag(bytes.subarray(12, 28));
      return JSON.parse(Buffer.concat([decrypt.update(bytes.subarray(28)), decrypt.final()]).toString('utf8'));
    }
    const pending = (state, value = null) => rpc('chat_codex_pending', {
      p_user_id: owner, p_session: sessionDigest, p_state: digest(state).digest('hex'), p_value: value,
    }, { service: true });
    const connection = (action, fields = {}) => rpc('chat_codex_connection', {
      p_user_id: owner, p_action: action, ...fields,
    }, { service: true, fresh: true });
    const save = (action, tokens, claim) => connection(action, {
      p_value: seal(tokens, 'tokens'), p_claim: claim,
      p_refresh_at: new Date(tokens.expiresAt - Math.min(30_000, (tokens.expiresAt - Date.now()) / 2)).toISOString(),
    });
    async function revoke(refresh) {
      try {
        const response = await post('/oauth/revoke', { token: refresh, token_type_hint: 'refresh_token' });
        await response.body?.cancel();
        return response.ok;
      } catch { return false; }
    }

    async function access() {
      const row = await connection('get');
      if (!row) return null;
      const tokens = open(row.value, 'tokens');
      if (Date.parse(row.refreshAt) > Date.now()) return tokens.access;
      const claim = randomUUID();
      const locked = await connection('claim', { p_claim: claim });
      if (!locked) return tokens.expiresAt > Date.now() ? tokens.access : null;
      const lease = { p_claim: claim };
      try {
        const old = open(locked.value, 'tokens');
        const result = await exchange({ grant_type: 'refresh_token', refresh_token: old.refresh });
        const updated = { ...grant(result, old), subject: old.subject };
        if (await save('commit', updated, claim)) return updated.access;
        await revoke(updated.refresh);
        return null;
      } catch (error) {
        if (error.invalidGrant || error.status === 422) {
          if (await connection('remove', lease)) {
            throw new CodexOAuthError(409, 'Sesi ChatGPT berakhir. Hubungkan kembali untuk melanjutkan.', 'codex_reconnect_required');
          }
          return null;
        }
        await connection('release', lease);
        throw error;
      }
    }

    return {
      async connected() { return Boolean(await connection('get')); },
      async start() {
        const state = random(), nonce = random(), verifier = random();
        if (!await pending(state, seal({ nonce, verifier }, 'pending'))) {
          throw new CodexOAuthError(409, 'Putuskan koneksi Codex yang aktif atau masuk kembali.');
        }
        const authorize = new URL(account + '/authorize');
        authorize.search = new URLSearchParams({
          client_id: id, redirect_uri: redirect.href, scope: scopes, resource, state, nonce,
          response_type: 'code', code_challenge_method: 'S256', code_challenge: digest(verifier).digest('base64url'),
        });
        return authorize.href;
      },
      async finish(callback) {
        let url;
        try { url = new URL(callback); } catch { throw new CodexOAuthError(400, 'URL callback tidak valid.'); }
        const state = url.searchParams.get('state');
        const code = url.searchParams.get('code');
        const declined = url.searchParams.has('error');
        if (url.origin !== redirect.origin || url.pathname !== redirect.pathname || url.hash || url.username || url.password ||
          url.searchParams.getAll('state').length !== 1 || !codePattern.test(state || '') ||
          (url.searchParams.has('client_id') && url.searchParams.get('client_id') !== id) ||
          (url.searchParams.has('iss') && url.searchParams.get('iss') !== issuer) ||
          (!declined && (!bearer(code) || url.searchParams.getAll('code').length !== 1))) {
          throw new CodexOAuthError(400, 'Gunakan URL callback dari login yang dimulai di Solver.me.');
        }
        const saved = await pending(state);
        if (!saved) throw new CodexOAuthError(409, 'Login ini sudah dipakai atau kedaluwarsa. Mulai lagi.');
        if (declined) throw new CodexOAuthError(422, 'Login Codex dibatalkan di OpenAI.');
        const { verifier, nonce } = open(saved, 'pending');
        const result = await exchange({
          grant_type: 'authorization_code', code, redirect_uri: redirect.href, code_verifier: verifier,
        });
        const tokens = grant(result);
        const { payload } = await jwtVerify(result.id_token, jwks, {
          issuer, audience: id, algorithms: ['RS256'], requiredClaims: ['exp', 'sub', 'nonce'],
        }).catch(() => { throw new CodexOAuthError(422, 'Identitas OpenAI tidak dapat diverifikasi.'); });
        if (payload.nonce !== nonce || typeof payload.sub !== 'string' || !payload.sub ||
          ((payload.azp !== undefined || Array.isArray(payload.aud) && payload.aud.length > 1) && payload.azp !== id)) {
          throw new CodexOAuthError(422, 'Identitas OpenAI tidak cocok dengan sesi login.');
        }
        const connected = await save('save', { ...tokens, subject: payload.sub });
        if (!connected) {
          await revoke(tokens.refresh);
          throw new CodexOAuthError(409, 'Sesi koneksi sudah berubah. Coba lagi.');
        }
      },
      async disconnect() {
        const removed = await connection('remove');
        return !removed || revoke(open(removed.value, 'tokens').refresh);
      },
      async models(signal) {
        const token = await access();
        if (!token) return [];
        const result = await fetchImpl(resource + '/models', {
          headers: { authorization: 'Bearer ' + token }, redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        });
        if (!result.ok) { await result.body?.cancel(); throw new CodexOAuthError(502, 'Model Codex belum dapat dimuat.'); }
        const catalog = await result.json();
        if (!Array.isArray(catalog.models)) return [];
        return catalog.models.filter(model => model?.visibility === 'list' && typeof model.slug === 'string')
          .map(model => ({ id: model.slug, label: model.display_name || model.slug }));
      },
      async *stream({ model, reasoning, instructions, messages, signal }) {
        const token = await access();
        if (!token) return;
        const result = await fetchImpl(resource + '/responses', {
          method: 'POST', redirect: 'error', signal,
          headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'text/event-stream' },
          body: JSON.stringify({
            model, input: messages, store: false, stream: true,
            ...(instructions && { instructions }), ...(reasoning && { reasoning: { effort: reasoning } }),
          }),
        });
        if (!result.ok || !result.body || !result.headers.get('content-type')?.includes('text/event-stream')) {
          await result.body?.cancel();
          return;
        }
        for await (const data of readSseData(result.body)) {
          if (data === '[DONE]') return;
          const event = JSON.parse(data);
          if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') yield { type: 'text.delta', delta: event.delta };
          if (event.type === 'response.completed') { yield { type: 'response.completed' }; return; }
          if (['response.failed', 'response.incomplete', 'error'].includes(event.type)) return;
        }
      },
    };
  }
  return { origin: redirect.origin, forOwner };
}
