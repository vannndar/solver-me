
import { readSseData } from './stream.mjs';
import { promptBytes, requestBytes } from './chat-limits.mjs';
import { commands } from './chat-commands.mjs';

const $ = id => document.getElementById(id);
const compact = matchMedia('(max-width: 700px)');
const statuses = { pending: 'Menunggu', streaming: 'Menjawab…', partial: 'Respons belum lengkap',
  failed: 'Respons gagal', stopped: 'Dihentikan' };
let signedIn = false, workspaceVersion = 0, historyRequest = 0, sessionVersion = 0;
let thread, messages = [], activeLeaf, models = [], preferences = {}, connection = null;
let temporary = false, transient = [], historyOpen = !compact.matches, running, editing, historyPage = 0;
let messagePage = 0, olderMessages = false;
let renderModule, searchTimer, codexTransactionId;
let activeCollection, archiveOpen = false, favorites = [], toolMode = '', github = '', files = [];
let workspaceModule, pickerOrigin, searchVersion = 0, searchPage = 0, cancelDictation, renameTarget, menuTarget, editDraft;
const draftEdits = new Map();
const draftWrites = new Map();
const draftKey = () => thread?.id || 'new';
let preferenceWrite = Promise.resolve();
let skills = [];
const chatPageId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function status(id, message = '', error = false) {
  $(id).textContent = message;
  $(id).hidden = !message;
  $(id).classList.toggle('error', error);
}

async function api(path, { method = 'GET', body, signal } = {}) {
  const result = await fetch('/api/chat' + path, {
    method, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'same-origin', cache: 'no-store',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' }, signal,
  });
  if (!result.ok) {
    const payload = await result.json().catch(() => null);
    if (signedIn && [401,403].includes(result.status)) lock('Sesi berakhir. Masuk kembali.');
    throw Object.assign(new Error(payload?.error?.message || 'Permintaan belum berhasil.'), {
      status: result.status, code: payload?.error?.code, httpStatus: payload?.error?.httpStatus, stage: payload?.error?.stage,
    });
  }
  return result.status === 204 ? null : result.json();
}

function lock(message = '') {
  running?.controller.abort();
  uploadRequest?.abort();
  cancelDictation?.();
  window.speechSynthesis?.cancel();
  running = null; signedIn = false;
  workspaceVersion++; historyRequest++; sessionVersion++;
  thread = undefined; messages = []; transient = []; activeLeaf = undefined;
  temporary = false; preferences = {}; models = []; editing = null; connection = null;
  editDraft = renameTarget = menuTarget = undefined;
  skills = [];
  $('slashCommands').hidden = true;
  $('threadContextMenu').hidePopover?.();
  for (const id of ['preferencesDialog','renameDialog','codexDialog','codexDiagnostics','pickerDialog','searchDialog','workspaceDialog']) if ($(id).open) $(id).close();
  for (const id of ['messages','threadList','branches','chatModel','defaultModel','chatReasoning']) $(id).replaceChildren();
  for (const id of ['chatPassword','chatPrompt','instructions','newTitle','chatSearch','threadTitle','connectionStatus']) {
    if ('value' in $(id)) $(id).value = ''; else $(id).textContent = '';
  }
  status('chatStatus');
  $('codexForm').reset();
  files = []; favorites = []; activeCollection = null; archiveOpen = false; github = ''; toolMode = '';
  for (const button of document.querySelectorAll('[data-tool],#toggleArchive')) button.setAttribute('aria-pressed', 'false');
  $('toolsMenu').querySelector('summary').textContent = 'Alat';
  $('clearCollection').hidden = true;
  showAttachments();
  $('codexAuthorize').removeAttribute('href');
  $('connectCodex').disabled = $('codexFinish').disabled = $('disconnectCodex').disabled = false;
  $('chatWorkspace').hidden = true; $('chatGate').hidden = false;
  $('loginForm').hidden = false;
  status('loginStatus', message, !!message);
}

function dialogFocus(id, button) { $(id).addEventListener('close', () => { if (signedIn) $(button).focus(); }); }
dialogFocus('preferencesDialog', 'openPreferences');
dialogFocus('renameDialog', 'renameThread');
dialogFocus('codexDialog', 'connectCodex');
dialogFocus('codexDiagnostics', 'openCodexDiagnostics');
$('codexDialog').addEventListener('close', () => {
  codexTransactionId = undefined;
  $('codexForm').reset();
  $('codexAuthorize').removeAttribute('href');
});

function setHistory(open) {
  historyOpen = open;
  $('chatHistory').hidden = !open;
  $('chatWorkspace').classList.toggle('history-closed', !open);
  $('historyToggle').setAttribute('aria-expanded', String(open));
  const modal = open && compact.matches;
  if ('inert' in $('chatContent')) $('chatContent').inert = modal;
  if (modal) {
    $('chatHistory').setAttribute('role', 'dialog');
    $('chatHistory').setAttribute('aria-modal', 'true');
  } else {
    $('chatHistory').removeAttribute('role');
    $('chatHistory').removeAttribute('aria-modal');
  }
}
function closeHistory(restoreFocus = true) {
  setHistory(false);
  if (restoreFocus) $('historyToggle').focus();
}
$('historyToggle').addEventListener('click', () => {
  if (historyOpen) closeHistory();
  else { setHistory(true); $('newThread').focus(); }
  if (!compact.matches) saveSidebar();
});
$('closeHistory').addEventListener('click', () => { closeHistory(); if (!compact.matches) saveSidebar(); });
$('chatHistory').addEventListener('keydown', event => {
  if (event.key === 'Escape') closeHistory();
  if (event.key !== 'Tab' || !compact.matches) return;
  const focusable = [...$('chatHistory').querySelectorAll('button:not([disabled]), input')].filter(control => control.getClientRects().length);
  const edge = event.shiftKey ? focusable[0] : focusable.at(-1);
  if (event.target === edge) {
    event.preventDefault();
    (event.shiftKey ? focusable.at(-1) : focusable[0]).focus();
  }
});
compact.addEventListener('change', () => setHistory(!compact.matches));
function saveSidebar() {
  try { localStorage.setItem('solver-chat-sidebar', String(historyOpen)); } catch { /* Layout still works. */ }
}
function restoreSidebar() {
  try { return !compact.matches && localStorage.getItem('solver-chat-sidebar') !== 'false'; }
  catch { return !compact.matches; }
}

function resetSelection() {
  running?.controller.abort();
  uploadRequest?.abort();
  running = null; editing = null; editDraft = undefined;
  workspaceVersion++;
  $('chatPrompt').value = '';
  $('slashCommands').hidden = true;
  files = []; github = '';
  showAttachments();
  status('chatStatus');
}

function sizeAwareModel() {
  const selected = models.find(model => model.id === $('chatModel').value);
  const options = selected?.reasoning ?? [];
  const reasoning = preferences.default_reasoning && Object.hasOwn(preferences.default_reasoning, selected?.id)
    ? preferences.default_reasoning[selected.id] : '';
  $('reasonField').hidden = !options.length && !selected?.defaultReasoning;
  const defaultLabel = selected?.defaultReasoning ? 'Bawaan (' + selected.defaultReasoning + ')' : 'Bawaan';
  $('chatReasoning').replaceChildren(new Option(defaultLabel, ''),
    ...options.map(value => new Option(value, value)));
  if (options.includes(reasoning)) $('chatReasoning').value = reasoning;
  $('modelPicker').textContent = selected?.label || selected?.id || 'Model';
  $('modelPicker').title = $('modelPicker').textContent;
  $('reasoningPicker').textContent = $('chatReasoning').value || defaultLabel;
  $('chatPrompt').disabled = !selected;
  syncRunning();
  $('temporary').hidden = !models.length;
  $('modelField').hidden = !models.length;
  $('defaultModelField').hidden = !models.length;
  $('temporary').setAttribute('aria-pressed', String(temporary));
  $('attachFiles').hidden = temporary;
  document.querySelector('[data-workspace=image]').hidden = !connection?.canGenerateImage || temporary;
}

function renderThread() {
  $('threadTitle').textContent = temporary ? 'Chat sementara' : thread?.title || 'Chat AI';
  const planSuffix = connection?.account?.planType ? ' · ' + connection.account.planType : '';
  $('connectionStatus').textContent = models.length ? 'Codex terhubung' + planSuffix : !connection
    ? 'Memeriksa koneksi…' : connection.reconnect ? 'Sesi ChatGPT berakhir'
    : connection.connected ? 'Model Codex belum tersedia' : connection.canConnect
      ? 'Codex belum terhubung' : 'Koneksi ChatGPT belum dikonfigurasi';
  $('connectionStatus').dataset.connected = String(Boolean(models.length));
  $('connectCodex').hidden = !connection?.canConnect || connection.connected;
  $('connectCodex').textContent = connection?.reconnect ? 'Hubungkan kembali' : 'Hubungkan Codex';
  $('disconnectCodex').hidden = !connection?.canConnect || !connection.connected;
  $('temporaryNotice').hidden = !temporary;
  $('temporaryNotice').textContent = temporary ? connection?.temporaryNotice || '' : '';
  $('emptyTitle').textContent = models.length ? 'Apa yang ingin Anda bahas?' : 'Chat dengan Codex';
  $('emptyHint').textContent = models.length ? '' : !connection
    ? 'Memeriksa koneksi Codex.'
    : connection.connected ? 'Model akan muncul di kolom pesan saat tersedia.'
    : connection.canConnect ? 'Hubungkan akun OpenAI untuk mulai mengirim pesan.'
    : connection.setupIssue?.message || 'Kolom pesan aktif setelah koneksi OAuth ChatGPT tersedia di server Solver.me.';
  $('threadActions').hidden = !thread || temporary;
  $('providerConnect').hidden = $('connectCodex').hidden;
  $('olderMessages').hidden = temporary || !olderMessages;
  $('pinThread').textContent = thread?.pinned ? 'Lepas sematan' : 'Sematkan';
  $('archiveThread').textContent = thread?.archived_at ? 'Kembalikan dari arsip' : 'Arsipkan';
  sizeAwareModel();
  renderMessages();
}

