'use strict';

pdfjsLib.GlobalWorkerOptions.workerSrc = '../vendor/pdfjs/pdf.worker.min.js';
const { PDFDocument, degrees, rgb, StandardFonts } = PDFLib;

// ---------------------------------------------------------------------
// State
// ---------------------------------------------------------------------
const state = {
  sources: {},        // sourceId -> { pdfjsDoc, bytes }
  sourceCounter: 0,
  pages: [],           // { uid, sourceId, pageIndexInDoc, rotationDelta, width, height, annotations: [] }
  pageUidCounter: 0,
  zoom: 1.0,
  tool: 'select',
  style: { color: '#e03131', size: 14 },
  selectedId: null,
  activePageUid: null,
  currentFilePath: null,
  undoStack: [],
  redoStack: [],
  pageElements: {}     // uid -> { container, canvas, overlay, svg, viewport }
};

const $ = (sel) => document.querySelector(sel);
const viewerEl = $('#viewer');
const thumbListEl = $('#thumb-list');
const emptyStateEl = $('#empty-state');

function hasDoc() { return state.pages.length > 0; }

function setStatus(msg) { $('#status-msg').textContent = msg || ''; }

function updateBodyState() {
  document.body.classList.toggle('has-doc', hasDoc());
  $('#status-page').textContent = hasDoc()
    ? `${state.pages.length} page${state.pages.length === 1 ? '' : 's'}`
    : 'No document';
}

// ---------------------------------------------------------------------
// Geometry: unified viewport helper (works for real pdf.js pages & blanks)
// ---------------------------------------------------------------------
function makeBlankViewport(W, H, scale, rotation) {
  rotation = ((rotation % 360) + 360) % 360;
  const centerX = W / 2, centerY = H / 2;
  let a, b, c, d;
  switch (rotation) {
    case 180: a = -1; b = 0; c = 0; d = 1; break;
    case 90: a = 0; b = 1; c = 1; d = 0; break;
    case 270: a = 0; b = -1; c = -1; d = 0; break;
    default: a = 1; b = 0; c = 0; d = -1; break;
  }
  let offX, offY, width, height;
  if (a === 0) {
    offX = Math.abs(centerY) * scale;
    offY = Math.abs(centerX) * scale;
    width = H * scale; height = W * scale;
  } else {
    offX = Math.abs(centerX) * scale;
    offY = Math.abs(centerY) * scale;
    width = W * scale; height = H * scale;
  }
  const t = [a * scale, b * scale, c * scale, d * scale,
    offX - a * scale * centerX - c * scale * centerY,
    offY - b * scale * centerX - d * scale * centerY];
  return {
    width, height, scale, rotation,
    convertToViewportPoint(x, y) { return [t[0] * x + t[2] * y + t[4], t[1] * x + t[3] * y + t[5]]; },
    convertToPdfPoint(x, y) {
      const det = t[0] * t[3] - t[1] * t[2];
      const xx = x - t[4], yy = y - t[5];
      return [(t[3] * xx - t[2] * yy) / det, (-t[1] * xx + t[0] * yy) / det];
    }
  };
}

async function getPageViewport(pageEntry, scale) {
  const total = ((pageEntry.baseRotation + pageEntry.rotationDelta) % 360 + 360) % 360;
  if (pageEntry.sourceId === 'blank') {
    return { viewport: makeBlankViewport(pageEntry.width, pageEntry.height, scale, total), pdfjsPage: null };
  }
  const doc = state.sources[pageEntry.sourceId].pdfjsDoc;
  const page = await doc.getPage(pageEntry.pageIndexInDoc + 1);
  const viewport = page.getViewport({ scale, rotation: total });
  return { viewport, pdfjsPage: page };
}

