import { CodexOAuthError } from './codex/errors.mjs';

export async function diagnoseCodex({ codex, configError, checkDatabase, checkHistory, probe, signal, modelId }) {
  const steps = {
    owner: 'passed', supabase: 'pending', oauth: 'pending', authorization: 'pending',
    callback: 'pending', exchange: 'pending', token: 'pending', refresh: 'pending',
    models: 'pending', inference: 'pending', streaming: 'pending', persistence: 'pending',
  };
  let connected = false;
  let stage = 'supabase';
  let model;
  try {
    if (codex) connected = await codex.connected();
    else await checkDatabase();
    steps.supabase = 'passed';
    stage = 'oauth';
    if (configError) throw configError;
    steps.oauth = 'passed';
    stage = 'authorization';
    if (!connected) {
      throw new CodexOAuthError(409, 'Hubungkan akun ChatGPT untuk melanjutkan.', 'RECONNECT_REQUIRED');
    }
    const evidence = await codex.evidence();
    if (!evidence) {
      connected = false;
      throw new CodexOAuthError(409, 'Hubungkan akun ChatGPT untuk melanjutkan.', 'RECONNECT_REQUIRED');
    }
    steps.authorization = steps.callback = steps.exchange = 'passed';
    if (evidence.refreshed) steps.refresh = 'passed';

    stage = 'persistence';
    if (await checkHistory()) steps.persistence = 'passed';
    if (!probe) return { connected, ready: false, steps };

    stage = 'models';
    const catalog = await codex.models(signal, { fresh: true });
    if (steps.refresh === 'pending' && (await codex.evidence())?.refreshed) steps.refresh = 'passed';
    steps.token = 'passed';
    const choice = modelId ? catalog.find(candidate => candidate.id === modelId) : catalog[0];
    if (!choice) throw new CodexOAuthError(404, 'Model belum tersedia. Muat ulang katalog model.', 'MODEL_UNAVAILABLE');
    model = choice.id;
    steps.models = 'passed';

    stage = 'inference';
    for await (const event of codex.stream({
      model, signal, reasoning: choice.defaultReasoning, messages: [{ role: 'user', content: 'Balas dengan satu kata: OK.' }],
    })) {
      if (event.type === 'text.delta' && event.delta.trim()) steps.inference = 'passed';
      if (event.type === 'response.completed' && steps.inference === 'passed') {
        steps.streaming = 'passed';
        return { connected, ready: steps.persistence === 'passed', steps, model };
      }
    }
    throw new CodexOAuthError(502, 'Stream berakhir tanpa respons teks lengkap. Coba lagi.', 'STREAM_INTERRUPTED');
  } catch (error) {
    let code, message, httpStatus;
    if (signal.aborted && ['models', 'inference'].includes(stage)) {
      code = 'PROBE_TIMEOUT';
      message = 'Waktu tes habis. Jalankan lagi.';
    } else if (error instanceof CodexOAuthError) {
      ({ code, message, httpStatus } = error);
      if (code === 'codex_reconnect_required') {
        code = 'RECONNECT_REQUIRED';
        connected = false;
      }
      if (['OAUTH_CLIENT_INVALID', 'CALLBACK_MISMATCH'].includes(code)) stage = 'oauth';
      if (code === 'PLAN_PERMISSION_MISSING') stage = 'authorization';
      if (['CREDENTIAL_UNREADABLE', 'RECONNECT_REQUIRED', 'TOKEN_EXPIRED'].includes(code) && (stage !== 'authorization' || code === 'CREDENTIAL_UNREADABLE')) stage = 'token';
      if (code === 'STREAM_INTERRUPTED') stage = 'streaming';
      stage = error.stage ?? stage;
    } else if (stage === 'supabase' || error.code === 'SUPABASE_UNAVAILABLE') {
      if (stage !== 'persistence') stage = 'supabase';
      code = 'SUPABASE_UNAVAILABLE';
      message = 'Periksa koneksi dan skema Chat AI di Supabase.';
      httpStatus = error.httpStatus;
    } else {
      code = 'OPENAI_UNAVAILABLE';
      message = 'OpenAI belum dapat dihubungi. Coba lagi.';
    }
    steps[stage] = 'failed';
    return { connected, ready: false, steps, model, error: { code, message, stage, httpStatus } };
  }
}
