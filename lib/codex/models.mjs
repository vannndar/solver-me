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

function inferredReasoningEfforts(modelId) {
  const lower = modelId.toLowerCase();
  if (/^gpt-5(?:\.\d+)?-codex(?:-max|-mini)?/.test(lower) || /codex/.test(lower)) {
    return /codex-max|gpt-5\.[2-9]|gpt-5\.1-codex-max/.test(lower)
      ? ['low', 'medium', 'high', 'xhigh']
      : ['low', 'medium', 'high'];
  }
  if (/^gpt-5(?:\.[1-9])?(?:-|$)/.test(lower)) {
    return /^gpt-5\.[1-9]/.test(lower)
      ? ['none', 'low', 'medium', 'high']
      : ['minimal', 'low', 'medium', 'high'];
  }
  if (/^o(?:1|3|4)(?:-|$)/.test(lower)) {
    return ['low', 'medium', 'high'];
  }
  return [];
}

export function normalizeModelInfo(model, { inferWhenMissing = false } = {}) {
  const id = typeof model?.slug === 'string' && model.slug
    ? model.slug
    : typeof model?.id === 'string' && model.id
      ? model.id
      : '';
  const explicitReasoning = [
    extractEfforts(model?.supported_reasoning_levels),
    extractEfforts(model?.supported_reasoning_efforts),
    extractEfforts(model?.reasoning_efforts),
    extractEfforts(model?.reasoning?.supported_efforts),
    extractEfforts(model?.reasoning?.efforts),
    extractEfforts(model?.capabilities?.reasoning_efforts),
  ].find(list => list.length > 0) || [];

  const reasoning = explicitReasoning.length > 0
    ? explicitReasoning
    : inferWhenMissing
      ? inferredReasoningEfforts(id)
      : [];

  return {
    id,
    label: typeof model?.display_name === 'string' && model.display_name ? model.display_name : id,
    reasoning,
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
      .map(model => normalizeModelInfo(model, { inferWhenMissing: false }));
  }
  if (Array.isArray(catalog?.data)) {
    const seen = new Set();
    const result = [];
    for (const model of catalog.data) {
      const id = typeof model?.id === 'string' ? model.id.trim() : '';
      if (!id || seen.has(id) || EXCLUDED_DATA_MODEL.test(id)) continue;
      if (model.visibility && model.visibility !== 'list') continue;
      seen.add(id);
      result.push(normalizeModelInfo({ ...model, id }, { inferWhenMissing: true }));
    }
    return result;
  }
  return null;
}