function hexToRgbObj(hex) {
  const n = parseInt(hex.replace('#', ''), 16);
  return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

// ---------------------------------------------------------------------
// Undo / redo
// ---------------------------------------------------------------------
function snapshot() {
  return structuredClone(state.pages);
}
function pushUndo() {
  state.undoStack.push(snapshot());
  if (state.undoStack.length > 60) state.undoStack.shift();
  state.redoStack = [];
}
function undo() {
  if (!state.undoStack.length) return;
  state.redoStack.push(snapshot());
  state.pages = state.undoStack.pop();
  state.selectedId = null;
  renderAll();
}
function redo() {
  if (!state.redoStack.length) return;
  state.undoStack.push(snapshot());
  state.pages = state.redoStack.pop();
  state.selectedId = null;
  renderAll();
}

// ---------------------------------------------------------------------
// Document loading
// ---------------------------------------------------------------------
async function loadPdfAsSource(bytes) {
  const sourceId = 'src' + (++state.sourceCounter);
  const loadingTask = pdfjsLib.getDocument({ data: bytes.slice(0) });
  const pdfjsDoc = await loadingTask.promise;
  state.sources[sourceId] = { pdfjsDoc, bytes };
  return sourceId;
}

async function openPdfFile() {
  const result = await window.pdfAPI.openPdf();
  if (!result) return;
  setStatus('Loading...');
  try {
    const bytes = new Uint8Array(result.data);
    const sourceId = await loadPdfAsSource(bytes);
    const doc = state.sources[sourceId].pdfjsDoc;

    state.pages = [];
    state.sources = { [sourceId]: state.sources[sourceId] };
    state.undoStack = [];
    state.redoStack = [];
    state.selectedId = null;
    state.currentFilePath = result.filePath;

    for (let i = 0; i < doc.numPages; i++) {
      const page = await doc.getPage(i + 1);
      const vp = page.getViewport({ scale: 1, rotation: 0 });
      state.pages.push({
        uid: ++state.pageUidCounter,
        sourceId,
        pageIndexInDoc: i,
        baseRotation: page.rotate || 0,
        rotationDelta: 0,
        width: vp.width,
        height: vp.height,
        annotations: []
      });
    }
    renderAll();
    setStatus(`Opened ${result.filePath.split(/[\\/]/).pop()}`);
  } catch (err) {
    console.error(err);
    window.pdfAPI.showError('Failed to open PDF', String(err.message || err));
    setStatus('');
  }
}

async function insertPdfFile() {
  const result = await window.pdfAPI.openPdf();
  if (!result) return;
  setStatus('Inserting...');
  try {
    const bytes = new Uint8Array(result.data);
    const sourceId = await loadPdfAsSource(bytes);
    const doc = state.sources[sourceId].pdfjsDoc;

    const insertAt = insertionIndex();
    const newEntries = [];
    for (let i = 0; i < doc.numPages; i++) {
      const page = await doc.getPage(i + 1);
      const vp = page.getViewport({ scale: 1, rotation: 0 });
      newEntries.push({
        uid: ++state.pageUidCounter,
        sourceId,
        pageIndexInDoc: i,
        baseRotation: page.rotate || 0,
        rotationDelta: 0,
        width: vp.width,
        height: vp.height,
        annotations: []
      });
    }
    pushUndo();
    state.pages.splice(insertAt, 0, ...newEntries);
    renderAll();
    setStatus(`Inserted ${doc.numPages} page(s)`);
  } catch (err) {
    console.error(err);
    window.pdfAPI.showError('Failed to insert PDF', String(err.message || err));
    setStatus('');
  }
}

function insertionIndex() {
  if (!hasDoc()) return 0;
  const idx = state.pages.findIndex(p => p.uid === state.activePageUid);
  return idx === -1 ? state.pages.length : idx + 1;
}

function addBlankPage() {
  pushUndo();
  const entry = {
    uid: ++state.pageUidCounter,
    sourceId: 'blank',
    pageIndexInDoc: 0,
    baseRotation: 0,
    rotationDelta: 0,
    width: 612,
    height: 792,
    annotations: []
  };
  const idx = insertionIndex();
  state.pages.splice(idx, 0, entry);
  renderAll();
  setStatus('Added blank page');
}

function activePageEntry() {
  return state.pages.find(p => p.uid === state.activePageUid) || null;
}

function deleteActivePage() {
  if (!hasDoc()) return;
  if (state.pages.length === 1) {
    setStatus('Cannot delete the only page');
    return;
  }
  const idx = state.pages.findIndex(p => p.uid === state.activePageUid);
  const target = idx === -1 ? state.pages.length - 1 : idx;
  pushUndo();
  state.pages.splice(target, 1);
  state.selectedId = null;
  state.activePageUid = state.pages.length ? state.pages[Math.min(target, state.pages.length - 1)].uid : null;
  renderAll();
  setStatus('Page deleted');
}

function rotateActivePage(delta) {
  const entry = activePageEntry() || state.pages[0];
  if (!entry) return;
  pushUndo();
  entry.rotationDelta = ((entry.rotationDelta + delta) % 360 + 360) % 360;
  renderAll();
}

// ---------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------
async function renderAll() {
  updateBodyState();
  viewerEl.innerHTML = '';
  thumbListEl.innerHTML = '';
  state.pageElements = {};

  if (!hasDoc()) return;

  for (const entry of state.pages) {
    await renderPage(entry);
    await renderThumb(entry);
  }
  updatePropsPanel();
}

async function renderPage(entry) {
  const { viewport, pdfjsPage } = await getPageViewport(entry, state.zoom);

  const container = document.createElement('div');
  container.className = 'page-container';
  container.style.width = viewport.width + 'px';
  container.style.height = viewport.height + 'px';
  container.dataset.uid = entry.uid;

  const canvas = document.createElement('canvas');
  canvas.className = 'page-canvas';
  canvas.width = viewport.width;
  canvas.height = viewport.height;
  const ctx = canvas.getContext('2d');

  if (pdfjsPage) {
    await pdfjsPage.render({ canvasContext: ctx, viewport }).promise;
  } else {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }

  const overlay = document.createElement('div');
  overlay.className = 'page-overlay';

  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('width', viewport.width);
  svg.setAttribute('height', viewport.height);
  svg.style.position = 'absolute';
  svg.style.top = '0';
  svg.style.left = '0';
  svg.style.pointerEvents = 'none';

  const label = document.createElement('div');
  label.className = 'page-label';
  label.textContent = `Page ${state.pages.indexOf(entry) + 1}`;

  overlay.appendChild(svg);
  container.appendChild(canvas);
  container.appendChild(overlay);
  container.appendChild(label);
  viewerEl.appendChild(container);

  state.pageElements[entry.uid] = { container, canvas, overlay, svg, viewport };

  container.addEventListener('mousedown', () => { state.activePageUid = entry.uid; }, true);
  attachOverlayHandlers(entry, overlay, svg);
  refreshOverlay(entry);
}

async function renderThumb(entry) {
  const targetW = 140;
  const { viewport: vp1 } = await getPageViewport(entry, 1);
  const scale = targetW / vp1.width;
  const { viewport, pdfjsPage } = await getPageViewport(entry, scale);

  const thumb = document.createElement('div');
  thumb.className = 'thumb' + (entry.uid === state.activePageUid ? ' active' : '');
  thumb.draggable = true;
  thumb.dataset.uid = entry.uid;

  const canvas = document.createElement('canvas');
  canvas.width = viewport.width;
  canvas.height = viewport.height;
  const ctx = canvas.getContext('2d');
  if (pdfjsPage) {
    await pdfjsPage.render({ canvasContext: ctx, viewport }).promise;
  } else {
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }

  const label = document.createElement('div');
  label.className = 'thumb-label';
  label.textContent = String(state.pages.indexOf(entry) + 1);

  thumb.appendChild(canvas);
  thumb.appendChild(label);
  thumbListEl.appendChild(thumb);

  thumb.addEventListener('click', () => {
    state.activePageUid = entry.uid;
    const pe = state.pageElements[entry.uid];
    if (pe) pe.container.scrollIntoView({ behavior: 'smooth', block: 'center' });
    document.querySelectorAll('.thumb').forEach(t => t.classList.toggle('active', t.dataset.uid == entry.uid));
  });

  thumb.addEventListener('dragstart', (e) => {
    e.dataTransfer.setData('text/plain', String(entry.uid));
  });
  thumb.addEventListener('dragover', (e) => { e.preventDefault(); thumb.classList.add('drag-over'); });
  thumb.addEventListener('dragleave', () => thumb.classList.remove('drag-over'));
  thumb.addEventListener('drop', (e) => {
    e.preventDefault();
    thumb.classList.remove('drag-over');
    const draggedUid = Number(e.dataTransfer.getData('text/plain'));
    if (draggedUid === entry.uid) return;
    const fromIdx = state.pages.findIndex(p => p.uid === draggedUid);
    const toIdx = state.pages.findIndex(p => p.uid === entry.uid);
    if (fromIdx === -1 || toIdx === -1) return;
    pushUndo();
    const [moved] = state.pages.splice(fromIdx, 1);
    state.pages.splice(toIdx, 0, moved);
    renderAll();
  });
}

// ---------------------------------------------------------------------
// Overlay: annotation rendering
// ---------------------------------------------------------------------
function pdfBoxToScreen(viewport, x, yTop, width, height) {
  const c1 = viewport.convertToViewportPoint(x, yTop);
  const c2 = viewport.convertToViewportPoint(x + width, yTop - height);
  const left = Math.min(c1[0], c2[0]);
  const top = Math.min(c1[1], c2[1]);
  const w = Math.abs(c2[0] - c1[0]);
  const h = Math.abs(c2[1] - c1[1]);
  return { left, top, width: w, height: h };
}

function refreshOverlay(entry) {
  const pe = state.pageElements[entry.uid];
  if (!pe) return;
  const { overlay, svg, viewport } = pe;
  overlay.querySelectorAll('.annot').forEach(el => el.remove());
  while (svg.firstChild) svg.removeChild(svg.firstChild);

  for (const a of entry.annotations) {
    if (a.type === 'draw') {
      const pts = a.points.map(p => viewport.convertToViewportPoint(p[0], p[1]));
      const d = pts.map((p, i) => (i === 0 ? 'M' : 'L') + p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' ');
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', d);
      path.setAttribute('stroke', a.color);
      path.setAttribute('stroke-width', a.lineWidth * viewport.scale);
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke-linecap', 'round');
      path.setAttribute('stroke-linejoin', 'round');
      if (a.id === state.selectedId) path.setAttribute('opacity', '0.6');
      svg.appendChild(path);
      continue;
    }

    const box = pdfBoxToScreen(viewport, a.x, a.yTop, a.width, a.height);
    const el = document.createElement('div');
    el.className = 'annot annot-' + a.type + (a.id === state.selectedId ? ' selected' : '');
    el.style.left = box.left + 'px';
    el.style.top = box.top + 'px';
    el.style.width = box.width + 'px';
    el.style.height = box.height + 'px';
    el.dataset.id = a.id;

    if (a.type === 'text') {
      const inner = document.createElement('div');
      inner.className = 'annot-text';
      inner.style.color = a.color;
      inner.style.fontSize = (a.fontSize * viewport.scale) + 'px';
      inner.style.fontFamily = 'Helvetica, Arial, sans-serif';
      inner.textContent = a.text;
      inner.contentEditable = 'false';
      el.appendChild(inner);

      el.addEventListener('dblclick', (ev) => {
        ev.stopPropagation();
        inner.contentEditable = 'true';
        inner.focus();
        placeCaretAtEnd(inner);
      });
      inner.addEventListener('blur', () => {
        inner.contentEditable = 'false';
        a.text = inner.innerText.replace(/\n$/, '');
        const linesCount = Math.max(1, a.text.split('\n').length);
        a.height = Math.max(a.height, linesCount * a.fontSize * 1.25);
        refreshOverlay(entry);
      });
      inner.addEventListener('mousedown', (ev) => { if (inner.isContentEditable) ev.stopPropagation(); });
      inner.addEventListener('input', () => {
        const linesCount = Math.max(1, inner.innerText.split('\n').length);
        a.height = Math.max(a.fontSize * 1.4, linesCount * a.fontSize * 1.25);
        const b2 = pdfBoxToScreen(viewport, a.x, a.yTop, a.width, a.height);
        el.style.height = b2.height + 'px';
      });
    } else if (a.type === 'image') {
      const img = document.createElement('img');
      img.src = a.dataUrl;
      el.appendChild(img);
    } else if (a.type === 'rect') {
      el.style.border = `${Math.max(1, a.lineWidth * viewport.scale)}px solid ${a.color}`;
    } else if (a.type === 'highlight') {
      el.style.background = a.color;
      el.style.opacity = '0.4';
      el.style.mixBlendMode = 'multiply';
    }

    if (a.id === state.selectedId && state.tool === 'select') {
      const handle = document.createElement('div');
      handle.className = 'resize-handle';
      handle.addEventListener('mousedown', (ev) => startResize(ev, entry, a));
      el.appendChild(handle);
    }

    el.addEventListener('mousedown', (ev) => startMove(ev, entry, a));
    overlay.appendChild(el);
  }
}

function placeCaretAtEnd(el) {
  const range = document.createRange();
  range.selectNodeContents(el);
  range.collapse(false);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
}

function selectAnnotation(id) {
  state.selectedId = id;
  for (const entry of state.pages) refreshOverlay(entry);
  updatePropsPanel();
}

function deleteAnnotation(entry, id) {
  pushUndo();
  entry.annotations = entry.annotations.filter(a => a.id !== id);
  state.selectedId = null;
  refreshOverlay(entry);
  updatePropsPanel();
}

// ---------------------------------------------------------------------
// Pointer interactions: move / resize existing annotations
// ---------------------------------------------------------------------
function startMove(ev, entry, a) {
  if (state.tool !== 'select') return;
  if (ev.target.isContentEditable) return;
  ev.preventDefault();
  ev.stopPropagation();
  selectAnnotation(a.id);
  if (a.type === 'draw') return; // strokes are not draggable in this MVP

  const pe = state.pageElements[entry.uid];
  const viewport = pe.viewport;
  const startX = ev.clientX, startY = ev.clientY;
  const rect = pe.container.getBoundingClientRect();
  const localStartX = startX - rect.left, localStartY = startY - rect.top;
  const origX = a.x, origYTop = a.yTop;
  let moved = false;

  function onMove(e2) {
    const dx = e2.clientX - startX, dy = e2.clientY - startY;
    if (Math.abs(dx) > 2 || Math.abs(dy) > 2) moved = true;
    const p0 = viewport.convertToPdfPoint(localStartX, localStartY);
    const p1 = viewport.convertToPdfPoint(localStartX + dx, localStartY + dy);
    a.x = origX + (p1[0] - p0[0]);
    a.yTop = origYTop + (p1[1] - p0[1]);
    refreshOverlay(entry);
  }
  // push undo snapshot lazily only if an actual move happens; capture pre-state now
  const preSnapshot = snapshot();
  document.addEventListener('mousemove', onMove);
  document.addEventListener('mouseup', function onUpWrap() {
    document.removeEventListener('mouseup', onUpWrap);
    document.removeEventListener('mousemove', onMove);
    if (moved) {
      state.undoStack.push(preSnapshot);
      state.redoStack = [];
    }
  });
}

function startResize(ev, entry, a) {
  ev.preventDefault();
  ev.stopPropagation();
  const pe = state.pageElements[entry.uid];
  const viewport = pe.viewport;
  const rect = pe.container.getBoundingClientRect();
  const startX = ev.clientX, startY = ev.clientY;
  const localStartX = startX - rect.left, localStartY = startY - rect.top;
  const origX = a.x, origYTop = a.yTop, origW = a.width, origH = a.height;
  const preSnapshot = snapshot();
  let moved = false;

  function onMove(e2) {
    const dx = e2.clientX - startX, dy = e2.clientY - startY;
    if (Math.abs(dx) > 2 || Math.abs(dy) > 2) moved = true;
    const p0 = viewport.convertToPdfPoint(localStartX, localStartY);
    const p1 = viewport.convertToPdfPoint(localStartX + dx, localStartY + dy);
    const pdx = p1[0] - p0[0], pdy = p1[1] - p0[1];
    const farX = origX + origW + pdx;
    const farYBottom = (origYTop - origH) + pdy;
    a.width = Math.max(8, farX - origX);
    a.height = Math.max(8, origYTop - farYBottom);
    refreshOverlay(entry);
  }
  function onUp() {
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
    if (moved) { state.undoStack.push(preSnapshot); state.redoStack = []; }
  }
  document.addEventListener('mousemove', onMove);
  document.addEventListener('mouseup', onUp);
}

// ---------------------------------------------------------------------
// Overlay: tool-driven creation (text / image / draw / highlight / rect)
// ---------------------------------------------------------------------
let annotIdCounter = 1;

function attachOverlayHandlers(entry, overlay, svg) {
  overlay.addEventListener('mousedown', (ev) => {
    if (ev.target !== overlay && ev.target !== svg) return; // clicked on an annotation, handled elsewhere
    const pe = state.pageElements[entry.uid];
    const viewport = pe.viewport;
    const rect = pe.container.getBoundingClientRect();
    const lx = ev.clientX - rect.left, ly = ev.clientY - rect.top;

    if (state.tool === 'select') {
      selectAnnotation(null);
      return;
    }
    if (state.tool === 'text') {
      const [px, py] = viewport.convertToPdfPoint(lx, ly);
      pushUndo();
      const a = {
        id: annotIdCounter++, type: 'text', x: px, yTop: py,
        width: 220, height: state.style.size * 1.4,
        text: '', fontSize: state.style.size, color: state.style.color
      };
      entry.annotations.push(a);
      refreshOverlay(entry);
      state.tool = 'select';
      setActiveToolButton('select');
      selectAnnotation(a.id);
      requestAnimationFrame(() => {
        const el = overlay.querySelector(`.annot[data-id="${a.id}"] .annot-text`);
        if (el) { el.contentEditable = 'true'; el.focus(); }
      });
      return;
    }
    if (state.tool === 'image') {
      const [px, py] = viewport.convertToPdfPoint(lx, ly);
      pickAndInsertImage(entry, px, py);
      return;
    }
    if (state.tool === 'draw') {
      startFreehand(ev, entry, overlay);
      return;
    }
    if (state.tool === 'highlight' || state.tool === 'rect') {
      startDragBox(ev, entry, overlay, state.tool);
      return;
    }
  });
}

function startDragBox(ev, entry, overlay, kind) {
  ev.preventDefault();
  const pe = state.pageElements[entry.uid];
  const viewport = pe.viewport;
  const rect = pe.container.getBoundingClientRect();
  const startLx = ev.clientX - rect.left, startLy = ev.clientY - rect.top;
  const p0 = viewport.convertToPdfPoint(startLx, startLy);

  const ghost = document.createElement('div');
  ghost.className = 'annot annot-' + kind;
  if (kind === 'highlight') { ghost.style.background = state.style.color; ghost.style.opacity = '0.4'; ghost.style.mixBlendMode = 'multiply'; }
  else { ghost.style.border = `${Math.max(1, state.style.size * viewport.scale)}px solid ${state.style.color}`; }
  ghost.style.pointerEvents = 'none';
  overlay.appendChild(ghost);

  function update(lx, ly) {
    const left = Math.min(startLx, lx), top = Math.min(startLy, ly);
    ghost.style.left = left + 'px';
    ghost.style.top = top + 'px';
    ghost.style.width = Math.abs(lx - startLx) + 'px';
    ghost.style.height = Math.abs(ly - startLy) + 'px';
  }
  function onMove(e2) {
    const lx = e2.clientX - rect.left, ly = e2.clientY - rect.top;
    update(lx, ly);
  }
  function onUp(e2) {
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
    const lx = e2.clientX - rect.left, ly = e2.clientY - rect.top;
    const p1 = viewport.convertToPdfPoint(lx, ly);
    ghost.remove();
    const x = Math.min(p0[0], p1[0]);
    const yTop = Math.max(p0[1], p1[1]);
    const width = Math.abs(p1[0] - p0[0]);
    const height = Math.abs(p1[1] - p0[1]);
    if (width < 3 || height < 3) return;
    pushUndo();
    entry.annotations.push({
      id: annotIdCounter++, type: kind, x, yTop, width, height,
      color: state.style.color, lineWidth: state.style.size
    });
    refreshOverlay(entry);
  }
  document.addEventListener('mousemove', onMove);
  document.addEventListener('mouseup', onUp);
}

function startFreehand(ev, entry, overlay) {
  ev.preventDefault();
  const pe = state.pageElements[entry.uid];
  const viewport = pe.viewport;
  const rect = pe.container.getBoundingClientRect();
  const svg = pe.svg;
  const points = [];

  function addPoint(e2) {
    const lx = e2.clientX - rect.left, ly = e2.clientY - rect.top;
    const p = viewport.convertToPdfPoint(lx, ly);
    points.push(p);
  }
  addPoint(ev);

  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('stroke', state.style.color);
  path.setAttribute('stroke-width', state.style.size * viewport.scale);
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.appendChild(path);

  function redraw() {
    const screenPts = points.map(p => viewport.convertToViewportPoint(p[0], p[1]));
    const d = screenPts.map((p, i) => (i === 0 ? 'M' : 'L') + p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' ');
    path.setAttribute('d', d);
  }
  redraw();

  function onMove(e2) { addPoint(e2); redraw(); }
  function onUp() {
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
    if (points.length < 2) { path.remove(); return; }
    pushUndo();
    entry.annotations.push({
      id: annotIdCounter++, type: 'draw', points,
      color: state.style.color, lineWidth: state.style.size
    });
    refreshOverlay(entry);
  }
  document.addEventListener('mousemove', onMove);
  document.addEventListener('mouseup', onUp);
}

async function pickAndInsertImage(entry, px, py) {
  const result = await window.pdfAPI.openImage();
  if (!result) return;
  const bytes = new Uint8Array(result.data);
  const ext = result.ext === '.jpg' || result.ext === '.jpeg' ? 'jpg' : 'png';
  const blob = new Blob([bytes], { type: ext === 'jpg' ? 'image/jpeg' : 'image/png' });
  const dataUrl = await blobToDataUrl(blob);
  const dims = await imageDims(dataUrl);

  const maxW = Math.min(entry.width * 0.6, 300);
  const width = Math.min(maxW, dims.w);
  const height = width * (dims.h / dims.w);

  pushUndo();
  entry.annotations.push({
    id: annotIdCounter++, type: 'image', x: px, yTop: py, width, height,
    dataUrl, imageFormat: ext, imageBytes: bytes
  });
  refreshOverlay(entry);
  state.tool = 'select';
  setActiveToolButton('select');
}

function blobToDataUrl(blob) {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.readAsDataURL(blob);
  });
}
function imageDims(dataUrl) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve({ w: img.naturalWidth, h: img.naturalHeight });
    img.src = dataUrl;
  });
}

