'use strict';

const SOURCE = '../../brand/gaia/full.svg';
const SOURCE_LABEL = 'brand/gaia/full.svg';
const MANIFEST_URL = 'versions/manifest.json';
const VERSION_DIR = 'versions/';
const STORAGE_PREFIX = 'gaia-shape-review::' + SOURCE + '::';
const MIN_SCALE = 0.1;
const MAX_SCALE = 90;
const analysis = window.GaiaAnalysisUI;
const PALETTE_NAMES = {
  '#234E2A': 'Deep Green',
  '#336535': 'Mid Green',
  '#4A8C46': 'Highlight Green',
  '#648E60': 'Sage',
  '#9CBC95': 'Pale Sage',
  '#C1D9BD': 'Pale Green',
  '#E2F1E5': 'Mist Green',
  '#000000': 'Neutral / outline',
};

const state = {
  svg: null,
  shapes: [],          // numbered paths, index 0..N-1
  circles: [],         // non-clip circles, listed separately
  selected: null,
  hovered: null,
  scale: 1, tx: 0, ty: 0,
  labelsOn: false,
  anchorsOn: true,
  colorFilter: 'all',
  search: '',
  suspectsOnly: false,
  annotations: new Map(), // index -> { action, note }
  sourceSha: '',
  sourceLabel: SOURCE_LABEL,
  zoomOnSelect: true,
  mode: 'review',
  needsFit: false,
  manifest: null,
  versions: [],
  versionId: null,
  versionLabel: '',
};

const el = id => document.getElementById(id);
const viewport = el('viewport');
const stage = el('stage');
const overlay = el('overlay');

function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }
function hexNorm(v) { return (v || '').trim().toUpperCase(); }
function colorName(hex) { return PALETTE_NAMES[hexNorm(hex)] || hexNorm(hex) || '(none)'; }