function activeMessages() {
  if (temporary) return transient;
  const byId = new Map(messages.map(message => [message.id, message]));
  const branch = [];
  const seen = new Set();
  let key = activeLeaf;
  while (byId.has(key) && !seen.has(key)) {
    seen.add(key);
    const message = byId.get(key);
    branch.unshift(message);
    key = message.parent_id;
  }
  return branch;
}

async function formatMessage(container, content) {
  try {
    renderModule ??= import(document.documentElement.dataset.assets + '/chat-render.mjs');
    const { renderMarkdown, previewArtifact, renderComponent } = await renderModule;
    if (!container.isConnected || container.dataset.format !== content) return;
    renderMarkdown(container, content);
    container.classList.remove('plain');
    for (const code of container.querySelectorAll('pre code')) {
      const pre = code.parentElement;
      const panel = document.createElement('div');
      panel.className = 'code-panel';
      const header = document.createElement('header');
      const language = document.createElement('small');
      language.textContent = [...code.classList].find(name => name.startsWith('language-'))?.slice(9) || 'Kode';
      const copy = document.createElement('button');
      copy.type = 'button'; copy.className = 'quiet'; copy.textContent = 'Salin kode';
      const value = code.textContent;
      const format = language.textContent;
      if (format === 'solver-file') { pre.remove(); continue; }
      copy.addEventListener('click', () => copyText(value));
      header.append(language, copy);
      pre.replaceWith(panel);
      panel.append(header, pre);
      if (['html', 'svg', 'solver-component'].includes(format)) {
        const preview = document.createElement('details'); preview.className = 'inline-artifact';
        const summary = document.createElement('summary'); summary.textContent = 'Tampilkan pratinjau';
        preview.append(summary);
        preview.addEventListener('toggle', () => {
          if (!preview.open || preview.children.length > 1) return;
          if (format === 'solver-component') {
            renderComponent(preview, value);
          } else {
            const frame = document.createElement('iframe');
            frame.title = 'Pratinjau ' + format.toUpperCase();
            frame.setAttribute('sandbox', '');
            frame.srcdoc = previewArtifact(value);
            preview.append(frame);
          }
        });
        panel.after(preview);
      }
      if (format === 'skill-md' && !temporary && !running) {
        const review = document.createElement('button');
        review.type = 'button'; review.textContent = 'Tinjau skill';
        review.onclick = () => openWorkspace('skill', value);
        panel.after(review);
      }
    }
  } catch { /* Plain text remains usable. */ }
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); status('chatStatus', 'Tersalin.'); }
  catch { status('chatStatus', 'Pilih teks dan salin secara manual.', true); }
}

const icons = {
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  edit: '<path d="m4 20 4-1 11-11-3-3L5 16zM14 7l3 3"/>',
  retry: '<path d="M4 10a8 8 0 1 1 1 7M4 4v6h6"/>',
  speak: '<path d="M3 9h4l5-4v14l-5-4H3zm13 0a4 4 0 0 1 0 6m2-9a8 8 0 0 1 0 12"/>',
  left: '<path d="m14 6-6 6 6 6"/>',
  right: '<path d="m10 6 6 6-6 6"/>',
  artifact: '<path d="M6 3h9l3 3v15H6zM9 12h6m-6 4h6"/>',
};
function icon(control, name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = icons[name];
  control.append(svg);
}

function formatUsage(usage) {
  if (!usage || typeof usage !== 'object') return '';
  const parts = [`${usage.inputTokens ?? 0} in`, `${usage.outputTokens ?? 0} out`, `${usage.totalTokens ?? 0} token`];
  if (usage.cachedTokens > 0) parts.push(`${usage.cachedTokens} cache`);
  if (usage.reasoningTokens > 0) parts.push(`${usage.reasoningTokens} penalaran`);
  return parts.join(' · ');
}

function responseDetails(value) {
  const info = value.response_metadata ?? {};
  const toolLabels = { web: 'Pencarian web', github: 'GitHub', document: 'Pembuatan dokumen' };
  const toolStates = { started: 'berjalan', completed: 'selesai', failed: 'gagal' };
  const tools = Object.entries(info.tools || {}).filter(([tool]) => toolLabels[tool])
    .map(([tool, state]) => toolLabels[tool] + ' · ' + (toolStates[state] || state));
  const rows = [
    ['Model pilihan', info.requestedModel || value.model_id],
    ['Model dari provider', info.providerModel],
    ['Penalaran dikirim', info.requestedReasoning || (info.requestedModel ? 'Bawaan provider' : '')],
    ['Penalaran dilaporkan', info.providerReasoning],
    ['Pencarian web', info.webMode && !tools.some(tool => tool.startsWith(toolLabels.web))
      ? (info.webMode === 'off' ? 'Nonaktif untuk respons ini' : 'Belum ada aktivitas tercatat') : ''],
    ['Alat', tools.join(', ')],
    ['Skill', info.skill],
    ['Token', formatUsage(value.usage)],
    ['Durasi', Number.isFinite(info.durationMs) ? (info.durationMs / 1000).toFixed(1) + ' dtk' : ''],
    ['Kode status', info.reason],
  ].filter(([, text]) => text);
  if (!rows.length) return null;
  const details = document.createElement('details'); details.className = 'response-details';
  const summary = document.createElement('summary'); summary.textContent = 'Detail respons';
  const list = document.createElement('dl');
  for (const [label, text] of rows) {
    const term = document.createElement('dt'), description = document.createElement('dd');
    term.textContent = label; description.textContent = text; list.append(term, description);
  }
  details.append(summary, list);
  return details;
}

