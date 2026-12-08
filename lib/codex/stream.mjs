import { readSseData } from '../../web/stream.mjs';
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

/**
 * Normalizes OpenAI Responses API SSE events into Solver.me stream events.
 * Preserves partial output via `response.incomplete` and throws `STREAM_INTERRUPTED`
 * on unexpected EOF without completion.
 */
export async function* normalizeResponsesStream(body, httpStatus) {
  const interrupted = () => new CodexOAuthError(502, 'Stream OpenAI terputus. Coba lagi.', 'STREAM_INTERRUPTED', httpStatus);
  let emittedText = false;
  try {
    for await (const data of readSseData(body)) {
      if (data === '[DONE]' || data === '[done]') break;
      const event = JSON.parse(data);
      if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') {
        emittedText = true;
        yield { type: 'text.delta', delta: event.delta };
        continue;
      }
      if (event.type === 'response.output_text.done' && !emittedText && typeof event.text === 'string' && event.text) {
        emittedText = true;
        yield { type: 'text.delta', delta: event.text };
        continue;
      }
      if (event.type === 'response.completed') {
        if (!emittedText) {
          const fallback = extractCompletedText(event.response);
          if (fallback) {
            emittedText = true;
            yield { type: 'text.delta', delta: fallback };
          }
        }
        yield { type: 'response.completed' };
        return;
      }
      if (event.type === 'response.failed' || event.type === 'error') {
        throw responseError(httpStatus, event.response?.error?.code ?? event.code, 'inference');
      }
      if (event.type === 'response.incomplete') {
        yield { type: 'response.incomplete', reason: event.response?.incomplete_details?.reason ?? 'incomplete' };
        return;
      }
    }
  } catch (error) {
    if (error instanceof CodexOAuthError) throw error;
    throw interrupted();
  }
  throw interrupted();
}
