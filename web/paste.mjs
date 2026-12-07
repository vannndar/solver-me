
const $ = id => document.getElementById(id);
const MAX_TEXT = 1_000_000, MAX_FILE = 5_000_000, MAX_ATTACHMENTS = 5;
const storageKey = 'solver-paste-room';
let room, notes = [], cursor, etag, selectedFiles = [], mutationId;
let scope = new AbortController(), polling, timer, sending, joining, pollFailures = 0;
const legacyMessage = 'This invite has expired. Ask the room owner for a new code or link.';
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

function rememberRoom() {
  try {
    if (room) sessionStorage.setItem(storageKey, JSON.stringify(room));
    else sessionStorage.removeItem(storageKey);
  } catch { /* The live room still works without session storage. */ }
}

function usableRoomCode() {
  return /^\d{6}$/.test(room?.pairingCode) && Date.parse(room.pairingExpiresAt) > Date.now() ? room.pairingCode : '';
}

function renderRoomCode(message = 'Preparing code…') {
  const code = usableRoomCode();
  $('copyCode').hidden = !code;
  $('pairingCode').textContent = code;
  if (code) $('copyCode').setAttribute('aria-label', 'Copy room code ' + code.split('').join(' '));
  const hint = code ? 'One use · 5 min' : message;
  if ($('pairingHint').textContent !== hint) $('pairingHint').textContent = hint;
}

function setRoom(next) {
  scope.abort();
  scope = new AbortController();
  clearTimeout(timer);
  room = next;
  polling = null; sending = null; pollFailures = 0;
  notes = []; cursor = null; etag = ''; mutationId = null;
  $('pasteForm').reset();
  setFiles([]);
  $('pasteSearch').value = '';
  $('joinRoomForm').reset();
  $('joinPanel').hidden = Boolean(room);
  $('pastePanel').hidden = !room;
  $('shareRoomButton').hidden = !room?.owner;
  $('revokeRoom').hidden = !room?.owner;
  if ($('shareDialog').open) $('shareDialog').close();
  renderRoomCode();
  renderNotes();
  rememberRoom();
  if (room) {
    $('pasteSyncStatus').textContent = 'Connecting…';
    poll();
  }
}

function discardDraft() {
  return !room || !($('pasteInput').value || $('pasteSubject').value || selectedFiles.length) ||
    window.confirm('Leave this room and discard your unsent draft?');
}

async function enter(path, body) {
  if (joining || !discardDraft()) return;
  joining = new AbortController();
  const current = joining;
  $('joinRoomForm').querySelector('button').disabled = true;
  $('newRoomButton').disabled = true;
  notice('Connecting…');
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
  throw new Error('Enter a six-digit code or a Solver.me invite link.');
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
  try { await navigator.clipboard.writeText(value); notice('Copied.', false, id); }
  catch {
    selectOnFailure?.();
    notice('Copy is unavailable. Select the text and copy it.', false, id);
  }
}