function renderMessages() {
  const parentIds = new Set(messages.map(message => message.parent_id));
  const leaves = messages.filter(message => message.role === 'assistant' && !parentIds.has(message.id));
  const allLeaves = leaves.some(message => message.id === activeLeaf) ? leaves
    : [...leaves, ...messages.filter(message => message.id === activeLeaf && message.role === 'assistant')];
  $('branchField').hidden = temporary || allLeaves.length < 2;
  if (!$('branchField').hidden) {
    $('branches').replaceChildren(...allLeaves.map((message, index) =>
      new Option('Cabang ' + (index + 1) + (statuses[message.status] ? ' · ' + statuses[message.status] : ''), message.id)));
    $('branches').value = activeLeaf || '';
  }
  const fragment = document.createDocumentFragment();
  const conversation = activeMessages();
  const latestChild = new Map(messages.map(message => [message.parent_id, message]));
  $('chatEmpty').hidden = Boolean(conversation.length);
  $('chatContent').dataset.empty = String(!conversation.length);
  for (const value of conversation) {
    const row = document.createElement('article');
    row.className = 'message ' + value.role;
    row.dataset.message = value.id;
    const who = document.createElement('h2');
    who.textContent = value.role === 'user' ? 'Anda' : 'Codex';
    const body = document.createElement('div');
    body.className = 'message-body plain';
    body.textContent = displayContent(value.content);
    row.append(who);
    if (value.reasoning_summary) {
      const detail = document.createElement('details');
      detail.className = 'reasoning-summary';
      const summary = document.createElement('summary');
      summary.textContent = 'Ringkasan penalaran';
      const note = document.createElement('p');
      note.textContent = value.reasoning_summary;
      detail.append(summary, note); row.append(detail);
    }
    row.append(body);
    if (value.role === 'assistant' && value.content) {
      body.dataset.format = displayContent(value.content);
      formatMessage(body, body.dataset.format);
    }
    if (value.sources?.length) {
      const links = document.createElement('div');
      links.className = 'source-links';
      for (const source of value.sources) {
        if (!/^https:\/\//i.test(source.url)) continue;
        const link = document.createElement('a');
        link.href = source.url; link.rel = 'noopener noreferrer'; link.target = '_blank';
        link.textContent = source.title; links.append(link);
      }
      row.append(links);
    }
    if (value.attachments?.length) {
      const links = document.createElement('div');
      links.className = 'attachment-list';
      for (const file of value.attachments) {
        if (!chatPageId.test(file.id)) {
          if (temporary && file.bytes) {
            const download = document.createElement('button');
            download.type = 'button'; download.textContent = 'Unduh ' + file.name;
            download.onclick = () => {
              const data = Uint8Array.from(atob(file.bytes), char => char.charCodeAt(0));
              const location = URL.createObjectURL(new Blob([data], { type: file.format }));
              const link = document.createElement('a'); link.href = location; link.download = file.name; link.click();
              setTimeout(() => URL.revokeObjectURL(location), 1000);
            };
            links.append(download);
          }
          continue;
        }
        const link = document.createElement('a');
        link.href = '/api/chat/workspace/' + file.id + '/download'; link.textContent = file.name;
        links.append(link);
      }
      row.append(links);
    }
    const label = document.createElement('small');
    label.className = 'response-status';
    const stateText = value.status === 'completed' ? '' : statuses[value.status] || '';
    label.textContent = stateText;
    label.hidden = !label.textContent;
    row.append(label);
    const details = value.role === 'assistant' && responseDetails(value);
    if (details) row.append(details);
    const actions = document.createElement('div');
    actions.className = 'message-actions';
    function button(text, symbol, handler) {
      const control = document.createElement('button');
      control.type = 'button'; control.className = 'quiet icon-button'; control.title = text;
      control.setAttribute('aria-label', text);
      icon(control, symbol);
      control.addEventListener('click', handler);
      actions.append(control);
    }
    if (value.content) button('Salin pesan', 'copy', () => copyText(value.content));
    if (models.length && value.role === 'user' && !running) {
      button('Edit pesan', 'edit', () => {
        if (!editing) editDraft = $('chatPrompt').value;
        editing = value; $('chatPrompt').value = value.content;
        status('chatStatus', temporary ? 'Edit dan kirim ulang pesan.' : 'Edit dan kirim untuk membuat cabang baru.');
        sizePrompt(); syncRunning(); $('chatPrompt').focus();
      });
    }
    if (models.length && value.role === 'assistant' && !running && !['streaming','pending'].includes(value.status)) {
      button(value.status === 'completed' ? 'Buat ulang dengan model terpilih' : 'Coba lagi', 'retry', () => respond({ regenerate: value }));
      if (value.content && ['partial', 'stopped'].includes(value.status)) {
        const continuation = document.createElement('button');
        continuation.type = 'button'; continuation.className = 'quiet'; continuation.textContent = 'Lanjutkan respons';
        continuation.onclick = () => respond({ regenerate: value, continueReply: true });
        actions.append(continuation);
      }
    }
    if (value.role === 'assistant' && value.content && value.status === 'completed') {
      if ('speechSynthesis' in window && 'SpeechSynthesisUtterance' in window) {
        button('Bacakan atau hentikan', 'speak', () => {
          if (speechSynthesis.speaking) speechSynthesis.cancel();
          else {
            const speech = new SpeechSynthesisUtterance(value.content);
            speech.lang = document.documentElement.lang || 'id';
            speechSynthesis.speak(speech);
          }
        });
      }
      if (!temporary) button('Buka di Artefak', 'artifact', () => openWorkspace('artifact', value.content));
    }
    if (!temporary && !running) {
      const versions = messages.filter(candidate => candidate.role === value.role && candidate.parent_id === value.parent_id);
      const index = versions.findIndex(candidate => candidate.id === value.id);
      if (versions.length > 1) {
        const select = candidate => changeThread({ leafId: candidate.role === 'assistant' ? candidate.id : latestChild.get(candidate.id)?.id });
        if (index > 0) button('Versi sebelumnya', 'left', () => select(versions[index - 1]));
        const counter = document.createElement('small');
        counter.textContent = (index + 1) + ' / ' + versions.length;
        actions.append(counter);
        if (index < versions.length - 1) button('Versi berikutnya', 'right', () => select(versions[index + 1]));
      }
    }
    row.append(actions);
    fragment.append(row);
  }
  $('messages').replaceChildren(fragment);
  syncScroll();
}

function fillModels() {
  const choices = models.map(model => new Option(model.label || model.id, model.id));
  $('chatModel').replaceChildren(...choices);
  $('defaultModel').replaceChildren(new Option('Bawaan', ''), ...models.map(model => new Option(model.label || model.id, model.id)));
  const candidates = [!temporary && thread?.composer_model, !temporary && messages.find(message => message.id === activeLeaf)?.model_id,
    preferences.default_model];
  const selected = candidates.find(id => models.some(model => model.id === id));
  if (selected) $('chatModel').value = selected;
  $('defaultModel').value = preferences.default_model ?? '';
}
function savePreferences(body) {
  const session = sessionVersion;
  const next = preferenceWrite.catch(() => {}).then(() => {
    if (session !== sessionVersion) throw new Error('Sesi berubah.');
    return api('/preferences', { method: 'PATCH', body });
  });
  preferenceWrite = next;
  return next;
}
$('chatModel').addEventListener('change', async () => {
  if (running) return;
  const modelId = $('chatModel').value;
  const selected = !temporary && thread;
  const version = workspaceVersion;
  if (selected) selected.composer_model = modelId;
  else preferences.default_model = modelId;
  sizeAwareModel();
  try {
    if (selected) await api('/threads/' + selected.id, { method: 'PATCH', body: { modelId } });
    else await savePreferences({ defaultModel: modelId });
  } catch (error) { if (version === workspaceVersion) status('chatStatus', error.message, true); }
});
$('chatReasoning').addEventListener('change', async () => {
  if (running) return;
  const reasoningModel = $('chatModel').value;
  const reasoning = $('chatReasoning').value || null;
  const version = workspaceVersion;
  preferences.default_reasoning = { ...preferences.default_reasoning, [reasoningModel]: reasoning };
  sizeAwareModel();
  try { await savePreferences({ reasoningModel, reasoning }); }
  catch (error) { if (version === workspaceVersion) status('chatStatus', error.message, true); }
});

function picker(kind, show = true) {
  const isModel = kind === 'model';
  const control = $(isModel ? 'chatModel' : 'chatReasoning');
  const list = $('pickerChoices');
  $('pickerTitle').textContent = isModel ? 'Pilih model' : 'Tingkat penalaran';
  list.replaceChildren();
  const ordered = isModel ? [...models].sort((a, b) => Number(isFavorite(b)) - Number(isFavorite(a))) :
    [...control.options].map(option => ({ id: option.value, label: option.textContent }));
  for (const choice of ordered) {
    const row = document.createElement('div'); row.className = 'selection';
    const select = document.createElement('button'); select.type = 'button'; select.className = 'quiet';
    select.textContent = choice.label || choice.id;
    select.setAttribute('aria-current', String(control.value === choice.id));
    if (isModel) {
      const info = document.createElement('small');
      const details = [choice.id, choice.contextWindow && new Intl.NumberFormat('id').format(choice.contextWindow) + ' token',
        choice.capabilities?.imageInput && 'Gambar', choice.description].filter(Boolean);
      info.textContent = details.join(' · ');
      select.append(info);
    }
    select.onclick = () => {
      if (running) return;
      control.value = choice.id;
      control.dispatchEvent(new Event('change'));
      $('pickerDialog').close();
    };
    row.append(select);
    if (isModel) {
      const star = document.createElement('button'); star.type = 'button';
      star.textContent = isFavorite(choice) ? '★' : '☆';
      star.setAttribute('aria-label', (isFavorite(choice) ? 'Hapus favorit ' : 'Jadikan favorit ') + choice.id);
      star.onclick = async () => {
        const saved = isFavorite(choice);
        try {
          if (saved) {
            await api('/workspace/' + saved.id, { method: 'DELETE' });
            favorites = favorites.filter(value => value.id !== saved.id);
          } else {
            const result = await api('/workspace', { method: 'POST', body: { kind: 'favorite', key: choice.id, name: choice.id } });
            favorites.push(result.item);
          }
          if ($('pickerDialog').open) picker('model', false);
        } catch (error) { status('chatStatus', error.message, true); }
      };
      row.append(star);
    }
    list.append(row);
  }
  if (show) { pickerOrigin = document.activeElement; $('pickerDialog').showModal(); list.querySelector('button[aria-current=true]')?.focus(); }
}
function isFavorite(model) { return favorites.find(value => value.resource_key === model.id); }
$('modelPicker').onclick = () => picker('model');
$('reasoningPicker').onclick = () => picker('reasoning');
$('pickerDialog').addEventListener('close', () => pickerOrigin?.focus());

function historyItems(rows, append) {
  const list = $('threadList');
  if (!append) list.replaceChildren();
  const today = new Date().toDateString();
  for (const value of rows) {
    const category = value.pinned ? 'Disematkan' : value.archived_at ? 'Arsip'
      : new Date(value.updated_at).toDateString() === today ? 'Hari ini' : 'Sebelumnya';
    let group = [...list.children].find(element => element.dataset.group === category);
    if (!group) {
      group = document.createElement('div');
      group.dataset.group = category;
      const heading = document.createElement('small');
      heading.textContent = category;
      group.append(heading); list.append(group);
    }
    if ([...group.children].some(element => element.dataset.row === value.id)) continue;
    const row = document.createElement('div');
    row.className = 'history-row'; row.dataset.row = value.id;
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'quiet'; button.dataset.thread = value.id;
    button.textContent = value.title;
    button.addEventListener('click', () => openThread(value.id));
    const more = document.createElement('button');
    more.type = 'button'; more.className = 'quiet row-menu'; more.textContent = '⋯';
    more.setAttribute('aria-label', 'Opsi untuk ' + value.title);
    more.setAttribute('aria-controls', 'threadContextMenu');
    more.onclick = () => openThreadMenu(value, more);
    row.append(button, more);
    group.append(row);
  }
  const empty = !list.querySelector('[data-thread]');
  $('historyEmpty').hidden = !empty;
  $('historyEmpty').textContent = archiveOpen ? 'Arsip kosong.' : 'Belum ada percakapan.';
  for (const tile of list.querySelectorAll('[data-thread]')) {
    if (!temporary && tile.dataset.thread === thread?.id) tile.setAttribute('aria-current', 'true');
    else tile.removeAttribute('aria-current');
  }
}

async function loadHistory(append = false) {
  const version = ++historyRequest;
  const page = append ? historyPage + 1 : 0;
  const query = new URLSearchParams({ page: String(page), archive: archiveOpen ? 'yes' : 'no' });
  if (activeCollection) query.set('collection', activeCollection.id);
  try {
    const result = await api('/threads?' + query);
    if (!signedIn || version !== historyRequest) return;
    historyPage = page;
    historyItems(result.threads, append);
    $('moreThreads').hidden = !result.more;
    return result.threads;
  } catch (error) { if (signedIn && version === historyRequest) status('chatStatus', error.message, true); }
}
$('chatSearch').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => searchChats(), 190);
});
$('moreThreads').addEventListener('click', () => loadHistory(true));
$('toggleArchive').onclick = () => {
  archiveOpen = !archiveOpen;
  $('toggleArchive').setAttribute('aria-pressed', String(archiveOpen));
  loadHistory();
};
$('clearCollection').onclick = () => chooseCollection(null);
function chooseCollection(value) {
  activeCollection = value;
  $('clearCollection').hidden = !value;
  $('clearCollection').textContent = value ? value.name + ' ×' : '';
  loadHistory();
}

