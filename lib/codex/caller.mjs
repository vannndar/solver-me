import { createHash, randomUUID } from 'node:crypto';
import { codexCli, resource } from './config.mjs';
import { CodexOAuthError, responseError } from './errors.mjs';
import { parseModelCatalog } from './models.mjs';
import { buildCodexPayload, buildResponsesPayload } from './request.mjs';
import { normalizeResponsesStream } from './stream.mjs';

async function readResponseError(response, stage) {
  const body = await response.json().catch(() => null);
  const error = responseError(response.status, body?.error?.code ?? body?.error?.type, stage, body);
  error.stage = stage;
  return error;
}

export function createCodexCaller(fetchImpl, loopback) {
  const base = loopback ? codexCli.resource : resource;
  const catalogUrl = base + '/models' + (loopback ? '?client_version=' + codexCli.version : '');
  const headers = (token, accountId) => ({
    authorization: 'Bearer ' + token,
    ...(accountId && { 'ChatGPT-Account-ID': accountId }),
    ...(loopback && {
      originator: codexCli.originator,
      version: codexCli.version,
      'user-agent': codexCli.originator + '/' + codexCli.version,
    }),
  });
  async function request(url, options, stage) {
    try { return await fetchImpl(url, options); }
    catch (error) {
      if (options.signal?.aborted && options.signal.reason?.name !== 'TimeoutError') throw error;
      const upstream = responseError(502, undefined, stage);
      upstream.stage = stage;
      throw upstream;
    }
  }
  // Cache only successful account catalogues. Vercel instances can discard the cache at any time.
  let cache;
  return {
    async models(token, signal, fresh, accountId = null) {
      if (!token) return [];
      const key = createHash('sha256').update(`${token}:${accountId || ''}`).digest('hex');
      if (!fresh && cache?.key === key && cache.until > Date.now()) return cache.models;
      const timeout = AbortSignal.timeout(10_000);
      const result = await request(catalogUrl, {
        headers: { ...headers(token, accountId), accept: 'application/json' },
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      }, 'models');
      if (!result.ok) {
        if (cache?.key === key) cache = undefined;
        throw await readResponseError(result, 'models');
      }
      const catalog = await result.json().catch(() => null);
      const models = parseModelCatalog(catalog);
      if (!models) throw responseError(result.status, undefined, 'models');
      cache = { key, models, until: Date.now() + 300_000 };
      return models;
    },
    async *stream(token, { model, reasoning, instructions, messages, signal, accountId = null }) {
      if (!token) throw new CodexOAuthError(409, 'Sambungkan akun ChatGPT untuk melanjutkan.', 'RECONNECT_REQUIRED');
      const lite = loopback && codexCli.liteModels.has(model);
      const input = { model, reasoning, instructions, messages };
      const result = await request(base + '/responses', {
        method: 'POST', redirect: 'error', signal,
        headers: {
          ...headers(token, accountId),
          'content-type': 'application/json',
          accept: 'text/event-stream',
          ...(loopback && { session_id: randomUUID() }),
          ...(lite && { 'x-openai-internal-codex-responses-lite': 'true' }),
        },
        body: JSON.stringify(loopback ? buildCodexPayload(input, lite) : buildResponsesPayload(input)),
      }, 'inference');
      if (!result.ok) throw await readResponseError(result, 'inference');
      const mediaType = result.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
      if (!result.body || mediaType !== 'text/event-stream') {
        if (process.env.VERCEL_ENV === 'preview') console.warn('Codex stream media type', { mediaType, hasBody: Boolean(result.body) });
        await result.body?.cancel();
        throw new CodexOAuthError(502, 'Stream OpenAI terputus. Coba lagi.', 'STREAM_INTERRUPTED', result.status);
      }
      yield* normalizeResponsesStream(result.body, result.status);
    },
  };
}