// ---------------------------------------------------------------------
// Properties panel
// ---------------------------------------------------------------------
function findAnnotation(id) {
  for (const entry of state.pages) {
    const a = entry.annotations.find(x => x.id === id);
    if (a) return { entry, a };
  }
  return null;
}

function updatePropsPanel() {
  const panel = $('#props-panel');
  const content = $('#props-content');
  content.innerHTML = '';
  if (!state.selectedId) { panel.classList.add('hidden'); return; }
  const found = findAnnotation(state.selectedId);
  if (!found) { panel.classList.add('hidden'); return; }
  const { entry, a } = found;
  panel.classList.remove('hidden');

  if (a.type === 'text') {
    const sizeLabel = document.createElement('label');
    sizeLabel.textContent = 'Font size';
    const sizeInput = document.createElement('input');
    sizeInput.type = 'number'; sizeInput.min = 4; sizeInput.max = 200; sizeInput.value = a.fontSize;
    sizeInput.addEventListener('change', () => { pushUndo(); a.fontSize = Number(sizeInput.value) || a.fontSize; refreshOverlay(entry); });
    content.appendChild(sizeLabel); content.appendChild(sizeInput);
  }
  if (a.type !== 'image' && a.type !== 'draw') {
    const colorLabel = document.createElement('label');
    colorLabel.textContent = 'Color';
    const colorInput = document.createElement('input');
    colorInput.type = 'color'; colorInput.value = a.color;
    colorInput.addEventListener('input', () => { a.color = colorInput.value; refreshOverlay(entry); });
    colorInput.addEventListener('change', () => pushUndo());
    content.appendChild(colorLabel); content.appendChild(colorInput);
  }
  if (a.type === 'draw') {
    const colorLabel = document.createElement('label');
    colorLabel.textContent = 'Color';
    const colorInput = document.createElement('input');
    colorInput.type = 'color'; colorInput.value = a.color;
    colorInput.addEventListener('input', () => { a.color = colorInput.value; refreshOverlay(entry); });
    colorInput.addEventListener('change', () => pushUndo());
    content.appendChild(colorLabel); content.appendChild(colorInput);
  }

  const delBtn = document.createElement('button');
  delBtn.textContent = 'Delete';
  delBtn.addEventListener('click', () => deleteAnnotation(entry, a.id));
  content.appendChild(delBtn);
}