async function searchChats(append = false) {
  const version = ++searchVersion;
  const query = $('chatSearch').value.trim();
  const root = $('searchResults');
  if (!append) { searchPage = 0; root.replaceChildren(); }
  $('moreSearch').hidden = true;
  if (!query) return;
  const page = append ? searchPage + 1 : 0;
  try {
    const result = await api('/threads?' + new URLSearchParams({ q: query, page: String(page) }));
    if (!$('searchDialog').open || version !== searchVersion) return;
    searchPage = page;
    if (!result.threads.length && !append) root.textContent = 'Percakapan tidak ditemukan.';
    for (const item of result.threads) {
      const button = document.createElement('button'); button.type = 'button'; button.className = 'quiet';
      button.textContent = item.title;
      button.onclick = () => { $('searchDialog').close(); openThread(item.id); };
      root.append(button);
    }
    $('moreSearch').hidden = !result.more;
  } catch (error) { if (version === searchVersion) root.textContent = error.message; }
}
$('openChatSearch').onclick = () => {
  $('searchDialog').showModal(); $('chatSearch').focus(); $('chatSearch').select(); searchChats();
};
$('moreSearch').onclick = () => searchChats(true);
$('searchDialog').addEventListener('close', () => { if (historyOpen) $('openChatSearch').focus(); else $('historyToggle').focus(); });
window.addEventListener('keydown', event => {
  if (!signedIn || !(event.ctrlKey || event.metaKey)) return;
  if (event.key.toLowerCase() === 'k' && !$('searchDialog').open && !document.querySelector('dialog[open]')) {
    event.preventDefault(); $('openChatSearch').click();
  } else if (event.key.toLowerCase() === 'o' && event.shiftKey && !document.querySelector('dialog[open]')) {
    event.preventDefault(); $('newThread').click();
  }
});

function permalink(id) {
  const link = new URL('/chat', location.origin);
  if (id) link.searchParams.set('chat', id);
  return link;
}
function showPermalink(id) { history.replaceState(null, '', permalink(id)); }
$('copyPermalink').onclick = () => { if (thread) copyText(permalink(thread.id).href); };

