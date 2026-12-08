
import { readSseData } from './stream.mjs';

const $ = id => document.getElementById(id);
const compact = matchMedia('(max-width: 700px)');
const statuses = { pending: 'Menunggu', streaming: 'Menjawab…', partial: 'Jawaban sebagian',
  failed: 'Belum selesai', stopped: 'Dihentikan' };
let signedIn = false, workspaceVersion = 0, historyRequest = 0, sessionVersion = 0;
let thread, messages = [], activeLeaf, models = [], preferences = {}, connection = null;
let temporary = false, transient = [], historyOpen = !compact.matches, running, editing, historyPage = 0;
let messagePage = 0, olderMessages = false;
let renderModule, searchTimer, codexTransactionId;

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
  running = null; signedIn = false;
  workspaceVersion++; historyRequest++; sessionVersion++;
  thread = undefined; messages = []; transient = []; activeLeaf = undefined;
  temporary = false; preferences = {}; models = []; editing = null; connection = null;
  for (const id of ['preferencesDialog','renameDialog','codexDialog','codexDiagnostics']) if ($(id).open) $(id).close();
  for (const id of ['messages','threadList','branches','chatModel','defaultModel','chatReasoning']) $(id).replaceChildren();
  for (const id of ['chatPassword','chatPrompt','instructions','newTitle','chatSearch','threadTitle','connectionStatus']) {
    if ('value' in $(id)) $(id).value = ''; else $(id).textContent = '';
  }
  status('chatStatus');
  $('codexForm').reset();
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
});
$('closeHistory').addEventListener('click', () => closeHistory());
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

function resetSelection() {
  running?.controller.abort();
  running = null; editing = null;
  workspaceVersion++;
  $('chatPrompt').value = '';
  status('chatStatus');
}

function sizeAwareModel() {
  const selected = models.find(model => model.id === $('chatModel').value);
  const options = selected?.reasoning ?? [];
  const reasoning = $('chatReasoning').value;
  $('reasonField').hidden = !options.length && !selected?.defaultReasoning;
  const defaultLabel = selected?.defaultReasoning ? 'Bawaan (' + selected.defaultReasoning + ')' : 'Bawaan';
  $('chatReasoning').replaceChildren(new Option(defaultLabel, ''),
    ...options.map(value => new Option(value, value)));
  if (options.includes(reasoning)) $('chatReasoning').value = reasoning;
  $('chatPrompt').disabled = !selected;
  syncRunning();
  $('temporary').hidden = !models.length;
  $('modelField').hidden = !models.length;
  $('defaultModelField').hidden = !models.length;
  $('temporary').setAttribute('aria-pressed', String(temporary));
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
  $('emptyTitle').textContent = models.length ? 'Mulai percakapan' : 'Chat dengan Codex';
  $('emptyHint').textContent = models.length ? 'Tulis pesan di bawah untuk memulai.' : !connection
    ? 'Memeriksa koneksi Codex.'
    : connection.connected ? 'Model akan muncul di kolom pesan saat tersedia.'
    : connection.canConnect ? 'Hubungkan akun OpenAI untuk mulai mengirim pesan.'
    : connection.setupIssue?.message || 'Kolom pesan aktif setelah koneksi OAuth ChatGPT tersedia di server Solver.me.';
  $('threadActions').hidden = !thread || temporary;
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
    const { renderMarkdown } = await renderModule;
    if (!container.isConnected || container.dataset.format !== content) return;
    renderMarkdown(container, content);
    container.classList.remove('plain');
    for (const code of container.querySelectorAll('pre code')) {
      const copy = document.createElement('button');
      copy.type = 'button'; copy.className = 'quiet'; copy.textContent = 'Salin kode';
      const value = code.textContent;
      copy.addEventListener('click', () => copyText(value));
      code.parentElement.before(copy);
    }
  } catch { /* Plain text remains usable. */ }
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); status('chatStatus', 'Tersalin.'); }
  catch { status('chatStatus', 'Pilih teks dan salin secara manual.', true); }
}

