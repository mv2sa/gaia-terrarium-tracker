import { escapeHtml, escapeAttr } from '../../domain/html-escape.js';

const PAGE_SIZE = 25;
let activeCtx;
let generation = 0;
let page = 0;
let cursors = [''];
let scope = null;

export function init(ctx) { activeCtx = ctx; }

function elements() {
  const doc = activeCtx.deps.document;
  return {
    section: doc.getElementById('historical-archive-section'),
    content: doc.getElementById('historical-archive-content'),
    status: doc.getElementById('historical-archive-status'),
    previous: doc.getElementById('archive-previous'),
    next: doc.getElementById('archive-next'),
    retry: doc.getElementById('archive-retry')
  };
}

export function setupArchiveControls() {
  const el = elements();
  if (!el.section || el.section.dataset.bound) return;
  el.section.dataset.bound = 'true';
  el.previous.addEventListener('click', () => loadArchivePage(page - 1));
  el.next.addEventListener('click', () => loadArchivePage(page + 1));
  el.retry.addEventListener('click', () => loadArchivePage(page));
  el.content.addEventListener('click', event => {
    // Cancel a stale link before navigation, including a role/scope change between renders.
    if (event.target.closest('a') && (scope !== activeCtx.state.activeTerrarium || activeCtx.deps.currentRole() !== 'owner' || activeCtx.state.demoModeActive === true)) event.preventDefault();
  });
  el.content.addEventListener('auxclick', event => {
    if (event.target.closest('a') && (scope !== activeCtx.state.activeTerrarium || activeCtx.deps.currentRole() !== 'owner' || activeCtx.state.demoModeActive === true)) event.preventDefault();
  });
}

export function resetArchive() {
  generation++;
  scope = null;
  page = 0;
  cursors = [''];
  const el = elements();
  if (!el.section) return;
  el.content.replaceChildren();
  el.status.textContent = '';
  el.previous.disabled = true;
  el.next.disabled = true;
  el.retry.hidden = true;
  el.content.setAttribute('aria-busy', 'false');
}

export async function loadArchivePage(targetPage = 0) {
  if (!Number.isInteger(targetPage) || targetPage < 0) return;
  const el = elements();
  if (!el.section) return;
  const terrarium = activeCtx.state.activeTerrarium;
  const owner = activeCtx.deps.currentRole() === 'owner' && activeCtx.state.demoModeActive !== true;
  el.section.hidden = !owner;
  if (!owner || !terrarium) { resetArchive(); return; }
  if (scope !== terrarium) { resetArchive(); scope = terrarium; if (targetPage !== 0) return; }
  if (!Number.isInteger(targetPage) || targetPage < 0 || cursors[targetPage] === undefined) return;
  const request = ++generation;
  const current = () => request === generation && terrarium === activeCtx.state.activeTerrarium && activeCtx.deps.currentRole() === 'owner' && activeCtx.state.demoModeActive !== true;
  el.content.replaceChildren();
  el.content.setAttribute('aria-busy', 'true');
  el.status.textContent = 'Loading historical files…';
  el.previous.disabled = true;
  el.next.disabled = true;
  el.retry.hidden = true;
  try {
    const params = new URLSearchParams({ terrarium, limit: String(PAGE_SIZE) });
    if (cursors[targetPage]) params.set('cursor', cursors[targetPage]);
    const response = await activeCtx.deps.fetch(`/api/archive?${params}`);
    if (!response.ok) throw new Error(response.status === 403 ? 'Only the Owner can download historical analysis files.' : 'Historical files could not be loaded. Please retry.');
    const data = await response.json();
    if (!current()) return;
    if (!Array.isArray(data.items) || data.items.length > PAGE_SIZE || data.items.some(item => !item || typeof item.id !== 'string' || !item.id || typeof item.filename !== 'string' || typeof item.kind !== 'string') || !(data.next_cursor === null || typeof data.next_cursor === 'string')) throw new Error('The archive catalogue response was incomplete. Please retry.');
    page = targetPage;
    cursors = cursors.slice(0, page + 1);
    if (data.next_cursor) cursors[page + 1] = data.next_cursor;
    el.content.innerHTML = data.items.length ? `<ul class="archive-catalogue">${data.items.map(item => {
      const params = new URLSearchParams({ terrarium, id: item.id });
      const size = Number.isSafeInteger(item.size_bytes) && item.size_bytes >= 0 ? `${item.size_bytes.toLocaleString()} bytes` : 'Size unavailable';
      return `<li><div><strong>${escapeHtml(item.filename)}</strong><span class="section-desc">${escapeHtml(item.kind)} · ${size}</span></div><a class="btn secondary small" href="/api/archive/download?${escapeAttr(params.toString())}" download aria-label="Download ${escapeAttr(item.filename)}">Download original</a></li>`;
    }).join('')}</ul>` : activeCtx.deps.renderEmptyState({ icon: '🗂️', title: 'No historical files', message: 'No archived analysis files are available for this enclosure.' });
    el.status.textContent = data.items.length ? `Page ${page + 1} · ${data.items.length} historical files` : 'No historical files for this enclosure.';
    el.previous.disabled = page === 0;
    el.next.disabled = !data.next_cursor;
    if (targetPage > 0) el.status.focus({ preventScroll: true });
  } catch (error) {
    if (!current()) return;
    el.content.innerHTML = activeCtx.deps.renderErrorState({ title: 'Archive unavailable', message: error.message });
    el.status.textContent = 'Historical files could not be loaded.';
    el.retry.hidden = false;
    page = targetPage;
  } finally {
    if (current()) el.content.setAttribute('aria-busy', 'false');
  }
}
