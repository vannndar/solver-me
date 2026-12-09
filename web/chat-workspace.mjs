import { readSseData } from './stream.mjs';
import { uploadBytes } from './chat-limits.mjs';

const titles = {
  project: 'Proyek dan folder', file: 'Pustaka file', artifact: 'Artefak', prompt: 'Prompt tersimpan',
  memory: 'Memori lintas chat', github: 'File GitHub', image: 'Buat gambar', compare: 'Bandingkan respons', move: 'Pindah percakapan',
  skill: 'Skill Manager',
};
const formats = { html: 'HTML', svg: 'SVG', markdown: 'Markdown', text: 'Teks atau kode' };
const accepted = 'image/png,image/jpeg,image/webp,.pdf,.docx,.txt,.md,.csv,.json';
const types = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', pdf: 'application/pdf',
  txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };

function node(tag, text, properties) {
  const element = Object.assign(document.createElement(tag), properties);
  if (text != null) element.textContent = text;
  return element;
}
function button(text, click, className = '') {
  return node('button', text, { type: 'button', className, onclick: click });
}
function field(form, label, input) {
  const entry = node('label', label);
  entry.append(input);
  form.append(entry);
  return input;
}
function row(root, title, ...actions) {
  const entry = node('div', null, { className: 'workspace-item' });
  entry.append(node('span', title), ...actions);
  root.append(entry);
  return entry;
}
function download(text, name) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  node('a', null, { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function uploadFile(file, { parentId, signal, onProgress } = {}) {
  const type = types[file.name.split('.').pop()?.toLowerCase()];
  if (!type || !file.size || file.size > uploadBytes) throw new Error('Gunakan gambar, PDF, DOCX, atau teks maksimal 3 MB.');
  const buffer = await file.arrayBuffer();
  signal?.throwIfAborted();
  const bytes = new Uint8Array(buffer);
  const chunks = [];
  for (let i = 0; i < bytes.length; i += 32_768) chunks.push(String.fromCharCode(...bytes.subarray(i, i + 32_768)));
  const data = JSON.stringify({ kind: 'file', name: file.name, format: type, data: btoa(chunks.join('')), parentId });
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/chat/workspace');
    xhr.setRequestHeader('Content-Type', 'application/json');
    xhr.responseType = 'json';
    xhr.timeout = 45_000;
    const abort = () => xhr.abort();
    signal?.addEventListener('abort', abort, { once: true });
    xhr.addEventListener('loadend', () => signal?.removeEventListener('abort', abort));
    xhr.upload.onprogress = event => { if (event.lengthComputable) onProgress?.(event.loaded / event.total); };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300 && xhr.response?.item) resolve(xhr.response.item);
      else reject(new Error(xhr.response?.error?.message || 'Unggah file gagal.'));
    };
    xhr.onerror = xhr.ontimeout = () => reject(new Error('Penyimpanan file tidak merespons.'));
    xhr.onabort = () => reject(new DOMException('Unggahan dibatalkan.', 'AbortError'));
    xhr.send(data);
  });
}