function saveDraft(key, content, keepalive = false) {
  const previous = draftWrites.get(key);
  const body = { kind: 'draft', key, name: 'Draf', content };
  const send = () => keepalive && new TextEncoder().encode(JSON.stringify(body)).byteLength < 64_000
    ? fetch('/api/chat/workspace', { method: 'POST', keepalive: true, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    : api('/workspace', { method: 'POST', body });
  const next = Promise.resolve(previous).catch(() => {}).then(send);
  draftWrites.set(key, next);
  next.catch(() => { if (signedIn && key === draftKey()) status('chatStatus', 'Draf gagal disimpan.', true); })
    .finally(() => { if (draftWrites.get(key) === next) draftWrites.delete(key); });
  return next;
}
function queueDraft() {
  if (!signedIn || temporary || editing) return;
  const key = draftKey();
  const encoded = new TextEncoder().encode($('chatPrompt').value);
  if (encoded.byteLength > promptBytes) return;
  const content = $('chatPrompt').value;
  clearTimeout(draftEdits.get(key)?.timer);
  const timer = setTimeout(() => { draftEdits.delete(key); saveDraft(key, content); }, 450);
  draftEdits.set(key, { timer, content });
}
async function restoreDraft(version = workspaceVersion) {
  const key = draftKey();
  if (temporary) return;
  try {
    const unsent = draftEdits.get(key)?.content;
    const value = unsent ?? (await api('/workspace?kind=draft&key=' + key)).items[0]?.content;
    if (value && version === workspaceVersion && !$('chatPrompt').value) {
      $('chatPrompt').value = value; sizePrompt(); syncRunning();
    }
  } catch { /* A missing draft leaves a usable composer. */ }
}
function clearDraft(key) {
  discardDraftEdit(key);
  saveDraft(key, '');
}

async function openThread(id, focus = true) {
  resetSelection();
  const version = workspaceVersion;
  try {
    const data = await api('/threads/' + id + '/messages');
    if (version !== workspaceVersion) return;
    temporary = false; thread = data.thread; messages = data.messages; activeLeaf = thread.active_leaf_id;
    showPermalink(id);
    messagePage = 0; olderMessages = Boolean(data.more);
    if (compact.matches) closeHistory(false);
    fillModels();
    renderThread(); historyItems([], true);
    if (focus) $('threadTitle').focus({ preventScroll: true });
    $('chatThread').scrollTop = $('chatThread').scrollHeight;
    restoreDraft(version);
  } catch (error) {
    if (!signedIn || version !== workspaceVersion) return;
    if (error.status === 404 && !thread) clearThreadLink();
    status('chatStatus', error.message, true);
  }
}
function clearThreadLink() {
  showPermalink();
  try { sessionStorage.removeItem('solver-chat-thread'); } catch { /* No saved chat to clear. */ }
}
$('newThread').addEventListener('click', () => {
  resetSelection();
  temporary = false; thread = undefined; activeLeaf = undefined;
  messages = []; transient = []; messagePage = 0; olderMessages = false;
  clearThreadLink();
  if (compact.matches) closeHistory(false);
  fillModels();
  renderThread();
  historyItems([], true);
  restoreDraft();
  $(models.length ? 'chatPrompt' : 'chatThread').focus();
});

function mergeMessages(earlier, later) {
  return [...new Map([...earlier, ...later].map(message => [message.id, message])).values()];
}

$('olderMessages').addEventListener('click', async () => {
  if (!thread || !olderMessages) return;
  const version = workspaceVersion, id = thread.id;
  $('olderMessages').disabled = true;
  try {
    const page = messagePage + 1;
    const data = await api('/threads/' + id + '/messages?page=' + page);
    if (version !== workspaceVersion) return;
    messagePage = page; olderMessages = Boolean(data.more);
    messages = mergeMessages(data.messages, messages);
    renderThread();
  } catch (error) { if (version === workspaceVersion) status('chatStatus', error.message, true); }
  finally { $('olderMessages').disabled = false; }
});
$('temporary').addEventListener('click', () => {
  resetSelection();
  temporary = !temporary; transient = [];
  showPermalink(temporary ? undefined : thread?.id);
  fillModels();
  renderThread(); historyItems([], true);
  if (temporary) $('chatPrompt').focus();
  else restoreDraft();
});

async function changeThread(body, target = thread) {
  if (!target) return;
  try {
    const result = await api('/threads/' + target.id, { method: 'PATCH', body });
    if (thread?.id === target.id) {
      if (result.thread) thread = result.thread;
      activeLeaf = thread.active_leaf_id;
      renderThread();
    }
    loadHistory();
    return true;
  } catch (error) { if (signedIn) status('chatStatus', error.message, true); }
}
function renameThread(target) {
  if (!target) return;
  renameTarget = target;
  $('newTitle').value = target.title;
  $('renameDialog').showModal();
}
$('renameThread').onclick = () => renameThread(thread);
$('renameForm').addEventListener('submit', async event => {
  event.preventDefault();
  if (renameTarget && await changeThread({ title: $('newTitle').value }, renameTarget)) $('renameDialog').close();
});
$('pinThread').addEventListener('click', () => changeThread({ pinned: !thread.pinned }));
$('archiveThread').addEventListener('click', () => changeThread({ archived: !thread.archived_at }));
$('branches').addEventListener('change', () => {
  resetSelection();
  changeThread({ leafId: $('branches').value });
});
function discardDraftEdit(key) {
  clearTimeout(draftEdits.get(key)?.timer);
  draftEdits.delete(key);
}
function removeCurrentThread() {
  if (!temporary) {
    resetSelection();
    clearThreadLink();
  }
  thread = undefined; activeLeaf = undefined; messages = [];
  olderMessages = false;
  if (!temporary) {
    fillModels(); renderThread(); restoreDraft();
  }
}
async function deleteThread(target) {
  if (!target || !window.confirm('Hapus percakapan “' + target.title + '” dan semua cabangnya?')) return;
  discardDraftEdit(target.id);
  try {
    await draftWrites.get(target.id)?.catch(() => {});
    await api('/threads/' + target.id, { method: 'DELETE' });
    if (thread?.id === target.id) removeCurrentThread();
    loadHistory();
  } catch (error) { if (signedIn) status('chatStatus', error.message, true); }
}
$('deleteThread').onclick = () => deleteThread(thread);

function openThreadMenu(target, button) {
  const menu = $('threadContextMenu');
  if (menu.matches(':popover-open')) menu.hidePopover();
  menuTarget = target;
  menu.querySelector('[data-thread-action=pin]').textContent = target.pinned ? 'Lepas sematan' : 'Sematkan';
  menu.querySelector('[data-thread-action=archive]').textContent = target.archived_at ? 'Keluarkan dari arsip' : 'Arsipkan';
  menu.showPopover({ source: button });
  const box = button.getBoundingClientRect(), { offsetWidth, offsetHeight } = menu;
  menu.style.left = Math.max(8, Math.min(box.right - offsetWidth, innerWidth - offsetWidth - 8)) + 'px';
  menu.style.top = Math.max(8, Math.min(box.bottom, innerHeight - offsetHeight - 8)) + 'px';
  menu.querySelector('button').focus();
}
$('threadContextMenu').addEventListener('click', event => {
  const action = event.target.closest('[data-thread-action]')?.dataset.threadAction;
  const target = menuTarget;
  if (!action || !target) return;
  $('threadContextMenu').hidePopover();
  if (action === 'rename') renameThread(target);
  if (action === 'pin') changeThread({ pinned: !target.pinned }, target);
  if (action === 'archive') changeThread({ archived: !target.archived_at }, target);
  if (action === 'copy') copyText(target.title);
  if (action === 'delete') deleteThread(target);
});

async function changeAllThreads(archive) {
  const message = archive ? 'Arsipkan semua percakapan tersimpan?' : 'Hapus permanen semua percakapan tersimpan, termasuk arsip?';
  if (!window.confirm(message)) return;
  $('archiveAllChats').disabled = $('deleteAllChats').disabled = true;
  try {
    if (!archive) {
      for (const key of draftEdits.keys()) if (key !== 'new') discardDraftEdit(key);
      await Promise.allSettled([...draftWrites].filter(([key]) => key !== 'new').map(([, write]) => write));
    }
    await api('/threads', { method: archive ? 'PATCH' : 'DELETE', body: { scope: 'all', ...(archive && { archived: true }) } });
    if (archive && thread) {
      thread.archived_at ??= new Date().toISOString();
      renderThread();
    }
    if (!archive) removeCurrentThread();
    $('preferencesDialog').close();
    await loadHistory();
    status('chatStatus', archive ? 'Semua chat diarsipkan.' : 'Semua chat tersimpan dihapus.');
  } catch (error) { if (signedIn) status('preferencesStatus', error.message, true); }
  finally { $('archiveAllChats').disabled = $('deleteAllChats').disabled = false; }
}
$('archiveAllChats').onclick = () => changeAllThreads(true);
$('deleteAllChats').onclick = () => changeAllThreads(false);

async function exportThread(format) {
  if (!thread) return;
  const version = workspaceVersion;
  while (olderMessages) {
    try {
      const page = messagePage + 1;
      const data = await api('/threads/' + thread.id + '/messages?page=' + page);
      if (version !== workspaceVersion) return;
      messages = mergeMessages(data.messages, messages);
      messagePage = page; olderMessages = Boolean(data.more);
    } catch (error) { if (version === workspaceVersion) status('chatStatus', error.message, true); return; }
  }
  renderThread();
  const history = activeMessages();
  const content = format === 'json'
    ? JSON.stringify({ title: thread.title, messages: messages.map(({ id, parent_id, role, status, content, created_at }) =>
      ({ id, parentId: parent_id, role, status, content, createdAt: created_at })) }, null, 2)
    : '# ' + thread.title + '\n\n' + history.map(message => '## ' + (message.role === 'user' ? 'Anda' : 'Codex') +
      (statuses[message.status] ? ' · ' + statuses[message.status] : '') + '\n\n' + message.content).join('\n\n');
  const url = URL.createObjectURL(new Blob([content], { type: format === 'json' ? 'application/json' : 'text/markdown' }));
  const link = document.createElement('a');
  link.href = url; link.download = 'solver-chat.' + (format === 'json' ? 'json' : 'md');
  document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
$('exportMarkdown').addEventListener('click', () => exportThread('md'));
$('exportJson').addEventListener('click', () => exportThread('json'));

function syncRunning() {
  $('sendMessage').hidden = Boolean(running);
  $('stopMessage').hidden = !running;
  $('chatPrompt').readOnly = Boolean(running);
  if (running) $('slashCommands').hidden = true;
  $('sendMessage').disabled = !models.length || !($('chatPrompt').value.trim()) || Boolean(uploadRequest);
  for (const id of ['modelPicker', 'reasoningPicker', 'chatModel', 'chatReasoning']) $(id).disabled = Boolean(running);
  for (const button of document.querySelectorAll('[data-tool]')) button.disabled = Boolean(running) || preferences.web_mode === 'disabled';
  $('cancelEdit').hidden = !editing || Boolean(running);
}
function sizePrompt() {
  const prompt = $('chatPrompt');
  prompt.style.height = '0px';
  prompt.style.height = Math.max(46, prompt.scrollHeight) + 'px';
}
window.visualViewport?.addEventListener('resize', () => {
  document.body.style.setProperty('--chat-height', window.visualViewport.height + 'px');
});
$('stopMessage').addEventListener('click', () => running?.controller.abort());
$('cancelEdit').onclick = () => {
  $('chatPrompt').value = editDraft ?? '';
  editing = null; editDraft = undefined;
  status('chatStatus'); sizePrompt(); syncRunning(); $('chatPrompt').focus();
};

function nearBottom() {
  const view = $('chatThread');
  return view.scrollHeight - view.scrollTop - view.clientHeight < 160;
}
function syncScroll() { $('chatToBottom').hidden = nearBottom() || $('chatEmpty').hidden === false; }
function scrollToBottom() {
  $('chatThread').scrollTop = $('chatThread').scrollHeight;
  syncScroll();
}
$('chatThread').addEventListener('scroll', syncScroll, { passive: true });
$('chatToBottom').onclick = scrollToBottom;

function displayContent(content) {
  return content.replace(/(^|\n)[ \t]*```solver-file[^\n]*\n[\s\S]*?(?:\n[ \t]*```[ \t]*(?=\n|$)|(?![\s\S]))/g, '');
}

async function recoverResponse(id, responseId, version) {
  for (const delay of [300, 750, 1500, 2500]) {
    await new Promise(resolve => setTimeout(resolve, delay));
    if (!signedIn || workspaceVersion !== version || running || thread?.id !== id) return;
    try {
      const data = await api('/threads/' + id + '/messages');
      if (workspaceVersion !== version || running || thread?.id !== id) return;
      const recovered = data.messages.find(message => message.id === responseId);
      if (!recovered || ['pending', 'streaming'].includes(recovered.status)) continue;
      messages = mergeMessages(messages, data.messages);
      thread = data.thread; activeLeaf = thread.active_leaf_id;
      renderThread();
      status('chatStatus', recovered.status === 'completed' ? 'Respons dipulihkan.' : statuses[recovered.status], recovered.status === 'failed');
      return;
    } catch { /* Network may return during the next check. */ }
  }
}

async function respond({ regenerate, continueReply = false } = {}) {
  if (running || !models.length) return;
  const prompt = $('chatPrompt').value.trim();
  const oldDraft = draftKey();
  if (!regenerate && !prompt) return;
  if (!regenerate && new TextEncoder().encode(prompt).byteLength > promptBytes) {
    status('chatStatus', 'Pesan maksimal ' + (promptBytes / 1024) + ' KiB.', true);
    return;
  }
  const version = workspaceVersion;
  const requestId = crypto.randomUUID();
  const controller = new AbortController();
  const current = { controller, requestId };
  const prior = temporary ? transient.slice() : null;
  const selectedEdit = editing;
  const userIndex = temporary && (regenerate || selectedEdit)
    ? (regenerate ? prior.indexOf(regenerate) - 1 : prior.indexOf(selectedEdit)) : prior?.length;
  const context = temporary ? prior.slice(0, Math.max(0, userIndex)).filter((value, index) =>
    (value.role === 'assistant' ? value : prior[index + 1])?.status === 'completed')
    .slice(-80).map(({ role, content }) => ({ role, content })) : undefined;
  const path = regenerate && !temporary ? '/messages/' + regenerate.id + (continueReply ? '/continue' : '/regenerate') : '/respond';
  running = current;
  syncRunning(); status('chatStatus', 'Menunggu respons…');
  let reply, user, finalStatus, started = false, markdownTimer;
  try {
    if (!temporary && !thread) {
      const { thread: created } = await api('/threads', { method: 'POST', signal: controller.signal,
        body: activeCollection ? { collectionId: activeCollection.id } : {} });
      if (running !== current || version !== workspaceVersion) return;
      thread = created;
      showPermalink(thread.id);
      renderThread();
    }
    const body = { requestId, modelId: $('chatModel').value, temporary, reasoning: $('chatReasoning').value,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      content: regenerate ? (temporary ? prior[userIndex]?.content : undefined) : prompt,
      ...(continueReply && temporary && { continuation: regenerate.content }), threadId: temporary ? undefined : thread.id,
      parentId: temporary ? undefined : selectedEdit ? selectedEdit.parent_id : activeLeaf || null, context,
      ...(!temporary && { attachmentIds: (files.length ? files : selectedEdit?.attachments || []).map(file => file.id), collectionId: thread?.collection_id,
        memory: memoryEnabled() }), ...(toolMode && { tool: toolMode }), ...(github && { github }) };
    const encoder = new TextEncoder();
    let serialized = JSON.stringify(body);
    while (context?.length && encoder.encode(serialized).byteLength > requestBytes) {
      context.splice(0, 2);
      serialized = JSON.stringify(body);
    }
    const response = await fetch('/api/chat' + path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'same-origin', cache: 'no-store',
      body: serialized, signal: controller.signal,
    });
    if (!response.ok) {
      if ([401,403].includes(response.status)) lock('Sesi berakhir. Masuk kembali.');
      const payload = await response.json().catch(() => null);
      if (payload?.error?.code === 'codex_reconnect_required' && running === current && version === workspaceVersion) {
        setCodexState({ ...connection, connected: false, reconnect: true });
      }
      throw new Error(payload?.error?.message || 'Respons model belum tersedia.');
    }
    for await (const data of readSseData(response.body)) {
      if (running !== current || workspaceVersion !== version) return;
      const event = JSON.parse(data);
      if (event.requestId !== requestId) continue;
      if (event.type === 'response.started') {
        started = true;
        user = event.user || { id: requestId + '-user', role: 'user', content: body.content, status: 'completed' };
        reply = { ...event.answer, id: event.answer?.id || requestId, role: 'assistant', content: event.prefix || '',
          status: 'streaming', sources: [], response_metadata: event.metadata };
        if (temporary) transient.splice(userIndex, transient.length - userIndex, user, reply);
        else {
          if (event.user && !messages.some(value => value.id === user.id)) messages.push(user);
          messages.push(reply);
          activeLeaf = reply.id;
          thread.active_leaf_id = activeLeaf;
          thread.composer_model = body.modelId;
          if (event.title || (thread.title === 'Chat baru' && event.user)) {
            thread.title = event.title || [...event.user.content.trim().replace(/\s+/g, ' ')].slice(0, 80).join('');
            $('threadTitle').textContent = thread.title;
          }
        }
        if (!temporary && !regenerate && !selectedEdit) clearDraft(oldDraft);
        $('chatPrompt').value = selectedEdit ? editDraft ?? '' : '';
        editing = null; editDraft = undefined;
        files = []; github = ''; showAttachments(); sizePrompt(); renderMessages(); scrollToBottom();
      } else if (['text.delta', 'text.replace'].includes(event.type) && reply) {
        const follow = nearBottom();
        if (event.type === 'text.replace') reply.content = event.text;
        else reply.content += event.delta;
        const row = $('messages').lastElementChild;
        if (row?.dataset.message === reply.id && !markdownTimer) markdownTimer = setTimeout(() => {
          markdownTimer = null;
          const body = row.querySelector('.message-body');
          if (body.classList.contains('plain')) body.textContent = displayContent(reply.content);
          body.dataset.format = displayContent(reply.content);
          formatMessage(body, body.dataset.format);
          if (follow && nearBottom()) scrollToBottom();
          else syncScroll();
        }, 110);
      } else if (event.type === 'reasoning.delta' && reply) {
        reply.reasoning_summary = (reply.reasoning_summary || '') + event.delta;
        const summary = $('messages').lastElementChild?.querySelector('.reasoning-summary p');
        if (summary) summary.textContent = reply.reasoning_summary;
        else if (!reply.content) renderMessages();
      } else if (event.type === 'source' && reply) {
        reply.sources.push(event.source);
      } else if (event.type === 'attachments' && user) {
        user.attachments = event.attachments;
        renderMessages();
      } else if (event.type === 'document' && reply) {
        reply.attachments = [event.file];
        renderMessages();
      } else if (event.type.startsWith('tool.')) {
        const labels = { github: 'GitHub', web: 'Pencarian web', document: 'Pembuatan dokumen' };
        const phases = { 'tool.started': 'Berjalan', 'tool.completed': 'Selesai', 'tool.failed': 'Gagal' };
        status('chatStatus', [labels[event.tool], phases[event.type]].filter(Boolean).join(' · '), event.type === 'tool.failed');
      } else if (event.type === 'response.retrying') {
        status('chatStatus', 'Model sibuk. Mencoba lagi…');
      } else if (event.status) {
        finalStatus = event.status;
        if (reply && event.usage) reply.usage = event.usage;
        if (reply && event.metadata) reply.response_metadata = event.metadata;
        if (!event.saved) status('chatStatus', 'Respons tampil, tetapi penyimpanan belum berhasil.', true);
        else if (event.reason === 'timeout') status('chatStatus', 'Waktu tunggu habis. Coba lagi.', true);
        else if (event.providerError) {
          if (event.providerError.code === 'codex_reconnect_required') {
            setCodexState({ ...connection, connected: false, reconnect: true });
          }
          status('chatStatus', diagnosticMessage(event.providerError), true);
        } else status('chatStatus', statuses[finalStatus] || 'Respons selesai.');
      }
    }
    if (!finalStatus) status('chatStatus', 'Koneksi terputus. Memeriksa respons tersimpan…', true);
  } catch (error) {
    if (running !== current || version !== workspaceVersion) return;
    if (controller.signal.aborted) status('chatStatus', 'Respons dihentikan.');
    else status('chatStatus', error.message, true);
  } finally {
    if (running === current && version === workspaceVersion) {
      if (reply) reply.status = finalStatus || (controller.signal.aborted ? 'stopped' : reply.content ? 'partial' : 'failed');
      if (!started && !regenerate) $('chatPrompt').value = prompt;
      running = null;
      sizePrompt(); syncRunning(); renderMessages();
      if (!temporary && started) loadHistory();
      if (!temporary && reply && !finalStatus && !controller.signal.aborted) recoverResponse(thread.id, reply.id, version);
      $('chatPrompt').focus();
    }
    clearTimeout(markdownTimer);
  }
}
$('chatForm').addEventListener('submit', event => { event.preventDefault(); respond(); });
$('chatPrompt').addEventListener('input', () => { sizePrompt(); syncRunning(); showCommands(); if (!editing) queueDraft(); });
$('chatPrompt').addEventListener('keydown', event => {
  if (event.key === 'ArrowDown' && !$('slashCommands').hidden) {
    event.preventDefault();
    $('slashCommands').querySelector('button')?.focus();
    return;
  }
  if (event.key === 'Escape') $('slashCommands').hidden = true;
  if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
  if ($('sendMessage').disabled || running) return;
  event.preventDefault();
  $('chatForm').requestSubmit();
});

function showCommands() {
  const menu = $('slashCommands');
  const prefix = /^\/([a-z0-9-]*)$/i.exec($('chatPrompt').value)?.[1]?.toLowerCase();
  menu.replaceChildren();
  if (prefix !== undefined && !running) {
    const options = [...Object.entries(commands), ...skills.map(skill => [skill.resource_key, 'Skill tersimpan'])];
    for (const [name, label] of options.filter(([name]) => name.startsWith(prefix)).slice(0, 10)) {
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'quiet';
      button.textContent = '/' + name + ' · ' + label;
      button.onclick = () => {
        $('chatPrompt').value = '/' + name + ' ';
        $('chatPrompt').focus();
        showCommands(); sizePrompt(); syncRunning(); queueDraft();
      };
      menu.append(button);
    }
  }
  menu.hidden = !menu.childElementCount;
}
$('slashCommands').addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    $('slashCommands').hidden = true;
    $('chatPrompt').focus();
  }
});

