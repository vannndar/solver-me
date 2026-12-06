
const $ = id => document.getElementById(id);
const MAX_TEXT = 1_000_000, MAX_FILE = 5_000_000;
const storageKey = 'solver-paste-room';
let room, notes = [], cursor, etag, selectedFile, mutationId;
let scope = new AbortController(), polling, timer, sending, joining, pollFailures = 0;
const legacyMessage = 'Kode dan tautan ruang lama sudah dinonaktifkan. Buat ruang baru untuk berbagi.';
const visible = () => !document.hidden && navigator.onLine !== false;
const notePath = id => '/notes/' + id;

function notice(message = '', error = false, id = 'pasteNotice') {
  $(id).textContent = message;
  $(id).classList.toggle('error', error);
  $(id).hidden = !message;
}

async function api(path = '', { method = 'GET', body, signal, membership = room, headers: additions } = {}) {
  const headers = new Headers(additions);
  if (membership) {
    headers.set('x-paste-room', membership.roomId);
    headers.set('x-paste-capability', membership.capability);
  }
  if (body !== undefined) headers.set('content-type', 'application/json');
  const res = await fetch('/api/paste' + path, { method, headers, credentials: 'omit', cache: 'no-store',
    body: body === undefined ? undefined : JSON.stringify(body), signal });
  if ([204, 304].includes(res.status)) return { res };
  const payload = await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error(payload?.error?.message || 'Permintaan belum berhasil. Coba lagi.'), { status: res.status });
  return { res, payload };
}

function setRoom(next) {
  scope.abort();
  scope = new AbortController();
  clearTimeout(timer);
  room = next;
  polling = null; sending = null; pollFailures = 0;
  notes = []; cursor = null; etag = ''; mutationId = null;
  $('pasteForm').reset();
  selectFile(null);
  $('pasteSearch').value = '';
  $('joinRoomForm').reset();
  $('joinPanel').hidden = Boolean(room);
  $('pastePanel').hidden = !room;
  $('shareRoomButton').hidden = !room?.owner;
  $('revokeRoom').hidden = !room?.owner;
  $('roomMenu').open = false;
  if ($('shareDialog').open) $('shareDialog').close();
  renderNotes();
  syncComposer();
  try {
    if (room) sessionStorage.setItem(storageKey, JSON.stringify(room));
    else sessionStorage.removeItem(storageKey);
  } catch { /* The live room still works without session storage. */ }
  if (room) {
    $('pasteSyncStatus').textContent = 'Menghubungkan…';
    poll();
  }
}

function discardDraft() {
  return !room || !($('pasteInput').value || $('pasteSubject').value || selectedFile) ||
    window.confirm('Buang draft dan lampiran sebelum menutup ruang?');
}

async function enter(path, body) {
  if (joining || !discardDraft()) return;
  joining = new AbortController();
  const current = joining;
  $('joinRoomForm').querySelector('button').disabled = true;
  $('newRoomButton').disabled = true;
  notice('Menghubungkan…');
  try {
    const { payload } = await api(path, { method: 'POST', body, membership: null,
      signal: AbortSignal.any([current.signal, AbortSignal.timeout(15_000)]) });
    if (current.signal.aborted) return;
    setRoom(payload);
    notice();
    $('pasteInput').focus();
  } catch (error) {
    if (!current.signal.aborted) notice(error.message, true);
  } finally {
    if (joining === current) {
      joining = null;
      $('joinRoomForm').querySelector('button').disabled = false;
      $('newRoomButton').disabled = false;
    }
  }
}

function readEntry(input) {
  const value = input.trim();
  if (/^\d{3}[\s-]?\d{3}$/.test(value)) return { path: '/pair', body: { code: value.replace(/[\s-]/g, '') } };
  try {
    const link = new URL(value, location.origin);
    const fragment = new URLSearchParams(link.hash.slice(1));
    if (link.origin === location.origin && /^[A-Za-z0-9_-]{43}$/.test(fragment.get('join') || ''))
      return { path: '/exchange', body: { exchangeToken: fragment.get('join') } };
    if (fragment.has('r') || /^[A-Za-z0-9_-]{22}$/.test(value)) throw new Error(legacyMessage);
  } catch (error) { if (error.message === legacyMessage) throw error; }
  throw new Error('Masukkan kode enam angka atau tautan ruang Solver.me.');
}