const currentRoomRoute = action => '/rooms/' + room.roomId + '/' + action;
$('shareRoomButton').addEventListener('click', () => {
  $('shareLinkField').value = '';
  $('shareLinkField').hidden = $('copyRoomLink').hidden = $('shareQR').hidden = true;
  $('shareDialog').showModal();
  issueRoomLink();
});
$('shareDialog').addEventListener('close', () => { if (room?.owner) $('shareRoomButton').focus(); });
$('copyCode').addEventListener('click', () => {
  const code = usableRoomCode();
  if (code) copy(code);
  else renderRoomCode();
});
$('copyRoomLink').addEventListener('click', () => copy($('shareLinkField').value, () => $('shareLinkField').select(), 'shareStatus'));
async function fillRoomCode(signal) {
  if (usableRoomCode()) return;
  const current = scope;
  try {
    const { payload } = await api(currentRoomRoute('new-code'), { method: 'POST', signal });
    if (current !== scope || signal.aborted) return;
    Object.assign(room, payload);
    rememberRoom();
    renderRoomCode();
  } catch (error) {
    if (current === scope && !signal.aborted) renderRoomCode(error.status === 404 ? 'Access ended' : 'Code unavailable');
  }
}
async function issueRoomLink() {
  const current = scope;
  $('issueRoomLink').disabled = true;
  notice('Creating invite…', false, 'shareStatus');
  try {
    const { payload } = await api(currentRoomRoute('share'), { method: 'POST', signal: current.signal });
    if (current !== scope) return;
    const link = location.origin + '/paste#join=' + payload.exchangeToken;
    $('shareLinkField').value = link;
    $('shareLinkField').hidden = $('copyRoomLink').hidden = false;
    notice('One use, valid for up to one hour.', false, 'shareStatus');
    try {
      const { drawQR } = await import(document.documentElement.dataset.assets + '/paste-qr.mjs');
      if (current !== scope || $('shareLinkField').value !== link) return;
      drawQR($('shareQR'), link);
      $('shareQR').hidden = false;
    } catch { notice('QR is unavailable. Copy the invite link to share.', true, 'shareStatus'); }
  } catch (error) { if (current === scope) notice(error.message, true, 'shareStatus'); }
  finally { $('issueRoomLink').disabled = false; }
}
$('issueRoomLink').addEventListener('click', issueRoomLink);
$('revokeRoom').addEventListener('click', async () => {
  if (!window.confirm('Revoke all invites and disconnect other devices from this room?')) return;
  const current = scope;
  try {
    await api(currentRoomRoute('revoke'), { method: 'POST', signal: current.signal });
    if (current !== scope) return;
    delete room.pairingCode; delete room.pairingExpiresAt;
    rememberRoom();
    renderRoomCode();
    $('shareDialog').close();
    notice('Other devices are disconnected.');
    refreshNotes();
  } catch (error) { if (current === scope) notice(error.message, true); }
});

const noteFiles = note => note.files || (note.file ? [{ ...note.file, id: note.id }] : []);

function expiresIn(seconds) {
  if (seconds >= 3600) return 'Expires in ' + Math.ceil(seconds / 3600) + 'h';
  return 'Expires in ' + Math.max(1, Math.ceil(seconds / 60)) + 'm';
}

function renderNotes() {
  const list = $('pasteList');
  const query = $('pasteSearch').value.trim().toLocaleLowerCase();
  const matching = notes.filter(note => note.expiresAt > Date.now() &&
    [note.subject, note.preview, ...noteFiles(note).map(file => file.name)].join(' ').toLocaleLowerCase().includes(query));
  list.replaceChildren();
  if (!matching.length) {
    const empty = document.createElement('p');
    empty.className = 'paste-empty muted';
    empty.textContent = query ? 'No matching memos.' : 'No memos yet.';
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
    status.textContent = expiresIn((note.expiresAt - Date.now()) / 1000);
    const head = document.createElement('div');
    head.className = 'memo-head';
    const info = document.createElement('div');
    info.append(title, status);
    const actions = document.createElement('div');
    actions.className = 'memo-actions';
    const context = scope;
    let expanded = false;
    const previewBytes = new TextEncoder().encode(note.preview ?? '').length;
    let fullText = note.bytes === previewBytes ? note.preview : undefined;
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
      action('Copy', async () => {
        const text = await body();
        if (context !== scope) return;
        await copy(text, () => {
          preview.textContent = text;
          const windowSelection = getSelection(), range = document.createRange();
          range.selectNodeContents(preview);
          windowSelection.removeAllRanges(); windowSelection.addRange(range);
        });
      });
      if (note.bytes > previewBytes) {
        const expandButton = action('Show full text', async button => {
          const text = expanded ? note.preview : await body();
          if (context !== scope) return;
          expanded = !expanded;
          preview.textContent = text;
          button.textContent = expanded ? 'Show less' : 'Show full text';
          button.setAttribute('aria-expanded', String(expanded));
        }, row);
        expandButton.setAttribute('aria-expanded', 'false');
        expandButton.classList.add('memo-expand');
      }
    }
    const attachments = document.createElement('ul');
    attachments.className = 'memo-files';
    for (const file of noteFiles(note)) {
      const item = document.createElement('li');
      const name = document.createElement('span');
      name.textContent = file.name;
      item.append(name);
      const downloadButton = action('Download', async () => {
        const { payload } = await api('/files/' + file.id + '/download', { signal: context.signal });
        if (context !== scope) return;
        const download = document.createElement('a');
        download.href = payload.url; download.download = payload.fileName;
        download.rel = 'noopener noreferrer';
        document.body.append(download); download.click(); download.remove();
      }, item);
      downloadButton.setAttribute('aria-label', 'Download ' + file.name);
      attachments.append(item);
    }
    const remove = action('Delete', async () => {
      if (!window.confirm('Delete this memo for everyone in the room?')) return;
      await api(notePath(note.id), { method: 'DELETE', signal: context.signal });
      if (context === scope) refreshNotes();
    });
    remove.classList.add('delete-memo');
    remove.setAttribute('aria-label', 'Delete ' + (note.subject || 'memo'));
    head.append(info, actions);
    row.prepend(head);
    if (note.preview) head.after(preview);
    if (attachments.children.length) row.append(attachments);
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
  const signal = AbortSignal.any([context.signal, controller.signal, AbortSignal.timeout(12_000)]);
  const code = usableRoomCode();
  renderRoomCode();
  const headers = new Headers();
  if (etag) headers.set('if-none-match', etag);
  if (code) headers.set('x-paste-pair-code', code);
  try {
    const { payload, res } = await api('', { signal, headers });
    if (context !== scope || controller.signal.aborted) return;
    if (code && room.pairingCode === code && res.headers.get('x-paste-code-active') === '0') {
      delete room.pairingCode; delete room.pairingExpiresAt;
      rememberRoom();
    }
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
        else label.textContent = expiresIn(seconds);
      }
    }
    pollFailures = 0;
    $('pasteSyncStatus').textContent = 'Synced';
    renderRoomCode();
    await fillRoomCode(AbortSignal.any([context.signal, controller.signal, AbortSignal.timeout(12_000)]));
  } catch (error) {
    if (context !== scope || controller.signal.aborted) return;
    if (error.status === 404) {
      expired = true;
      $('pasteSyncStatus').textContent = 'Access ended. Leave to rejoin.';
      delete room.pairingCode; delete room.pairingExpiresAt;
      rememberRoom();
      renderRoomCode('Access ended');
      notes = []; cursor = null; renderNotes();
      return;
    }
    pollFailures++;
    $('pasteSyncStatus').textContent = 'Reconnecting…';
  } finally {
    if (polling === controller) {
      polling = null;
      if (scope === context && visible() && !expired) timer = setTimeout(poll, Math.min(90_000, 15_000 * 2 ** pollFailures));
    }
  }
}

