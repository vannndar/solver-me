import { isIP } from 'node:net';
import { CodexOAuthError } from './errors.mjs';

export const issuer = 'https://auth.openai.com';
export const account = issuer + '/api/accounts';
export const resource = 'https://api.openai.com/v1';
export const opaqueValue = /^[A-Za-z0-9_-]{43}$/;

function webUrl(value) {
  const url = URL.parse(value);
  if (url?.protocol !== 'https:' || url.username || url.password || url.href.includes('?') ||
    url.href.includes('#') || !url.hostname.includes('.') || url.hostname.endsWith('.localhost') ||
    isIP(url.hostname)) return null;
  return url;
}

export function codexConfig(env) {
  const mode = env.CODEX_AUTH_MODE || 'hosted';
  if (mode === 'loopback') {
    throw new CodexOAuthError(503, 'Profil OAuth loopback belum tersedia untuk deployment Vercel. OpenAI memerlukan akses hosted untuk Solver.me.', 'OAUTH_PROFILE_RESTRICTED');
  }
  if (!['hosted', 'manual'].includes(mode)) {
    throw new CodexOAuthError(503, 'CODEX_AUTH_MODE harus hosted atau manual.', 'OAUTH_NOT_CONFIGURED');
  }

  const { OPENAI_CODEX_CLIENT_ID: id, OPENAI_CODEX_REDIRECT_URI: uri, OPENAI_CODEX_STORAGE_KEY: key } = env;
  if (!id || !uri || !opaqueValue.test(key || '') || (mode === 'manual' && !env.APP_ORIGIN)) {
    const message = id ? 'Periksa konfigurasi OAuth ChatGPT di Vercel.' : 'Client OAuth Solver.me yang berizin untuk Vercel belum dikonfigurasi.';
    throw new CodexOAuthError(503, message, 'OAUTH_NOT_CONFIGURED');
  }
  if (!/^oaiapp_[A-Za-z0-9_-]+$/.test(id)) {
    throw new CodexOAuthError(503, 'Periksa client ID Solver.me yang diterbitkan OpenAI.', 'OAUTH_CLIENT_INVALID');
  }
  const redirect = webUrl(uri);
  if (!redirect || redirect.pathname !== '/api/chat/codex/callback') {
    throw new CodexOAuthError(503, 'Periksa redirect URI HTTPS yang terdaftar untuk Solver.me.', 'CALLBACK_MISMATCH');
  }
  const app = webUrl(env.APP_ORIGIN || redirect.origin);
  if (!app || app.pathname !== '/') {
    throw new CodexOAuthError(503, 'APP_ORIGIN harus berupa origin HTTPS Solver.me.', 'APP_ORIGIN_INVALID');
  }
  if (mode === 'hosted' && redirect.origin !== app.origin) {
    throw new CodexOAuthError(503, 'Periksa redirect URI HTTPS yang terdaftar untuk Solver.me.', 'CALLBACK_MISMATCH');
  }
  return { id, secret: env.OPENAI_CODEX_CLIENT_SECRET, key: Buffer.from(key, 'base64url'), redirect,
    origin: app.origin, callbackMode: mode === 'manual' ? 'manual' : 'automatic' };
}
