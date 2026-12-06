
import assert from 'node:assert/strict';

const urlIndex = process.argv.indexOf('--url');
const base = new URL(urlIndex >= 0 ? process.argv[urlIndex + 1] : process.env.CHECK_BASE_URL || 'http://127.0.0.1:3018');
const get = path => fetch(new URL(path, base));
const health = await get('/health');
assert.deepEqual(await health.json(), { ok: true });
for (const path of ['/','/paste','/chat']) {
  const page = await get(path);
  assert.equal(page.status, 200, path);
  assert.equal(page.headers.get('cache-control'), 'no-store', path);
  assert.match(await page.text(), /data-assets="\/static\/[0-9a-f]+"/);
}
const solver = await (await get('/')).text();
const assetPath = /src="(\/static\/[^"]+\/solver\.mjs)"/.exec(solver)[1];
const asset = await get(assetPath);
assert.equal(asset.status, 200);
assert.match(asset.headers.get('cache-control') || '', /immutable/);
assert.equal((await get('/v1/models')).status, 404);
assert.equal((await get('/api/chat/models')).status, 401);
const legacy = await fetch(new URL('/api/paste', base), { headers: { 'x-paste-room': '123456' } });
assert.equal(legacy.status, 410);
console.log('Public pages, static cache, health, closed relay, owner authentication, and legacy room retirement passed.');