function formatUsage(usage) {
  if (!usage || typeof usage !== 'object') return '';
  const parts = [`${usage.inputTokens ?? 0} in`, `${usage.outputTokens ?? 0} out`, `${usage.totalTokens ?? 0} token`];
  if (usage.cachedTokens > 0) parts.push(`${usage.cachedTokens} cache`);
  if (usage.reasoningTokens > 0) parts.push(`${usage.reasoningTokens} penalaran`);
  return parts.join(' · ');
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
  $('chatEmpty').hidden = Boolean(conversation.length);
  for (const value of conversation) {
    const row = document.createElement('article');
    row.className = 'message ' + value.role;
    row.dataset.message = value.id;
    const who = document.createElement('h2');
    who.textContent = value.role === 'user' ? 'Anda' : 'Codex';
    const body = document.createElement('div');
    body.className = 'message-body plain';
    body.textContent = value.content;
    row.append(who, body);
    if (value.role === 'assistant' && !['pending','streaming'].includes(value.status) && value.content) {
      body.dataset.format = value.content;
      formatMessage(body, value.content);
    }
    const label = document.createElement('small');
    label.className = 'response-status';
    const stateText = value.status === 'completed' ? '' : statuses[value.status] || '';
    const usageText = value.role === 'assistant' ? formatUsage(value.usage) : '';
    label.textContent = [stateText, usageText].filter(Boolean).join(' · ');
    label.hidden = !label.textContent;
    row.append(label);
    const actions = document.createElement('div');
    actions.className = 'message-actions';
    function button(text, handler) {
      const control = document.createElement('button');
      control.type = 'button'; control.className = 'quiet'; control.textContent = text;
      control.addEventListener('click', handler);
      actions.append(control);
    }
    if (value.content) button('Salin', () => copyText(value.content));
    if (!temporary && models.length && value.role === 'user' && !running) {
      button('Edit pesan', () => {
        editing = value; $('chatPrompt').value = value.content;
        status('chatStatus', 'Edit pesan lalu kirim untuk membuat cabang baru.');
        $('chatPrompt').focus();
      });
    }
    if (!temporary && models.length && value.role === 'assistant' && !running && !['streaming','pending'].includes(value.status)) {
      button(value.status === 'completed' ? 'Buat ulang' : 'Coba lagi', () => respond({ regenerate: value }));
    }
    row.append(actions);
    fragment.append(row);
  }
  $('messages').replaceChildren(fragment);
}

function fillModels() {
  const choices = models.map(model => new Option(model.label || model.id, model.id));
  $('chatModel').replaceChildren(...choices);
  $('defaultModel').replaceChildren(new Option('Bawaan', ''), ...models.map(model => new Option(model.label || model.id, model.id)));
  if (models.some(model => model.id === preferences.default_model)) $('chatModel').value = preferences.default_model;
  $('defaultModel').value = preferences.default_model ?? '';
}
$('chatModel').addEventListener('change', () => {
  $('chatReasoning').value = '';
  sizeAwareModel();
});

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
    if ([...group.children].some(element => element.dataset.thread === value.id)) continue;
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'quiet'; button.dataset.thread = value.id;
    button.textContent = value.title;
    button.addEventListener('click', () => openThread(value.id));
    group.append(button);
  }
  const empty = !list.querySelector('[data-thread]');
  $('historyEmpty').hidden = !empty;
  $('historyEmpty').textContent = $('chatSearch').value.trim() ? 'Percakapan tidak ditemukan.' : 'Belum ada percakapan.';
  for (const tile of list.querySelectorAll('[data-thread]')) {
    if (!temporary && tile.dataset.thread === thread?.id) tile.setAttribute('aria-current', 'true');
    else tile.removeAttribute('aria-current');
  }
}

async function loadHistory(append = false) {
  const version = ++historyRequest;
  const page = append ? historyPage + 1 : 0;
  const query = new URLSearchParams({ page: String(page), q: $('chatSearch').value });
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
  searchTimer = setTimeout(() => loadHistory(), 200);
});
$('moreThreads').addEventListener('click', () => loadHistory(true));