function entryFromHash() {
  if (!/^#(?:r|join)=/.test(location.hash)) return;
  const fragment = location.hash;
  history.replaceState(null, '', location.pathname + location.search);
  try { const entry = readEntry(fragment); enter(entry.path, entry.body); }
  catch (error) { notice(error.message, true); }
}

$('newRoomButton').addEventListener('click', () => enter('/rooms'));
$('joinRoomForm').addEventListener('submit', event => {
  event.preventDefault();
  try { const entry = readEntry($('joinRoomInput').value); enter(entry.path, entry.body); }
  catch (error) { notice(error.message, true); }
});
$('leaveRoom').addEventListener('click', () => {
  if (!discardDraft()) return;
  setRoom(null); notice(); $('joinRoomInput').focus();
});

async function copy(value, selectOnFailure, id = 'pasteNotice') {
  try { await navigator.clipboard.writeText(value); notice('Tersalin.', false, id); }
  catch {
    selectOnFailure?.();
    notice('Penyalinan otomatis tidak tersedia. Pilih dan salin teks.', false, id);
  }
}

const currentRoomRoute = action => '/rooms/' + room.roomId + '/' + action;
$('shareRoomButton').addEventListener('click', () => {
  const code = Date.parse(room.pairingExpiresAt) > Date.now() ? room.pairingCode : '';
  $('pairingCode').textContent = code || '—';
  $('copyCode').disabled = !code;
  $('shareLinkField').value = '';
  $('shareLinkField').hidden = $('copyRoomLink').hidden = $('shareQR').hidden = true;
  notice('', false, 'shareStatus');
  $('shareDialog').showModal();
});
$('shareDialog').addEventListener('close', () => { if (room?.owner) $('shareRoomButton').focus(); });
$('copyCode').addEventListener('click', () => copy($('pairingCode').textContent, null, 'shareStatus'));
$('copyRoomLink').addEventListener('click', () => copy($('shareLinkField').value, () => $('shareLinkField').select(), 'shareStatus'));
$('newPairingCode').addEventListener('click', async () => {
  const current = scope;
  $('newPairingCode').disabled = true;
  try {
    const { payload } = await api(currentRoomRoute('new-code'), { method: 'POST', signal: current.signal });
    if (current !== scope) return;
    Object.assign(room, payload);
    $('pairingCode').textContent = payload.pairingCode;
    $('copyCode').disabled = false;
    notice('Kode berlaku lima menit.', false, 'shareStatus');
  } catch (error) { if (current === scope) notice(error.message, true, 'shareStatus'); }
  finally { $('newPairingCode').disabled = false; }
});
$('issueRoomLink').addEventListener('click', async () => {
  const current = scope;
  $('issueRoomLink').disabled = true;
  try {
    const { payload } = await api(currentRoomRoute('share'), { method: 'POST', signal: current.signal });
    if (current !== scope) return;
    const link = location.origin + '/paste#join=' + payload.exchangeToken;
    $('shareLinkField').value = link;
    $('shareLinkField').hidden = $('copyRoomLink').hidden = false;
    notice('Tautan berlaku satu jam atau hingga dipakai.', false, 'shareStatus');
    try {
      const { drawQR } = await import(document.documentElement.dataset.assets + '/paste-qr.mjs');
      if (current !== scope || $('shareLinkField').value !== link) return;
      drawQR($('shareQR'), link);
      $('shareQR').hidden = false;
    } catch { notice('QR belum tersedia. Salin tautan untuk berbagi.', true, 'shareStatus'); }
  } catch (error) { if (current === scope) notice(error.message, true, 'shareStatus'); }
  finally { $('issueRoomLink').disabled = false; }
});
$('revokeRoom').addEventListener('click', async () => {
  if (!window.confirm('Cabut semua kode, tautan, dan akses perangkat lain untuk ruang ini?')) return;
  const current = scope;
  try {
    await api(currentRoomRoute('revoke'), { method: 'POST', signal: current.signal });
    if (current !== scope) return;
    delete room.pairingCode; delete room.pairingExpiresAt;
    $('roomMenu').open = false;
    notice('Akses perangkat lain dicabut.');
  } catch (error) { if (current === scope) notice(error.message, true); }
});

function renderNotes() {
  const list = $('pasteList');
  const query = $('pasteSearch').value.trim().toLocaleLowerCase('id');
  const matching = notes.filter(note => note.expiresAt > Date.now() &&
    [note.subject, note.preview, note.file?.name].join(' ').toLocaleLowerCase('id').includes(query));
  list.replaceChildren();
  if (!matching.length) {
    const empty = document.createElement('p');
    empty.className = 'paste-empty muted';
    empty.textContent = query ? 'Tidak ada memo yang cocok di daftar ini.' : 'Belum ada memo.';
    list.append(empty);
  }
  for (const note of matching) {
    const row = document.createElement('article');
    row.className = 'memo';
    const title = document.createElement('h3');
    title.textContent = note.subject || 'Memo';
    const preview = document.createElement('p');
    preview.textContent = note.preview || '';
    const status = document.createElement('small');
    status.dataset.expiresAt = String(note.expiresAt);
    const minutes = Math.max(1, Math.ceil((note.expiresAt - Date.now()) / 60_000));
    status.textContent = 'Hapus dalam ' + (minutes >= 60 ? Math.ceil(minutes / 60) + ' jam' : minutes + ' menit');
    const actions = document.createElement('div');
    actions.className = 'memo-actions';
    const context = scope;
    let expanded = false;
    let fullText;
    async function body() {
      if (fullText === undefined) {
        const { payload } = await api(notePath(note.id), { signal: context.signal });
        fullText = payload.note.text;
      }
      return fullText;
    }
    function action(label, run, parent = actions) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'quiet';
      button.textContent = label;
      button.addEventListener('click', async () => {
        button.disabled = true;
        try { await run(button); }
        catch (error) { if (context === scope) notice(error.message, true); }
        finally { button.disabled = false; }
      });
      parent.append(button);
      return button;
    }
    if (note.bytes > 0) {
      action('Salin teks', async () => {
        const text = await body();
        if (context !== scope) return;
        await copy(text, () => {
          preview.textContent = text;
          const windowSelection = getSelection(), range = document.createRange();
          range.selectNodeContents(preview);
          windowSelection.removeAllRanges(); windowSelection.addRange(range);
        });
      });
      if (note.bytes > new TextEncoder().encode(note.preview).length) {
        action('Buka teks', async button => {
          const text = expanded ? note.preview : await body();
          if (context !== scope) return;
          expanded = !expanded;
          preview.textContent = text;
          button.textContent = expanded ? 'Ringkas' : 'Buka teks';
          button.setAttribute('aria-expanded', String(expanded));
        }).setAttribute('aria-expanded', 'false');
      }
    }
    if (note.file) action('Unduh ' + note.file.name, async () => {
      const { payload } = await api('/files/' + note.id + '/download', { signal: context.signal });
      if (context !== scope) return;
      const download = document.createElement('a');
      download.href = payload.url; download.download = payload.fileName;
      download.rel = 'noopener noreferrer';
      document.body.append(download); download.click(); download.remove();
    });
    const menu = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = 'Lainnya';
    menu.append(summary);
    action('Hapus memo', async () => {
      if (!window.confirm('Hapus memo ini dari ruang?')) return;
      await api(notePath(note.id), { method: 'DELETE', signal: context.signal });
      if (context === scope) refreshNotes();
    }, menu);
    actions.append(menu);
    row.append(title, preview, status, actions);
    list.append(row);
  }
  $('moreNotes').hidden = !cursor;
}

