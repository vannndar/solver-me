
import { readFileSync } from 'node:fs';
import { createChat } from './chat.mjs';
import { createPasteGateway } from './paste.mjs';
import { browserFiles, browserPrefix, vendorFiles } from './web-assets.mjs';

const html = file => readFileSync(new URL('../web/' + file, import.meta.url), 'utf8')
  .replace(/<html\b/, '<html data-assets="' + browserPrefix + '"')
  .replace(/(href|src)="\/([^"]+)"/g, (source, attribute, name) =>
    browserFiles.includes(name) ? attribute + '="' + browserPrefix + '/' + name + '"' : source);
const solver = html('solver.html'), pastePage = html('paste.html'), chatPage = html('chat.html');
const pages = new Map([['/',solver],['/paste',pastePage],['/paste/',pastePage],['/chat',chatPage],['/chat/',chatPage]]);
const browserAssets = new Map(browserFiles.map(name => [name, readFileSync(new URL('../web/' + name, import.meta.url))]));

const securityHeaders = {
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'none'; script-src 'self'; worker-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data: blob:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'",
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
};

try {
  const storage = new URL(process.env.SUPABASE_URL);
  const hosted = storage.protocol === 'https:' && storage.hostname.endsWith('.supabase.co') && !storage.port;
  const local = process.env.SOLVER_LOCAL_SUPABASE === '1' && storage.protocol === 'http:' && storage.hostname === '127.0.0.1' && storage.port;
  if ((hosted || local) && !storage.username && !storage.password && !storage.search && !storage.hash && storage.pathname === '/') {
    securityHeaders['content-security-policy'] = securityHeaders['content-security-policy'].replace("connect-src 'self'", "connect-src 'self' " + storage.origin);
  }
} catch { /* The default policy connects to the app only until Storage is configured. */ }

export function createApplication({ chat = createChat(), paste = createPasteGateway() } = {}) {
  return async request => {
    const path = new URL(request.url).pathname;
    const versioned = path.startsWith(browserPrefix + '/');
    const name = versioned ? path.slice(browserPrefix.length + 1) : path.slice(1);
    let body = pages.get(path) ?? browserAssets.get(name);
    if (versioned && vendorFiles.includes(name)) {
      try { body = readFileSync(new URL('../public' + path, import.meta.url)); }
      catch { /* Local development builds these bundles before opening the website. */ }
    }
    if (!body) {
      if (path === '/api/paste' || path.startsWith('/api/paste/')) return paste(request);
      if (path === '/api/chat' || path.startsWith('/api/chat/')) return chat(request);
      if (path === '/health' && ['GET','HEAD'].includes(request.method)) {
        return new Response(request.method === 'HEAD' ? null : '{"ok":true}', {
          headers: { ...securityHeaders, 'content-type': 'application/json' },
        });
      }
      return new Response(request.method === 'HEAD' ? null : JSON.stringify({ error: { message: 'Endpoint tidak ditemukan.' } }), {
        status: 404, headers: { ...securityHeaders, 'content-type': 'application/json' },
      });
    }
    if (!['GET','HEAD'].includes(request.method)) {
      return new Response(null, { status: 405, headers: { ...securityHeaders, allow: 'GET, HEAD' } });
    }
    const type = pages.has(path) ? 'text/html' : name.endsWith('.css') ? 'text/css' : 'text/javascript';
    return new Response(request.method === 'HEAD' ? null : body, {
      headers: { ...securityHeaders, 'content-type': type + '; charset=utf-8',
        ...((path === '/chat' || path === '/chat/') && {
          'permissions-policy': 'camera=(), microphone=(self), geolocation=()',
          'content-security-policy': securityHeaders['content-security-policy'] + "; frame-src 'self'",
        }),
        ...(versioned && { 'cache-control': 'public, max-age=31536000, immutable' }) },
    });
  };
}
