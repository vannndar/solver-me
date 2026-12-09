import { randomUUID } from 'node:crypto';
import { CodexOAuthError } from './codex/errors.mjs';
import { promptBytes, uploadBytes } from '../web/chat-limits.mjs';
import { parseSkill } from './chat-skills.mjs';

const kinds = new Set(['project', 'folder', 'artifact', 'prompt', 'memory', 'draft', 'favorite', 'file', 'skill']);
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp']);
const textMimes = new Set(['text/plain', 'text/markdown', 'text/csv', 'application/json']);
const docx = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const metadata = 'id,kind,name,parent_id,resource_key,format,bytes,updated_at';
export const workspaceId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const resourceKey = /^[\w.:/-]{1,256}$/;
const bad = message => new CodexOAuthError(400, message, 'WORKSPACE_INPUT_INVALID');

export function validImage(bytes, format) {
  if (format === 'image/png') return bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  if (format === 'image/jpeg') return bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'));
  return format === 'image/webp' && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
}

export async function documentText(bytes, format) {
  const decode = new TextDecoder('utf-8', { fatal: true });
  let text;
  try {
    if (format === 'application/pdf' && bytes.toString('ascii', 0, 5) === '%PDF-') {
      const { getDocumentProxy, extractText } = await import('unpdf');
      const document = await getDocumentProxy(new Uint8Array(bytes), { stopAtErrors: true, isEvalSupported: false });
      try {
        if (document.numPages > 100) throw bad('PDF maksimal 100 halaman.');
        ({ text } = await extractText(document, { mergePages: true }));
      } finally { await document.loadingTask.destroy(); }
    } else if (format === docx) {
      const { unzipSync } = await import('fflate');
      const file = unzipSync(bytes, { filter: entry => entry.name === 'word/document.xml' && entry.originalSize <= 1_000_000 });
      text = decode.decode(file['word/document.xml']).replace(/<\/w:p>/g, '\n').replace(/<[^>]*>/g, '')
        .replace(/&(amp|lt|gt|quot|apos);/g, (_, key) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[key]);
    } else if (textMimes.has(format)) {
      text = decode.decode(bytes);
    }
  } catch (error) {
    if (error instanceof CodexOAuthError) throw error;
    throw Object.assign(bad('Isi dokumen gagal dibaca.'), { cause: error });
  }
  text = text?.replaceAll('\0', '').trim();
  if (!text) throw bad('Dokumen tidak memuat teks yang bisa dibaca.');
  return text.slice(0, 60_000);
}