function refreshNotes() {
  etag = '';
  polling?.abort();
  polling = null;
  poll();
}

async function poll() {
  clearTimeout(timer);
  if (!room || !visible() || polling) return;
  const controller = new AbortController();
  const context = scope;
  let expired = false;
  polling = controller;
  try {
    const { payload, res } = await api('', { signal: AbortSignal.any([context.signal, controller.signal, AbortSignal.timeout(12_000)]),
      headers: etag ? { 'if-none-match': etag } : undefined });
    if (context !== scope || controller.signal.aborted) return;
    if (payload) {
      notes = payload.notes || [];
      cursor = payload.nextCursor;
      etag = res.headers.get('etag');
      renderNotes();
    } else {
      // Refresh the countdown without replacing expanded or selected text.
      for (const label of $('pasteList').querySelectorAll('[data-expires-at]')) {
        const seconds = (Number(label.dataset.expiresAt) - Date.now()) / 1000;
        if (seconds <= 0) label.closest('.memo').remove();
        else label.textContent = 'Hapus dalam ' + (seconds >= 3600 ? Math.ceil(seconds / 3600) + ' jam' : Math.ceil(seconds / 60) + ' menit');
      }
    }
    pollFailures = 0;
    $('pasteSyncStatus').textContent = 'Tersinkron';
  } catch (error) {
    if (context !== scope || controller.signal.aborted) return;
    if (error.status === 404) {
      expired = true;
      $('pasteSyncStatus').textContent = 'Akses berakhir. Tutup ruang untuk bergabung lagi.';
      notes = []; cursor = null; renderNotes();
      return;
      return;
    }
    pollFailures++;
    $('pasteSyncStatus').textContent = 'Menghubungkan ulang…';
  } finally {
    if (polling === controller) {
      polling = null;
      if (scope === context && visible() && !expired) timer = setTimeout(poll, Math.min(90_000, 15_000 * 2 ** pollFailures));
    }
  }
}

