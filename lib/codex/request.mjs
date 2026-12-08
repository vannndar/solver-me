export function buildResponsesPayload({ model, reasoning, instructions, messages }) {
  return {
    model,
    input: messages,
    store: false,
    stream: true,
    ...(instructions && { instructions }),
    ...(reasoning && { reasoning: { effort: reasoning } }),
  };
}
