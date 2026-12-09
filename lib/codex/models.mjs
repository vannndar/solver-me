const EFFORT_PATTERN = /^[a-z][a-z0-9_]{0,31}$/;
const EXCLUDED_DATA_MODEL = /(?:^|[-/])(embedding|text-embedding|whisper|tts|dall-e|gpt-image|moderation|omni-moderation|realtime|audio|transcribe|babbage|davinci|sora|search-preview)(?:$|[-/])/i;

function extractEfforts(raw) {
  if (!Array.isArray(raw)) return [];
  const found = [];
  for (const item of raw) {
    const effort = typeof item === 'string'
      ? item.trim().toLowerCase()
      : typeof item?.effort === 'string'
        ? item.effort.trim().toLowerCase()
        : typeof item?.id === 'string'
          ? item.id.trim().toLowerCase()
          : '';
    if (EFFORT_PATTERN.test(effort) && !found.includes(effort)) found.push(effort);
  }
  return found;
}

/**
 * Normalizes model capability metadata strictly from provider-reported fields.
 * Never guesses reasoning efforts from model IDs to avoid exposing unsupported options.
 */
export function normalizeModelInfo(model) {
  const id = typeof model?.slug === 'string' && model.slug
    ? model.slug
    : typeof model?.id === 'string' && model.id
      ? model.id
      : '';
  const reasoning = [
    extractEfforts(model?.supported_reasoning_levels),
    extractEfforts(model?.supported_reasoning_efforts),
    extractEfforts(model?.reasoning_efforts),
    extractEfforts(model?.reasoning?.supported_efforts),
    extractEfforts(model?.reasoning?.efforts),
    extractEfforts(model?.capabilities?.reasoning_efforts),
  ].find(list => list.length > 0) || [];
  const [defaultReasoning] = extractEfforts([model?.default_reasoning_level ?? model?.default_reasoning_effort]);

  return {
    id,
    label: typeof model?.display_name === 'string' && model.display_name ? model.display_name : id,
    reasoning,
    ...(defaultReasoning && { defaultReasoning }),
    ...(typeof model?.description === 'string' && model.description && { description: model.description }),
    contextWindow: Number.isSafeInteger(model?.context_window) && model.context_window > 0 ? model.context_window : null,
    capabilities: {
      streaming: true,
      imageInput: Array.isArray(model?.input_modalities)
        ? model.input_modalities.includes('image')
        : typeof model?.capabilities?.vision === 'boolean'
          ? model.capabilities.vision
          : null,
      fileInput: null,
      tools: null,
    },
  };
}

/**
 * Normalizes both Codex account catalogues (`{ models: [...] }`) and standard
 * OpenAI `/v1/models` responses (`{ data: [...] }`).
 */
export function parseModelCatalog(catalog) {
  if (Array.isArray(catalog?.models)) {
    return catalog.models
      .filter(model => model?.visibility === 'list' && typeof model.slug === 'string' && model.slug)
      .map(model => normalizeModelInfo(model));
  }
  if (Array.isArray(catalog?.data)) {
    const seen = new Set();
    const result = [];
    for (const model of catalog.data) {
      const id = typeof model?.id === 'string' ? model.id.trim() : '';
      if (!id || seen.has(id) || EXCLUDED_DATA_MODEL.test(id)) continue;
      if (model.visibility && model.visibility !== 'list') continue;
      seen.add(id);
      result.push(normalizeModelInfo({ ...model, id }));
    }
    return result;
  }
  return null;
}