async function refreshSkills() {
  const version = sessionVersion;
  const { items } = await api('/workspace?kind=skill');
  if (signedIn && version === sessionVersion) skills = items;
}

let workspaceRequest, uploadRequest;
function memoryEnabled() { return preferences.memory_enabled === true; }
function showAttachments() {
  const list = $('attachmentList'); list.replaceChildren();
  for (const file of files) {
    const entry = document.createElement('span');
    entry.className = 'attachment-chip';
    if (file.format?.startsWith('image/') && chatPageId.test(file.id)) {
      const image = document.createElement('img');
      image.src = '/api/chat/workspace/' + file.id + '/download?inline=1';
      image.alt = file.name; entry.append(image);
    }
    const remove = document.createElement('button');
    remove.type = 'button'; remove.className = 'quiet'; remove.textContent = file.name + ' ×';
    remove.setAttribute('aria-label', 'Lepas ' + file.name);
    remove.onclick = () => { files = files.filter(value => value.id !== file.id); showAttachments(); };
    entry.append(remove); list.append(entry);
  }
  if (github) {
    const remove = document.createElement('button');
    remove.type = 'button'; remove.className = 'quiet'; remove.textContent = 'GitHub · ' + github + ' ×';
    remove.onclick = () => { github = ''; showAttachments(); };
    list.append(remove);
  }
  if (uploadRequest) {
    const cancel = document.createElement('button');
    cancel.type = 'button'; cancel.textContent = 'Batalkan unggah';
    cancel.onclick = () => uploadRequest?.abort(); list.append(cancel);
  }
  list.hidden = !list.children.length;
}
function attach(file) {
  if (temporary || files.some(value => value.id === file.id)) return;
  if (files.length >= 4) { status('chatStatus', 'Maksimal empat lampiran per pesan.', true); return; }
  files.push(file); showAttachments();
}
async function addFiles(values) {
  if (temporary || running || uploadRequest) return;
  const selected = Array.from(values).slice(0, 4 - files.length);
  if (!selected.length) return;
  const version = workspaceVersion;
  const controller = new AbortController();
  uploadRequest = controller; showAttachments();
  syncRunning();
  try {
    const { uploadFile } = await (workspaceModule ??= import('./chat-workspace.mjs'));
    for (const file of selected) {
      const progress = value => status('chatStatus', 'Mengunggah ' + file.name + ' · ' + Math.round(value * 100) + '%');
      progress(0);
      const uploaded = await uploadFile(file, { parentId: thread?.collection_id || activeCollection?.id,
        signal: controller.signal, onProgress: progress });
      if (workspaceVersion !== version) break;
      attach(uploaded);
    }
    if (workspaceVersion === version) status('chatStatus');
  } catch (error) {
    if (workspaceVersion === version) status('chatStatus', error.message, error.name !== 'AbortError');
  } finally {
    if (uploadRequest === controller) uploadRequest = null;
    showAttachments(); syncRunning();
  }
}
async function openWorkspace(kind, initial) {
  $('toolsMenu').open = false;
  if ($('preferencesDialog').open) $('preferencesDialog').close();
  const dialog = $('workspaceDialog');
  const panel = kind === 'artifact' && !compact.matches;
  workspaceRequest?.abort();
  if (dialog.open && dialog.dataset.kind !== kind) dialog.close();
  const controller = new AbortController();
  workspaceRequest = controller;
  const version = sessionVersion;
  status('workspaceStatus', 'Memuat…');
  $('workspaceBody').replaceChildren();
  $('workspaceTitle').textContent = 'Workspace';
  dialog.dataset.kind = kind;
  if (!dialog.open) {
    if (panel) dialog.show(); else dialog.showModal();
  }
  try {
    const { workspaceView } = await (workspaceModule ??= import('./chat-workspace.mjs'));
    if (controller.signal.aborted || version !== sessionVersion) return;
    status('workspaceStatus');
    await workspaceView({ api, signal: controller.signal, models, temporary, github, prompt: $('chatPrompt').value,
      collection: activeCollection || (thread?.collection_id ? { id: thread.collection_id } : null), attach,
      memory: memoryEnabled(), setMemory: async enabled => {
        const { preferences: saved } = await savePreferences({ memoryEnabled: enabled });
        preferences.memory_enabled = saved.memory_enabled;
      },
      insert(value) { $('chatPrompt').value = value; sizePrompt(); syncRunning(); queueDraft(); },
      refreshSkills,
      openCollection: chooseCollection, move: id => changeThread({ collectionId: id }),
      setGitHub(value) { github = value; showAttachments(); },
      notice: (message, error) => status('workspaceStatus', message, error),
    }, kind, initial);
  } catch (error) { if (!controller.signal.aborted) status('workspaceStatus', error.message, true); }
}
$('workspaceDialog').addEventListener('close', () => {
  if ($('workspaceDialog').open) return;
  workspaceRequest?.abort();
  if (signedIn) (historyOpen && compact.matches ? $('newThread') : $('chatPrompt')).focus();
});
for (const button of document.querySelectorAll('[data-workspace]')) button.onclick = () => openWorkspace(button.dataset.workspace);
$('moveThread').onclick = () => openWorkspace('move');
$('attachFiles').onclick = () => $('chatFiles').click();
$('chatFiles').onchange = () => { addFiles($('chatFiles').files); $('chatFiles').value = ''; };
$('chatForm').addEventListener('dragover', event => {
  if (temporary || !event.dataTransfer.types.includes('Files')) return;
  event.preventDefault(); $('chatForm').dataset.drag = 'true';
});
$('chatForm').addEventListener('dragleave', event => {
  if (!$('chatForm').contains(event.relatedTarget)) delete $('chatForm').dataset.drag;
});
$('chatForm').addEventListener('drop', event => {
  if (!event.dataTransfer.files.length) return;
  event.preventDefault(); delete $('chatForm').dataset.drag; addFiles(event.dataTransfer.files);
});
$('chatPrompt').addEventListener('paste', event => {
  if (temporary) return;
  const images = [...event.clipboardData.files].filter(file => file.type.startsWith('image/'));
  if (images.length) { event.preventDefault(); addFiles(images); }
});
for (const button of document.querySelectorAll('[data-tool]')) button.onclick = () => {
  if (running || preferences.web_mode === 'disabled') return;
  toolMode = toolMode === button.dataset.tool ? '' : button.dataset.tool;
  for (const entry of document.querySelectorAll('[data-tool]')) entry.setAttribute('aria-pressed', String(toolMode === entry.dataset.tool));
  $('toolsMenu').querySelector('summary').textContent = toolMode === 'research' ? 'Riset' : toolMode === 'web' ? 'Cari di web' : 'Alat';
  $('toolsMenu').open = false;
};
const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
if (SpeechRecognition) {
  $('voiceInput').hidden = false;
  let recognition;
  cancelDictation = () => recognition?.abort();
  $('voiceInput').onclick = () => {
    if (recognition) { recognition.stop(); return; }
    const voice = new SpeechRecognition();
    recognition = voice; voice.lang = document.documentElement.lang || 'id';
    voice.onresult = event => {
      $('chatPrompt').value += ($('chatPrompt').value ? ' ' : '') + event.results[0][0].transcript;
      sizePrompt(); syncRunning(); queueDraft();
    };
    voice.onerror = () => status('chatStatus', 'Mikrofon atau layanan transkripsi tidak tersedia.', true);
    voice.onend = () => { recognition = null; $('voiceInput').setAttribute('aria-pressed', 'false'); };
    try { voice.start(); $('voiceInput').setAttribute('aria-pressed', 'true'); }
    catch { recognition = null; status('chatStatus', 'Transkripsi belum dapat dimulai.', true); }
  };
}