$('refreshPaste').addEventListener('click', refreshNotes);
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
$('pasteSearch').addEventListener('input', renderNotes);

function setFiles(files) {
  selectedFiles = files;
  mutationId = null;
  $('pasteFile').value = '';
  const list = $('selectedFiles');
  list.hidden = !files.length;
  list.replaceChildren(...files.map((file, index) => {
    const row = document.createElement('li');
    const name = document.createElement('span');
    name.textContent = file.name;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'quiet';
    remove.textContent = 'Remove';
    remove.setAttribute('aria-label', 'Remove ' + file.name);
    remove.addEventListener('click', () => {
      setFiles(selectedFiles.filter((_, i) => i !== index));
      (list.children[Math.min(index, list.children.length - 1)]?.querySelector('button') || $('chooseFileButton')).focus();
    });
    row.append(name, remove);
    return row;
  }));
  syncComposer();
}

function addFiles(files) {
  const next = [...selectedFiles];
  let rejected = false;
  for (const file of files) {
    if (next.some(item => item.name === file.name && item.size === file.size && item.lastModified === file.lastModified)) continue;
    if (next.length === MAX_ATTACHMENTS || file.size < 1 || file.size > MAX_FILE ||
      !/\.(docx?|xlsx?|pptx?|pdf|txt|csv|png|jpe?g|webp|gif)$/i.test(file.name)) {
      rejected = true;
      continue;
    }
    next.push(file);
  }
  if (next.length !== selectedFiles.length) setFiles(next);
  else $('pasteFile').value = '';
  if (rejected) notice('Attach up to five supported files, each 5 MB or smaller.', true);
}
function syncComposer() {
  const text = $('pasteInput').value;
  const bytes = new TextEncoder().encode(text).length;
  $('pasteSize').textContent = bytes.toLocaleString() + ' B / 1 MB';
  $('pasteInput').setCustomValidity(bytes > MAX_TEXT ? 'Text must be 1 MB or smaller.' : '');
  for (const id of ['pasteInput','pasteSubject','pasteExpiry','chooseFileButton','pasteFile']) $(id).disabled = Boolean(sending);
  for (const button of $('selectedFiles').querySelectorAll('button')) button.disabled = Boolean(sending);
  $('publishPasteButton').disabled = Boolean(sending) || bytes > MAX_TEXT || (!text.trim() && !selectedFiles.length);
  $('cancelUpload').hidden = !sending;
}
$('pasteForm').addEventListener('input', event => { if (event.target !== $('pasteFile')) mutationId = null; syncComposer(); });
$('chooseFileButton').addEventListener('click', () => $('pasteFile').click());
$('pasteFile').addEventListener('change', () => addFiles($('pasteFile').files));
$('pasteForm').addEventListener('dragover', event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); });
$('pasteForm').addEventListener('drop', event => {
  if (!event.dataTransfer.files.length || sending) return;
  event.preventDefault(); addFiles(event.dataTransfer.files);
});
$('pasteForm').addEventListener('paste', event => {
  if (sending) return;
  const images = [...(event.clipboardData?.files || [])].filter(file => file.type.startsWith('image/'));
  if (images.length) { event.preventDefault(); addFiles(images); }
});