async function openThread(id) {
  resetSelection();
  const version = workspaceVersion;
  try {
    const data = await api('/threads/' + id + '/messages');
    if (version !== workspaceVersion) return;
    temporary = false; thread = data.thread; messages = data.messages; activeLeaf = thread.active_leaf_id;
    messagePage = 0; olderMessages = Boolean(data.more);
    if (compact.matches) closeHistory(false);
    renderThread(); historyItems([], true);
    $('chatThread').focus();
    $('chatThread').scrollTop = $('chatThread').scrollHeight;
  } catch (error) { if (signedIn && version === workspaceVersion) status('chatStatus', error.message, true); }
}
$('newThread').addEventListener('click', () => {
  resetSelection();
  temporary = false; thread = undefined; activeLeaf = undefined;
  messages = []; transient = []; messagePage = 0; olderMessages = false;
  if (compact.matches) closeHistory(false);
  try { sessionStorage.removeItem('solver-chat-thread'); } catch { /* No saved chat to clear. */ }
  renderThread();
  historyItems([], true);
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
  renderThread(); historyItems([], true);
  if (temporary) $('chatPrompt').focus();
});

async function changeThread(body) {
  const version = workspaceVersion, id = thread?.id;
  if (!id || temporary) return;
  try {
    const result = await api('/threads/' + id, { method: 'PATCH', body });
    if (version !== workspaceVersion) return;
    thread = result.thread;
    activeLeaf = thread.active_leaf_id;
    renderThread(); loadHistory();
    return true;
  } catch (error) { if (version === workspaceVersion) status('chatStatus', error.message, true); }
}
$('renameThread').addEventListener('click', () => {
  $('newTitle').value = thread.title;
  $('renameDialog').showModal();
});
$('renameForm').addEventListener('submit', async event => {
  event.preventDefault();
  if (await changeThread({ title: $('newTitle').value })) $('renameDialog').close();
});
$('pinThread').addEventListener('click', () => changeThread({ pinned: !thread.pinned }));
$('archiveThread').addEventListener('click', () => changeThread({ archived: !thread.archived_at }));
$('branches').addEventListener('change', () => {
  resetSelection();
  changeThread({ leafId: $('branches').value });
});
$('deleteThread').addEventListener('click', async () => {
  if (!thread || !window.confirm('Hapus percakapan dan semua cabangnya?')) return;
  const id = thread.id;
  resetSelection();
  const version = workspaceVersion;
  try {
    await api('/threads/' + id, { method: 'DELETE' });
    if (version !== workspaceVersion) return;
    thread = undefined; activeLeaf = undefined; messages = [];
    olderMessages = false;
    renderThread(); loadHistory();
  } catch (error) { if (version === workspaceVersion) status('chatStatus', error.message, true); }
});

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
  $('sendMessage').disabled = !models.length || !($('chatPrompt').value.trim());
}
$('stopMessage').addEventListener('click', () => running?.controller.abort());