$('openPreferences').addEventListener('click', () => {
  $('instructions').value = preferences.custom_instruction || '';
  $('defaultModel').value = preferences.default_model || '';
  $('responseDetail').value = preferences.response_detail || 'balanced';
  $('webMode').value = preferences.web_mode || 'auto';
  $('timeZone').value = preferences.time_zone || '';
  status('preferencesStatus');
  $('preferencesDialog').showModal();
  openSettings('provider');
});
$('toolbarSettings').onclick = () => $('openPreferences').click();
$('providerConnect').onclick = () => { $('preferencesDialog').close(); startCodexLogin(); };
let healthTimer, settingsVersion = 0;
function openSettings(pane) {
  const version = ++settingsVersion;
  for (const button of document.querySelectorAll('[data-settings]')) {
    button.setAttribute('aria-current', String(button.dataset.settings === pane));
  }
  for (const panel of document.querySelectorAll('[data-panel]')) panel.hidden = panel.dataset.panel !== pane;
  clearInterval(healthTimer);
  if (pane === 'provider') {
    inspectProvider(false, version);
    healthTimer = setInterval(() => { if (!document.hidden) inspectProvider(true, version); }, 60_000);
  }
  if (pane === 'usage') loadUsage(version);
}
for (const button of document.querySelectorAll('[data-settings]')) button.onclick = () => openSettings(button.dataset.settings);
$('preferencesDialog').addEventListener('close', () => { settingsVersion++; clearInterval(healthTimer); });
$('refreshProvider').onclick = () => inspectProvider(true, settingsVersion);

async function inspectProvider(refresh, version) {
  if (!$('preferencesDialog').open || $('providerSettings').hidden || $('refreshProvider').disabled) return;
  const session = sessionVersion;
  $('refreshProvider').disabled = true;
  const shown = () => $('preferencesDialog').open && version === settingsVersion && session === sessionVersion;
  const quotaList = $('providerQuota');
  try {
    if (refresh) await refreshCodex(session);
    if (!shown()) return;
    const account = $('providerAccount');
    account.replaceChildren();
    const date = connection?.account?.lastRefreshAt && new Date(connection.account.lastRefreshAt);
    for (const [name, value] of [
      ['Akun', connection?.account?.label || (connection?.connected ? 'Terhubung' : 'Belum terhubung')],
      ['Paket', connection?.account?.planType || '—'],
      ['Koneksi', models.length ? 'Katalog tersedia' : connection?.connected ? 'Perlu diperiksa' : 'Belum terhubung'],
      ['Token terakhir diperbarui', date ? date.toLocaleString() : '—'],
    ]) {
      const term = document.createElement('dt'); term.textContent = name;
      const data = document.createElement('dd'); data.textContent = value; account.append(term, data);
    }
    quotaList.textContent = connection?.connected ? 'Memuat kuota…' : 'Hubungkan akun untuk membaca kuota.';
    if (!connection?.connected) return;
    const { quota } = await api('/codex/quota');
    if (!shown()) return;
    quotaList.replaceChildren();
    if (!quota?.length) { quotaList.textContent = 'Provider tidak mengirim informasi kuota.'; return; }
    for (const limit of quota) {
      const item = document.createElement('div');
      const label = document.createElement('p'); label.textContent = limit.name + ' · ' + limit.used + '% terpakai';
      const meter = document.createElement('meter'); meter.min = 0; meter.max = 100; meter.value = limit.used;
      meter.setAttribute('aria-label', label.textContent);
      item.append(label, meter);
      if (limit.resetAt) {
        const reset = document.createElement('small'); reset.textContent = 'Reset ' + new Date(limit.resetAt).toLocaleString();
        item.append(reset);
      }
      quotaList.append(item);
    }
  } catch (error) { if (shown()) quotaList.textContent = error.message; }
  finally { $('refreshProvider').disabled = false; }
}

async function loadUsage(version) {
  const host = $('providerUsage'); host.textContent = 'Memuat penggunaan…';
  try {
    const { events } = await api('/usage');
    if (version !== settingsVersion) return;
    host.replaceChildren();
    const totals = events.reduce((sum, row) => sum + (row.usage?.totalTokens || 0), 0);
    const successes = events.filter(row => row.status === 'completed').length;
    const summary = document.createElement('p');
    summary.textContent = events.length ? events.length + ' permintaan · ' + totals.toLocaleString() + ' token · ' + successes + ' selesai' : 'Belum ada statistik yang tersimpan.';
    host.append(summary);
    if (!events.length) return;
    const byModel = new Map();
    for (const row of events) byModel.set(row.model, (byModel.get(row.model) || 0) + (row.usage?.totalTokens || 0));
    const chart = document.createElement('div'); chart.className = 'quota-windows';
    const max = Math.max(...byModel.values(), 1);
    for (const [model, value] of [...byModel].sort((a, b) => b[1] - a[1])) {
      const group = document.createElement('div'), meter = document.createElement('meter');
      group.textContent = model + ' · ' + value.toLocaleString() + ' token';
      meter.max = max; meter.value = value; meter.setAttribute('aria-label', group.textContent); group.append(meter);
      chart.append(group);
    }
    const wrapper = document.createElement('div'); wrapper.className = 'usage-events';
    const table = document.createElement('table');
    const header = table.createTHead().insertRow();
    for (const value of ['Model', 'Status', 'Token', 'Token pertama', 'Total', 'Percobaan ulang']) {
      const cell = document.createElement('th'); cell.scope = 'col'; cell.textContent = value; header.append(cell);
    }
    const body = table.createTBody();
    for (const entry of events) {
      const row = body.insertRow();
      row.title = new Date(entry.created_at).toLocaleString();
      for (const value of [entry.model, (statuses[entry.status] || 'Selesai') + (entry.error_code ? ' · ' + entry.error_code : ''),
        entry.usage?.totalTokens ?? '—', entry.first_token_ms == null ? '—' : entry.first_token_ms + ' ms',
        entry.duration_ms + ' ms', entry.retries ?? 0]) row.insertCell().textContent = value;
    }
    wrapper.append(table); host.append(chart, wrapper);
  } catch (error) { if (version === settingsVersion) host.textContent = error.message; }
}
$('preferencesForm').addEventListener('submit', async event => {
  event.preventDefault();
  try {
    const result = await savePreferences({
      customInstruction: $('instructions').value, defaultModel: $('defaultModel').value || null,
      responseDetail: $('responseDetail').value, webMode: $('webMode').value, timeZone: $('timeZone').value.trim() || null,
    });
    if (!signedIn) return;
    preferences = result.preferences;
    if (preferences.web_mode === 'disabled') {
      toolMode = '';
      for (const button of document.querySelectorAll('[data-tool]')) button.setAttribute('aria-pressed', 'false');
      $('toolsMenu').querySelector('summary').textContent = 'Alat';
    }
    if (!running) renderThread();
    $('preferencesDialog').close();
    status('chatStatus', 'Pengaturan disimpan.');
  } catch (error) { if (signedIn) status('preferencesStatus', error.message, true); }
});

function setCodexState(state, available = []) {
  connection = state; models = available;
  fillModels();
  renderThread();
}