export async function workspaceView(app, kind, initial) {
  const dialog = document.getElementById('workspaceDialog');
  const root = document.getElementById('workspaceBody');
  const label = document.getElementById('workspaceTitle');
  const signal = app.signal;
  const api = app.api;
  const notice = app.notice;
  root.replaceChildren();
  label.textContent = titles[kind] || 'Workspace';
  const items = async (type, parent) => (await api('/workspace?' + new URLSearchParams({ kind: type,
    ...(parent && { parent }) }), { signal })).items;
  const attempts = action => async event => {
    event?.preventDefault?.();
    try { await action(); } catch (error) { if (!signal.aborted) notice(error.message, true); }
  };
  async function remove(item) {
    if (!confirm('Hapus “' + item.name + '”?')) return;
    await api('/workspace/' + item.id, { method: 'DELETE' });
    if (item.kind === 'skill') await app.refreshSkills();
    await workspaceView(app, kind);
  }
  if (kind === 'skill') {
    const form = node('form');
    const importFile = field(form, 'Impor SKILL.md', node('input', null, { type: 'file', accept: '.md,text/markdown' }));
    const body = field(form, 'Isi SKILL.md', node('textarea', null, { required: true, maxLength: 24_000, rows: 12,
      value: initial || '---\nname: skill-baru\ndescription: Tujuan dan kapan skill ini dipakai.\n---\n\nTulis instruksi di sini.\n' }));
    let target;
    const submit = node('button', 'Setujui dan simpan', { type: 'submit', className: 'primary' });
    importFile.onchange = attempts(async () => {
      const file = importFile.files[0];
      if (!file || file.size > 24_000) throw new Error('Pilih SKILL.md maksimal 24 KB.');
      body.value = await file.text(); target = undefined; submit.textContent = 'Setujui dan simpan';
    });
    form.onsubmit = attempts(async () => {
      submit.disabled = true;
      try {
        await api('/workspace' + (target ? '/' + target.id : ''), { method: target ? 'PATCH' : 'POST', body: { kind: 'skill', content: body.value } });
        await app.refreshSkills();
        await workspaceView(app, kind);
        notice('Skill tersimpan.');
      } finally { submit.disabled = false; }
    });
    form.append(submit);
    root.append(form);
    for (const item of await items('skill')) {
      row(root, '/' + item.resource_key, button('Edit', () => {
        target = item; body.value = item.content; submit.textContent = 'Setujui perubahan'; body.focus();
      }), button('Pakai', () => {
        app.insert('/' + item.resource_key + ' '); dialog.close();
      }), button('Unduh', () => download(item.content, 'SKILL.md')), button('Hapus', attempts(() => remove(item))));
    }
    return;
  }
  function editor(item, format = 'text') {
    root.querySelector('form')?.remove();
    root.querySelector('.artifact-preview')?.remove();
    const form = node('form');
    const name = field(form, 'Nama', node('input', null, { required: true, maxLength: 160, value: item?.name || '' }));
    const body = field(form, kind === 'project' || kind === 'folder' ? 'Instruksi proyek' : 'Isi',
      node('textarea', null, { maxLength: kind === 'artifact' ? 64_000 : 8192, value: item?.content || initial || '' }));
    let type;
    if (kind === 'artifact') {
      type = field(form, 'Format', node('select'));
      type.append(...Object.entries(formats).map(([key, value]) => new Option(value, key)));
      type.value = item?.format || format;
      form.append(button('Tampilkan preview', attempts(async () => {
        const renderer = await import(document.documentElement.dataset.assets + '/chat-render.mjs');
        if (signal.aborted) return;
        preview.replaceChildren();
        if (['html', 'svg'].includes(type.value)) {
          const frame = node('iframe', null, { title: 'Preview artefak', srcdoc: renderer.previewArtifact(body.value) });
          frame.setAttribute('sandbox', '');
          preview.append(frame);
        } else if (type.value === 'markdown') renderer.renderMarkdown(preview, body.value);
        else preview.append(node('pre', body.value));
      })));
      form.append(button('Unduh', () => download(body.value, name.value || 'artefak')));
      form.append(button('Salin', attempts(async () => {
        await navigator.clipboard.writeText(body.value);
        notice('Tersalin.');
      })));
    }
    const preview = node('div', null, { className: 'artifact-preview message-body' });
    let parent;
    if (kind === 'project' && !item) {
      parent = field(form, 'Proyek induk untuk folder', node('select'));
      parent.append(new Option('Buat proyek utama', ''), ...app.projects.map(project => new Option(project.name, project.id)));
    }
    form.append(node('button', item ? 'Simpan perubahan' : 'Simpan', { type: 'submit', className: 'primary' }));
    form.onsubmit = attempts(async () => {
      const bodyKind = parent?.value ? 'folder' : item?.kind || kind;
      await api('/workspace' + (item ? '/' + item.id : ''), { method: item ? 'PATCH' : 'POST',
        body: { kind: bodyKind, name: name.value, parentId: parent?.value || app.collection?.id,
          content: body.value, format: type?.value } });
      notice('Tersimpan.');
      await workspaceView(app, kind);
    });
    root.prepend(form);
    if (kind === 'artifact') form.after(preview);
    return form;
  }

  if (kind === 'file') {
    const chooser = node('input', null, { type: 'file', accept: accepted, multiple: true });
    const form = node('form');
    field(form, 'Unggah ke pustaka', chooser);
    const progress = node('progress', null, { max: 1, value: 0, hidden: true });
    progress.setAttribute('aria-label', 'Progres unggah');
    const submit = node('button', 'Unggah', { type: 'submit' });
    let controller;
    form.append(submit, progress, button('Batalkan', () => controller?.abort()));
    form.onsubmit = attempts(async () => {
      const selected = [...chooser.files].slice(0, 4);
      if (!selected.length) return;
      controller = new AbortController();
      progress.hidden = false; submit.disabled = true;
      try {
        for (const file of selected) await uploadFile(file, { parentId: app.collection?.id,
          signal: AbortSignal.any([signal, controller.signal]), onProgress: value => { progress.value = value; } });
        await workspaceView(app, kind);
      } catch (error) { if (!signal.aborted) notice(error.message, true); }
      finally { submit.disabled = false; progress.hidden = true; }
    });
    root.append(form);
    for (const item of await items('file', app.collection?.id)) {
      if (signal.aborted) return;
      const link = node('a', 'Unduh', { href: '/api/chat/workspace/' + item.id + '/download' });
      row(root, item.name + ' · ' + Math.ceil(item.bytes / 1024) + ' KB', link,
        ...(!app.temporary ? [button('Lampirkan', () => { app.attach(item); dialog.close(); })] : []),
        button('Hapus', attempts(() => remove(item)), 'quiet'));
    }
    return;
  }
  if (kind === 'github' || kind === 'image') {
    const form = node('form');
    const input = field(form, kind === 'github' ? 'Pemilik/repo:jalur/file@ref' : 'Deskripsikan gambar', kind === 'github'
      ? node('input', null, { value: app.github || '', maxLength: 1024 }) : node('textarea', null, { required: true, maxLength: 3000 }));
    const submit = node('button', kind === 'github' ? 'Pakai sebagai konteks' : 'Buat gambar', { type: 'submit', className: 'primary' });
    form.append(submit); root.append(form);
    form.onsubmit = attempts(async () => {
      if (kind === 'github') { app.setGitHub(input.value.trim()); dialog.close(); return; }
      submit.disabled = true; notice('Membuat gambar…');
      try {
        const { item } = await api('/workspace/image', { method: 'POST', body: { prompt: input.value, parentId: app.collection?.id }, signal });
        if (signal.aborted) return;
        notice('Gambar tersimpan di pustaka.');
        const image = node('img', null, { src: '/api/chat/workspace/' + item.id + '/download?inline=1', alt: input.value });
        row(root, item.name, image, node('a', 'Unduh', { href: '/api/chat/workspace/' + item.id + '/download' }),
          button('Lampirkan', () => { app.attach(item); dialog.close(); }));
      } finally { submit.disabled = false; }
    });
    return;
  }
  if (kind === 'compare') {
    const form = node('form');
    const prompt = field(form, 'Pertanyaan yang sama untuk kedua model', node('textarea', null, { value: app.prompt, required: true, maxLength: 8000 }));
    const modelControls = ['Model A', 'Model B'].map(name => {
      const select = field(form, name, node('select'));
      select.append(...app.models.map(model => new Option(model.label || model.id, model.id)));
      return select;
    });
    if (app.models.length > 1) modelControls[1].selectedIndex = 1;
    const submit = node('button', 'Jalankan perbandingan', { type: 'submit', className: 'primary', disabled: !app.models.length });
    const results = node('div', null, { className: 'compare-grid' });
    form.append(submit); root.append(form, results);
    form.onsubmit = attempts(async () => {
      submit.disabled = true; results.replaceChildren();
      try {
        await Promise.all(modelControls.map(async control => {
          const panel = node('article'), output = node('p', 'Menunggu…');
          panel.append(node('h3', control.selectedOptions[0].textContent), output); results.append(panel);
          let answer = '';
          try {
            const result = await fetch('/api/chat/respond', { method: 'POST', credentials: 'same-origin', signal,
              headers: { 'content-type': 'application/json' }, body: JSON.stringify({
                modelId: control.value, requestId: crypto.randomUUID(), content: prompt.value, temporary: true,
              }) });
            if (!result.ok) throw new Error((await result.json()).error?.message);
            for await (const data of readSseData(result.body)) {
              const event = JSON.parse(data);
              if (event.type === 'text.delta') { answer += event.delta; output.textContent = answer; }
              if (event.type === 'response.failed') throw new Error(event.providerError?.message || 'Respons terputus.');
            }
            if (!answer) throw new Error('Model tidak mengirim teks.');
          } catch (error) { if (!signal.aborted) output.textContent = (answer ? answer + '\n\n' : '') + error.message; }
        }));
      } finally { submit.disabled = false; }
    });
    return;
  }
  if (kind === 'project' || kind === 'move') {
    app.projects = await items('project');
    const folders = await items('folder');
    if (signal.aborted) return;
    if (kind === 'project') editor();
    else root.append(button('Tanpa folder', attempts(async () => { await app.move(null); dialog.close(); })));
    for (const item of app.projects.flatMap(project => [project, ...folders.filter(folder => folder.parent_id === project.id)])) {
      row(root, (item.kind === 'folder' ? '↳ ' : '') + item.name, button(kind === 'move' ? 'Pindahkan' : 'Buka', attempts(async () => {
        if (kind === 'move') await app.move(item.id); else app.openCollection(item);
        dialog.close();
      })), ...(kind === 'project' ? [button('Edit', attempts(async () => editor((await api('/workspace/' + item.id)).item))),
        button('Hapus', attempts(() => remove(item)), 'quiet')] : []));
    }
    return;
  }
  if (kind === 'memory') {
    root.append(button(app.memory ? 'Jeda penggunaan memori' : 'Gunakan memori', attempts(async () => {
      app.memory = !app.memory;
      await app.setMemory(app.memory);
      await workspaceView(app, kind);
    })));
  }
  editor(null, kind === 'artifact' && initial ? 'markdown' : 'text');
  for (const item of await items(kind)) {
    if (signal.aborted) return;
    row(root, item.name, ...(kind === 'prompt' ? [button('Gunakan', () => { app.insert(item.content); dialog.close(); })] : []),
      button('Edit', attempts(async () => editor((await api('/workspace/' + item.id)).item))),
      button('Hapus', attempts(() => remove(item)), 'quiet'));
  }
}
