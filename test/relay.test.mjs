
import assert from 'node:assert/strict';
import test from 'node:test';
import { createApplication } from '../lib/web.mjs';

test('legacy model and dashboard routes cannot forward even with obsolete credentials', async () => {
  const forbidden = () => assert.fail('legacy route reached a backend');
  const app = createApplication({ chat: forbidden, paste: forbidden });
  for (const [method, path] of [
    ['GET','/v1/models'], ['POST','/v1/chat/completions'], ['POST','/v1/completions'],
    ['POST','/v1/responses'], ['POST','/v1/responses/id/cancel'], ['DELETE','/v1/responses/id'],
    ['POST','/v1/embeddings'], ['POST','/v1/messages'], ['POST','/v1/messages/count_tokens'],
    ['GET','/dashboard'], ['GET','/api/pastex'], ['GET','/api/chatty'],
  ]) {
    const response = await app(new Request('https://solver.example' + path, {
      method, headers: { authorization: 'Bearer obsolete-token', 'x-api-key': 'obsolete-token' },
    }));
    assert.equal(response.status, 404, path);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
});