$('cancelUpload').addEventListener('click', () => sending?.abort());
$('pasteForm').addEventListener('submit', async event => {
  event.preventDefault();
  if (!room || sending) return;
  const text = $('pasteInput').value, files = selectedFiles;
  if (!text.trim() && !files.length) { notice('Enter a message or attach a file.', true); return; }
  if (new TextEncoder().encode(text).length > MAX_TEXT) return;
  const body = { text, subject: $('pasteSubject').value.trim(), ttlSeconds: Number($('pasteExpiry').value) };
  const context = scope, controller = new AbortController(), membership = room;
  const signal = ms => AbortSignal.any([context.signal, controller.signal, AbortSignal.timeout(ms)]);
  const mutationHeaders = { 'idempotency-key': mutationId ??= crypto.randomUUID() };
  sending = controller; syncComposer();
  try {
    notice(files.length ? 'Preparing upload…' : 'Sending memo…');
    if (files.length) {
      const attachments = files.map(file => ({ fileName: file.name, fileSize: file.size }));
      const { payload } = await api('/files', { method: 'POST',
        body: { ...body, ...(files.length === 1 ? attachments[0] : { files: attachments }) },
        membership, headers: mutationHeaders, signal: signal(18_000) });
      if (context !== scope) return;
      const uploads = payload.uploads || [payload];
      if (uploads.length !== files.length) throw new Error('The file set could not be reserved. Try again.');
      for (const [index, upload] of uploads.entries()) {
        notice('Uploading file ' + (index + 1) + ' of ' + files.length + '…');
        const uploaded = await fetch(upload.uploadUrl, { method: 'PUT',
          headers: { 'content-type': upload.contentType, 'x-upsert': 'false', 'cache-control': '0' },
          body: files[index], credentials: 'omit', signal: signal(120_000) });
        if (!uploaded.ok && ![400, 409].includes(uploaded.status)) throw new Error('Upload failed. Try again.');
        if (context !== scope) return;
      }
      if (context !== scope) return;
      notice('Verifying files…');
      await api('/files/' + payload.noteId + '/complete', { method: 'POST', headers: mutationHeaders,
        membership, signal: signal(25_000) });
    } else await api('', { method: 'POST', body, headers: mutationHeaders, membership, signal: signal(18_000) });
    if (context !== scope) return;
    $('pasteForm').reset(); setFiles([]);
    notice('Memo sent.'); refreshNotes();
  } catch (error) {
    if (context === scope && files.length && error.status === 409) mutationId = null;
    if (context === scope) notice(controller.signal.aborted ? 'Send cancelled. Your draft is still here.' : error.message, !controller.signal.aborted);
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
  if (room) {
    $('pasteSyncStatus').textContent = 'Offline';
    renderRoomCode('Offline');
  }
});
window.addEventListener('focus', poll);
window.addEventListener('pagehide', () => { clearTimeout(timer); polling?.abort(); polling = null; sending?.abort(); joining?.abort(); });
window.addEventListener('pageshow', event => { if (event.persisted) poll(); });
window.addEventListener('hashchange', entryFromHash);

let saved;
try { saved = JSON.parse(sessionStorage.getItem(storageKey)); } catch { /* No reusable session. */ }
if (saved?.roomId && saved?.capability && Date.parse(saved.expiresAt) > Date.now()) setRoom(saved);
entryFromHash();
