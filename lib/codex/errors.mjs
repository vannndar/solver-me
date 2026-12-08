export class CodexOAuthError extends Error {
  constructor(status, message, code, httpStatus, extra = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.httpStatus = httpStatus;
    if (extra && typeof extra === 'object') {
      if (extra.resetsAt !== undefined) this.resetsAt = extra.resetsAt;
      if (extra.stage !== undefined) this.stage = extra.stage;
    }
  }
}

const PERMANENT_REFRESH_MARKERS = [
  'refresh_token_expired',
  'refresh_token_reused',
  'refresh_token_invalidated',
  'invalid_grant',
];

/**
 * Mirrors 9Router's `classifyOAuthRefreshError` to distinguish permanent token invalidation
 * (requiring re-login) from transient upstream failures.
 */
export function classifyOAuthRefreshError(result, status = 0) {
  const code = result?.error?.code || result?.error || result?.error_code || '';
  const description = result?.error_description || result?.error?.message || result?.message || '';
  const combined = `${code} ${description}`.toLowerCase();
  const permanent = PERMANENT_REFRESH_MARKERS.some((marker) => combined.includes(marker));
  return { status, code: String(code || ''), description: String(description || ''), permanent };
}

/**
 * Mirrors 9Router's `CodexExecutor.parseError` for `usage_limit_reached` reset hints.
 */
export function extractUsageLimitResetMs(errorBody, now = Date.now()) {
  if (!errorBody || typeof errorBody !== 'object') return null;
  const err = errorBody.error && typeof errorBody.error === 'object' ? errorBody.error : errorBody;
  if (err.type !== 'usage_limit_reached' && err.code !== 'usage_limit_reached') return null;
  if (typeof err.resets_at === 'number' && err.resets_at > 0) {
    const ms = err.resets_at * 1000;
    if (ms > now) return ms;
  }
  if (typeof err.resets_in_seconds === 'number' && err.resets_in_seconds > 0) {
    return now + err.resets_in_seconds * 1000;
  }
  return null;
}

function isOverloadError(code, errorBody) {
  const err = errorBody?.error && typeof errorBody.error === 'object' ? errorBody.error : errorBody;
  const combined = [code, err?.type, err?.code, err?.message].filter(Boolean).join(' ').toLowerCase();
  return [
    'server_is_overloaded',
    'service_unavailable_error',
    'model_at_capacity',
    'selected model is at capacity',
  ].some((marker) => combined.includes(marker));
}

export function responseError(status, code, stage, errorBody = null) {
  const normalizedCode = code ?? errorBody?.code ?? errorBody?.type;
  if (['insufficient_scope', 'invalid_scope'].includes(normalizedCode)) {
    return new CodexOAuthError(422, 'Periksa izin penggunaan paket ChatGPT untuk Solver.me.', 'PLAN_PERMISSION_MISSING', status);
  }
  if (normalizedCode === 'token_expired') {
    return new CodexOAuthError(409, 'Token ChatGPT kedaluwarsa. Coba lagi. Jika berulang, hubungkan ulang.', 'TOKEN_EXPIRED', status);
  }
  if (status === 401) {
    return new CodexOAuthError(409, 'OpenAI menolak sesi ini. Putuskan koneksi, lalu hubungkan kembali.', 'RECONNECT_REQUIRED', status);
  }
  if (status === 403) {
    return new CodexOAuthError(502, 'OpenAI menolak akses. Periksa izin aplikasi dan akses model akunmu.', 'PROVIDER_AUTHORIZATION_FAILED', status);
  }
  if (isOverloadError(normalizedCode, errorBody)) {
    return new CodexOAuthError(503, 'Model OpenAI sedang penuh atau sibuk sementara. Coba lagi sebentar.', 'SERVICE_UNAVAILABLE', status);
  }
  if (status === 429 || ['rate_limit_exceeded', 'insufficient_quota', 'usage_limit_reached'].includes(normalizedCode)) {
    const resetsAt = extractUsageLimitResetMs(errorBody);
    const message = resetsAt
      ? `Batas penggunaan ChatGPT tercapai. Coba lagi setelah ${new Date(resetsAt).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })}.`
      : 'Batas penggunaan ChatGPT tercapai. Coba lagi nanti.';
    return new CodexOAuthError(429, message, 'USAGE_LIMIT_REACHED', status, resetsAt ? { resetsAt } : null);
  }
  if (normalizedCode === 'model_not_found' || status === 404) {
    return new CodexOAuthError(502, 'Model belum tersedia. Muat ulang katalog model.', 'MODEL_UNAVAILABLE', status);
  }
  if (['unsupported_parameter', 'unsupported_value'].includes(normalizedCode)) {
    return new CodexOAuthError(422, 'Model menolak opsi permintaan. Pilih opsi yang didukung.', 'UNSUPPORTED_CAPABILITY', status);
  }
  return stage === 'models'
    ? new CodexOAuthError(502, 'Katalog model belum dapat dimuat. Coba lagi.', 'MODEL_DISCOVERY_FAILED', status)
    : new CodexOAuthError(502, 'OpenAI gagal menghasilkan respons. Coba lagi.', 'INFERENCE_FAILED', status);
}