export function chatWorkspace({ database, fetchImpl, base, serverHeaders, owner }) {
  const resource = id => 'chat_resources?id=eq.' + id;
  async function item(id) {
    if (!workspaceId.test(id || '')) return null;
    const [found] = await database(resource(id) + '&limit=1');
    return found;
  }
  async function collection(id) {
    const found = await item(id);
    if (!found || !['project', 'folder'].includes(found.kind)) throw bad('Proyek atau folder tidak tersedia.');
    return found;
  }
  function storage(id, init) {
    return fetchImpl(new URL('/storage/v1/object/chat-attachments/' + owner + '/' + id, base), {
      ...init, headers: { ...Object.fromEntries(serverHeaders), ...init?.headers },
      redirect: 'error', signal: init?.signal || AbortSignal.timeout(15_000),
    });
  }
  async function storeFile({ name, format, bytes, parentId, generated = false, extracted }) {
    const maximum = generated ? 5_000_000 : uploadBytes;
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > maximum) throw bad('Ukuran file melebihi batas.');
    const parent = parentId ? await collection(parentId) : null;
    const isImage = imageTypes.has(format);
    if (isImage && !validImage(bytes, format)) throw bad('Format gambar tidak cocok dengan isi file.');
    const content = isImage ? '' : extracted ?? await documentText(bytes, format);
    const id = randomUUID();
    const uploaded = await storage(id, { method: 'POST', body: bytes, headers: { 'content-type': format } });
    if (!uploaded.ok) {
      await uploaded.body?.cancel();
      throw new CodexOAuthError(502, 'Penyimpanan file gagal.', 'FILE_STORAGE_FAILED');
    }
    await uploaded.body?.cancel();
    try {
      const [file] = await database('chat_resources?select=' + metadata, {
        method: 'POST', keep: true, body: { id, user_id: owner, kind: 'file', name, content, format, bytes: bytes.length, parent_id: parent?.id },
      });
      if (!file) throw new Error('Missing file record');
      return file;
    } catch (error) {
      try { await (await storage(id, { method: 'DELETE' })).body?.cancel(); } catch { /* The metadata write failed. */ }
      throw error;
    }
  }
  async function fileResponse(file, signal) {
    const timeout = AbortSignal.timeout(15_000);
    return storage(file.id, { method: 'GET', headers: { accept: file.format },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  }
  async function list(kind, { parentId, key, includeContent = false } = {}) {
    const query = new URLSearchParams({
      select: metadata + (includeContent ? ',content' : ''), kind: 'eq.' + kind, order: 'updated_at.desc,id.desc', limit: '100',
    });
    if (parentId) query.set('parent_id', 'eq.' + parentId);
    if (key) query.set('resource_key', 'eq.' + key);
    return database('chat_resources?' + query);
  }
  async function skill(name) {
    const [found] = await list('skill', { key: name, includeContent: true });
    return found && parseSkill(found.content);
  }
  async function input({ ids = [], inheritedIds = [], collectionId, memory, imageInput, signal }) {
    const files = await Promise.all(ids.map(item));
    if (files.some(file => file?.kind !== 'file')) throw bad('File tidak tersedia.');
    const inherited = (await Promise.all(inheritedIds.map(item))).filter(file =>
      file?.kind === 'file' && !(imageInput === false && imageTypes.has(file.format)));
    let folder;
    if (collectionId) folder = await collection(collectionId);
    const refs = [];
    const projectInstructions = [];
    if (folder) {
      const locations = folder.parent_id ? [folder, await collection(folder.parent_id)] : [folder];
      for (const place of locations) {
        if (place.content) projectInstructions.push(place.name + '\n' + place.content.slice(0, 4000));
      }
    }
    if (memory) {
      const saved = await list('memory', { includeContent: true });
      refs.push(...saved.slice(0, 8).map(note => note.name + '\n' + note.content.slice(0, 1500)));
    }
    const images = [];
    for (const file of [...files, ...inherited]) {
      if (!imageTypes.has(file.format)) {
        refs.push('Dokumen ' + file.name + '\n' + file.content.slice(0, 24_000));
        continue;
      }
      if (imageInput === false) throw bad('Model ini tidak menerima gambar.');
      if (file.bytes > uploadBytes) {
        if (inherited.includes(file)) continue;
        throw bad('Kecilkan ukuran gambar sebelum menyertakannya ke chat.');
      }
      const response = await fileResponse(file, signal);
      if (!response.ok) throw new CodexOAuthError(502, 'Gambar gagal dimuat.', 'FILE_STORAGE_FAILED');
      const bytes = Buffer.from(await response.arrayBuffer());
      if (!validImage(bytes, file.format)) throw bad('Gambar tersimpan tidak valid.');
      images.push({ type: 'input_image', image_url: 'data:' + file.format + ';base64,' + bytes.toString('base64') });
    }
    return { references: refs.join('\n\n'), instructions: projectInstructions.reverse().join('\n\n'), images,
      attachments: files.map(({ id, name, format }) => ({ id, name, format })) };
  }
  async function route({ path, method, url, request, readBody, textField, json, fail, headers, provider }) {
    const kind = url.searchParams.get('kind');
    if (path === '/workspace' && method === 'GET') {
      if (!kinds.has(kind)) return fail(400, 'Jenis item tidak dikenal.');
      const parentId = url.searchParams.get('parent');
      const key = url.searchParams.get('key');
      if ((parentId && !workspaceId.test(parentId)) || (key && !resourceKey.test(key))) return fail(400, 'Filter tidak valid.');
      return json({ items: await list(kind, { parentId, key, includeContent: ['draft', 'memory', 'prompt', 'skill'].includes(kind) }) });
    }
    if (path === '/workspace' && method === 'POST') {
      const value = await readBody(request, 4_005_000);
      if (!kinds.has(value.kind)) return fail(400, 'Jenis item tidak dikenal.');
      if (value.kind === 'skill') {
        const content = textField(value.content, 24_000);
        const { name } = parseSkill(content);
        try {
          const [saved] = await database('chat_resources', { method: 'POST', keep: true,
            body: { user_id: owner, kind: 'skill', name, content, resource_key: name } });
          return json({ item: saved }, 201);
        } catch (error) {
          if (error.httpStatus === 409) return fail(409, 'Nama skill sudah dipakai. Buka skill tersebut untuk mengubahnya.');
          throw error;
        }
      }
      const name = textField(value.name, 480).trim().slice(0, 160);
      if (value.kind === 'file') {
        const format = textField(value.format, 128);
        if (typeof value.data !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(value.data)) return fail(400, 'Data file tidak valid.');
        return json({ item: await storeFile({ name, format, bytes: Buffer.from(value.data, 'base64'), parentId: value.parentId }) }, 201);
      }
      const key = ['draft', 'favorite'].includes(value.kind) ? value.key : null;
      if ((['draft', 'favorite'].includes(value.kind) && (typeof key !== 'string' || !resourceKey.test(key))) ||
        (value.kind === 'draft' && key !== 'new' && !workspaceId.test(key))) return fail(400, 'Identitas item tidak valid.');
      if (value.kind === 'folder' && !value.parentId) return fail(400, 'Pilih proyek induk untuk folder.');
      const parent = value.parentId ? await collection(value.parentId) : null;
      if (value.kind === 'folder' && parent.kind !== 'project') return fail(400, 'Folder harus berada di dalam proyek.');
      const content = textField(value.content ?? '', value.kind === 'artifact' ? 256_000 : value.kind === 'draft' ? promptBytes : 32_768, true);
      const [saved] = await database('chat_resources' + (key ? '?on_conflict=user_id,kind,resource_key' : ''), {
        method: 'POST', keep: key ? 'upsert' : true, body: { user_id: owner, kind: value.kind, name, content, parent_id: parent?.id ?? null,
          resource_key: key, format: ['html','svg','markdown','text'].includes(value.format) ? value.format : null, updated_at: new Date().toISOString() },
      });
      return json({ item: saved }, 201);
    }
    if (path === '/workspace/image' && method === 'POST') {
      if (!provider?.image) return fail(503, 'Pembuatan gambar belum tersedia untuk koneksi ini.');
      const value = await readBody(request, 18_000);
      const prompt = textField(value.prompt, 12_000);
      const data = await provider.image(prompt, request.signal);
      return json({ item: await storeFile({ name: prompt.slice(0, 90) + '.png', format: 'image/png',
        bytes: Buffer.from(data, 'base64'), parentId: value.parentId, generated: true }) }, 201);
    }
    const match = /^\/workspace\/([a-f0-9-]+)(\/download)?$/.exec(path);
    if (!match) return null;
    const target = await item(match[1]);
    if (!target) return fail(404, 'Item tidak ditemukan.');
    if (match[2] && method === 'GET' && target.kind === 'file') {
      const result = await fileResponse(target);
      if (!result.ok) return fail(404, 'File tidak ditemukan.');
      const inline = imageTypes.has(target.format) && url.searchParams.get('inline') === '1';
      return new Response(result.body, { headers: { ...headers, 'content-type': inline ? target.format : 'application/octet-stream',
        'content-disposition': (inline ? 'inline' : 'attachment') + "; filename*=UTF-8''" + encodeURIComponent(target.name).replaceAll("'", '%27'),
        'content-security-policy': "default-src 'none'; sandbox" } });
    }
    if (match[2]) return null;
    if (method === 'GET') return json({ item: target });
    if (method === 'PATCH' && target.kind === 'skill') {
      const value = await readBody(request, 30_000);
      const content = textField(value.content, 24_000);
      const { name } = parseSkill(content);
      if (target.resource_key !== name) return fail(400, 'Simpan sebagai skill baru untuk mengubah name.');
      const [saved] = await database(resource(target.id), { method: 'PATCH', keep: true, body: {
        content, updated_at: new Date().toISOString(),
      } });
      return json({ item: saved });
    }
    if (method === 'PATCH' && ['project','folder','artifact','prompt','memory'].includes(target.kind)) {
      const value = await readBody(request, 265_000);
      const [saved] = await database(resource(target.id), { method: 'PATCH', keep: true, body: {
        name: textField(value.name, 480).trim().slice(0, 160), content: textField(value.content ?? '', target.kind === 'artifact' ? 256_000 : 32_768, true),
        format: target.kind === 'artifact' && ['html','svg','markdown','text'].includes(value.format) ? value.format : target.format,
        updated_at: new Date().toISOString(),
      } });
      return json({ item: saved });
    }
    if (method === 'DELETE') {
      if (target.kind === 'file') {
        const result = await storage(target.id, { method: 'DELETE' });
        await result.body?.cancel();
        if (!result.ok && ![400, 404].includes(result.status)) return fail(502, 'File gagal dihapus.');
      }
      await database(resource(target.id), { method: 'DELETE' });
      return new Response(null, { status: 204, headers });
    }
    return null;
  }
  return { collection, input, route, skill, storeFile };
}

export async function githubContext(reference, { fetchImpl, env, signal }) {
  const match = /^([\w-]+)\/([\w.-]+):([^@]+)(?:@([\w./-]+))?$/.exec(reference);
  if (!match || ['.', '..'].includes(match[2]) || match[3].split('/').some(part => !part || part === '.' || part === '..')) {
    throw bad('Gunakan format pemilik/repo:jalur/file@ref untuk GitHub.');
  }
  const [, owner, repo, file, ref] = match;
  const repoUrl = new URL('https://api.github.com/repos/' + owner + '/' + repo + '/contents/' +
    file.split('/').map(encodeURIComponent).join('/'));
  if (ref) repoUrl.searchParams.set('ref', ref);
  const token = env.CHAT_GITHUB_TOKEN;
  const response = await fetchImpl(repoUrl, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'Solver.me', ...(token && { authorization: 'Bearer ' + token }) },
    redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new CodexOAuthError(502, 'File GitHub tidak tersedia untuk koneksi ini.', 'GITHUB_READ_FAILED', response.status);
  }
  const result = await response.json();
  if (result?.type !== 'file' || result.encoding !== 'base64' || result.size > 100_000 || typeof result.content !== 'string') {
    throw bad('Pilih file teks GitHub maksimal 100 KB.');
  }
  const content = Buffer.from(result.content, 'base64').toString('utf8');
  if (!content.trim() || content.includes('\0') || content.includes('\ufffd')) throw bad('GitHub hanya mendukung file teks untuk konteks.');
  return { content: 'GitHub ' + reference + '\n' + content.slice(0, 24_000), source: {
    title: owner + '/' + repo + ' · ' + file, url: 'https://github.com/' + owner + '/' + repo + '/blob/' +
      encodeURIComponent(ref || 'HEAD') + '/' + file.split('/').map(encodeURIComponent).join('/'),
  } };
}
