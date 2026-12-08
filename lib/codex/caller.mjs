import { createHash } from 'node:crypto';
import { readSseData } from '../../web/stream.mjs';
import { resource } from './config.mjs';
import { CodexOAuthError, responseError } from './errors.mjs';

async function readResponseError(response, stage) {
  const body = await response.json().catch(() => null);
  return responseError(response.status, body?.error?.code ?? body?.error?.type, stage);
}

function modelInfo(model) {
  const levels = Array.isArray(model.supported_reasoning_levels) ? model.supported_reasoning_levels : [];
  return {
    id: model.slug,
    label: typeof model.display_name === 'string' && model.display_name || model.slug,
    reasoning: [...new Set(levels.map(level => level?.effort).filter(effort => typeof effort === 'string' && /^[a-z][a-z0-9_]{0,31}$/.test(effort)))],
    contextWindow: Number.isSafeInteger(model.context_window) && model.context_window > 0 ? model.context_window : null,
    capabilities: {
      streaming: true, imageInput: Array.isArray(model.input_modalities) ? model.input_modalities.includes('image') : null,
      fileInput: null, tools: null,
    },
  };
}

export function createCodexCaller(fetchImpl) {
  // Cache only successful account catalogues. Vercel instances can discard the cache at any time.
  let cache;
  return {
    async models(token, signal, fresh) {
      if (!token) return [];
      const key = createHash('sha256').update(token).digest('hex');
      if (!fresh && cache?.key === key && cache.until > Date.now()) return cache.models;
      const result = await fetchImpl(resource + '/models', {
        headers: { authorization: 'Bearer ' + token }, redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      });
      if (!result.ok) {
        if (cache?.key === key) cache = undefined;
        throw await readResponseError(result, 'models');
      }
      const catalog = await result.json().catch(() => null);
      if (!Array.isArray(catalog?.models)) throw responseError(result.status, undefined, 'models');
      const models = catalog.models.filter(model => model?.visibility === 'list' && typeof model.slug === 'string' && model.slug)
        .map(modelInfo);
      cache = { key, models, until: Date.now() + 300_000 };
      return models;
    },
    async *stream(token, { model, reasoning, instructions, messages, signal }) {
      if (!token) throw new CodexOAuthError(409, 'Sambungkan akun ChatGPT untuk melanjutkan.', 'RECONNECT_REQUIRED');
      const result = await fetchImpl(resource + '/responses', {
        method: 'POST', redirect: 'error', signal,
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'text/event-stream' },
        body: JSON.stringify({
          model, input: messages, store: false, stream: true,
          ...(instructions && { instructions }), ...(reasoning && { reasoning: { effort: reasoning } }),
        }),
      });
      if (!result.ok) throw await readResponseError(result, 'inference');
      const interrupted = () => new CodexOAuthError(502, 'Stream OpenAI terputus. Coba lagi.', 'STREAM_INTERRUPTED', result.status);
      if (!result.body || !result.headers.get('content-type')?.includes('text/event-stream')) {
        await result.body?.cancel();
        throw interrupted();
      }
      try {
        for await (const data of readSseData(result.body)) {
          if (data === '[DONE]' || data === '[done]') break;
          const event = JSON.parse(data);
          if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') yield { type: 'text.delta', delta: event.delta };
          if (event.type === 'response.completed') { yield { type: 'response.completed' }; return; }
          if (event.type === 'response.failed' || event.type === 'error') {
            throw responseError(result.status, event.response?.error?.code ?? event.code, 'inference');
          }
          if (event.type === 'response.incomplete') break;
        }
      } catch (error) {
        if (error instanceof CodexOAuthError) throw error;
        throw interrupted();
      }
      throw interrupted();
    },
  };
}