// ---------------------------------------------------------------------
// Save / export
// ---------------------------------------------------------------------
async function buildOutputPdf() {
  const outDoc = await PDFDocument.create();
  const font = await outDoc.embedFont(StandardFonts.Helvetica);
  const libDocCache = {};
  const imgCache = {};

  for (const entry of state.pages) {
    let newPage;
    if (entry.sourceId === 'blank') {
      newPage = outDoc.addPage([entry.width, entry.height]);
    } else {
      if (!libDocCache[entry.sourceId]) {
        libDocCache[entry.sourceId] = await PDFDocument.load(state.sources[entry.sourceId].bytes);
      }
      const srcDoc = libDocCache[entry.sourceId];
      const [copied] = await outDoc.copyPages(srcDoc, [entry.pageIndexInDoc]);
      outDoc.addPage(copied);
      newPage = copied;
    }

    const baseRotation = newPage.getRotation().angle;
    const total = ((baseRotation + entry.rotationDelta) % 360 + 360) % 360;
    newPage.setRotation(degrees(total));

    for (const a of entry.annotations) {
      if (a.type === 'text') {
        const lines = (a.text || '').split('\n');
        let y = a.yTop - a.fontSize * 0.85;
        for (const line of lines) {
          newPage.drawText(line, { x: a.x, y, size: a.fontSize, font, color: hexToRgbObj(a.color) });
          y -= a.fontSize * 1.25;
        }
      } else if (a.type === 'image') {
        const cacheKey = a.dataUrl;
        let img = imgCache[cacheKey];
        if (!img) {
          img = a.imageFormat === 'jpg' ? await outDoc.embedJpg(a.imageBytes) : await outDoc.embedPng(a.imageBytes);
          imgCache[cacheKey] = img;
        }
        newPage.drawImage(img, { x: a.x, y: a.yTop - a.height, width: a.width, height: a.height });
      } else if (a.type === 'rect') {
        newPage.drawRectangle({
          x: a.x, y: a.yTop - a.height, width: a.width, height: a.height,
          borderColor: hexToRgbObj(a.color), borderWidth: a.lineWidth
        });
      } else if (a.type === 'highlight') {
        newPage.drawRectangle({
          x: a.x, y: a.yTop - a.height, width: a.width, height: a.height,
          color: hexToRgbObj(a.color), opacity: 0.4
        });
      } else if (a.type === 'draw') {
        for (let i = 0; i < a.points.length - 1; i++) {
          newPage.drawLine({
            start: { x: a.points[i][0], y: a.points[i][1] },
            end: { x: a.points[i + 1][0], y: a.points[i + 1][1] },
            thickness: a.lineWidth, color: hexToRgbObj(a.color)
          });
        }
      }
    }
  }
  return outDoc.save();
}

