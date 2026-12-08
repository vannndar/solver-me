import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { CodexOAuthError } from './errors.mjs';

// Matches 9Router `providers/registry/codex.js` (`maxRefreshAgeMs: 691200000` = 8 days)
export const MAX_REFRESH_AGE_MS = 691_200_000;

function redactEmailLabel(email) {
  if (typeof email !== 'string') return null;
  const trimmed = email.trim();
  const at = trimmed.indexOf('@');
  if (at <= 0) return null;
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);
  if (!domain) return null;
  const visible = local.length <= 2 ? local[0] : local.slice(0, 2);
  return `${visible}***@${domain}`;
}

/**
 * Mirrors 9Router `extractCodexAccountInfo` without retaining raw email in browser-facing payloads.
 */
export function extractAccountMetadata(payload) {
  if (!payload || typeof payload !== 'object') return {};
  const chatgpt = payload['https://api.openai.com/auth'] && typeof payload['https://api.openai.com/auth'] === 'object'
    ? payload['https://api.openai.com/auth']
    : {};
  const accountId = chatgpt.chatgpt_account_id || payload.account_id || null;
  const planType = chatgpt.chatgpt_plan_type || payload.plan_type || null;
  const accountLabel = redactEmailLabel(payload.email) || null;
  return {
    ...(typeof accountId === 'string' && accountId ? { accountId } : {}),
    ...(typeof planType === 'string' && planType ? { planType } : {}),
    ...(accountLabel ? { accountLabel } : {}),
  };
}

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

  function isFreshForUse(row, tokens) {
    if (Date.parse(row.refreshAt) <= Date.now()) return false;
    if (typeof tokens.lastRefreshAt === 'number' && Date.now() - tokens.lastRefreshAt >= MAX_REFRESH_AGE_MS) {
      return false;
    }
    return true;
  }

  function toContext(tokens) {
    return {
      access: tokens.access,
      accountId: tokens.accountId || null,
      planType: tokens.planType || null,
      accountLabel: tokens.accountLabel || null,
      version: tokens.version || 1,
    };
  }

  async function waitForRefresh(previousTokens, { forceRefresh, failedAccess }) {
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
      const rotated = latestTokens.access !== previousTokens.access ||
        (latestTokens.version || 1) > (previousTokens.version || 1);
      if (rotated && (!failedAccess || latestTokens.access !== failedAccess)) {
        return toContext(latestTokens);
      }
      if (!forceRefresh && isFreshForUse(latest, latestTokens)) {
        return toContext(latestTokens);
      }
    }
    return null;
  }

  async function accessContext({ forceRefresh = false, failedAccess = null } = {}) {
    const row = await connection('get');
    if (!row) return null;
    const tokens = readTokens(row);
    // Stale 401 guard: another invocation already rotated past the rejected access token.
    if (forceRefresh && failedAccess && tokens.access !== failedAccess && isFreshForUse(row, tokens)) {
      return toContext(tokens);
    }
    if (!forceRefresh && isFreshForUse(row, tokens)) {
      return toContext(tokens);
    }
    const claim = randomUUID();
    let locked = await connection('claim', { p_claim: claim });
    if (!locked) {
      const coalesced = await waitForRefresh(tokens, { forceRefresh, failedAccess });
      if (coalesced) return coalesced;
      // Retry claim once in case the previous holder released the lock after a transient failure.
      locked = await connection('claim', { p_claim: claim });
      if (!locked) {
        if (!forceRefresh && tokens.expiresAt > Date.now()) return toContext(tokens);
        throw new CodexOAuthError(503, 'Token kedaluwarsa. Coba lagi setelah pembaruan sesi selesai.', 'TOKEN_EXPIRED');
      }
    }
    const lease = { p_claim: claim };
    try {
      const old = readTokens(locked);
      // Double-check credential version / rotated token inside the lease before burning a single-use refresh token.
      const alreadyRotated = (old.version || 1) > (tokens.version || 1) ||
        (failedAccess && old.access !== failedAccess) ||
        (!forceRefresh && isFreshForUse(locked, old));
      if (alreadyRotated) {
        await connection('release', lease);
        return toContext(old);
      }

      const result = await exchange({ grant_type: 'refresh_token', refresh_token: old.refresh });
      const updated = {
        ...grant(result, old),
        subject: old.subject,
        accountId: old.accountId || null,
        planType: old.planType || null,
        accountLabel: old.accountLabel || null,
        lastRefreshAt: Date.now(),
        version: (old.version || 1) + 1,
        refreshed: true,
      };
      if (await save('commit', updated, claim)) return toContext(updated);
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

  async function access(options) {
    return (await accessContext(options))?.access ?? null;
  }

  return {
    async connected() { return Boolean(await connection('get')); },
    async evidence() {
      const row = await connection('get');
      if (!row) return null;
      const tokens = readTokens(row);
      return {
        refreshed: tokens.refreshed === true,
        accountLabel: tokens.accountLabel || null,
        planType: tokens.planType || null,
        lastRefreshAt: tokens.lastRefreshAt || null,
        version: tokens.version || 1,
      };
    },
    async begin(state, transaction) { return pending(state, seal(transaction, 'pending')); },
    async consume(state) {
      const sealed = await pending(state);
      return sealed ? open(sealed, 'pending') : null;
    },
    store: tokens => save('save', tokens),
    access,
    accessContext,
    revoke,
    async disconnect() {
      const removed = await connection('remove');
      if (!removed) return true;
      let refresh;
      try { ({ refresh } = readTokens(removed)); } catch { return false; }
      return revoke(refresh);
    },
  };
}
