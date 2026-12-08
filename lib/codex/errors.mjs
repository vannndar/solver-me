export class CodexOAuthError extends Error {
  constructor(status, message, code, httpStatus) {
    super(message);
    this.status = status;
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export function responseError(status, code, stage) {
  if (['insufficient_scope', 'invalid_scope'].includes(code)) {
    return new CodexOAuthError(422, 'Periksa izin penggunaan paket ChatGPT untuk Solver.me.', 'PLAN_PERMISSION_MISSING', status);
  }
  if (code === 'token_expired') {
    return new CodexOAuthError(409, 'Token ChatGPT kedaluwarsa. Coba lagi. Jika berulang, hubungkan ulang.', 'TOKEN_EXPIRED', status);
  }
  if (status === 401) {
    return new CodexOAuthError(409, 'OpenAI menolak sesi ini. Putuskan koneksi, lalu hubungkan kembali.', 'RECONNECT_REQUIRED', status);
  }
  if (status === 403) {
    return new CodexOAuthError(502, 'OpenAI menolak akses. Periksa izin aplikasi dan akses model akunmu.', 'PROVIDER_AUTHORIZATION_FAILED', status);
  }
  if (status === 429 || ['rate_limit_exceeded', 'insufficient_quota'].includes(code)) {
    return new CodexOAuthError(429, 'Batas penggunaan ChatGPT tercapai. Coba lagi nanti.', 'USAGE_LIMIT_REACHED', status);
  }
  if (code === 'model_not_found' || status === 404) {
    return new CodexOAuthError(502, 'Model belum tersedia. Muat ulang katalog model.', 'MODEL_UNAVAILABLE', status);
  }
  if (['unsupported_parameter', 'unsupported_value'].includes(code)) {
    return new CodexOAuthError(422, 'Model menolak opsi permintaan. Pilih opsi yang didukung.', 'UNSUPPORTED_CAPABILITY', status);
  }
  return stage === 'models'
    ? new CodexOAuthError(502, 'Katalog model belum dapat dimuat. Coba lagi.', 'MODEL_DISCOVERY_FAILED', status)
    : new CodexOAuthError(502, 'OpenAI gagal menghasilkan respons. Coba lagi.', 'INFERENCE_FAILED', status);
}
