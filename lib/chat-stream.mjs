
import { CodexOAuthError } from './codex/errors.mjs';

export function completedContext(messages, leaf, budget = 110_000) {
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
      size += Buffer.byteLength(question.content) + Buffer.byteLength(answer.content) + 32;
      if (size > budget) break;
      turns.unshift({ role: 'user', content: question.content }, { role: 'assistant', content: answer.content });
    }
    current = question.parent_id;
  }
  return turns;
}

export function contextBudget(model, instructions = '') {
  const tokens = model.contextWindow || 32_000;
  return Math.max(0, Math.min(600_000, Math.floor(tokens * 2.5 * .75) - Buffer.byteLength(instructions)));
}

export function streamReply({ request, provider, model, reasoning, instructions, messages, prepare, save, record,
  reservation, requestId, headers }) {
  const local = new AbortController();
  const stall = new AbortController();
  const deadline = AbortSignal.timeout(265_000);
  const signal = AbortSignal.any([request.signal, local.signal, deadline, stall.signal]);
  const encoder = new TextEncoder();
  let detached = false;
  const stream = new ReadableStream({
    async start(controller) {
      let answer = '', renderedBytes = 0, status = 'failed', sequence = 0;
      let lastCheckpoint = 0, lastSize = 0, providerError, usage;
      let summary = '', firstTokenMs, retries = 0, timer, toolState, attachments;
      const sources = new Map();
      const started = Date.now();
      const send = (type, data = {}) => {
        if (!detached) controller.enqueue(encoder.encode('data: ' +
          JSON.stringify({ type, requestId, sequence: ++sequence, ...data }) + '\n\n'));
      };
      try {
        if (save && !await save('streaming', '')) throw new Error('Response unavailable');
        send('response.started', { answer: reservation?.answer, user: reservation?.user });
        let input = { model, reasoning, instructions, messages, signal };
        if (prepare) {
          const extras = await prepare({ signal, send, addSource(source) { sources.set(source.url, source); send('source', { source }); } });
          attachments = extras.attachments;
          if (attachments?.length) send('attachments', { attachments });
          input = { ...input, ...extras };
        }
        const arm = () => {
          clearTimeout(timer);
          timer = setTimeout(() => stall.abort(), 90_000);
        };
        async function* generate() {
          arm();
          try { yield* provider.stream(input); }
          catch (error) {
            if (answer || summary || toolState || signal.aborted || error?.code !== 'SERVICE_UNAVAILABLE') throw error;
            retries++;
            send('response.retrying');
            arm();
            yield* provider.stream(input);
          }
        }
        for await (const event of generate()) {
          signal.throwIfAborted();
          arm();
          if (event.type === 'text.delta' && typeof event.delta === 'string') {
            firstTokenMs ??= Date.now() - started;
            renderedBytes += Buffer.byteLength(event.delta, 'utf8');
            if (renderedBytes > 256_000 || event.delta.includes('\0')) { status = answer ? 'partial' : 'failed'; break; }
            answer += event.delta;
            send('text.delta', { delta: event.delta });
            if (save && (renderedBytes - lastSize >= 16_384 || Date.now() - lastCheckpoint > 5000)) {
              if (!await save('streaming', answer)) throw new Error('Response no longer exists');
              lastSize = renderedBytes; lastCheckpoint = Date.now();
            }
          }
          if (event.type === 'reasoning.delta' && typeof event.delta === 'string' && summary.length < 12_000) {
            const delta = event.delta.replaceAll('\0', '').slice(0, 12_000 - summary.length);
            summary += delta;
            send('reasoning.delta', { delta });
          }
          if (event.type === 'source' && sources.size < 30 && !sources.has(event.source.url)) {
            sources.set(event.source.url, event.source);
            send('source', { source: event.source });
          }
          if (['tool.started', 'tool.completed'].includes(event.type) && event.type !== toolState) {
            toolState = event.type;
            send(event.type, { tool: event.tool });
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
        if (stall.signal.aborted) providerError = { code: 'STREAM_STALL', stage: 'streaming', message: 'Stream berhenti mengirim data. Coba lagi.' };
        status = !deadline.aborted && (request.signal.aborted || local.signal.aborted) ? 'stopped' : answer ? 'partial' : 'failed';
      } finally {
        clearTimeout(timer);
        if (!deadline.aborted && (request.signal.aborted || local.signal.aborted)) status = 'stopped';
        let saved = true;
        if (save) {
          try { saved = await save(status, answer); } catch { saved = false; }
        }
        if (record) {
          try {
            await record({ status, usage, summary, sources: [...sources.values()], attachments, firstTokenMs,
              durationMs: Date.now() - started, retries, errorCode: providerError?.code });
          } catch { /* The saved response stays available if telemetry fails. */ }
        }
        if (!detached) {
          const type = status === 'completed' ? 'response.completed' : status === 'stopped' ? 'response.stopped' : 'response.failed';
          send(type, {
            status, saved,
            ...(record && { firstTokenMs, durationMs: Date.now() - started, retries }),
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
