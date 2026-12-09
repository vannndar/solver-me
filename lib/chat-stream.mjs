
import { CodexOAuthError } from './codex/errors.mjs';
import { responseBytes } from '../web/chat-limits.mjs';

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
  reservation, requestId, headers, webSearch, metadata, prefix = '', finalize, elapsedMs = 0 }) {
  const local = new AbortController();
  const stall = new AbortController();
  // Leave time for up to three twelve-second database writes and the final SSE event.
  const deadline = AbortSignal.timeout(Math.max(1, Math.floor(245_000 - elapsedMs)));
  const signal = AbortSignal.any([request.signal, local.signal, deadline, stall.signal]);
  const encoder = new TextEncoder();
  let detached = false;
  const stream = new ReadableStream({
    async start(controller) {
      let answer = prefix, renderedBytes = Buffer.byteLength(prefix), status = 'failed', sequence = 0;
      let lastCheckpoint = 0, lastSize = 0, providerError, usage, lookupUsage;
      let summary = '', firstTokenMs, retries = 0, timer, attachments, incompleteReason, generatedFile;
      let reported = {};
      const tools = {};
      const sources = new Map();
      const started = Date.now();
      const send = (type, data = {}) => {
        if (['web', 'github', 'document'].includes(data.tool) && type.startsWith('tool.')) {
          const next = type.slice(5);
          if (tools[data.tool] === next) return;
          tools[data.tool] = next;
        }
        if (!detached) controller.enqueue(encoder.encode('data: ' +
          JSON.stringify({ type, requestId, sequence: ++sequence, ...data }) + '\n\n'));
      };
      try {
        if (save && !await save('streaming', prefix)) throw new Error('Response unavailable');
        signal.throwIfAborted();
        send('response.started', { answer: reservation?.answer, user: reservation?.user, title: reservation?.title,
          metadata, ...(prefix && { prefix }) });
        let input = { model, reasoning, instructions, messages, signal, webSearch };
        if (prepare) {
          const { messages, instructions, attachments: preparedAttachments, lookupUsage: preparedUsage } = await prepare({
            signal, send, addSource(source) {
              if (sources.size >= 30 || sources.has(source.url)) return;
              sources.set(source.url, source);
              send('source', { source });
            },
          });
          attachments = preparedAttachments;
          lookupUsage = preparedUsage;
          if (attachments?.length) send('attachments', { attachments });
          input = { ...input, messages, instructions };
        }
        const arm = () => {
          clearTimeout(timer);
          timer = setTimeout(() => stall.abort(), 90_000);
        };
        async function* generate() {
          arm();
          try { yield* provider.stream(input); }
          catch (error) {
            if (answer !== prefix || summary || (input.webSearch && tools.web) || signal.aborted) throw error;
            if (input.webSearch === 'auto' && error?.code === 'UNSUPPORTED_CAPABILITY') {
              send('tool.failed', { tool: 'web' });
              input.webSearch = false;
            } else if (error?.code !== 'SERVICE_UNAVAILABLE') throw error;
            retries++;
            send('response.retrying');
            arm();
            yield* provider.stream(input);
          }
        }
        for await (const event of generate()) {
          signal.throwIfAborted();
          arm();
          const text = event.type === 'text.delta' ? event.delta : event.type === 'text.replace' ? event.text : undefined;
          if (typeof text === 'string') {
            firstTokenMs ??= Date.now() - started;
            const replacing = event.type === 'text.replace';
            const next = (replacing ? prefix : answer) + text;
            renderedBytes = replacing ? Buffer.byteLength(next) : renderedBytes + Buffer.byteLength(text);
            if (renderedBytes > responseBytes || text.includes('\0')) {
              status = answer ? 'partial' : 'failed'; incompleteReason = renderedBytes > responseBytes ? 'response_limit' : 'invalid_output'; break;
            }
            answer = next;
            send(event.type, replacing ? { text: answer } : { delta: text });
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
          if (['tool.started', 'tool.completed', 'tool.failed'].includes(event.type)) send(event.type, { tool: event.tool });
          if (event.metadata) reported = { ...reported, ...event.metadata };
          if (event.type === 'response.completed') {
            if (event.usage) usage = event.usage;
            status = answer.slice(prefix.length).trim() ? 'completed' : prefix ? 'partial' : 'failed';
            break;
          }
          if (['response.failed','response.incomplete'].includes(event.type)) {
            if (event.usage) usage = event.usage;
            status = answer ? 'partial' : 'failed';
            incompleteReason = event.reason;
            break;
          }
        }
        if (status === 'failed' && answer) status = 'partial';
        if (finalize && status === 'completed') {
          clearTimeout(timer);
          send('tool.started', { tool: 'document' });
          try {
            const result = await finalize(answer, signal);
            answer = result.text;
            generatedFile = result.file;
            send('text.replace', { text: answer });
            send('document', { file: generatedFile });
            send('tool.completed', { tool: 'document' });
          } catch (error) {
            send('tool.failed', { tool: 'document' });
            if (error instanceof CodexOAuthError || signal.aborted) throw error;
            console.error('Chat document generation failed', { format: metadata?.fileFormat, code: error?.code, type: error?.name });
            throw new CodexOAuthError(502, 'Dokumen gagal dibuat. Coba lagi.', 'DOCUMENT_GENERATION_FAILED', undefined, { stage: 'tools' });
          }
        }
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
        if (lookupUsage) {
          const totals = { ...lookupUsage };
          for (const [key, value] of Object.entries(usage || {})) totals[key] = (totals[key] || 0) + value;
          usage = totals;
        }
        const details = { ...metadata, ...reported, tools, firstTokenMs, durationMs: Date.now() - started, retries,
          reason: (deadline.aborted ? 'timeout' : incompleteReason ?? providerError?.code) || undefined };
        if (record) {
          try {
            await record({ status, usage, summary, sources: [...sources.values()], attachments, firstTokenMs,
              durationMs: details.durationMs, retries, errorCode: providerError?.code, metadata: details, generatedFile });
          } catch { /* The saved response stays available if telemetry fails. */ }
        }
        if (!detached) {
          const type = status === 'completed' ? 'response.completed' : status === 'stopped' ? 'response.stopped'
            : status === 'partial' ? 'response.incomplete' : 'response.failed';
          send(type, {
            status, saved, metadata: details,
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