async function saveAs() {
  if (!hasDoc()) return;
  const suggested = state.currentFilePath ? state.currentFilePath.split(/[\\/]/).pop() : 'document.pdf';
  const filePath = await window.pdfAPI.saveAs(suggested);
  if (!filePath) return;
  await doSave(filePath);
}

async function save() {
  if (!hasDoc()) return;
  if (!state.currentFilePath) return saveAs();
  await doSave(state.currentFilePath);
}

async function doSave(filePath) {
  setStatus('Saving...');
  try {
    const bytes = await buildOutputPdf();
    await window.pdfAPI.writeFile(filePath, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    state.currentFilePath = filePath;
    setStatus(`Saved to ${filePath.split(/[\\/]/).pop()}`);
  } catch (err) {
    console.error(err);
    window.pdfAPI.showError('Failed to save PDF', String(err.message || err));
    setStatus('');
  }
}

// ---------------------------------------------------------------------
// Toolbar / tool selection wiring
// ---------------------------------------------------------------------
function setActiveToolButton(tool) {
  document.querySelectorAll('.tool-btn').forEach(b => b.classList.toggle('active', b.dataset.tool === tool));
  $('#status-tool').textContent = 'Tool: ' + tool[0].toUpperCase() + tool.slice(1);
}

document.querySelectorAll('.tool-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    state.tool = btn.dataset.tool;
    setActiveToolButton(state.tool);
    if (state.tool !== 'select') selectAnnotation(null);
  });
});