async function refreshCodex(session) {
  let state = await api('/codex/status');
  let available = [], modelError;
  if (state.connected) {
    try { available = (await api('/models')).models; }
    catch (error) {
      modelError = diagnosticMessage(error);
      if (error.code === 'codex_reconnect_required') state = { ...state, connected: false, reconnect: true };
    }
    if (!available.length && state.canConnect && state.connected) state = await api('/codex/status');
  }
  if (session !== sessionVersion) return;
  setCodexState(state, available);
  if (available.length) api('/workspace?kind=favorite').then(result => {
    if (session === sessionVersion) favorites = result.items;
  }).catch(() => {});
  if (modelError) status('chatStatus', modelError, true);
}

async function startCodexLogin() {
  const session = sessionVersion;
  $('connectCodex').disabled = true;
  codexTransactionId = undefined;
  $('codexAuthorize').removeAttribute('href');
  $('codexForm').reset();
  $('codexAuthorize').hidden = true;
  $('codexManual').hidden = true;
  $('codexManual').open = false;
  $('codexRestart').hidden = true;
  status('codexStatus', 'Membuka sesi OAuth…');
  if (!$('codexDialog').open) $('codexDialog').showModal();
  try {
    const { authorizationUrl, transactionId, callbackMode, redirectUri } = await api('/codex/connect', { method: 'POST' });
    if (session !== sessionVersion || !$('codexDialog').open) return;
    codexTransactionId = transactionId;
    $('codexAuthorize').href = authorizationUrl;
    $('codexAuthorize').hidden = false;
    $('codexManual').hidden = false;
    $('codexManual').open = callbackMode === 'manual';
    status('codexStatus', redirectUri
      ? 'Setelah login, browser membuka localhost. Salin alamat lengkap dari bilah alamat, lalu tempel di sini. Alamat tetap bisa disalin jika halaman tidak terbuka.'
      : '');
    $('codexAuthorize').focus();
  } catch (error) {
    if (session === sessionVersion && $('codexDialog').open) {
      status('codexStatus', diagnosticMessage(error), true);
      $('codexRestart').hidden = false;
    }
  } finally { if (session === sessionVersion) $('connectCodex').disabled = false; }
}
$('connectCodex').addEventListener('click', startCodexLogin);
$('codexRestart').addEventListener('click', startCodexLogin);

const diagnosticSteps = {
  owner: 'Akses pemilik', supabase: 'Supabase', oauth: 'Konfigurasi OAuth', authorization: 'Izin client',
  callback: 'Validasi callback', exchange: 'Pertukaran token', token: 'Token akses', refresh: 'Pembaruan token',
  models: 'Katalog model', inference: 'Inference', streaming: 'Streaming', persistence: 'Riwayat respons',
};
const stepLabels = { passed: 'Lolos', failed: 'Gagal', pending: 'Belum diuji' };
let diagnosisRequest;

function diagnosticMessage(error) {
  return [diagnosticSteps[error.stage], error.code, error.httpStatus && 'HTTP ' + error.httpStatus, error.message]
    .filter(Boolean).join(' · ');
}

async function loadDiagnostics(probe) {
  diagnosisRequest?.abort();
  const request = new AbortController();
  diagnosisRequest = request;
  $('testCodex').disabled = true;
  $('codexSteps').replaceChildren();
  status('codexResult', probe ? 'Menjalankan tes di OpenAI…' : 'Memeriksa koneksi…');
  try {
    const modelId = $('chatModel').value || undefined;
    const result = await api(probe ? '/codex/test' : '/codex/diagnostics', {
      method: probe ? 'POST' : 'GET', body: probe ? { modelId } : undefined, signal: request.signal,
    });
    if (request.signal.aborted) return;
    for (const [key, label] of Object.entries(diagnosticSteps)) {
      const name = document.createElement('dt'), value = document.createElement('dd');
      name.textContent = label;
      value.textContent = stepLabels[result.steps[key]];
      $('codexSteps').append(name, value);
    }
    status('codexResult', result.error ? diagnosticMessage(result.error)
      : result.ready ? 'Siap · ' + result.model
      : result.steps?.streaming === 'passed' && result.steps?.persistence === 'pending'
        ? 'Inference & streaming lolos · ' + result.model + '. Kirim satu pesan untuk memverifikasi riwayat respons.'
        : 'Terhubung. Jalankan tes untuk memeriksa model dan streaming.', Boolean(result.error));
    $('testCodex').disabled = !result.connected;
    if (probe && result.error?.code === 'RECONNECT_REQUIRED' && !result.connected) {
      setCodexState({ ...connection, connected: false, reconnect: true });
    }
  } catch (error) {
    if (!request.signal.aborted) {
      status('codexResult', diagnosticMessage(error), true);
      $('testCodex').disabled = !probe || !connection?.connected;
    }
  }
}
$('openCodexDiagnostics').addEventListener('click', () => {
  if ($('preferencesDialog').open) $('preferencesDialog').close();
  $('codexDiagnostics').showModal();
  loadDiagnostics(false);
});
$('testCodex').addEventListener('click', () => loadDiagnostics(true));
$('codexDiagnostics').addEventListener('close', () => {
  if (!$('codexDiagnostics').open) diagnosisRequest?.abort();
});
$('codexForm').addEventListener('submit', async event => {
  event.preventDefault();
  const session = sessionVersion;
  const callbackUrl = $('codexCallbackUrl').value;
  $('codexForm').reset();
  $('codexFinish').disabled = true;
  status('codexStatus', 'Memeriksa callback…');
  try {
    await api('/codex/complete', { method: 'POST', body: { transactionId: codexTransactionId, callbackUrl } });
    if (session !== sessionVersion) return;
    $('codexDialog').close();
    await refreshCodex(session);
    if ($('preferencesDialog').open) inspectProvider(false, settingsVersion);
    if (session === sessionVersion && models.length) $('chatPrompt').focus();
  } catch (error) {
    if (session === sessionVersion) {
      status($('codexDialog').open ? 'codexStatus' : 'chatStatus', diagnosticMessage(error), true);
      if (([409,422].includes(error.status) || error.stage === 'exchange') && $('codexDialog').open) {
        $('codexAuthorize').hidden = true;
        $('codexManual').hidden = true;
        $('codexRestart').hidden = false;
        $('codexRestart').focus();
      }
    }
  } finally { if (session === sessionVersion) $('codexFinish').disabled = false; }
});
$('disconnectCodex').addEventListener('click', async () => {
  const session = sessionVersion;
  $('disconnectCodex').disabled = true;
  try {
    const result = await api('/codex/disconnect', { method: 'POST' });
    if (session !== sessionVersion) return;
    resetSelection();
    await refreshCodex(session);
    if (session === sessionVersion) status('preferencesStatus', result.revoked
      ? 'Koneksi Codex diputus.' : 'Koneksi Solver.me diputus. OpenAI belum mengonfirmasi pencabutan sesi.', !result.revoked);
  } catch (error) { if (session === sessionVersion) status('preferencesStatus', error.message, true); }
  finally { if (session === sessionVersion) $('disconnectCodex').disabled = false; }
});

async function unlock() {
  signedIn = true;
  const session = ++sessionVersion, version = ++workspaceVersion;
  $('chatGate').hidden = true; $('chatWorkspace').hidden = false;
  setHistory(restoreSidebar());
  $('chatPrompt').value = '';
  syncRunning();
  renderThread();
  const history = loadHistory();
  refreshSkills().catch(() => {});
  try {
    const prefs = await api('/preferences');
    if (session !== sessionVersion) return;
    preferences = prefs.preferences;
    await refreshCodex(session);
  } catch (error) { if (signedIn && session === sessionVersion) status('chatStatus', error.message, true); }
  const rows = await history;
  if (session !== sessionVersion || version !== workspaceVersion) return;
  const linked = new URLSearchParams(location.search).get('chat');
  const current = (() => { try { return sessionStorage.getItem('solver-chat-thread'); } catch { return null; } })();
  const recent = rows?.filter(row => !row.archived_at && row.active_leaf_id)
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0];
  if (chatPageId.test(linked || '')) openThread(linked, false);
  else if (current || recent) openThread(current || recent.id, false);
  else restoreDraft(version);
}

$('loginForm').addEventListener('submit', async event => {
  event.preventDefault();
  $('loginButton').disabled = true;
  status('loginStatus', 'Memeriksa password…');
  try {
    await api('/login', { method: 'POST', body: { password: $('chatPassword').value } });
    $('loginForm').reset();
    status('loginStatus');
    await unlock();
  } catch (error) { status('loginStatus', error.message, true); }
  finally { $('chatPassword').value = ''; $('loginButton').disabled = false; }
});
$('logout').addEventListener('click', async () => {
  try {
    await flushDrafts(false);
    await api('/logout', { method: 'POST' });
    try { sessionStorage.removeItem('solver-chat-thread'); } catch { /* Nothing persistent to clear. */ }
    lock();
    showPermalink();
    $('chatPassword').focus();
  } catch (error) { if (signedIn) status('chatStatus', error.message, true); }
});

async function verifySession() {
  try { await api('/session'); await unlock(); }
  catch (error) {
    $('loginForm').hidden = ![401,403].includes(error.status);
    status('loginStatus', error.status === 401 ? '' : error.message, error.status !== 503);
  }
}
function flushDrafts(keepalive) {
  const saves = [];
  for (const [key, draft] of draftEdits) {
    clearTimeout(draft.timer); saves.push(saveDraft(key, draft.content, keepalive));
  }
  draftEdits.clear();
  return Promise.allSettled(saves);
}
window.addEventListener('pagehide', () => {
  if (signedIn) flushDrafts(true);
  if (signedIn && thread && !temporary) {
    try { sessionStorage.setItem('solver-chat-thread', thread.id); } catch { /* Reopen from history if storage is blocked. */ }
  }
  lock();
  $('loginForm').hidden = true;
});
window.addEventListener('pageshow', event => { if (event.persisted) verifySession(); });
verifySession();
