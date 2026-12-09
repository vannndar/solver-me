import assert from 'node:assert/strict';
import test from 'node:test';
import { zipSync, strToU8 } from 'fflate';
import { documentText, githubContext, validImage } from '../lib/chat-workspace.mjs';
import { completedContext, contextBudget, streamReply } from '../lib/chat-stream.mjs';
import { CodexOAuthError } from '../lib/codex/errors.mjs';
import { buildCodexPayload } from '../lib/codex/request.mjs';
import { readSseData } from '../web/stream.mjs';

test('workspace extracts supported document text and rejects invalid binaries', async () => {
  const archive = zipSync({ 'word/document.xml': strToU8('<w:p><w:t>Contoh &amp; catatan</w:t></w:p>') });
  assert.equal(await documentText(Buffer.from(archive), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'),
    'Contoh & catatan');
  assert.equal(await documentText(Buffer.from('Laporan\n'), 'text/plain'), 'Laporan');
  await assert.rejects(documentText(Buffer.from('not a PDF'), 'application/pdf'), { status: 400 });
  assert(validImage(Buffer.from('89504e470d0a1a0a', 'hex'), 'image/png'));
  assert(!validImage(Buffer.from('<svg></svg>'), 'image/png'));
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 220 220] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  const stream = 'BT /F1 12 Tf 20 180 Td (Solver PDF) Tj ET';
  objects.push('<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream');
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((value, index) => {
    const offset = pdf.length;
    pdf += (index + 1) + ' 0 obj\n' + value + '\nendobj\n';
    return offset.toString().padStart(10, '0') + ' 00000 n \n';
  });
  const xref = pdf.length;
  pdf += 'xref\n0 6\n0000000000 65535 f \n' + offsets.join('') + 'trailer\n<< /Root 1 0 R /Size 6 >>\nstartxref\n' + xref + '\n%%EOF';
  assert.equal(await documentText(Buffer.from(pdf), 'application/pdf'), 'Solver PDF');
});

test('GitHub context reads one text file and keeps credentials on the fixed API origin', async () => {
  const env = { CHAT_GITHUB_TOKEN: 'only-github-fixture' };
  const signal = new AbortController().signal;
  const result = await githubContext('owner/repo:src/code.txt@main', { env, signal, async fetchImpl(url, options) {
    assert.equal(url.href, 'https://api.github.com/repos/owner/repo/contents/src/code.txt?ref=main');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.authorization, 'Bearer only-github-fixture');
    return Response.json({ type: 'file', size: 4, encoding: 'base64', content: Buffer.from('test').toString('base64') });
  } });
  assert.match(result.content, /test$/);
  assert.equal(result.source.url, 'https://github.com/owner/repo/blob/main/src/code.txt');
  await assert.rejects(githubContext('owner/repo:../secret', { env, signal, fetchImpl: () => assert.fail('invalid path fetched') }),
    { status: 400 });
});

test('model context and structured image inputs honor the selected transport', () => {
  const history = [
    { id: 'old', role: 'user', content: 'x'.repeat(80) },
    { id: 'a1', role: 'assistant', parent_id: 'old', status: 'completed', content: 'older' },
    { id: 'new', role: 'user', parent_id: 'a1', content: 'recent' },
    { id: 'a2', role: 'assistant', parent_id: 'new', status: 'completed', content: 'yes' },
  ];
  assert.deepEqual(completedContext(history, 'a2', 50).map(message => message.content), ['recent', 'yes']);
  assert(contextBudget({ contextWindow: 1000 }) < contextBudget({ contextWindow: 10_000 }));
  const content = [{ type: 'input_text', text: 'Describe this image' }, { type: 'input_image', image_url: 'data:image/png;base64,AA==' }];
  const output = buildCodexPayload({ model: 'fixture', messages: [{ role: 'user', content }], webSearch: true }, false);
  assert.deepEqual(output.input[0].content, content);
  assert.deepEqual(output.tools, [{ type: 'web_search' }]);
});

test('startup overload retries once and records usage and reasoning metadata', async () => {
  let attempts = 0, recorded;
  const response = streamReply({
    request: new Request('https://example.test/'), model: 'fixture', messages: [], requestId: 'fixture',
    record: async details => { recorded = details; },
    provider: { async *stream() {
      if (attempts++ === 0) throw new CodexOAuthError(503, 'Capacity', 'SERVICE_UNAVAILABLE');
      yield { type: 'reasoning.delta', delta: 'Evidence checked.' };
      yield { type: 'text.delta', delta: 'OK' };
      yield { type: 'response.completed', usage: { totalTokens: 5 } };
    } },
  });
  const events = (await Array.fromAsync(readSseData(response.body))).map(JSON.parse);
  assert.deepEqual(events.map(event => event.type), ['response.started','response.retrying','reasoning.delta','text.delta','response.completed']);
  assert.equal(recorded.retries, 1);
  assert.equal(recorded.summary, 'Evidence checked.');
  assert.equal(recorded.usage.totalTokens, 5);
});
