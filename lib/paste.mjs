
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { supabaseConnection } from './paste-supabase-config.mjs';
import { supabasePaste } from './paste-supabase.mjs';
import { supabaseFiles } from './paste-files.mjs';

const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const validId = new RegExp('^' + uuid + '$');
const validCapability = /^[A-Za-z0-9_-]{43}$/;
const notesPath = new RegExp('^/api/paste(?:/notes/(' + uuid + '))?$');
const filesPath = new RegExp('^/api/paste/files(?:/(' + uuid + ')/(complete|download))?$');
const roomsPath = new RegExp('^/api/paste/rooms/(' + uuid + ')/(share|new-code|revoke)$');
const hash = value => createHash('sha256').update(value).digest('hex');
const randomToken = () => randomBytes(32).toString('base64url');
const json = (body, status = 200, extra) => Response.json(body, {
  status, headers: { 'cache-control': 'no-store', ...extra },
});
const error = (status, message, extra) => json({ error: { message } }, status, extra);
const denied = () => error(404, 'Ruang, kode, atau tautan tidak tersedia.');
const unavailable = () => error(503, 'Papan Teks belum terhubung.');

export function createPasteGateway({ env = process.env, fetchImpl = fetch } = {}) {
  return async request => {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    const origin = request.headers.get('origin');
    if (origin && origin !== url.origin) return error(403, 'Origin tidak diizinkan.');

    const note = notesPath.exec(path);
    const file = filesPath.exec(path);
    const roomAction = roomsPath.exec(path);
    const entry = ({ '/api/paste/rooms': 'create', '/api/paste/pair': 'pair', '/api/paste/exchange': 'exchange' })[path];
    if (!note && !file && !roomAction && !entry) return error(404, 'Endpoint tidak ditemukan.');
    if ((roomAction || entry) ? method !== 'POST'
      : file ? method !== (file[2] === 'download' ? 'GET' : 'POST')
      : note[1] ? !['GET','DELETE'].includes(method) : !['GET','POST'].includes(method)) {
      return error(405, 'Metode tidak didukung.');
    }

    let token = request.headers.get('x-paste-capability');
    let roomId = roomAction?.[1] || request.headers.get('x-paste-room');
    if (!entry && (!validId.test(roomId || '') || !validCapability.test(token || ''))) {
      const legacy = request.headers.get('x-paste-room');
      return /^(?:\d{6}|[A-Za-z0-9_-]{22})$/.test(legacy || '')
        ? error(410, 'Tautan ruang lama sudah dinonaktifkan. Buat ruang baru.')
        : denied();
    }

    const pepper = env.PASTE_PAIRING_SECRET;
    let connection;
    try { connection = supabaseConnection(env); } catch { return unavailable(); }
    if (!pepper || Buffer.byteLength(pepper) < 32) return unavailable();
    const hmac = value => createHmac('sha256', pepper).update(value).digest('hex');
    const codeFrom = seed => String(parseInt(hmac('pair-seed:' + seed).slice(0, 12), 16) % 1_000_000).padStart(6, '0');
    const peer = request.headers.get('x-vercel-forwarded-for')?.split(',')[0].trim() || 'local';
    const rpc = async (action, { tokenHash = token ? hash(token) : null, next = null, code = null, seed = null } = {}) => {
      const headers = new Headers(connection.headers);
      headers.set('content-type', 'application/json');
      const name = seed ? 'paste_room_display_code' : 'paste_room_action';
      const response = await fetchImpl(new URL('/rest/v1/rpc/' + name, connection.base), {
        method: 'POST', headers, redirect: 'error',
        body: JSON.stringify({ p_action: action, p_room_id: roomId || null, p_token_hash: tokenHash,
          p_new_hash: next ? hash(next) : null, p_pair_hash: code ? hmac('code:' + code) : null, p_ip_hash: hmac('ip:' + peer),
          ...(seed && { p_seed: seed }) }),
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(12_000)]),
      });
      if (!response.ok) { await response.body?.cancel(); throw new Error('Room service unavailable'); }
      return response.json();
    };
    const roomResult = (result, more = {}) => {
      if (!result.status) return json({ ...result, ...more });
      if (result.status === 429) return error(429, 'Terlalu banyak percobaan. Coba lagi dalam lima menit.', { 'retry-after': '300' });
      if (result.status === 403) return error(403, 'Tindakan ini hanya untuk pembuat ruang.');
      return denied();
    };

    try {
      if (entry === 'pair' || entry === 'exchange') {
        if (Number(request.headers.get('content-length')) > 512) return error(413, 'Data terlalu panjang.');
        const raw = await request.text();
        if (raw.length > 512) return error(413, 'Data terlalu panjang.');
        let body;
        try { body = JSON.parse(raw); } catch { return error(400, 'Data tidak valid.'); }
        roomId = null;
        if (entry === 'pair' && !/^\d{6}$/.test(body?.code || '')) return error(400, 'Masukkan kode enam angka.');
        if (entry === 'exchange' && !validCapability.test(body?.exchangeToken || '')) return denied();
        const capability = randomToken();
        const tokenHash = entry === 'pair' ? hmac('code:' + body.code) : hash(body.exchangeToken);
        return roomResult(await rpc(entry, { tokenHash, next: capability }), { capability });
      }

      const action = entry || roomAction?.[2];
      if (action === 'create' || action === 'new-code') {
        const capability = action === 'create' ? randomToken() : null;
        if (capability) { roomId = randomUUID(); token = null; }
        for (let i = 0; i < 4; i++) {
          const seed = randomToken();
          const { pairingSeed, ...result } = await rpc(action, { next: capability, code: codeFrom(seed), seed });
          if (result.status === 409) continue;
          if (result.status) return roomResult(result);
          if (!validCapability.test(pairingSeed || '')) return unavailable();
          return roomResult(result, { pairingCode: codeFrom(pairingSeed), ...(capability && { capability }) });
        }
        return unavailable();
      }
      if (action === 'share') {
        const exchangeToken = randomToken();
        return roomResult(await rpc(action, { next: exchangeToken }), { exchangeToken });
      }
      if (action === 'revoke') return roomResult(await rpc(action));

      const code = method === 'GET' && note && !note[1] ? request.headers.get('x-paste-pair-code') : null;
      const membership = await rpc('verify', { code: /^\d{6}$/.test(code || '') ? code : null });
      if (membership.status) return roomResult(membership);
      const roomExpiresAt = Date.parse(membership.expiresAt);
      if (membership.roomId !== roomId || !Number.isFinite(roomExpiresAt) || roomExpiresAt <= Date.now()) return denied();
      const mutationId = request.headers.get('idempotency-key');
      if (method === 'POST' && !file?.[1] && !validId.test(mutationId || '')) return error(400, 'Identitas kiriman tidak valid.');
      const context = { room: membership.roomId, roomExpiresAt, mutationId, env, fetchImpl };
      if (file) return await supabaseFiles(request, { ...context, noteId: file[1], action: file[2] });
      const codeActive = code ? membership.pairingCodeActive : undefined;
      const response = await supabasePaste(request, { ...context, noteId: note[1], compact: true, codeActive });
      if (typeof codeActive === 'boolean') response.headers.set('x-paste-code-active', codeActive ? '1' : '0');
      return response;
    } catch {
      return unavailable();
    }
  };
}