$('#style-color').addEventListener('input', (e) => {
  state.style.color = e.target.value;
  const found = state.selectedId && findAnnotation(state.selectedId);
  if (found && found.a.type !== 'image') { found.a.color = e.target.value; refreshOverlay(found.entry); }
});
$('#style-size').addEventListener('input', (e) => {
  state.style.size = Number(e.target.value);
  $('#style-size-label').textContent = e.target.value;
});

$('#btn-open').addEventListener('click', openPdfFile);
$('#btn-open-empty').addEventListener('click', openPdfFile);
$('#btn-save').addEventListener('click', save);
$('#btn-saveas').addEventListener('click', saveAs);
$('#btn-insert-pdf').addEventListener('click', insertPdfFile);
$('#btn-add-page').addEventListener('click', addBlankPage);
$('#btn-delete-page').addEventListener('click', deleteActivePage);
$('#btn-rotate-left').addEventListener('click', () => rotateActivePage(-90));
$('#btn-rotate-right').addEventListener('click', () => rotateActivePage(90));
$('#btn-undo').addEventListener('click', undo);
$('#btn-redo').addEventListener('click', redo);

$('#btn-zoom-in').addEventListener('click', () => setZoom(state.zoom + 0.1));
$('#btn-zoom-out').addEventListener('click', () => setZoom(state.zoom - 0.1));
function setZoom(z) {
  state.zoom = Math.min(3, Math.max(0.25, z));
  $('#zoom-label').textContent = Math.round(state.zoom * 100) + '%';
  renderAll();
}