async function sha256(text) {
  if (!(window.crypto && crypto.subtle && crypto.subtle.digest)) return 'unavailable (needs localhost/https)';
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

/* ---------------------------------------------------------------- loading */

function escHtml(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

function versionUrl(v) { return v && v.file ? VERSION_DIR + v.file : (v && v.url) || SOURCE; }

function versionSourceLabel(v) { return v && v.file ? VERSION_DIR + v.file : SOURCE_LABEL; }

async function boot() {
  if (!window.GaiaPathUtils || !analysis) {
    const message = 'Geometry helpers did not load. Reload this page with path-utils.js and analysis-ui.js available.';
    el('status').textContent = message;
    el('status').classList.add('count-bad');
    el('status').setAttribute('role', 'alert');
    el('detail').textContent = message;
    return;
  }
  await loadManifest();
  wireCanvas();   // once — pointer + toolbar + export bar
  wireModes();    // once — review/compare switch + version selector

  const first = state.versions.find(v => v.id === (state.manifest && state.manifest.current)) || state.versions[0];
  if (!first) { el('status').innerHTML = '<span class="count-bad">no versions in manifest</span>'; return; }
  await applyVersion(first.id);
}

async function loadManifest() {
  try {
    const res = await fetch(MANIFEST_URL, { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const m = await res.json();
    state.manifest = m;
    state.versions = (Array.isArray(m.versions) ? m.versions : []).filter(v => v && v.id && v.file);
    if (!state.versions.length) throw new Error('manifest lists no versions');
  } catch (error) {
    // Fallback: review the canonical brand source as a single pseudo-version.
    state.manifest = null;
    state.versions = [{ id: 'canonical', label: 'Canonical ' + SOURCE_LABEL, file: null, url: SOURCE }];
    el('status').innerHTML = '<span class="count-bad">manifest unavailable (' + escHtml(error.message) + ') — using ' + SOURCE_LABEL + '</span>';
  }
  buildVersionSelectors();
}

function buildVersionSelectors() {
  const options = state.versions
    .map(v => '<option value="' + escHtml(v.id) + '">' + escHtml(v.id + ' · ' + (v.label || v.id)) + '</option>')
    .join('');
  el('version-select').innerHTML = options;
  el('cmp-a-select').innerHTML = options;
  el('cmp-b-select').innerHTML = options;
  syncVersionSelectors();
}

function syncVersionSelectors() {
  if (state.versionId) el('version-select').value = state.versionId;
  if (CMP_A && CMP_A.versionId) el('cmp-a-select').value = CMP_A.versionId;
  if (CMP_B && CMP_B.versionId) el('cmp-b-select').value = CMP_B.versionId;
}

async function applyVersion(id) {
  const v = state.versions.find(x => x.id === id) || state.versions[0];
  if (!v) return;
  el('status').textContent = 'loading ' + v.id + '…';

  let text;
  try {
    const res = await fetch(versionUrl(v), { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    text = await res.text();
  } catch (error) {
    el('status').innerHTML = '<span class="count-bad">could not fetch ' + escHtml(versionUrl(v)) + ' · ' + escHtml(error.message) + '</span>';
    return;
  }

  state.versionId = v.id;
  state.versionLabel = v.label || v.id;
  state.sourceLabel = versionSourceLabel(v);
  await renderReview(text, v);
  syncVersionSelectors();
  el('status').textContent = 'ready';
}

async function renderReview(text, v) {
  state.sourceSha = await sha256(text);
  el('sha').textContent = state.sourceSha.slice(0, 16) + (state.sourceSha.length > 16 ? '…' : '');
  el('sha').title = state.sourceSha;
  el('src').textContent = state.sourceLabel;
  el('src').title = state.sourceLabel;
  el('version-pill').textContent = v.id + ' · ' + (v.label || v.id);
  el('version-pill').title = (v.sha256 || state.sourceSha);

  const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
  if (doc.querySelector('parsererror')) { el('status').innerHTML = '<span class="count-bad">SVG parse error</span>'; return; }
  const svg = document.importNode(doc.documentElement, true);
  svg.removeAttribute('width'); svg.removeAttribute('height');
  svg.setAttribute('width', '1024'); svg.setAttribute('height', '1024');
  state.svg = svg;

  // Reset per-version view state.
  state.selected = null; state.hovered = null;
  state.colorFilter = 'all';
  renderDetail(null);
  for (const node of labelPool.values()) node.remove();
  labelPool.clear();
  stage.innerHTML = '';

  const paths = [...svg.querySelectorAll('path')].filter(p => !p.closest('defs, clipPath'));
  paths.forEach((p, i) => { p.setAttribute('data-shape-index', String(i)); p.classList.add('gaia-review-shape'); });
  state.shapes = analysis.analyzeShapes(paths.map((p, i) => {
    const d = p.getAttribute('d') || '';
    return { index: i, kind: 'path', el: p, id: p.id || '', fill: p.getAttribute('fill') || '(none)', transform: p.getAttribute('transform') || '', d, dLen: d.length };
  }));

  const circles = [...svg.querySelectorAll('circle')].filter(c => !c.closest('defs, clipPath'));
  state.circles = circles.map((c, i) => ({
    index: 'c' + i, kind: 'circle', el: c, id: c.id || '',
    fill: c.getAttribute('fill') || '(none)', stroke: c.getAttribute('stroke') || '', r: c.getAttribute('r') || '',
  }));

  // Review overlay (hover/select outline + anchor handles), on top of all artwork.
  const ns = 'http://www.w3.org/2000/svg';
  const reviewOverlay = document.createElementNS(ns, 'g');
  reviewOverlay.setAttribute('id', 'gaia-review-overlay');
  reviewOverlay.setAttribute('pointer-events', 'none');
  reviewOverlay.innerHTML =
    '<path id="rev-hover" fill="none"/>' +
    '<path id="rev-select" fill="none"/>' +
    '<g id="rev-anchors"></g>';
  svg.appendChild(reviewOverlay);
  state.reviewOverlay = reviewOverlay;

  stage.appendChild(svg);

  const expected = Number(v && v.paths) || 280;
  const countOk = paths.length === expected;
  el('path-count').innerHTML = 'paths ' + paths.length + (countOk ? ' ✓' : ' ✗ (manifest ' + expected + ')');
  el('path-count').className = 'pill ' + (countOk ? 'count-ok' : 'count-bad');
  el('circle-count').textContent = 'circles ' + circles.length;
  const summary = analysis.analysisSummary(state.shapes);
  el('suspect-count').textContent = 'suspects ' + summary.suspectPaths;
  el('suspect-count').title = summary.totalFindings + ' advisory findings across ' + summary.suspectPaths + ' paths';

  buildLegend();
  buildList();
  loadAnnotations();
  applyFilters();
  if (state.mode === 'review') fit(); else state.needsFit = true;
}

function enterReview() {
  state.mode = 'review';
  document.body.classList.remove('mode-compare');
  el('mode-review').classList.add('active');
  el('mode-compare').classList.remove('active');
  if (state.needsFit) { state.needsFit = false; fit(); }
  scheduleOverlay();
}

function wireModes() {
  el('mode-review').addEventListener('click', enterReview);
  el('mode-compare').addEventListener('click', enterCompare);
  el('version-select').addEventListener('change', e => { applyVersion(e.target.value); });
}

/* ------------------------------------------------------------- transforms */

function applyTransform() {
  stage.style.transform = 'translate(' + state.tx + 'px,' + state.ty + 'px) scale(' + state.scale + ')';
  updateStrokes();
  drawAnchors();
  scheduleOverlay();
}

function fit() {
  const r = viewport.getBoundingClientRect();
  const s = clamp(Math.min(r.width, r.height) / 1024 * 0.94, MIN_SCALE, MAX_SCALE);
  state.scale = s;
  state.tx = (r.width - 1024 * s) / 2;
  state.ty = (r.height - 1024 * s) / 2;
  applyTransform();
}

function zoomAt(px, py, factor) {
  const s2 = clamp(state.scale * factor, MIN_SCALE, MAX_SCALE);
  const k = s2 / state.scale;
  state.tx = px - (px - state.tx) * k;
  state.ty = py - (py - state.ty) * k;
  state.scale = s2;
  applyTransform();
}

function zoomToShape(shape) {
  const vr = viewport.getBoundingClientRect();
  const rect = shape.el.getBoundingClientRect();
  if (!rect.width && !rect.height) return;
  const target = Math.min(vr.width, vr.height) * 0.45;
  const s2 = clamp(target / Math.max(rect.width, rect.height, 1), MIN_SCALE, MAX_SCALE);
  const cx = rect.left - vr.left + rect.width / 2;
  const cy = rect.top - vr.top + rect.height / 2;
  const px = (cx - state.tx) / state.scale;
  const py = (cy - state.ty) / state.scale;
  state.scale = s2;
  state.tx = vr.width / 2 - px * s2;
  state.ty = vr.height / 2 - py * s2;
  applyTransform();
}

/* --------------------------------------------------------- hover / select */

function outlineFor(id, shape, color) {
  const node = state.reviewOverlay.querySelector('#' + id);
  if (!shape) { node.setAttribute('d', ''); node.removeAttribute('transform'); node.style.display = 'none'; return; }
  node.style.display = '';
  if (shape.kind === 'path') {
    node.setAttribute('d', shape.d);
    const t = analysis.rootTransform(shape);
    if (t) node.setAttribute('transform', t); else node.removeAttribute('transform');
  } else {
    node.setAttribute('d', '');
  }
  node.setAttribute('stroke', color);
}

function updateStrokes() {
  const w = 1.5 / state.scale;
  const hov = state.reviewOverlay.querySelector('#rev-hover');
  const sel = state.reviewOverlay.querySelector('#rev-select');
  hov.setAttribute('stroke-width', String(w));
  sel.setAttribute('stroke-width', String(w * 1.4));
  const anchorLayer = state.reviewOverlay.querySelector('#rev-anchors');
  if (anchorLayer) anchorLayer.dataset.width = String(w);
}

function setHovered(shape) {
  if (state.hovered === shape) return;
  state.hovered = shape;
  outlineFor('rev-hover', shape, '#ff5cc8');
  if (shape) { setRowHover(shape.index, true); scheduleOverlay(); }
  [...document.querySelectorAll('.row.hovered')].forEach(r => {
    if (!shape || Number(r.dataset.index) !== shape.index) r.classList.remove('hovered');
  });
}

function setRowHover(index, on) {
  const row = document.querySelector('.row[data-index="' + index + '"]');
  if (row) row.classList.toggle('hovered', on);
}

// Select a shape. `opts.revealRow` scrolls the list so the row is visible
// (list clicks + keyboard stepping); canvas-originated selection leaves every
// scroll position untouched. `opts.zoom` re-frames the canvas (toggleable).
function select(index, opts) {
  const options = opts || {};
  const shape = state.shapes[index];
  if (!shape) return;
  state.selected = shape;
  outlineFor('rev-select', shape, '#45d0ff');
  [...document.querySelectorAll('.row.selected')].forEach(r => { r.classList.remove('selected'); r.setAttribute('aria-pressed', 'false'); });
  const row = document.querySelector('.row[data-index="' + index + '"]');
  if (row) {
    row.classList.add('selected');
    row.setAttribute('aria-pressed', 'true');
    if (options.revealRow) row.scrollIntoView({ block: 'nearest' });
  }
  renderDetail(shape);
  if (options.zoom !== false && state.zoomOnSelect) zoomToShape(shape);
  drawAnchors();
  scheduleOverlay();
}

/* --------------------------------------------------------------- anchors */

function drawAnchors() {
  if (!state.reviewOverlay) return;
  const layer = state.reviewOverlay.querySelector('#rev-anchors');
  analysis.drawGeometry(layer, state.selected, state.scale, state.anchorsOn);
}

/* ------------------------------------------------------ overlay (labels) */

const labelPool = new Map();
let overlayScheduled = false;
function scheduleOverlay() {
  if (overlayScheduled) return;
  overlayScheduled = true;
  requestAnimationFrame(() => { overlayScheduled = false; renderOverlay(); });
}

function renderOverlay() {
  const vr = viewport.getBoundingClientRect();
  const show = new Set();
  if (state.labelsOn) {
    for (const shape of state.shapes) {
      const r = shape.el.getBoundingClientRect();
      if (r.width >= 9 || r.height >= 9) show.add(shape.index);
    }
  }
  if (state.selected) show.add(state.selected.index);
  if (state.hovered) show.add(state.hovered.index);

  for (const shape of state.shapes) {
    const want = show.has(shape.index);
    let node = labelPool.get(shape.index);
    if (!want) { if (node) node.classList.add('hidden'); continue; }
    if (!node) {
      node = document.createElement('div');
      node.className = 'label';
      overlay.appendChild(node);
      labelPool.set(shape.index, node);
    }
    const r = shape.el.getBoundingClientRect();
    node.textContent = '#' + shape.index;
    node.style.transform = 'translate(' + (r.left - vr.left + r.width / 2) + 'px,' + (r.top - vr.top + r.height / 2) + 'px) translate(-50%,-50%)';
    node.classList.remove('hidden');
    node.classList.toggle('sel', state.selected === shape);
    node.classList.toggle('hover', state.hovered === shape);
  }
}

/* ------------------------------------------------------------------ list */

function buildLegend() {
  const counts = new Map();
  for (const s of state.shapes) counts.set(hexNorm(s.fill), (counts.get(hexNorm(s.fill)) || 0) + 1);
  const legend = el('legend');
  const chips = [['all', 'All', String(state.shapes.length)]];
  for (const [hex, n] of [...counts.entries()].sort((a, b) => b[1] - a[1])) chips.push([hex, colorName(hex), String(n)]);
  legend.innerHTML = '<div class="legend-title">' + state.shapes.length + ' paths · filter by fill</div><div class="chips"></div>';
  const wrap = legend.querySelector('.chips');
  for (const [key, name, n] of chips) {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.filter = key;
    b.innerHTML = (key === 'all' ? '' : analysis.swatchMarkup(key)) + escHtml(name) + ' <span style="opacity:.6">' + n + '</span>';
    if (key === state.colorFilter) b.classList.add('active');
    b.addEventListener('click', () => setColorFilter(key));
    wrap.appendChild(b);
  }
}

function setColorFilter(key) {
  state.colorFilter = key;
  applyFilters();
}

function applyFilters() {
  const key = state.colorFilter;
  for (const s of state.shapes) {
    const match = (key === 'all' || hexNorm(s.fill) === key) && (!state.suspectsOnly || s.findings.length > 0);
    s.el.style.opacity = match ? '' : '0.07';
    s.el.style.pointerEvents = match ? '' : 'none';
  }
  for (const c of state.circles) { c.el.style.opacity = key === 'all' && !state.suspectsOnly ? '' : '0.25'; }
  [...document.querySelectorAll('.legend button')].forEach(b => b.classList.toggle('active', b.dataset.filter === key));
  scheduleOverlay();
  updateListMarks();
}

function buildList() {
  const list = el('shape-list');
  list.innerHTML = '';
  const head1 = document.createElement('div');
  head1.className = 'group-head';
  head1.textContent = 'Paths · numbered 0–' + (state.shapes.length - 1) + ' (build-script index)';
  list.appendChild(head1);
  for (const shape of state.shapes) list.appendChild(rowFor(shape));
  const head2 = document.createElement('div');
  head2.className = 'group-head';
  head2.textContent = 'Circles · listed by id (not part of the path index)';
  list.appendChild(head2);
  for (const c of state.circles) list.appendChild(rowFor(c));
}

function rowFor(shape) {
  const row = document.createElement('div');
  row.className = 'row';
  row.dataset.index = shape.index;
  const swatch = analysis.swatchMarkup(hexNorm(shape.fill));
  row.innerHTML =
    '<span class="idx">' + (shape.kind === 'path' ? '#' + shape.index : shape.index) + '</span>' +
    '<span class="name">' + swatch + '<span class="txt' + (shape.id ? ' named' : '') + '">' + escHtml(shape.id || '(unnamed)') + '</span></span>' +
    '<span class="row-badges">' + (shape.findings && shape.findings.length ? '<span class="advisory-badge" title="Detector advisory, not a human annotation">suspect ' + shape.findings.length + '</span>' : '') +
    '<span class="mark"></span></span>';
  if (shape.kind === 'path') {
    row.tabIndex = 0;
    row.setAttribute('role', 'button');
    row.setAttribute('aria-pressed', 'false');
    row.setAttribute('aria-label', 'Review shape #' + shape.index + (shape.findings.length ? ', suspect geometry, ' + shape.findings.length + ' advisory findings' : ''));
    row.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(shape.index, { revealRow: true }); }
    });
  }
  row.addEventListener('click', () => { if (shape.kind === 'path') select(shape.index, { revealRow: true }); });
  row.addEventListener('mouseenter', () => { if (shape.kind === 'path') setHovered(shape); });
  row.addEventListener('mouseleave', () => setHovered(null));
  return row;
}

function updateListMarks() {
  let flagged = 0;
  for (const shape of state.shapes) {
    const row = document.querySelector('.row[data-index="' + shape.index + '"]');
    if (!row) continue;
    const a = state.annotations.get(shape.index);
    const isFlagged = a && (a.action !== 'ok' || (a.note || '').trim());
    row.classList.toggle('flagged', !!isFlagged);
    const intentional = a && a.action === 'intentional';
    row.classList.toggle('intentional', !!intentional);
    const mark = row.querySelector('.mark');
    mark.textContent = intentional ? 'keep' : isFlagged ? (a.action === 'delete' ? '✕' : '⚑') : '';
    mark.title = a ? 'Human annotation: ' + actionLabel(a.action) : 'No human annotation';
    row.setAttribute('aria-label', 'Review shape #' + shape.index + (shape.findings.length ? ', suspect geometry, ' + shape.findings.length + ' advisory findings' : '') + (isFlagged ? ', human annotation: ' + actionLabel(a.action) : ''));
    row.classList.toggle('hidden-by-filter', !matchesListFilters(shape));
    if (isFlagged) flagged++;
  }
  for (const circle of state.circles) {
    const row = document.querySelector('.row[data-index="' + circle.index + '"]');
    if (row) row.classList.toggle('hidden-by-filter', state.suspectsOnly);
  }
  el('flag-count').textContent = flagged + ' annotated';
  return flagged;
}

function matchesListFilters(shape) {
  const needle = state.search.trim().toLowerCase();
  const searchMatches = !needle || ('#' + shape.index).includes(needle) || (shape.id || '').toLowerCase().includes(needle);
  return searchMatches && (!state.suspectsOnly || shape.findings.length > 0) && (state.colorFilter === 'all' || hexNorm(shape.fill) === state.colorFilter);
}

/* ---------------------------------------------------------------- detail */

function renderDetail(shape) {
  const host = el('detail');
  if (!shape || shape.kind !== 'path') {
    host.innerHTML = '<div class="empty">Click a shape on the canvas or a row below to review it.</div>';
    return;
  }
  let bbox = { x: 0, y: 0, width: 0, height: 0 };
  try { const b = shape.el.getBBox(); bbox = { x: b.x, y: b.y, width: b.width, height: b.height }; } catch (_) {}
  const a = state.annotations.get(shape.index) || { action: 'ok', note: '' };
  const round = n => Math.round(n * 10) / 10;
  const actions = analysis.annotationActions;
  host.innerHTML =
    '<div class="detail-head"><span class="detail-index">#' + shape.index + '</span>' +
    '<span class="detail-id">' + escHtml(shape.id || '(unnamed)') + '</span></div>' +
    '<div class="kv">' +
      '<span>fill</span><span>' + analysis.swatchMarkup(hexNorm(shape.fill)) + ' <code>' + escHtml(hexNorm(shape.fill)) + '</code> ' + escHtml(colorName(shape.fill)) + '</span>' +
      '<span>d length</span><b>' + shape.dLen + '</b>' +
      '<span>local bbox</span><code>' + round(bbox.x) + ',' + round(bbox.y) + ' ' + round(bbox.width) + '×' + round(bbox.height) + '</code>' +
      '<span>transform</span><code>' + escHtml(shape.transform || '(none)') + '</code>' +
    '</div>' +
    '<div class="actions">' +
      '<button type="button" id="det-zoom">Zoom to shape</button>' +
      '<button type="button" id="det-copyd">Copy d</button>' +
    '</div>' +
    analysis.detailMarkup(shape) +
    '<div class="human-annotation"><label class="field" for="det-action">Human annotation</label>' +
    '<select id="det-action">' + actions.map(x => '<option value="' + x + '"' + (a.action === x ? ' selected' : '') + '>' + actionLabel(x) + '</option>').join('') + '</select>' +
    '<label class="sr-only" for="det-note">Review note</label><textarea id="det-note" placeholder="What should change or stay? e.g. \'loop is intentional; keep it\'"></textarea></div>' +
    '<div class="hint">Cyan dots: numbered anchors. Amber dots: cubic handles. Coral diamonds: advisory crossings. <kbd>↑</kbd>/<kbd>↓</kbd> step shapes.</div>';

  host.querySelector('#det-zoom').addEventListener('click', () => zoomToShape(shape));
  host.querySelector('#det-copyd').addEventListener('click', () => copyText(shape.d, 'path d copied'));
  const note = host.querySelector('#det-note');
  note.value = a.note || '';
  host.querySelector('#det-action').addEventListener('change', e => setAnnotation(shape.index, { action: e.target.value }));
  note.addEventListener('input', () => setAnnotation(shape.index, { note: note.value }));
}

function actionLabel(x) {
  return { ok: 'Ok — no change', intentional: 'Intentional — keep', fix: 'Fix geometry', delete: 'Delete shape', recolor: 'Recolor', merge: 'Merge / simplify', other: 'Other (see note)' }[x] || x;
}

/* ----------------------------------------------------------- annotations */

function storageKey() { return STORAGE_PREFIX + state.sourceSha; }

function setAnnotation(index, patch) {
  const cur = state.annotations.get(index) || { action: 'ok', note: '' };
  state.annotations.set(index, { ...cur, ...patch });
  saveAnnotations();
  updateListMarks();
}

function saveAnnotations() {
  // Persist decisions only. Analysis is regenerated from the source, not autosaved on each keystroke.
  try { localStorage.setItem(storageKey(), JSON.stringify({ shapes: annotationEntries() })); } catch (_) {}
}

function annotationEntries() {
  const out = {};
  for (const [index, a] of state.annotations) {
    if (a.action !== 'ok' || (a.note || '').trim()) out[index] = { action: a.action, note: a.note || '' };
  }
  return out;
}

function exportObject() {
  return {
    source: state.sourceLabel,
    sourceSha256: state.sourceSha,
    reviewedAt: new Date().toISOString(),
    totalPaths: state.shapes.length,
    analysis: analysis.analysisPayload(state.shapes),
    // `shapes` is the existing human-annotation contract, separate from detector findings.
    shapes: annotationEntries(),
  };
}

function loadAnnotations() {
  state.annotations = new Map();
  try {
    const raw = localStorage.getItem(storageKey());
    if (raw) {
      const parsed = JSON.parse(raw);
      for (const [index, value] of analysis.validateAnnotationEntries(parsed.shapes, state.shapes.length)) state.annotations.set(index, value);
    }
  } catch (_) {}
  updateListMarks();
}

function toMarkdown() {
  const rows = Object.entries(annotationEntries())
    .sort((a, b) => Number(a[0]) - Number(b[0]))
    .map(([index, a]) => {
      const s = state.shapes[Number(index)];
      if (!s) return '| #' + index + ' | (not in this version) | — | ' + a.action + ' | ' + a.note.replace(/\|/g, '\\|').replace(/\n/g, ' ') + ' |';
      return '| #' + index + ' | ' + (s.id || '(unnamed)') + ' | `' + hexNorm(s.fill) + '` | ' + a.action + ' | ' + a.note.replace(/\|/g, '\\|').replace(/\n/g, ' ') + ' |';
    });
  return [
    '# Gaia shape review handoff',
    '',
    '- Source: `' + state.sourceLabel + '`',
    '- SHA-256: `' + state.sourceSha + '`',
    '- Reviewed: ' + new Date().toISOString(),
    '- Human annotations: ' + rows.length + ' / ' + state.shapes.length,
    '',
    analysis.analysisMarkdown(state.shapes),
    '## Human annotations',
    '',
    '| Shape | id | fill | action | note |',
    '| --- | --- | --- | --- | --- |',
    ...(rows.length ? rows : ['| — | — | — | — | (no human annotations) |']),
    '',
  ].join('\n');
}

function copyText(text, message) {
  if (navigator.clipboard) navigator.clipboard.writeText(text).then(() => flash(message), () => flash('copy failed'));
  else flash('clipboard unavailable');
}

function flash(message) {
  const s = el('status');
  const prev = s.textContent;
  s.textContent = message;
  setTimeout(() => { s.textContent = prev; }, 1800);
}

function download(filename, text) {
  const blob = new Blob([text], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* --------------------------------------------------------------- compare */

let CMP_A = null, CMP_B = null;
let cmpViews = null;
const cmp = { built: false, loaded: false, ready: false, link: true, selection: null, alignment: null, blink: false, blinkSide: 'A', activeKey: 'A' };

function cmpPane(key) {
  const k = key.toLowerCase();
  return {
    key: key.toUpperCase(),
    versionId: null,
    shapes: [], circles: [],
    selected: null,
    scale: 1, tx: 0, ty: 0,
    root: el('cmp-' + k),
    viewport: el('cmp-' + k + '-viewport'),
    stage: el('cmp-' + k + '-stage'),
    overlay: el('cmp-' + k + '-overlay'),
    idEl: el('cmp-' + k + '-id'),
    metaEl: el('cmp-' + k + '-meta'),
    select: el('cmp-' + k + '-select'),
    overlayPath: null,
    warningLayer: null,
    selectionEl: el('cmp-' + k + '-selection'),
    loadState: 'idle', loadToken: 0, viewInitialized: false,
  };
}

function cmpBuildDom() {
  CMP_A = cmpPane('a');
  CMP_B = cmpPane('b');
  cmpViews = analysis.createCompareViews(cmp, [CMP_A, CMP_B], {
    grid: el('cmp-grid'), toggle: el('cmp-blink'), switch: el('cmp-blink-switch'),
    status: el('cmp-blink-status'), link: el('cmp-link'),
  }, cmpDirect, cmpFit);
  for (const pane of [CMP_A, CMP_B]) cmpWirePane(pane);
  el('cmp-link').addEventListener('change', e => {
    cmp.link = e.target.checked;
    if (cmp.link && cmp.ready) cmpApply(CMP_A); // snap B onto A when re-linking
  });
  el('cmp-fit').addEventListener('click', () => { cmpFit(CMP_A); cmpFit(CMP_B); });
  el('cmp-blink').addEventListener('click', () => cmpSetBlink(!cmp.blink));
  el('cmp-blink-switch').addEventListener('click', () => {
    cmp.blinkSide = cmp.blinkSide === 'A' ? 'B' : 'A';
    cmp.activeKey = cmp.blinkSide;
    cmpUpdateBlink();
  });
  for (const pane of [CMP_A, CMP_B]) {
    const k = pane.key.toLowerCase();
    el('cmp-' + k + '-fit').addEventListener('click', () => cmpFit(pane));
    el('cmp-' + k + '-in').addEventListener('click', () => { const r = pane.viewport.getBoundingClientRect(); cmpZoomAt(pane, r.width / 2, r.height / 2, 1.35); });
    el('cmp-' + k + '-out').addEventListener('click', () => { const r = pane.viewport.getBoundingClientRect(); cmpZoomAt(pane, r.width / 2, r.height / 2, 1 / 1.35); });
    pane.select.addEventListener('change', e => { cmpLoad(pane, e.target.value); });
  }
  cmp.built = true;
}

function cmpDirect(pane) {
  pane.stage.style.transform = 'translate(' + pane.tx + 'px,' + pane.ty + 'px) scale(' + pane.scale + ')';
  if (pane.overlayPath) pane.overlayPath.setAttribute('stroke-width', String(1.5 / pane.scale));
  if (pane.warningLayer) analysis.drawGeometry(pane.warningLayer, pane.shapes[pane.selected], pane.scale, false);
}

// Manual switching only: no timer, transition, or flashing animation, including reduced motion.
function cmpUpdateBlink() { cmpViews.updateBlink(); }
function cmpSetBlink(on) { cmpViews.setBlink(on); }
function cmpApply(pane) { cmpViews.apply(pane); }

function cmpFit(pane) {
  const r = pane.viewport.getBoundingClientRect();
  if (!(Number.isFinite(r.width) && Number.isFinite(r.height) && r.width > 0 && r.height > 0)) return false;
  const s = clamp(Math.min(r.width, r.height) / 1024 * 0.92, MIN_SCALE, MAX_SCALE);
  pane.scale = s;
  pane.tx = (r.width - 1024 * s) / 2;
  pane.ty = (r.height - 1024 * s) / 2;
  pane.viewInitialized = true;
  cmpApply(pane);
  return true;
}

function cmpZoomAt(pane, px, py, factor) {
  const s2 = clamp(pane.scale * factor, MIN_SCALE, MAX_SCALE);
  const k = s2 / pane.scale;
  pane.tx = px - (px - pane.tx) * k;
  pane.ty = py - (py - pane.ty) * k;
  pane.scale = s2;
  cmpApply(pane);
}

async function cmpLoad(pane, versionId) {
  const v = state.versions.find(x => x.id === versionId);
  if (!v) return;
  const token = ++pane.loadToken;
  pane.loadState = 'loading';
  cmp.ready = false;
  cmp.alignment = null;
  cmpClearSelection();
  pane.stage.replaceChildren();
  pane.shapes = [];
  pane.overlayPath = null;
  pane.warningLayer = null;
  pane.versionId = versionId;
  pane.select.value = versionId;
  pane.root.dataset.version = versionId;
  pane.idEl.textContent = v.id + ' · ' + (v.label || v.id);
  pane.idEl.title = pane.idEl.textContent;
  pane.metaEl.textContent = 'loading…';
  el('cmp-note').textContent = 'Loading comparison…';
  cmpUpdateBlink();

  let text;
  try {
    const res = await fetch(versionUrl(v), { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    text = await res.text();
  } catch (_) {
    if (token !== pane.loadToken) return;
    pane.loadState = 'failed';
    pane.shapes = [];
    pane.stage.innerHTML = '';
    pane.metaEl.textContent = 'load failed';
    el('cmp-note').textContent = 'Comparison unavailable: ' + pane.key + ' did not load. Choose a version to retry.';
    return;
  }
  if (token !== pane.loadToken) return;

  const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
  if (doc.querySelector('parsererror')) {
    pane.loadState = 'failed'; pane.shapes = []; pane.stage.innerHTML = '';
    pane.metaEl.textContent = 'parse error';
    el('cmp-note').textContent = 'Comparison unavailable: ' + pane.key + ' has an SVG parse error.';
    return;
  }
  const svg = document.importNode(doc.documentElement, true);
  svg.removeAttribute('width'); svg.removeAttribute('height');
  svg.setAttribute('width', '1024'); svg.setAttribute('height', '1024');

  const paths = [...svg.querySelectorAll('path')].filter(p => !p.closest('defs, clipPath'));
  paths.forEach((p, i) => p.setAttribute('data-cmp-index', String(i)));
  const circles = [...svg.querySelectorAll('circle')].filter(c => !c.closest('defs, clipPath'));

  const ns = 'http://www.w3.org/2000/svg';
  const g = document.createElementNS(ns, 'g');
  g.setAttribute('pointer-events', 'none');
  const outline = document.createElementNS(ns, 'path');
  outline.setAttribute('fill', 'none');
  outline.setAttribute('stroke', '#45d0ff');
  outline.setAttribute('stroke-width', '1.5');
  g.appendChild(outline);
  const warnings = document.createElementNS(ns, 'g');
  g.appendChild(warnings);
  svg.appendChild(g);

  pane.stage.innerHTML = '';
  pane.stage.appendChild(svg);
  pane.overlayPath = outline;
  pane.warningLayer = warnings;
  pane.shapes = analysis.analyzeShapes(paths.map((p, i) => ({ index: i, el: p, id: p.id || '', fill: p.getAttribute('fill') || '(none)', transform: p.getAttribute('transform') || '', d: p.getAttribute('d') || '' })));
  pane.circles = circles;
  pane.selected = null;
  outline.setAttribute('d', '');

  const sha = (v.sha256 || '').slice(0, 10);
  pane.metaEl.textContent = paths.length + ' paths · suspects ' + analysis.analysisSummary(pane.shapes).suspectPaths + (sha ? ' · sha ' + sha : '');
  pane.metaEl.title = pane.metaEl.textContent;

  pane.loadState = 'ready';
  cmpRefreshAlignment();
}

function cmpRefreshAlignment() {
  if (CMP_A.loadState !== 'ready' || CMP_B.loadState !== 'ready') { cmpViews.resize(); return; }
  cmp.alignment = analysis.buildAlignment(CMP_A.shapes, CMP_B.shapes);
  cmp.ready = true;
  // Loading never fits an existing view. Re-link only after both panes are ready,
  // using the most recently inspected pane (including interaction during loading).
  cmpViews.resize();
  el('cmp-note').textContent = cmp.alignment.matches.length + ' aligned · ' + cmp.alignment.deletions.length + ' deleted · ' + cmp.alignment.additions.length + ' added. Pick a shape on either side.';
  syncVersionSelectors();
  cmpUpdateBlink();
}

function cmpClearSelection() {
  cmp.selection = null;
  for (const pane of [CMP_A, CMP_B]) {
    if (!pane) continue;
    pane.selected = null;
    if (pane.overlayPath) pane.overlayPath.setAttribute('d', '');
    if (pane.warningLayer) pane.warningLayer.replaceChildren();
    pane.selectionEl.textContent = 'No shape selected';
  }
  const note = el('cmp-note');
  if (note) note.textContent = 'Pick a shape on either side to compare it.';
}

function cmpSelect(index, origin) {
  if (!cmp.ready || !cmp.alignment) return;
  const from = origin || CMP_A;
  cmp.activeKey = from.key;
  const pair = (from === CMP_A ? cmp.alignment.byA : cmp.alignment.byB).get(index);
  if (!pair) return;
  cmp.selection = pair;
  for (const pane of [CMP_A, CMP_B]) {
    if (!pane || !pane.overlayPath) continue;
    const trueIndex = pane === CMP_A ? pair.aIndex : pair.bIndex;
    pane.selected = trueIndex;
    const s = trueIndex === null ? null : pane.shapes[trueIndex];
    pane.selectionEl.textContent = s ? '#' + trueIndex + ' · ' + (s.id || '(unnamed)') : 'Not present · ' + (pane === CMP_A ? 'added in B' : 'deleted from A');
    if (s) {
      pane.overlayPath.setAttribute('d', s.d);
      const t = analysis.rootTransform(s);
      if (t) pane.overlayPath.setAttribute('transform', t); else pane.overlayPath.removeAttribute('transform');
      pane.overlayPath.setAttribute('stroke-width', String(1.5 / pane.scale));
    } else {
      pane.overlayPath.setAttribute('d', '');
    }
    analysis.drawGeometry(pane.warningLayer, s, pane.scale, false);
  }
  const note = el('cmp-note');
  note.innerHTML = analysis.compareMarkup(pair, CMP_A.versionId, CMP_B.versionId);
}

function cmpWirePane(pane) {
  const vp = pane.viewport;
  let dragging = false, moved = false, suppressClick = false, last = { x: 0, y: 0 };
  const pointers = new Map();
  let pinch = null;
  let downShape = null;

  function beginPinch() {
    const [a, b] = [...pointers.values()];
    const r = vp.getBoundingClientRect();
    pinch = {
      dist: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
      cx: (a.x + b.x) / 2 - r.left, cy: (a.y + b.y) / 2 - r.top,
      scale: pane.scale, tx: pane.tx, ty: pane.ty,
    };
    dragging = false; moved = true;
    vp.classList.remove('dragging');
  }

  vp.addEventListener('pointerdown', e => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    cmp.activeKey = pane.key;
    downShape = (e.target.closest && e.target.closest('path[data-cmp-index]')) || null;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try { vp.setPointerCapture(e.pointerId); } catch (_) {}
    if (pointers.size === 2) { beginPinch(); return; }
    if (pointers.size > 2) return;
    dragging = true; moved = false; last = { x: e.clientX, y: e.clientY };
    vp.classList.add('dragging');
  });
  vp.addEventListener('pointermove', e => {
    if (pointers.has(e.pointerId)) pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && pointers.size >= 2) {
      const [a, b] = [...pointers.values()];
      const r = vp.getBoundingClientRect();
      const cx = (a.x + b.x) / 2 - r.left, cy = (a.y + b.y) / 2 - r.top;
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      const s2 = clamp(pinch.scale * (dist / pinch.dist), MIN_SCALE, MAX_SCALE);
      const k = s2 / pinch.scale;
      pane.scale = s2;
      pane.tx = cx - (pinch.cx - pinch.tx) * k;
      pane.ty = cy - (pinch.cy - pinch.ty) * k;
      cmpApply(pane);
      return;
    }
    if (!dragging) return;
    const dx = e.clientX - last.x, dy = e.clientY - last.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) moved = true;
    last = { x: e.clientX, y: e.clientY };
    pane.tx += dx; pane.ty += dy;
    cmpApply(pane);
  });
  function endPointer(e) {
    pointers.delete(e.pointerId);
    try { vp.releasePointerCapture(e.pointerId); } catch (_) {}
    if (pointers.size === 1) {
      pinch = null;
      const p = [...pointers.values()][0];
      last = { x: p.x, y: p.y };
      dragging = true;
      return;
    }
    if (pointers.size === 0) {
      pinch = null; dragging = false; vp.classList.remove('dragging');
      if (moved) suppressClick = true;
    }
  }
  vp.addEventListener('pointerup', endPointer);
  vp.addEventListener('pointercancel', endPointer);
  vp.addEventListener('click', e => {
    if (suppressClick) { suppressClick = false; downShape = null; return; }
    const t = (e.target.closest && e.target.closest('path[data-cmp-index]')) || downShape;
    downShape = null;
    if (t) cmpSelect(Number(t.dataset.cmpIndex), pane);
  });
  vp.addEventListener('wheel', e => {
    e.preventDefault();
    const r = vp.getBoundingClientRect();
    cmpZoomAt(pane, e.clientX - r.left, e.clientY - r.top, Math.exp(-e.deltaY * 0.0015));
  }, { passive: false });
}

function defaultCompareIds() {
  return analysis.defaultCompareIds(state.versions, state.manifest && state.manifest.current);
}

async function enterCompare() {
  state.mode = 'compare';
  document.body.classList.add('mode-compare');
  el('mode-compare').classList.add('active');
  el('mode-review').classList.remove('active');
  if (!cmp.built) cmpBuildDom();
  await new Promise(r => requestAnimationFrame(r));

  if (!cmp.loaded) {
    cmp.loaded = true; // guard against a second entry racing the first
    const ids = defaultCompareIds();
    await Promise.all([cmpLoad(CMP_A, ids.a), cmpLoad(CMP_B, ids.b)]);
  }
  syncVersionSelectors();
  cmpViews.resize();
}

/* ------------------------------------------------------------- interaction */

function wireCanvas() {
  const vp = viewport;
  let dragging = false, moved = false, last = { x: 0, y: 0 }, suppressClick = false;
  const activePointers = new Map(); // pointerId -> { x, y }
  let pinch = null;                 // { dist, cx, cy, scale, tx, ty }
  let downShape = null;             // shape hit on pointerdown (pointer capture retargets click)

  function beginPinch() {
    const [a, b] = [...activePointers.values()];
    const r = vp.getBoundingClientRect();
    pinch = {
      dist: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
      cx: (a.x + b.x) / 2 - r.left,
      cy: (a.y + b.y) / 2 - r.top,
      scale: state.scale, tx: state.tx, ty: state.ty,
    };
    dragging = false; moved = true;
    vp.classList.remove('dragging');
  }

  vp.addEventListener('pointerdown', e => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    downShape = (e.target.closest && e.target.closest('path[data-shape-index]')) || null;
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try { vp.setPointerCapture(e.pointerId); } catch (_) {}
    if (activePointers.size === 2) { beginPinch(); return; }
    if (activePointers.size > 2) return;
    dragging = true; moved = false; last = { x: e.clientX, y: e.clientY };
    vp.classList.add('dragging');
  });
  vp.addEventListener('pointermove', e => {
    if (activePointers.has(e.pointerId)) activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    // Two-pointer pinch zoom (anchored on the gesture midpoint).
    if (pinch && activePointers.size >= 2) {
      const [a, b] = [...activePointers.values()];
      const r = vp.getBoundingClientRect();
      const cx = (a.x + b.x) / 2 - r.left, cy = (a.y + b.y) / 2 - r.top;
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      const s2 = clamp(pinch.scale * (dist / pinch.dist), MIN_SCALE, MAX_SCALE);
      const k = s2 / pinch.scale;
      state.scale = s2;
      state.tx = cx - (pinch.cx - pinch.tx) * k;
      state.ty = cy - (pinch.cy - pinch.ty) * k;
      applyTransform();
      return;
    }

    if (!dragging) {
      if (e.pointerType === 'mouse') {
        const t = e.target.closest && e.target.closest('path[data-shape-index]');
        setHovered(t ? state.shapes[Number(t.dataset.shapeIndex)] : null);
      }
      return;
    }
    const dx = e.clientX - last.x, dy = e.clientY - last.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) moved = true;
    last = { x: e.clientX, y: e.clientY };
    state.tx += dx; state.ty += dy;
    applyTransform();
  });
  function endPointer(e) {
    activePointers.delete(e.pointerId);
    try { vp.releasePointerCapture(e.pointerId); } catch (_) {}
    if (activePointers.size === 1) {
      // Dropped from pinch to a single finger: keep panning without a jump.
      pinch = null;
      const p = [...activePointers.values()][0];
      last = { x: p.x, y: p.y };
      dragging = true;
      return;
    }
    if (activePointers.size === 0) {
      pinch = null;
      dragging = false; vp.classList.remove('dragging');
      if (moved) suppressClick = true;
    }
  }
  vp.addEventListener('pointerup', endPointer);
  vp.addEventListener('pointercancel', endPointer);
  vp.addEventListener('click', e => {
    if (suppressClick) { suppressClick = false; downShape = null; return; }
    const t = (e.target.closest && e.target.closest('path[data-shape-index]')) || downShape;
    downShape = null;
    if (t) select(Number(t.dataset.shapeIndex));
  });
  vp.addEventListener('wheel', e => {
    e.preventDefault();
    const r = vp.getBoundingClientRect();
    zoomAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-e.deltaY * 0.0015));
  }, { passive: false });

  el('btn-fit').addEventListener('click', fit);
  el('btn-100').addEventListener('click', () => { const r = vp.getBoundingClientRect(); state.scale = 1; state.tx = (r.width - 1024) / 2; state.ty = (r.height - 1024) / 2; applyTransform(); });
  el('btn-in').addEventListener('click', () => { const r = vp.getBoundingClientRect(); zoomAt(r.width / 2, r.height / 2, 1.35); });
  el('btn-out').addEventListener('click', () => { const r = vp.getBoundingClientRect(); zoomAt(r.width / 2, r.height / 2, 1 / 1.35); });
  el('btn-labels').addEventListener('click', () => { state.labelsOn = !state.labelsOn; el('btn-labels').classList.toggle('active', state.labelsOn); scheduleOverlay(); });
  el('btn-anchors').addEventListener('click', () => { state.anchorsOn = !state.anchorsOn; el('btn-anchors').classList.toggle('active', state.anchorsOn); drawAnchors(); });
  el('btn-zoom-select').addEventListener('click', () => { state.zoomOnSelect = !state.zoomOnSelect; el('btn-zoom-select').classList.toggle('active', state.zoomOnSelect); });
  el('btn-prev').addEventListener('click', () => step(-1));
  el('btn-next').addEventListener('click', () => step(1));

  el('search').addEventListener('input', e => { state.search = e.target.value; updateListMarks(); });
  el('btn-suspects').addEventListener('click', () => {
    state.suspectsOnly = !state.suspectsOnly;
    el('btn-suspects').setAttribute('aria-pressed', String(state.suspectsOnly));
    applyFilters();
  });

  document.addEventListener('keydown', e => {
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) return;
    if (document.activeElement.closest('.finding-list')) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); step(1); }
    if (e.key === 'ArrowUp') { e.preventDefault(); step(-1); }
    if (e.key === 'f') { if (state.mode === 'compare') { cmpFit(CMP_A); cmpFit(CMP_B); } else fit(); }
  });

  window.addEventListener('resize', () => {
    scheduleOverlay();
    if (state.mode === 'compare' && cmpViews) cmpViews.resize();
  });

  const exportBar = document.createElement('div');
  exportBar.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;padding:9px 12px;border-top:1px solid var(--line);';
  exportBar.innerHTML =
    '<button type="button" id="btn-export">Export JSON</button>' +
    '<button type="button" id="btn-copyjson">Copy JSON</button>' +
    '<button type="button" id="btn-copymd">Copy Markdown</button>' +
    '<button type="button" id="btn-import">Import JSON</button>' +
    '<input type="file" id="file-import" accept="application/json,.json" class="sr-only">';
  el('sidebar').appendChild(exportBar);
  el('btn-export').addEventListener('click', () => download('gaia-shape-corrections.json', JSON.stringify(exportObject(), null, 2)));
  el('btn-copyjson').addEventListener('click', () => copyText(JSON.stringify(exportObject(), null, 2), 'JSON copied'));
  el('btn-copymd').addEventListener('click', () => copyText(toMarkdown(), 'Markdown copied'));
  el('btn-import').addEventListener('click', () => el('file-import').click());
  el('file-import').addEventListener('change', async e => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      const entries = analysis.validateAnnotationImport(parsed, {
        source: state.sourceLabel, sourceSha256: state.sourceSha, totalPaths: state.shapes.length,
      });
      for (const [index, value] of entries) state.annotations.set(index, value);
      saveAnnotations(); updateListMarks();
      if (state.selected) renderDetail(state.selected);
      el('status').classList.remove('count-bad');
      el('status').setAttribute('role', 'status');
      el('status').textContent = 'Imported ' + entries.length + ' annotations.';
    } catch (err) {
      el('status').classList.add('count-bad');
      el('status').setAttribute('role', 'alert');
      el('status').textContent = 'Import rejected: ' + err.message;
    }
    e.target.value = '';
  });
}

function step(delta) {
  if (state.mode === 'compare') {
    if (!cmp.ready) return;
    const pairs = cmp.alignment.pairs;
    const nextPair = pairs[clamp(pairs.indexOf(cmp.selection) + delta, 0, pairs.length - 1)];
    if (nextPair) cmpSelect(nextPair.aIndex === null ? nextPair.bIndex : nextPair.aIndex, nextPair.aIndex === null ? CMP_B : CMP_A);
    return;
  }
  const visible = state.shapes.filter(matchesListFilters);
  const current = visible.indexOf(state.selected);
  const next = visible[clamp(current + delta, 0, visible.length - 1)];
  if (next) select(next.index, { revealRow: true });
}

boot();