async function respond({ regenerate } = {}) {
  if (running || !models.length) return;
  const prompt = $('chatPrompt').value.trim();
  if (!regenerate && !prompt) return;
  const version = workspaceVersion;
  const requestId = crypto.randomUUID();
  const controller = new AbortController();
  const current = { controller, requestId };
  const prior = temporary ? transient.slice() : null;
  const selectedEdit = editing;
  const context = temporary ? prior.filter((value, index) => value.role === 'assistant' ? value.status === 'completed'
    : prior[index + 1]?.status === 'completed').slice(-80).map(({ role, content }) => ({ role, content })) : undefined;
  const path = regenerate ? '/messages/' + regenerate.id + '/regenerate' : '/respond';
  running = current;
  syncRunning(); status('chatStatus', 'Menunggu respons…');
  let reply, finalStatus, started = false;
  try {
    if (!temporary && !thread) {
      const { thread: created } = await api('/threads', { method: 'POST', signal: controller.signal });
      if (running !== current || version !== workspaceVersion) return;
      thread = created;
      renderThread();
    }
    const body = { requestId, modelId: $('chatModel').value, temporary, reasoning: $('chatReasoning').value || undefined,
      content: regenerate ? undefined : prompt, threadId: temporary ? undefined : thread.id,
      parentId: temporary ? undefined : selectedEdit ? selectedEdit.parent_id : activeLeaf || null, context };
    const response = await fetch('/api/chat' + path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'same-origin', cache: 'no-store',
      body: JSON.stringify(body), signal: controller.signal,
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
        const user = event.user || { id: requestId + '-user', role: 'user', content: prompt, status: 'completed' };
        reply = { ...event.answer, id: event.answer?.id || requestId, role: 'assistant', content: '', status: 'streaming' };
        if (temporary) transient.push(user, reply);
        else {
          if (event.user && !messages.some(value => value.id === user.id)) messages.push(user);
          messages.push(reply);
          activeLeaf = reply.id;
          thread.active_leaf_id = activeLeaf;
          if (thread.title === 'Chat baru' && event.user) {
            thread.title = [...event.user.content.trim().replace(/\s+/g, ' ')].slice(0, 80).join('');
            $('threadTitle').textContent = thread.title;
          }
        }
        editing = null; $('chatPrompt').value = ''; renderMessages();
      } else if (event.type === 'text.delta' && reply && typeof event.delta === 'string') {
        reply.content += event.delta;
        const row = $('messages').lastElementChild;
        if (row?.dataset.message === reply.id) row.querySelector('.message-body').textContent = reply.content;
        const threadView = $('chatThread');
        if (threadView.scrollHeight - threadView.scrollTop - threadView.clientHeight < 250) threadView.scrollTop = threadView.scrollHeight;
      } else if (event.status) {
        finalStatus = event.status;
        if (reply && event.usage) reply.usage = event.usage;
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
  } catch (error) {
    if (running !== current || version !== workspaceVersion) return;
    if (controller.signal.aborted) status('chatStatus', 'Respons dihentikan.');
    else status('chatStatus', error.message, true);
  } finally {
    if (running === current && version === workspaceVersion) {
      if (reply) reply.status = finalStatus || (controller.signal.aborted ? 'stopped' : reply.content ? 'partial' : 'failed');
      if (!started && !regenerate) $('chatPrompt').value = prompt;
      running = null;
      syncRunning(); renderMessages();
      if (!temporary && started) loadHistory();
      $('chatPrompt').focus();
    }
  }
}
$('chatForm').addEventListener('submit', event => { event.preventDefault(); respond(); });
$('chatPrompt').addEventListener('input', syncRunning);
$('chatPrompt').addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
  if ($('sendMessage').disabled || running) return;
  event.preventDefault();
  $('chatForm').requestSubmit();
});

$('openPreferences').addEventListener('click', () => {
  $('instructions').value = preferences.custom_instruction || '';
  $('defaultModel').value = preferences.default_model || '';
  status('preferencesStatus');
  $('preferencesDialog').showModal();
});
$('preferencesForm').addEventListener('submit', async event => {
  event.preventDefault();
  try {
    const result = await api('/preferences', { method: 'PATCH', body: {
      customInstruction: $('instructions').value, defaultModel: $('defaultModel').value || null,
    } });
    if (!signedIn) return;
    preferences = result.preferences;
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
  setHistory(!compact.matches);
  $('chatPrompt').value = '';
  syncRunning();
  renderThread();
  const history = loadHistory();
  try {
    const prefs = await api('/preferences');
    if (session !== sessionVersion) return;
    preferences = prefs.preferences;
    await refreshCodex(session);
  } catch (error) { if (signedIn && session === sessionVersion) status('chatStatus', error.message, true); }
  const rows = await history;
  if (session !== sessionVersion || version !== workspaceVersion) return;
  const current = (() => { try { return sessionStorage.getItem('solver-chat-thread'); } catch { return null; } })();
  const recent = rows?.filter(row => !row.archived_at && row.active_leaf_id)
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0];
  if (current || recent) openThread(current || recent.id);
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
    await api('/logout', { method: 'POST' });
    try { sessionStorage.removeItem('solver-chat-thread'); } catch { /* Nothing persistent to clear. */ }
    lock();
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
window.addEventListener('pagehide', () => {
  if (signedIn && thread && !temporary) {
    try { sessionStorage.setItem('solver-chat-thread', thread.id); } catch { /* Reopen from history if storage is blocked. */ }
  }
  lock();
  $('loginForm').hidden = true;
});
window.addEventListener('pageshow', event => { if (event.persisted) verifySession(); });
verifySession();
