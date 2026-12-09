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

export function buildResponsesPayload({ model, reasoning, instructions, messages, webSearch, extraParams = null }) {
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
  if (webSearch) {
    payload.tools = [{ type: 'web_search' }];
    payload.tool_choice = webSearch === 'auto' ? 'auto' : 'required';
  }
  return payload;
}

export function buildCodexPayload(request, lite) {
  const payload = buildResponsesPayload(request);
  const instructions = payload.instructions?.trim() || 'Anda adalah Codex, asisten di Solver.me.';
  payload.input = payload.input.map(({ role, content }) => ({
    type: 'message', role,
    content: Array.isArray(content) ? content : [{ type: role === 'assistant' ? 'output_text' : 'input_text', text: content }],
  }));
  payload.instructions = instructions;
  if (lite) {
    payload.input.unshift(
      { type: 'additional_tools', role: 'developer', tools: [] },
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: instructions }] },
    );
    payload.instructions = '';
    payload.tools = null;
    payload.tool_choice = 'auto';
    payload.parallel_tool_calls = false;
    payload.reasoning = { effort: request.reasoning || 'medium', context: 'all_turns' };
  } else if (payload.reasoning) {
    payload.reasoning.summary = 'auto';
  }
  if (payload.reasoning?.effort && payload.reasoning.effort !== 'none') {
    payload.include = ['reasoning.encrypted_content'];
  }
  return payload;
}
