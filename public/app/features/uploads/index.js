import { registerUnloadGuard } from '../../core/unload-guard.js';

export function init(ctx) { return ctx; }

export function bind(ctx) {
  const doc = ctx.deps.document;
  const input = doc.getElementById('file-input');
  const dropzone = doc.getElementById('timeline-upload-dropzone');
  if (!dropzone || dropzone.dataset.uploadBound) return;
  const retry = doc.getElementById('timeline-upload-retry');
  const results = doc.getElementById('timeline-upload-results');
  const status = doc.getElementById('timeline-upload-status');
  const progress = dropzone.querySelector('.upload-dropzone-text');
  if (!retry || !results || !status || !progress) return;
  dropzone.dataset.uploadBound = 'true';
  const isBusy = () => dropzone.dataset.uploading === 'true';
  registerUnloadGuard('upload-batch', isBusy);
  const idle = Array.from(progress.childNodes);
  let batch;

  function start(files) {
    if (!files.length || isBusy()) return;
    batch = { request: ctx.deps.captureRequestContext(['terrarium']), items: files.map(classifyFile) };
    run(batch.items.filter(item => item.state === 'pending'));
  }

  async function run(queue) {
    const { request, items } = batch;
    const current = () => Boolean(request.terrarium) && ctx.deps.requestContextIsCurrent(request);
    const fromRetry = doc.activeElement === retry;
    setUploading(dropzone, true);
    retry.disabled = true;
    results.hidden = true;
    let sent = false;
    try {
      for (const [index, item] of queue.entries()) {
        if (!current()) break;
        const message = `Uploading ${index + 1} of ${queue.length}…`;
        progress.textContent = message;
        status.textContent = message;
        sent = true;
        item.state = await sendPhoto(ctx, request, item.file);
      }
    } finally {
      setUploading(dropzone, false);
      progress.replaceChildren(...idle);
      const inScope = current();
      for (const item of items) {
        if (item.state === 'pending') item.state = 'unsent';
        if (!inScope || item.state !== 'failed') item.file = null;
      }
      retry.disabled = false;
      retry.hidden = !items.some(item => item.file);
      renderResults(ctx, batch, results, status, inScope);
      if (fromRetry && (doc.activeElement === doc.body || doc.activeElement === retry)) {
        (retry.hidden ? dropzone : retry).focus();
      }
    }
    if (sent && current()) {
      try { await ctx.actions.refreshTimeline(); }
      catch { if (current()) ctx.actions.showToast('Could not refresh Timeline. Check it again before uploading more photos.', 'error'); }
    }
  }

  input?.addEventListener('change', () => {
    const files = Array.from(input.files || []);
    input.value = '';
    start(files);
  });
  retry.addEventListener('click', () => {
    if (!isBusy() && !retry.hidden) run(batch.items.filter(item => item.state === 'failed' && item.file));
  });
  bindUploadDropzone(dropzone, input, isBusy, start);
}

// The dropzone is the single Timeline upload affordance: tap/click, or Enter/Space, opens the
// hidden picker, and dropped files reuse the same batch path. While a batch is in
// flight the dropzone reports aria-busy and ignores duplicate activation.
function bindUploadDropzone(dropzone, input, isBusy, start) {
  let dragDepth = 0;
  const setDragOver = active => dropzone.classList.toggle('drag-over', active);
  const openPicker = () => { if (!isBusy()) input?.click(); };
  dropzone.addEventListener('click', openPicker);
  dropzone.addEventListener('keydown', event => {
    if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
      event.preventDefault();
      openPicker();
    }
  });
  dropzone.addEventListener('dragenter', event => {
    event.preventDefault();
    if (isBusy()) return;
    dragDepth += 1;
    setDragOver(true);
  });
  dropzone.addEventListener('dragover', event => {
    event.preventDefault();
    if (isBusy()) return;
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    setDragOver(true);
  });
  dropzone.addEventListener('dragleave', event => {
    event.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) setDragOver(false);
  });
  dropzone.addEventListener('drop', event => {
    event.preventDefault();
    dragDepth = 0;
    setDragOver(false);
    if (isBusy()) return;
    start(Array.from(event.dataTransfer?.files || []));
  });
}

function classifyFile(file) {
  let state = 'pending';
  if (file.type !== 'image/jpeg') state = 'unsupported';
  else if (file.size > 25 * 1024 * 1024) state = 'large';
  return { file, name: file.name, state };
}

async function sendPhoto(ctx, request, file) {
  try {
    const body = new FormData();
    body.append('photo', file);
    body.append('lastModified', file.lastModified);
    const url = ctx.deps.apiPathForTerrarium('/api/upload', request.terrarium);
    const response = await fetch(url, { method: 'POST', body });
    const receipt = await response.json();
    if (response.ok) return receipt?.success === true ? 'uploaded' : 'uncertain';
    if (response.status === 500 && receipt?.code === 'UPLOAD_HARD_LINK_UNAVAILABLE' && receipt.retryable === false) return 'storage';
    // Only an explicit pre-publication rejection makes a repeat POST safe.
    if (response.status === 500 && receipt?.code === 'UPLOAD_NOT_STORED' && receipt.retryable === true) return 'failed';
    if (response.status === 400 && receipt?.code === 'INVALID_JPEG') return 'unsupported';
    if (response.status === 413 && receipt?.code === 'UPLOAD_TOO_LARGE') return 'large';
    if (response.status >= 400 && response.status < 500) return 'rejected';
  } catch { /* A lost receipt can follow a successful commit. */ }
  return 'uncertain';
}

const labels = {
  uploaded: 'Uploaded', unsupported: 'Not JPEG', large: 'Too large', rejected: 'Rejected by server',
  failed: 'Failed to save', storage: 'Storage needs hard links', uncertain: 'Unconfirmed', unsent: 'Not sent'
};

function renderResults(ctx, { items, request }, results, status, inScope) {
  const count = state => items.filter(item => item.state === state).length;
  const uploaded = count('uploaded');
  const unsupported = count('unsupported');
  let summary = `Uploaded ${uploaded} of ${items.length}.`;
  if (unsupported) summary += unsupported === 1 ? ' One file was not JPEG.' : ` ${unsupported} files were not JPEG.`;
  if (count('large')) summary += ` Too large: ${count('large')}.`;
  if (count('rejected')) summary += ` Rejected: ${count('rejected')}.`;
  if (count('failed')) summary += ` Failed to save: ${count('failed')}.`;
  if (count('storage')) summary += ' Photo storage must allow hard links. Ask the Owner to check storage support and permissions.';
  if (count('uncertain')) summary += ` Unconfirmed: ${count('uncertain')}. Check Timeline before resending.`;
  if (count('unsent')) summary += ` Not sent: ${count('unsent')}.`;
  if (!inScope && (count('unsent') || count('failed'))) summary += ' Select unsent or failed photos again in the intended enclosure.';
  status.textContent = `${request.terrarium || 'No enclosure'}: ${summary}`;
  results.replaceChildren(...items.map(item => {
    const row = results.ownerDocument.createElement('li');
    row.textContent = `${item.name} — ${labels[item.state]}`;
    return row;
  }));
  results.hidden = false;
  if (!status.closest('#tab-timeline.active')) {
    ctx.actions.showToast(status.textContent, uploaded === items.length ? 'success' : 'error');
  }
}

function setUploading(dropzone, uploading) {
  if (!dropzone) return;
  if (uploading) {
    dropzone.dataset.uploading = 'true';
    dropzone.setAttribute('aria-busy', 'true');
  } else {
    dropzone.dataset.uploading = 'false';
    dropzone.removeAttribute('aria-busy');
  }
}
