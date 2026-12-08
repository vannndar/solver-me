import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { CodexOAuthError } from './errors.mjs';

export function ownerCredentials({ id, key, owner, sessionDigest, rpc, post, exchange, grant }) {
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
    p_user_id: owner, p_session: sessionDigest, p_state: createHash('sha256').update(state).digest('hex'), p_value: value,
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

  function readTokens(row) {
    try { return open(row.value, 'tokens'); }
    catch { throw new CodexOAuthError(409, 'Kredensial Codex tidak cocok dengan konfigurasi. Putuskan koneksi, lalu login ulang.', 'CREDENTIAL_UNREADABLE'); }
  }

  async function waitForRefresh(previousAccess, { forceRefresh }) {
    const delays = [100, 150, 200, 250, 300, 400];
    for (const delay of delays) {
      await new Promise(resolve => setTimeout(resolve, delay));
      const latest = await connection('get');
      if (!latest) {
        const reconnect = new CodexOAuthError(409, 'Sesi ChatGPT berakhir. Hubungkan kembali untuk melanjutkan.', 'codex_reconnect_required');
        reconnect.stage = 'refresh';
        throw reconnect;
      }
      const latestTokens = readTokens(latest);
      if (latestTokens.access !== previousAccess || (!forceRefresh && Date.parse(latest.refreshAt) > Date.now())) {
        return latestTokens.access;
      }
    }
    return null;
  }

  async function access({ forceRefresh = false } = {}) {
    const row = await connection('get');
    if (!row) return null;
    const tokens = readTokens(row);
    if (!forceRefresh && Date.parse(row.refreshAt) > Date.now()) return tokens.access;
    const claim = randomUUID();
    let locked = await connection('claim', { p_claim: claim });
    if (!locked) {
      const coalesced = await waitForRefresh(tokens.access, { forceRefresh });
      if (coalesced) return coalesced;
      // Retry claim once in case the previous holder released the lock after a transient failure.
      locked = await connection('claim', { p_claim: claim });
      if (!locked) {
        if (!forceRefresh && tokens.expiresAt > Date.now()) return tokens.access;
        throw new CodexOAuthError(503, 'Token kedaluwarsa. Coba lagi setelah pembaruan sesi selesai.', 'TOKEN_EXPIRED');
      }
    }
    const lease = { p_claim: claim };
    try {
      const old = readTokens(locked);
      const result = await exchange({ grant_type: 'refresh_token', refresh_token: old.refresh });
      const updated = { ...grant(result, old), subject: old.subject, refreshed: true };
      if (await save('commit', updated, claim)) return updated.access;
      await revoke(updated.refresh);
      return null;
    } catch (error) {
      if (['RECONNECT_REQUIRED', 'PLAN_PERMISSION_MISSING'].includes(error.code)) {
        if (await connection('remove', lease)) {
          const reconnect = new CodexOAuthError(409, 'Sesi ChatGPT berakhir. Hubungkan kembali untuk melanjutkan.', 'codex_reconnect_required', error.httpStatus);
          reconnect.stage = 'refresh';
          throw reconnect;
        }
        return null;
      }
      await connection('release', lease);
      if (error instanceof CodexOAuthError) error.stage = 'refresh';
      throw error;
    }
  }

  return {
    async connected() { return Boolean(await connection('get')); },
    async evidence() {
      const row = await connection('get');
      if (!row) return null;
      return { refreshed: readTokens(row).refreshed === true };
    },
    async begin(state, transaction) { return pending(state, seal(transaction, 'pending')); },
    async consume(state) {
      const sealed = await pending(state);
      return sealed ? open(sealed, 'pending') : null;
    },
    store: tokens => save('save', tokens),
    access, revoke,
    async disconnect() {
      const removed = await connection('remove');
      if (!removed) return true;
      let refresh;
      try { ({ refresh } = readTokens(removed)); } catch { return false; }
      return revoke(refresh);
    },
  };
}
