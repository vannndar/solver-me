
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const browserFiles = [
  'shared.css','header.mjs','solver.css','solver.mjs','solver-core.mjs','solver-strategy.mjs','solver-image.mjs',
  'solver-worker.mjs','solver-image-worker.mjs','grid-paint.mjs','paste.css','paste.mjs','chat.css','chat.mjs','chat-workspace.mjs','chat-limits.mjs','chat-commands.mjs','stream.mjs','codex-callback.mjs',
];
export const vendorFiles = ['paste-qr.mjs','chat-render.mjs'];

const hash = createHash('sha256');
for (const file of [...browserFiles,'paste-qr-entry.mjs','chat-render-entry.mjs']) {
  hash.update(file).update(readFileSync(new URL('../web/' + file, import.meta.url)));
}
hash.update(readFileSync(new URL('../package-lock.json', import.meta.url)));
hash.update(readFileSync(new URL('../scripts/build-web.mjs', import.meta.url)));
export const browserPrefix = '/static/' + hash.digest('hex').slice(0, 20);
