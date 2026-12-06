
import { advanceCombo, applyPlacement, normalizePiece } from './solver-core.mjs';
import { readBoard, readPiece } from './solver-image.mjs';
import { enableGridPainting } from './grid-paint.mjs';

const oldRoom = new URLSearchParams(location.hash.slice(1)).get('r');
if (location.pathname === '/' && /^(?:\d{6}|[A-Za-z0-9_-]{22})$/.test(oldRoom || '')) {
  // Fragments never reach the server. Preserve old room links on the client.
  location.replace('/paste' + location.hash);
} else boot();

function boot() {
  const $ = id => document.getElementById(id);
  const assets = document.documentElement.dataset.assets || '';
  const blank = () => Array.from({ length: 5 }, () => Array(5).fill(0));
  const masks = Array(8).fill(0);
  let board = [...masks], pieces = [blank(), blank(), blank()], uncertain = [];
  let result, worker, imageWorker, preview = 0;
  let imagePixels, detection, drag, imageGeneration = 0;
  let activePiece = 0;
  const undo = [], redo = [];
  const presets = {
    dot: [[1]], h2: [[1,1]], v2: [[1],[1]], h3: [[1,1,1]], v3: [[1],[1],[1]], h4: [[1,1,1,1]], v4: [[1],[1],[1],[1]],
    h5: [[1,1,1,1,1]], v5: [[1],[1],[1],[1],[1]], square2: [[1,1],[1,1]], square3: [[1,1,1],[1,1,1],[1,1,1]],
    rect23: [[1,1,1],[1,1,1]], rect32: [[1,1],[1,1],[1,1]], corner: [[1,0],[1,1]],
    cornerNE: [[1,1],[0,1]], cornerNW: [[1,1],[1,0]], cornerSE: [[0,1],[1,1]],
    l: [[1,0],[1,0],[1,1]], lNE: [[1,1],[0,1],[0,1]], lNW: [[1,1,1],[1,0,0]], lSE: [[0,0,1],[1,1,1]],
    t: [[1,1,1],[0,1,0]], s: [[0,1,1],[1,1,0]], z: [[1,1,0],[0,1,1]],
  };
  const presetNames = {
    dot: '1 sel', h2: 'Garis 2 horizontal', v2: 'Garis 2 vertikal', h3: 'Garis 3 horizontal', v3: 'Garis 3 vertikal',
    h4: 'Garis 4 horizontal', v4: 'Garis 4 vertikal', h5: 'Garis 5 horizontal', v5: 'Garis 5 vertikal',
    square2: 'Kotak 2 × 2', square3: 'Kotak 3 × 3', rect23: 'Persegi 2 × 3', rect32: 'Persegi 3 × 2',
    corner: 'Sudut kiri bawah', cornerNE: 'Sudut kanan atas', cornerNW: 'Sudut kiri atas', cornerSE: 'Sudut kanan bawah',
    l: 'L kiri bawah', lNE: 'L kanan atas', lNW: 'L kiri atas', lSE: 'L kanan bawah', t: 'Bentuk T', s: 'Bentuk S', z: 'Bentuk Z',
  };

  function notice(id, message = '', error = false) {
    $(id).textContent = message;
    $(id).hidden = !message;
    $(id).classList.toggle('error', error);
  }

  function capture() {
    return { board: [...board], pieces: pieces.map(matrix => matrix.map(row => [...row])),
      uncertain: [...uncertain], combo: $('comboChance').value, activePiece };
  }

  function updateHistory() {
    $('undo').disabled = !undo.length;
    $('redo').disabled = !redo.length;
  }

  function remember() {
    undo.push(capture());
    if (undo.length > 75) undo.shift();
    redo.length = 0;
    updateHistory();
  }

  function restore(from, to) {
    if (!from.length) return;
    to.push(capture());
    const saved = from.pop();
    ({ board, pieces, uncertain, activePiece } = saved);
    $('comboChance').value = saved.combo;
    invalidate();
    renderPieces();
    syncComboHint();
    updateHistory();
  }

  function invalidate() {
    worker?.terminate();
    worker = null;
    result = null;
    notice('solveNotice');
    renderState();
  }

  function syncComboHint() {
    const hints = { 3: 'Pecah dalam tiga penempatan.', 2: 'Pecah dalam dua penempatan.', 1: 'Penempatan berikutnya harus pecah.' };
    $('comboHint').textContent = hints[$('comboChance').value];
  }

  function toEditor(matrix) {
    const editor = blank();
    matrix?.forEach((row, r) => row.forEach((value, c) => { editor[r][c] = Number(Boolean(value)); }));
    return editor;
  }

  function shape(matrix) {
    return matrix?.some(row => row.some(Boolean)) ? normalizePiece(matrix) : null;
  }

  function fillMini(element, piece) {
    element.replaceChildren();
    if (!piece) return;
    element.style.setProperty('--piece-width', piece.width);
    for (const value of piece.matrix.flat()) {
      const cell = document.createElement('span');
      cell.classList.toggle('filled', Boolean(value));
      element.append(cell);
    }
  }

  function addGrid(container, columns, rows, read, write, onChange, label) {
    for (let index = 0; index < columns * rows; index++) {
      const cell = document.createElement('button');
      cell.type = 'button';
      cell.dataset.cell = String(index);
      cell.tabIndex = index === 0 ? 0 : -1;
      cell.className = label;
      container.append(cell);
    }
    enableGridPainting(container, { columns, rows, read, write, onChange, onStart: remember });
    container.addEventListener('focusin', event => {
      if (!event.target.hasAttribute('data-cell')) return;
      for (const cell of container.children) cell.tabIndex = cell === event.target ? 0 : -1;
    });
    container.addEventListener('keydown', event => {
      const index = Number(event.target.dataset.cell);
      const offset = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns }[event.key];
      if (!Number.isInteger(index) || offset === undefined) return;
      event.preventDefault();
      const next = index + offset;
      if (Math.abs(offset) !== 1 || Math.floor(next / columns) === Math.floor(index / columns)) container.children[next]?.focus();
    });
  }

  addGrid($('board'), 8, 8, index => Boolean(board[index >> 3] & (1 << (index % 8))), (index, filled) => {
    const row = index >> 3, mask = 1 << (index % 8);
    board[row] = filled ? board[row] | mask : board[row] & ~mask;
    uncertain = uncertain.filter(value => value !== index);
  }, invalidate, 'board-cell');

  function renderState() {
    const step = result?.moves[preview];
    if (step) $('board').dataset.piece = String(step.pieceIndex);
    else delete $('board').dataset.piece;
    const visibleBoard = result && preview > 0 ? result.moves[preview - 1].board : board;
    const ghost = step ? shape(pieces[step.pieceIndex]) : null;
    [...$('board').children].forEach((cell, index) => {
      const r = index >> 3, c = index % 8;
      const filled = Boolean(visibleBoard[r] & (1 << c));
      const next = ghost && c >= step.col && Boolean(ghost.rows[r - step.row] & (1 << (c - step.col)));
      const cleared = step && (step.clearedRows.includes(r) || step.clearedCols.includes(c));
      cell.className = 'board-cell';
      cell.classList.toggle('filled', filled);
      cell.classList.toggle('next', Boolean(next));
      cell.classList.toggle('cleared', Boolean(cleared));
      cell.classList.toggle('uncertain', !result && uncertain.includes(index));
      cell.textContent = next ? String(preview + 1) : '';
      cell.setAttribute('aria-pressed', String(filled));
      cell.setAttribute('aria-label', 'Baris ' + (r + 1) + ', kolom ' + (c + 1) + ': ' +
        (next ? 'tempatkan balok' : filled ? 'terisi' : 'kosong') + (cleared ? ', garis terhapus' : ''));
    });
    [...$('pieceSlots').children].forEach((slot, index) => {
      if (step?.pieceIndex === index) slot.setAttribute('aria-current', 'step');
      else slot.removeAttribute('aria-current');
    });
    $('results').hidden = !result;
    $('stepBar').hidden = !result?.moves.length;
    $('cancelButton').hidden = !worker;
    $('useFinalBoard').hidden = !result?.moves.length;
    $('solveButton').hidden = Boolean(worker || result?.moves.length);
    if (!result) return;
    $('previewLabel').textContent = step ? 'Langkah ' + (preview + 1) + ' dari ' + result.moves.length : 'Papan akhir';
    $('stepDetail').textContent = step ? 'Balok ' + (step.pieceIndex + 1) + ' · baris ' + (step.row + 1) + ', kolom ' + (step.col + 1) : '';
    $('previousStep').disabled = preview === 0;
    $('nextStep').disabled = preview === result.moves.length;
    $('finalPreview').hidden = preview === result.moves.length;
    $('resultSummary').textContent = result.moves.length
      ? result.moves.length + ' dari ' + result.totalPieces + ' balok · ' + result.clearedLines + ' garis terhapus' +
        (result.combo.breaks ? ' · Combo terputus' : '')
      : 'Tidak ada penempatan legal untuk balok ini.';
  }

  function renderPieces() {
    pieces.forEach((matrix, index) => {
      const piece = shape(matrix);
      const slot = $('slot' + index);
      fillMini(slot.firstElementChild, piece);
      slot.setAttribute('aria-label', 'Edit balok ' + (index + 1) + (piece ? ', ' + piece.cells + ' sel' : ', kosong'));
      slot.setAttribute('aria-pressed', String(index === activePiece));
    });
    $('pieceTarget').textContent = 'Pilih bentuk untuk balok ' + (activePiece + 1);
    $('piecePresets').dataset.piece = String(activePiece);
    const grid = $('pieceGrid');
    grid.dataset.piece = String(activePiece);
    $('clearPiece').disabled = !shape(pieces[activePiece]);
    grid.setAttribute('aria-label', 'Gambar balok ' + (activePiece + 1) + ' pada kisi 5 kali 5');
    [...grid.children].forEach((cell, i) => {
      const filled = Boolean(pieces[activePiece][Math.floor(i / 5)][i % 5]);
      cell.classList.toggle('filled', filled);
      cell.setAttribute('aria-pressed', String(filled));
      cell.setAttribute('aria-label', 'Baris ' + (Math.floor(i / 5) + 1) + ', kolom ' + (i % 5 + 1));
    });
  }

  for (let index = 0; index < 3; index++) {
    const slot = document.createElement('button');
    slot.type = 'button';
    slot.id = 'slot' + index;
    slot.className = 'piece-slot';
    slot.dataset.piece = String(index);
    const mini = document.createElement('span');
    mini.className = 'piece-mini';
    mini.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.className = 'slot-label';
    label.textContent = 'Balok ' + (index + 1);
    slot.append(mini, label);
    slot.addEventListener('click', () => { activePiece = index; renderPieces(); });
    $('pieceSlots').append(slot);
  }

  function changePiece() { invalidate(); renderPieces(); }
  for (const [key, matrix] of Object.entries(presets)) {
    const preset = document.createElement('button');
    preset.type = 'button';
    preset.className = 'preset-button';
    preset.dataset.preset = key;
    preset.title = presetNames[key];
    preset.setAttribute('aria-label', presetNames[key]);
    const mini = document.createElement('span');
    mini.className = 'piece-mini';
    mini.setAttribute('aria-hidden', 'true');
    fillMini(mini, shape(matrix));
    preset.append(mini);
    preset.addEventListener('click', () => {
      remember();
      pieces[activePiece] = toEditor(matrix);
      const offsets = [(activePiece + 1) % 3, (activePiece + 2) % 3];
      activePiece = offsets.find(index => !shape(pieces[index])) ?? activePiece;
      changePiece();
    });
    $('piecePresets').append(preset);
  }
  addGrid($('pieceGrid'), 5, 5, i => Boolean(pieces[activePiece][Math.floor(i / 5)][i % 5]),
    (i, filled) => { pieces[activePiece][Math.floor(i / 5)][i % 5] = Number(filled); }, changePiece, 'piece-cell');
  $('clearPiece').addEventListener('click', () => {
    remember();
    pieces[activePiece] = blank();
    changePiece();
    $('slot' + activePiece).focus();
  });

  $('undo').addEventListener('click', () => restore(undo, redo));
  $('redo').addEventListener('click', () => restore(redo, undo));
  for (const editor of [$('board'), $('pieceEditors'), $('piecePresets')]) editor.addEventListener('keydown', event => {
    if (!(event.ctrlKey || event.metaKey) || event.target.tagName !== 'BUTTON') return;
    if (!['z', 'y'].includes(event.key.toLowerCase())) return;
    event.preventDefault();
    if (event.shiftKey || event.key.toLowerCase() === 'y') restore(redo, undo);
    else restore(undo, redo);
  });
  $('comboChance').addEventListener('change', () => { invalidate(); syncComboHint(); });
  $('clearBoard').addEventListener('click', () => {
    remember();
    board = [...masks]; pieces = [blank(), blank(), blank()]; uncertain = [];
    activePiece = 0;
    $('comboChance').value = '3';
    invalidate(); renderPieces(); syncComboHint();
  });
  $('exampleButton').addEventListener('click', () => {
    remember();
    board = [119, 119, 0, 7, 7, 7, 0, 0];
    pieces = [toEditor([[1], [1]]), toEditor(presets.square3), toEditor(presets.corner)];
    uncertain = [];
    $('comboChance').value = '3';
    invalidate(); renderPieces(); syncComboHint();
    notice('solveNotice', 'Contoh siap dihitung.');
  });

  function validatedMoves(raw, input, remaining) {
    const used = new Set();
    let nextBoard = board, clearedLines = 0, breaks = 0;
    const moves = raw.moves.map(move => {
      const matrix = input[move.pieceIndex];
      if (!matrix || used.has(move.pieceIndex)) throw new Error('Invalid slot');
      const placed = applyPlacement(nextBoard, normalizePiece(matrix), move.row, move.col);
      if (!placed) throw new Error('Illegal placement');
      used.add(move.pieceIndex);
      const lines = placed.clearedRows.length + placed.clearedCols.length;
      const combo = advanceCombo(remaining, lines);
      nextBoard = placed.board; remaining = combo.remaining;
      breaks += Number(combo.broken); clearedLines += lines;
      return { ...move, ...placed };
    });
    return { moves, clearedLines, totalPieces: input.filter(Boolean).length, finalBoard: nextBoard, combo: { remaining, breaks } };
  }

  $('solveButton').addEventListener('click', () => {
    invalidate();
    const input = pieces.map(matrix => shape(matrix) ? matrix : null);
    if (!input.some(Boolean)) { notice('solveNotice', 'Pilih atau gambar sedikitnya satu balok.', true); return; }
    if (typeof Worker === 'undefined') { notice('solveNotice', 'Browser ini belum mendukung pencarian lokal.', true); return; }
    const comboRemaining = Number($('comboChance').value);
    try {
      const current = new Worker(assets + '/solver-worker.mjs', { type: 'module' });
      worker = current;
      current.onmessage = ({ data }) => {
        if (worker !== current) return;
        if (data.type === 'progress') {
          notice('solveNotice', data.phase === 'lookahead' ? 'Menilai kelanjutan permainan…' : 'Mencari penempatan legal…');
          return;
        }
        invalidate();
        try {
          if (data.type !== 'result') throw new Error('No result');
          result = validatedMoves(data.result, input, comboRemaining);
          preview = 0;
          renderState();
          if (!result.moves.length) notice('solveNotice', 'Periksa papan dan bentuk balok.');
          else $('previewLabel').focus?.();
        } catch { notice('solveNotice', 'Hasil tidak dapat divalidasi. Coba lagi.', true); }
      };
      current.onerror = () => {
        if (worker !== current) return;
        invalidate(); notice('solveNotice', 'Pencarian gagal dimuat. Coba lagi.', true);
      };
      renderState();
      notice('solveNotice', 'Mencari penempatan legal…');
      current.postMessage({ board: [...board], pieces: input, comboRemaining });
    } catch { invalidate(); notice('solveNotice', 'Pencarian gagal dimulai. Coba lagi.', true); }
  });
  $('cancelButton').addEventListener('click', () => {
    invalidate();
    notice('solveNotice', 'Pencarian dihentikan.');
    $('solveButton').focus();
  });
  $('previousStep').addEventListener('click', () => { if (preview > 0) { preview--; renderState(); } });
  $('nextStep').addEventListener('click', () => { if (preview < result?.moves.length) { preview++; renderState(); } });
  $('finalPreview').addEventListener('click', () => { if (result) { preview = result.moves.length; renderState(); } });
  $('editButton').addEventListener('click', () => { invalidate(); $('board').firstElementChild.focus(); });
  $('useFinalBoard').addEventListener('click', () => {
    if (!result?.moves.length) return;
    remember();
    board = [...result.finalBoard];
    const used = new Set(result.moves.map(move => move.pieceIndex));
    pieces = pieces.map((matrix, index) => used.has(index) ? blank() : matrix);
    uncertain = [];
    $('comboChance').value = String(result.combo.remaining);
    invalidate(); renderPieces(); syncComboHint();
    notice('solveNotice', 'Papan akhir diterapkan. Tambahkan balok untuk giliran berikutnya.');
    $('slot0').focus();
  });

  const review = $('reviewPanel'), canvas = $('imageCanvas');
  const draftBoard = $('reviewBoard'), draftPieces = $('reviewPieces');
  for (let i = 0; i < 64; i++) draftBoard.append(document.createElement('span'));
  for (let i = 0; i < 3; i++) {
    const slot = document.createElement('div');
    slot.className = 'piece-slot';
    slot.dataset.piece = String(i);
    const mini = document.createElement('span');
    mini.className = 'piece-mini';
    slot.append(mini, 'Balok ' + (i + 1));
    draftPieces.append(slot);
  }

  function renderDetection(temporary) {
    const context = canvas.getContext('2d');
    context.putImageData(imagePixels, 0, 0);
    const target = $('cropTarget').value;
    const regions = [detection.rect, ...detection.pieces.map(piece => piece.rect)];
    regions.forEach((saved, index) => {
      const selected = target === (index === 0 ? 'board' : String(index - 1));
      const rect = selected && temporary ? temporary : saved;
      if (!rect) return;
      context.strokeStyle = selected ? '#a7efc3' : '#fff';
      context.setLineDash(selected ? [] : [6, 4]);
      context.lineWidth = selected ? 4 : 2;
      context.strokeRect(rect.x, rect.y, rect.width, rect.height);
    });
    if (temporary) return;
    [...draftBoard.children].forEach((cell, i) => {
      cell.className = 'board-cell';
      cell.classList.toggle('filled', Boolean(detection.board[i >> 3] & (1 << (i % 8))));
      cell.classList.toggle('uncertain', detection.uncertain.includes(i));
    });
    const filled = detection.board.reduce((count, row) => count + row.toString(2).replaceAll('0', '').length, 0);
    draftBoard.setAttribute('aria-label', 'Papan terdeteksi, ' + filled + ' sel terisi, ' + detection.uncertain.length + ' perlu diperiksa');
    detection.pieces.forEach((piece, index) => fillMini(draftPieces.children[index].firstElementChild, shape(piece.matrix)));
    const count = detection.pieces.filter(piece => piece.matrix).length;
    const caution = detection.boardConfidence === 'low' || detection.pieces.some(piece => piece.confidence === 'low');
    notice('imageNotice', count + ' balok terbaca.' +
      (caution || detection.uncertain.length ? ' Periksa area dan sel bergaris putus-putus.' : ' Periksa hasil sebelum menerapkan.'));
    $('applyImage').disabled = false;
    $('imageWorkspace').hidden = false;
  }

  function closeDetection() {
    imageGeneration++;
    imageWorker?.terminate();
    imageWorker = null; imagePixels = null; detection = null; drag = null;
    $('screenshotInput').value = '';
    $('imageName').textContent = '';
    $('imageName').hidden = true;
    $('imageWorkspace').hidden = true;
    $('applyImage').disabled = true;
    canvas.width = canvas.height = 0;
    notice('imageNotice');
  }

  async function loadImage(file) {
    if (!file) return;
    if (review.hidden) {
      review.hidden = false;
      $('solverWorkspace').hidden = true;
      $('dropZone').hidden = true;
      $('reviewTitle').focus();
    }
    closeDetection();
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 15 * 1024 * 1024) {
      notice('imageNotice', 'Gunakan PNG, JPEG, atau WebP hingga 15 MiB, atau isi manual.', true);
      return;
    }
    const generation = imageGeneration;
    $('imageName').textContent = file.name || 'Gambar dari clipboard';
    $('imageName').hidden = false;
    invalidate();
    notice('imageNotice', 'Membaca gambar di perangkatmu…');
    try {
      const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
      try {
        if (generation !== imageGeneration) return;
        if (bitmap.width < 120 || bitmap.height < 120 || bitmap.width * bitmap.height > 40_000_000)
          throw new Error('Dimensi gambar tidak didukung. Gunakan screenshot seluruh papan.');
        const scale = Math.min(1, 1400 / bitmap.height, 1000 / bitmap.width);
        canvas.width = Math.round(bitmap.width * scale); canvas.height = Math.round(bitmap.height * scale);
        const context = canvas.getContext('2d', { willReadFrequently: true });
        context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        imagePixels = context.getImageData(0, 0, canvas.width, canvas.height);
        const pending = new Worker(assets + '/solver-image-worker.mjs', { type: 'module' });
        imageWorker = pending;
        const fail = message => {
          if (generation !== imageGeneration || imageWorker !== pending) return;
          pending.terminate(); imageWorker = null;
          notice('imageNotice', message, true);
        };
        pending.onerror = () => fail('Pembacaan gambar gagal dimuat. Coba lagi atau isi manual.');
        pending.onmessage = ({ data }) => {
          if (generation !== imageGeneration || imageWorker !== pending) return;
          if (data.error) { fail(data.error); return; }
          pending.terminate(); imageWorker = null;
          detection = data.detection;
          renderDetection();
        };
        const data = imagePixels.data.slice();
        pending.postMessage({ data, width: imagePixels.width, height: imagePixels.height }, [data.buffer]);
      } finally { bitmap.close(); }
    } catch (error) {
      if (generation === imageGeneration) notice('imageNotice', error.message || 'Gambar gagal dibaca. Isi papan secara manual.', true);
    }
  }

  function readArea(rect) {
    if (!detection || !imagePixels) return;
    const target = $('cropTarget').value;
    if (target === 'board') rect = { ...rect, width: Math.min(rect.width, rect.height), height: Math.min(rect.width, rect.height) };
    if (rect.width < 12 || rect.height < 12 || rect.x < 0 || rect.y < 0 ||
      rect.x + rect.width > imagePixels.width || rect.y + rect.height > imagePixels.height) {
      renderDetection(); notice('imageNotice', 'Pilih area minimal 12 piksel di dalam gambar.', true); return;
    }
    if (target === 'board') {
      const boardDetection = readBoard(imagePixels, rect);
      Object.assign(detection, boardDetection);
      detection.boardConfidence = boardDetection.uncertain.length ? 'low' : 'high';
    } else detection.pieces[Number(target)] = readPiece(imagePixels, rect, detection.rect.width / 8);
    renderDetection();
  }

  function point(event) {
    const bounds = canvas.getBoundingClientRect();
    return { x: Math.max(0, Math.min(canvas.width, (event.clientX - bounds.left) * canvas.width / bounds.width)),
      y: Math.max(0, Math.min(canvas.height, (event.clientY - bounds.top) * canvas.height / bounds.height)) };
  }
  function selection(end) {
    const width = Math.abs(end.x - drag.x), height = Math.abs(end.y - drag.y);
    const edge = Math.min(width, height);
    return $('cropTarget').value === 'board'
      ? { x: end.x < drag.x ? drag.x - edge : drag.x, y: end.y < drag.y ? drag.y - edge : drag.y, width: edge, height: edge }
      : { x: Math.min(drag.x, end.x), y: Math.min(drag.y, end.y), width, height };
  }

  function returnToBoard() {
    closeDetection();
    review.hidden = true;
    $('solverWorkspace').hidden = false;
    $('dropZone').hidden = false;
  }
  const chooseImage = () => $('screenshotInput').click();
  const cancelReview = () => { returnToBoard(); $('dropZone').focus(); };
  $('dropZone').addEventListener('click', chooseImage);
  $('replaceImage').addEventListener('click', chooseImage);
  $('cancelReview').addEventListener('click', cancelReview);
  review.addEventListener('keydown', event => { if (event.key === 'Escape') cancelReview(); });
  $('dropZone').addEventListener('dragover', event => { event.preventDefault(); $('dropZone').classList.add('dragover'); });
  $('dropZone').addEventListener('dragleave', () => $('dropZone').classList.remove('dragover'));
  $('dropZone').addEventListener('drop', event => {
    event.preventDefault(); $('dropZone').classList.remove('dragover'); loadImage(event.dataTransfer.files[0]);
  });
  $('screenshotInput').addEventListener('change', event => loadImage(event.target.files?.[0]));
  document.addEventListener('paste', event => {
    if (event.target.closest?.('input:not([type=file]), textarea, [contenteditable]')) return;
    const item = [...(event.clipboardData?.items || [])].find(item => item.kind === 'file' && item.type.startsWith('image/'));
    if (item) { event.preventDefault(); loadImage(item.getAsFile()); }
  });
  canvas.addEventListener('pointerdown', event => { if (detection) { drag = point(event); canvas.setPointerCapture(event.pointerId); } });
  canvas.addEventListener('pointermove', event => { if (drag) renderDetection(selection(point(event))); });
  canvas.addEventListener('pointerup', event => { if (drag) { const rect = selection(point(event)); drag = null; readArea(rect); } });
  canvas.addEventListener('pointercancel', () => { if (drag) { drag = null; renderDetection(); } });
  $('cropTarget').addEventListener('change', () => { if (detection) renderDetection(); });
  $('cropForm').addEventListener('submit', event => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    readArea(Object.fromEntries([...fields].map(([key, value]) => [key, Number(value)])));
  });
  $('applyImage').addEventListener('click', () => {
    if (!detection) return;
    remember();
    board = [...detection.board]; uncertain = [...detection.uncertain];
    pieces = detection.pieces.map(piece => toEditor(piece.matrix));
    activePiece = Math.max(0, pieces.findIndex(matrix => !shape(matrix)));
    invalidate(); renderPieces();
    returnToBoard();
    $('board').firstElementChild.focus();
    notice('solveNotice', 'Screenshot diterapkan. Perbaiki sel atau balok bila perlu.');
  });
  window.addEventListener('pagehide', () => { worker?.terminate(); worker = null; closeDetection(); });
  renderState(); renderPieces(); syncComboHint();
}