$('refreshPaste').addEventListener('click', () => { $('roomMenu').open = false; refreshNotes(); });
$('moreNotes').addEventListener('click', async () => {
  if (!cursor) return;
  const current = scope, startCursor = cursor;
  $('moreNotes').disabled = true;
  try {
    const { payload } = await api('?cursor=' + encodeURIComponent(startCursor), { signal: current.signal });
    if (current !== scope || startCursor !== cursor) return;
    notes.push(...payload.notes.filter(note => !notes.some(existing => existing.id === note.id)));
    cursor = payload.nextCursor;
    renderNotes();
  } catch (error) { if (current === scope) notice(error.message, true); }
  finally { $('moreNotes').disabled = false; }
});
$('searchToggle').addEventListener('click', () => {
  const label = $('pasteSearchLabel');
  label.hidden = !label.hidden;
  $('searchToggle').setAttribute('aria-expanded', String(!label.hidden));
  if (label.hidden) { $('pasteSearch').value = ''; renderNotes(); }
  else $('pasteSearch').focus();
});
$('pasteSearch').addEventListener('input', renderNotes);

function selectFile(file) {
  if (file && (file.size < 1 || file.size > MAX_FILE || !/\.(docx?|xlsx?|pptx?|pdf|txt|csv|png|jpe?g|webp|gif)$/i.test(file.name))) {
    notice('Pilih PDF, dokumen Office, gambar, TXT, atau CSV hingga 5 MB.', true);
    return;
  }
  selectedFile = file;
  mutationId = null;
  $('pasteFile').value = '';
  $('selectedFile').hidden = !file;
  $('selectedFileName').textContent = file?.name || '';
}
function syncComposer() {
  const bytes = new TextEncoder().encode($('pasteInput').value).length;
  $('pasteSize').textContent = bytes.toLocaleString('id-ID') + ' B / 1 MB';
  $('pasteInput').setCustomValidity(bytes > MAX_TEXT ? 'Maksimal 1 MB teks.' : '');
  for (const id of ['pasteInput','pasteSubject','pasteExpiry','chooseFileButton','pasteFile','clearFileButton']) $(id).disabled = Boolean(sending);
  $('publishPasteButton').disabled = Boolean(sending) || bytes > MAX_TEXT;
  $('cancelUpload').hidden = !sending;
}
$('pasteForm').addEventListener('input', () => { mutationId = null; syncComposer(); });
$('chooseFileButton').addEventListener('click', () => $('pasteFile').click());
$('pasteFile').addEventListener('change', () => selectFile($('pasteFile').files[0]));
$('clearFileButton').addEventListener('click', () => selectFile(null));
$('pasteForm').addEventListener('dragover', event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); });
$('pasteForm').addEventListener('drop', event => {
  if (!event.dataTransfer.files.length || sending) return;
  event.preventDefault(); selectFile(event.dataTransfer.files[0]);
});
$('pasteForm').addEventListener('paste', event => {
  if (sending) return;
  const image = [...(event.clipboardData?.files || [])].find(file => file.type.startsWith('image/'));
  if (image) { event.preventDefault(); selectFile(image); }
});

