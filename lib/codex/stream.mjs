import { readSseEvents } from '../../web/stream.mjs';
import { CodexOAuthError, responseError } from './errors.mjs';

function extractCompletedText(response) {
  if (typeof response?.output_text === 'string' && response.output_text) return response.output_text;
  if (!Array.isArray(response?.output)) return '';
  return response.output
    .flatMap(item => Array.isArray(item?.content) ? item.content : [])
    .filter(part => (part?.type === 'output_text' || part?.type === 'text') && typeof part.text === 'string')
    .map(part => part.text)
    .join('');
}

const intOrNull = (value) => (Number.isInteger(value) && value >= 0 ? value : null);

/**
 * Mirrors 9Router's `ResponseCompletedUsage` normalization:
 * - ignores all-zero placeholder objects
 * - derives `totalTokens` when omitted, zero, or inconsistent with `inputTokens + outputTokens`
 * - keeps optional integer `cachedTokens` and `reasoningTokens` when > 0
 */
export function normalizeResponseUsage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const inputTokens = intOrNull(raw.input_tokens) ?? intOrNull(raw.prompt_tokens) ?? 0;
  const outputTokens = intOrNull(raw.output_tokens) ?? intOrNull(raw.completion_tokens) ?? 0;
  const rawTotal = intOrNull(raw.total_tokens) ?? 0;

  if (inputTokens === 0 && outputTokens === 0 && rawTotal === 0) return null;

  const expectedTotal = inputTokens + outputTokens;
  const totalTokens = expectedTotal > 0 ? expectedTotal : rawTotal;
  const cachedTokens = intOrNull(raw.input_tokens_details?.cached_tokens) ??
    intOrNull(raw.prompt_tokens_details?.cached_tokens) ?? 0;
  const reasoningTokens = intOrNull(raw.output_tokens_details?.reasoning_tokens) ??
    intOrNull(raw.completion_tokens_details?.reasoning_tokens) ?? 0;

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cachedTokens > 0 && { cachedTokens }),
    ...(reasoningTokens > 0 && { reasoningTokens }),
  };
}

/**
 * Normalizes OpenAI Responses API SSE events into Solver.me stream events.
 * Preserves partial output via `response.incomplete` and throws `STREAM_INTERRUPTED`
 * on unexpected EOF without completion.
 */
export async function* normalizeResponsesStream(body, httpStatus) {
  const interrupted = () => new CodexOAuthError(502, 'Stream OpenAI terputus. Coba lagi.', 'STREAM_INTERRUPTED', httpStatus, { stage: 'streaming' });
  let emittedText = false;
  let lastUsage = null;
  try {
    for await (const { type: eventName, data } of readSseEvents(body)) {
      if (data === '[DONE]' || data === '[done]') break;
      const envelope = JSON.parse(data);
      const event = envelope.data ?? envelope;
      const type = event.type || envelope.type || envelope.event || eventName;
      const eventUsage = normalizeResponseUsage(event.response?.usage ?? event.usage);
      if (eventUsage) lastUsage = eventUsage;

      if (type === 'response.reasoning_summary_text.delta' && typeof event.delta === 'string') {
        yield { type: 'reasoning.delta', delta: event.delta };
        continue;
      }
      if (/^response\.web_search_call\.(?:in_progress|searching|completed)$/.test(type || '')) {
        yield { type: type.endsWith('.completed') ? 'tool.completed' : 'tool.started', tool: 'web', id: event.item_id };
      }
      const annotations = type === 'response.output_text.annotation.added' ? [event.annotation] :
        type === 'response.output_item.done' && Array.isArray(event.item?.content) ? event.item.content.flatMap(part => part.annotations || []) : [];
      for (const annotation of annotations) {
        const url = annotation?.url;
        if (annotation?.type === 'url_citation' && typeof url === 'string' && url.length <= 2048 && URL.parse(url)?.protocol === 'https:') {
          yield { type: 'source', source: { url, title: String(annotation.title || url).slice(0, 240) } };
        }
      }
      if (type === 'response.output_text.delta' && typeof event.delta === 'string') {
        emittedText = true;
        yield { type: 'text.delta', delta: event.delta };
        continue;
      }
      if (type === 'response.output_text.done' && !emittedText && typeof event.text === 'string' && event.text) {
        emittedText = true;
        yield { type: 'text.delta', delta: event.text };
        continue;
      }
      const status = type === 'response.done' ? event.response?.status : undefined;
      if (type === 'response.failed' || type === 'error' || status === 'failed') {
        const errorObj = event.response?.error ?? event.error ?? event;
        throw responseError(httpStatus, errorObj?.code ?? errorObj?.type, 'inference', errorObj);
      }
      if (type === 'response.incomplete' || status === 'incomplete') {
        yield {
          type: 'response.incomplete',
          reason: event.response?.incomplete_details?.reason ?? 'incomplete',
          ...(lastUsage && { usage: lastUsage }),
        };
        return;
      }
      if (type === 'response.completed' || type === 'response.done') {
        if (!emittedText) {
          const fallback = extractCompletedText(event.response);
          if (fallback) {
            emittedText = true;
            yield { type: 'text.delta', delta: fallback };
          }
        }
        yield { type: 'response.completed', ...(lastUsage && { usage: lastUsage }) };
        return;
      }
    }
  } catch (error) {
    if (error instanceof CodexOAuthError) throw error;
    throw interrupted();
  }
  throw interrupted();
}
