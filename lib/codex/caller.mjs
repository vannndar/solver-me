import { createHash } from 'node:crypto';
import { resource } from './config.mjs';
import { CodexOAuthError, responseError } from './errors.mjs';
import { parseModelCatalog } from './models.mjs';
import { buildResponsesPayload } from './request.mjs';
import { normalizeResponsesStream } from './stream.mjs';

async function readResponseError(response, stage) {
  const body = await response.json().catch(() => null);
  return responseError(response.status, body?.error?.code ?? body?.error?.type, stage, body);
}

export function createCodexCaller(fetchImpl) {
  // Cache only successful account catalogues. Vercel instances can discard the cache at any time.
  let cache;
  return {
    async models(token, signal, fresh, accountId = null) {
      if (!token) return [];
      const key = createHash('sha256').update(`${token}:${accountId || ''}`).digest('hex');
      if (!fresh && cache?.key === key && cache.until > Date.now()) return cache.models;
      const result = await fetchImpl(resource + '/models', {
        headers: {
          authorization: 'Bearer ' + token,
          ...(accountId && { 'ChatGPT-Account-ID': accountId }),
        },
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      });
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
      const result = await fetchImpl(resource + '/responses', {
        method: 'POST', redirect: 'error', signal,
        headers: {
          authorization: 'Bearer ' + token,
          'content-type': 'application/json',
          accept: 'text/event-stream',
          ...(accountId && { 'ChatGPT-Account-ID': accountId }),
        },
        body: JSON.stringify(buildResponsesPayload({ model, reasoning, instructions, messages })),
      });
      if (!result.ok) throw await readResponseError(result, 'inference');
      if (!result.body || !result.headers.get('content-type')?.includes('text/event-stream')) {
        await result.body?.cancel();
        throw new CodexOAuthError(502, 'Stream OpenAI terputus. Coba lagi.', 'STREAM_INTERRUPTED', result.status);
      }
      yield* normalizeResponsesStream(result.body, result.status);
    },
  };
}
