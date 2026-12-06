
import { copyFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { browserFiles, browserPrefix } from '../lib/web-assets.mjs';

const outdir = resolve('public', '.' + browserPrefix);
await mkdir(outdir, { recursive: true });
await Promise.all(browserFiles.map(file => copyFile(resolve('web', file), resolve(outdir, file))));
await build({
  entryPoints: { 'paste-qr': 'web/paste-qr-entry.mjs', 'chat-render': 'web/chat-render-entry.mjs' },
  outdir,
  outExtension: { '.js': '.mjs' },
  platform: 'browser',
  format: 'esm',
  target: ['es2022'],
  bundle: true,
  minify: true,
  legalComments: 'eof',
});
