import { isIP } from 'node:net';
import { CodexOAuthError } from './errors.mjs';

export const issuer = 'https://auth.openai.com';
export const account = issuer + '/api/accounts';
export const resource = 'https://api.openai.com/v1';
export const opaqueValue = /^[A-Za-z0-9_-]{43}$/;

// Codex provider contract from 9Router's open-sse/providers/registry/codex.js.
export const codexCli = {
  id: 'app_EMoamEEZ73f0CkXaXp7hrann',
  redirect: 'http://localhost:1455/auth/callback',
  originator: 'codex_cli_rs',
  version: '0.167.1',
  scope: 'openid profile email offline_access',
  resource: 'https://chatgpt.com/backend-api/codex',
  liteModels: new Set(['gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-sol', 'gpt-6-luna']),
};

function webUrl(value) {
  const url = URL.parse(value);
  if (url?.protocol !== 'https:' || url.username || url.password || url.href.includes('?') ||
    url.href.includes('#') || !url.hostname.includes('.') || url.hostname.endsWith('.localhost') ||
    isIP(url.hostname)) return null;
  return url;
}

export function codexConfig(env) {
  const mode = env.CODEX_AUTH_MODE || (env.OPENAI_CODEX_CLIENT_ID ? 'hosted' : 'loopback');
  if (!['loopback', 'hosted', 'manual'].includes(mode)) {
    throw new CodexOAuthError(503, 'CODEX_AUTH_MODE harus loopback, hosted, atau manual.', 'OAUTH_NOT_CONFIGURED');
  }

  const { OPENAI_CODEX_CLIENT_ID: id, OPENAI_CODEX_REDIRECT_URI: uri, OPENAI_CODEX_STORAGE_KEY: key } = env;
  if (mode === 'loopback') {
    if (!opaqueValue.test(key || '')) {
      throw new CodexOAuthError(503, 'Atur OPENAI_CODEX_STORAGE_KEY untuk menyimpan koneksi Codex.', 'OAUTH_NOT_CONFIGURED');
    }
    const domain = env.VERCEL_ENV === 'production' ? env.VERCEL_PROJECT_PRODUCTION_URL : env.VERCEL_URL;
    const appUrl = env.APP_ORIGIN || (domain && 'https://' + domain);
    const app = webUrl(appUrl);
    const local = env.SOLVER_LOCAL_SUPABASE === '1' && /^http:\/\/127\.0\.0\.1:\d{1,5}\/?$/.test(appUrl || '')
      ? URL.parse(appUrl) : null;
    if (app?.pathname !== '/' && !local) {
      throw new CodexOAuthError(503, 'Atur APP_ORIGIN ke origin Solver.me.', 'APP_ORIGIN_INVALID');
    }
    return { id: codexCli.id, key: Buffer.from(key, 'base64url'), redirect: new URL(codexCli.redirect),
      origin: (app || local).origin, callbackMode: 'manual', loopback: true };
  }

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