$('cancelUpload').addEventListener('click', () => sending?.abort());
$('pasteForm').addEventListener('submit', async event => {
  event.preventDefault();
  if (!room || sending) return;
  const text = $('pasteInput').value, file = selectedFile;
  if (!text.trim() && !file) { notice('Tulis memo atau pilih file.', true); return; }
  if (new TextEncoder().encode(text).length > MAX_TEXT) return;
  const body = { text, subject: $('pasteSubject').value.trim(), ttlSeconds: Number($('pasteExpiry').value) };
  const context = scope, controller = new AbortController(), membership = room;
  const signal = ms => AbortSignal.any([context.signal, controller.signal, AbortSignal.timeout(ms)]);
  const mutationHeaders = { 'idempotency-key': mutationId ??= crypto.randomUUID() };
  sending = controller; syncComposer();
  try {
    notice(file ? 'Menyiapkan unggahan…' : 'Mengirim memo…');
    if (file) {
      const { payload } = await api('/files', { method: 'POST', body: { ...body, fileName: file.name, fileSize: file.size },
        membership, headers: mutationHeaders, signal: signal(18_000) });
      if (context !== scope) return;
      notice('Mengunggah file…');
      const uploaded = await fetch(payload.uploadUrl, { method: 'PUT',
        headers: { 'content-type': payload.contentType, 'x-upsert': 'false', 'cache-control': '0' },
        body: file, credentials: 'omit', signal: signal(120_000) });
      if (!uploaded.ok && ![400, 409].includes(uploaded.status)) throw new Error('Unggahan belum berhasil. Coba lagi.');
      if (context !== scope) return;
      notice('Memeriksa file…');
      await api('/files/' + payload.noteId + '/complete', { method: 'POST', headers: mutationHeaders,
        membership, signal: signal(25_000) });
    } else await api('', { method: 'POST', body, headers: mutationHeaders, membership, signal: signal(18_000) });
    if (context !== scope) return;
    $('pasteForm').reset(); selectFile(null);
    notice('Memo terkirim.'); refreshNotes();
  } catch (error) {
    if (context === scope) notice(controller.signal.aborted ? 'Pengiriman dibatalkan. Draft tersimpan di tab ini.' : error.message, !controller.signal.aborted);
  } finally {
    if (sending === controller) { sending = null; syncComposer(); }
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) { clearTimeout(timer); polling?.abort(); polling = null; }
  else poll();
});
window.addEventListener('online', poll);
window.addEventListener('offline', () => {
  clearTimeout(timer); polling?.abort(); polling = null;
  if (room) $('pasteSyncStatus').textContent = 'Offline';
});
window.addEventListener('focus', poll);
window.addEventListener('pagehide', () => { clearTimeout(timer); polling?.abort(); polling = null; sending?.abort(); joining?.abort(); });
window.addEventListener('pageshow', event => { if (event.persisted) poll(); });
window.addEventListener('hashchange', entryFromHash);

let saved;
try { saved = JSON.parse(sessionStorage.getItem(storageKey)); } catch { /* No reusable session. */ }
if (saved?.roomId && saved?.capability && Date.parse(saved.expiresAt) > Date.now()) setRoom(saved);
entryFromHash();
