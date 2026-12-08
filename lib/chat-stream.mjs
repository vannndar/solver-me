
import { CodexOAuthError } from './codex/errors.mjs';

export function completedContext(messages, leaf) {
  const byId = new Map(messages.map(message => [message.id, message]));
  const turns = [];
  const seen = new Set();
  let current = leaf;
  let size = 0;
  while (current && !seen.has(current)) {
    seen.add(current);
    const answer = byId.get(current);
    const question = answer && byId.get(answer.parent_id);
    if (answer?.role !== 'assistant' || question?.role !== 'user') break;
    if (answer.status === 'completed') {
      size += question.content.length + answer.content.length;
      if (size > 110_000) break;
      turns.unshift({ role: 'user', content: question.content }, { role: 'assistant', content: answer.content });
    }
    current = question.parent_id;
  }
  return turns;
}

export function streamReply({ request, provider, model, reasoning, instructions, messages, save, reservation, requestId, headers }) {
  const local = new AbortController();
  const deadline = AbortSignal.timeout(265_000);
  const signal = AbortSignal.any([request.signal, local.signal, deadline]);
  const encoder = new TextEncoder();
  let detached = false;
  const stream = new ReadableStream({
    async start(controller) {
      let answer = '', renderedBytes = 0, status = 'failed', sequence = 0;
      let lastCheckpoint = 0, lastSize = 0, providerError, usage;
      const send = (type, data = {}) => {
        if (!detached) controller.enqueue(encoder.encode('data: ' +
          JSON.stringify({ type, requestId, sequence: ++sequence, ...data }) + '\n\n'));
      };
      try {
        if (save && !await save('streaming', '')) throw new Error('Response unavailable');
        send('response.started', { answer: reservation?.answer, user: reservation?.user });
        for await (const event of provider.stream({ model, reasoning, instructions, messages, signal })) {
          signal.throwIfAborted();
          if (event.type === 'text.delta' && typeof event.delta === 'string') {
            renderedBytes += Buffer.byteLength(event.delta, 'utf8');
            if (renderedBytes > 256_000 || event.delta.includes('\0')) { status = answer ? 'partial' : 'failed'; break; }
            answer += event.delta;
            send('text.delta', { delta: event.delta });
            if (save && (renderedBytes - lastSize >= 16_384 || Date.now() - lastCheckpoint > 5000)) {
              if (!await save('streaming', answer)) throw new Error('Response no longer exists');
              lastSize = renderedBytes; lastCheckpoint = Date.now();
            }
          }
          if (event.type === 'response.completed') {
            if (event.usage) usage = event.usage;
            status = answer.trim() ? 'completed' : 'failed';
            break;
          }
          if (['response.failed','response.incomplete'].includes(event.type)) {
            if (event.usage) usage = event.usage;
            status = answer ? 'partial' : 'failed';
            break;
          }
        }
        if (status === 'failed' && answer) status = 'partial';
      } catch (error) {
        if (error instanceof CodexOAuthError) {
          providerError = { message: error.message, code: error.code, stage: error.stage ?? 'inference', httpStatus: error.httpStatus };
        }
        status = !deadline.aborted && (request.signal.aborted || local.signal.aborted) ? 'stopped' : answer ? 'partial' : 'failed';
      } finally {
        if (!deadline.aborted && (request.signal.aborted || local.signal.aborted)) status = 'stopped';
        let saved = true;
        if (save) {
          try { saved = await save(status, answer); } catch { saved = false; }
        }
        if (!detached) {
          const type = status === 'completed' ? 'response.completed' : status === 'stopped' ? 'response.stopped' : 'response.failed';
          send(type, {
            status, saved,
            ...(usage && { usage }),
            ...(status !== 'stopped' && { providerError }),
            ...(deadline.aborted && { reason: 'timeout' }),
          });
          controller.close();
        }
      }
    },
    cancel(reason) { detached = true; local.abort(reason); },
  });
  return new Response(stream, { headers: { ...headers, 'content-type': 'text/event-stream; charset=utf-8', 'x-accel-buffering': 'no' } });
}
