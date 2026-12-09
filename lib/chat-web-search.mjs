export async function lookupPublicWeb({ provider, model, prompt, instructions, webSearch, signal, send, addSource }) {
  const lookupSignal = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
  let text = '', usage, searched = false;
  const sources = new Map();
  try {
    for await (const event of provider.stream({
      model: model.id, reasoning: model.reasoning?.includes('low') ? 'low' : model.defaultReasoning,
      messages: [{ role: 'user', content: prompt }], webSearch, signal: lookupSignal,
      instructions: instructions + '\n\n' +
        'Untuk langkah ini, gunakan pencarian hanya jika pesan perlu informasi publik atau verifikasi terkini. ' +
        'Jika mencari, berikan temuan ringkas dengan tautan sumber. Jika tidak perlu, jawab TIDAK_PERLU_PENCARIAN.',
    })) {
      lookupSignal.throwIfAborted();
      if (event.tool === 'web' && /^tool\.(?:started|completed)$/.test(event.type)) {
        if (!searched) send('tool.started', { tool: 'web' });
        searched = true;
      }
      if (event.type === 'source' && sources.size < 30) sources.set(event.source.url, event.source);
      if (event.type === 'text.delta' && text.length < 24_000) text += event.delta.slice(0, 24_000 - text.length);
      if (event.type === 'text.replace') text = event.text.slice(0, 24_000);
      if (['response.completed', 'response.incomplete', 'response.failed'].includes(event.type)) {
        usage = event.usage;
        if (event.type === 'response.completed' && sources.size) {
          for (const source of sources.values()) addSource(source);
          send('tool.completed', { tool: 'web' });
          return { references: 'Temuan web dan sumber publik\n' + text + '\n' +
            [...sources.values()].map(source => source.title + ' ' + source.url).join('\n'), usage };
        }
        break;
      }
    }
  } catch (error) {
    if (signal.aborted) throw error;
    send('tool.failed', { tool: 'web' });
    return { usage, unavailable: true };
  }
  if (searched || webSearch === 'required') {
    send('tool.failed', { tool: 'web' });
    return { usage, unavailable: true };
  }
  return { usage };
}
