// Server-generated item id prefixes that OpenAI Responses cannot resolve when store=false
// (matches 9Router `open-sse/executors/codex.js`).
const SERVER_ID_PATTERN = /^(rs|fc|resp|msg)_/;

const RESPONSES_API_ALLOWLIST = new Set([
  'model',
  'input',
  'instructions',
  'stream',
  'store',
  'reasoning',
]);

export function convertSystemToDeveloperRole(input) {
  if (!Array.isArray(input)) return input;
  return input.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    if (item.role === 'system' && (!item.type || item.type === 'message')) {
      return { ...item, role: 'developer' };
    }
    return item;
  });
}

export function stripStoredItemReferences(input) {
  if (!Array.isArray(input)) return input;
  const cleaned = [];
  for (const item of input) {
    if (typeof item === 'string' && SERVER_ID_PATTERN.test(item)) continue;
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      if (item.type === 'item_reference') continue;
      if (typeof item.id === 'string' && SERVER_ID_PATTERN.test(item.id)) {
        const copy = { ...item };
        delete copy.id;
        cleaned.push(copy);
        continue;
      }
    }
    cleaned.push(item);
  }
  return cleaned;
}

export function buildResponsesPayload({ model, reasoning, instructions, messages, extraParams = null }) {
  const transformedInput = stripStoredItemReferences(convertSystemToDeveloperRole(messages));
  const payload = {
    model,
    input: transformedInput,
    store: false,
    stream: true,
    ...(instructions && { instructions }),
    ...(reasoning && { reasoning: { effort: reasoning } }),
  };

  if (extraParams && typeof extraParams === 'object') {
    for (const [key, value] of Object.entries(extraParams)) {
      if (RESPONSES_API_ALLOWLIST.has(key) && payload[key] === undefined && value !== undefined) {
        payload[key] = value;
      }
    }
  }

  for (const key of Object.keys(payload)) {
    if (!RESPONSES_API_ALLOWLIST.has(key)) delete payload[key];
  }
  return payload;
}