document.addEventListener('keydown', (e) => {
  const activeEl = document.activeElement;
  const typing = activeEl && (activeEl.isContentEditable);
  if (typing) return;
  if ((e.key === 'Delete' || e.key === 'Backspace') && state.selectedId) {
    const found = findAnnotation(state.selectedId);
    if (found) deleteAnnotation(found.entry, found.a.id);
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
  if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === 'y' || (e.shiftKey && e.key.toLowerCase() === 'z'))) { e.preventDefault(); redo(); }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); if (e.shiftKey) saveAs(); else save(); }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') { e.preventDefault(); openPdfFile(); }
});

// ---------------------------------------------------------------------
// Menu (from main process)
// ---------------------------------------------------------------------
window.pdfAPI.onMenu('menu:open', openPdfFile);
window.pdfAPI.onMenu('menu:insert', insertPdfFile);
window.pdfAPI.onMenu('menu:save', save);
window.pdfAPI.onMenu('menu:saveas', saveAs);
window.pdfAPI.onMenu('menu:print', () => window.print());
window.pdfAPI.onMenu('menu:undo', undo);
window.pdfAPI.onMenu('menu:redo', redo);
window.pdfAPI.onMenu('menu:delete-selection', () => {
  if (state.selectedId) { const f = findAnnotation(state.selectedId); if (f) deleteAnnotation(f.entry, f.a.id); }
});
window.pdfAPI.onMenu('menu:zoom-in', () => setZoom(state.zoom + 0.1));
window.pdfAPI.onMenu('menu:zoom-out', () => setZoom(state.zoom - 0.1));
window.pdfAPI.onMenu('menu:zoom-reset', () => setZoom(1));
window.pdfAPI.onMenu('menu:rotate-left', () => rotateActivePage(-90));
window.pdfAPI.onMenu('menu:rotate-right', () => rotateActivePage(90));
window.pdfAPI.onMenu('menu:delete-page', deleteActivePage);
window.pdfAPI.onMenu('menu:add-page', addBlankPage);

updateBodyState();
