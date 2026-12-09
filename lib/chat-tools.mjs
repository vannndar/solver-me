import { createDocument, documentFormats } from './chat-documents.mjs';
import { githubContext } from './chat-workspace.mjs';

const definition = (name, description, properties) => ({
  name, description, inputSchema: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false },
});
export const chatToolDefinitions = [
  definition('github', 'Read a repository text file from the GitHub contents API.', { reference: { type: 'string' } }),
  definition('document', 'Create a private downloadable document from a validated model response.', {
    format: { type: 'string', enum: Object.keys(documentFormats) }, answer: { type: 'string' },
  }),
];

export function chatToolService({ workspace, fetchImpl, env }) {
  return {
    async call(name, input, { signal, temporary, collectionId }) {
      if (name === 'github') return githubContext(input.reference, { fetchImpl, env, signal });
      if (name !== 'document') throw new Error('Unknown chat tool');
      const { text, ...document } = await createDocument(input.format, input.answer, signal);
      const file = temporary
        ? { name: document.name, format: document.format, bytes: document.bytes.toString('base64') }
        : await workspace.storeFile({ ...document, parentId: collectionId, generated: true });
      return { text, file };
    },
  };
}
