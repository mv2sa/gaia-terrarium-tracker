export function init(ctx) { return ctx; }

export function bind(ctx) {
  const doc = ctx.deps.document;
  const input = doc.getElementById('file-input');
  const dropzone = doc.getElementById('timeline-upload-dropzone');
  const isBusy = () => dropzone?.dataset.uploading === 'true';
  if (input && !input.dataset.uploadBound) {
    input.dataset.uploadBound = 'true';
    input.addEventListener('change', () => {
      if (isBusy()) {
        input.value = '';
        return;
      }
      const files = Array.from(input.files || []);
      uploadFiles(ctx, files, dropzone).finally(() => { input.value = ''; });
    });
  }
  if (dropzone && !dropzone.dataset.uploadBound) {
    dropzone.dataset.uploadBound = 'true';
    bindUploadDropzone(ctx, dropzone, input, isBusy);
  }
}

// The dropzone is the single Timeline upload affordance: tap/click, or Enter/Space, opens the
// hidden picker, and dropped image files reuse the same uploadFiles path. While a batch is in
// flight the dropzone reports aria-busy and ignores duplicate activation.
function bindUploadDropzone(ctx, dropzone, input, isBusy = () => dropzone?.dataset.uploading === 'true') {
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
    const dropped = Array.from(event.dataTransfer?.files || []);
    const images = dropped.filter(file => file.type.startsWith('image/'));
    const skipped = dropped.length - images.length;
    if (skipped > 0) {
      ctx.actions.showToast(skipped === 1
        ? 'Only image files can be uploaded. 1 file was skipped.'
        : `Only image files can be uploaded. ${skipped} files were skipped.`, 'error');
    }
    if (images.length) uploadFiles(ctx, images, dropzone);
  });
}

function getUploadStatus(dropzone) {
  let status = dropzone?.ownerDocument?.getElementById('timeline-upload-status') ||
    dropzone?.parentElement?.querySelector('.upload-dropzone-status') ||
    dropzone?.querySelector('[role="status"]');
  if (!status && dropzone) {
    status = dropzone.ownerDocument.createElement('span');
    status.className = 'visually-hidden upload-dropzone-status';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.setAttribute('aria-atomic', 'true');
    if (dropzone.parentElement) {
      dropzone.parentElement.insertBefore(status, dropzone.nextSibling);
    } else {
      dropzone.appendChild(status);
    }
  }
  return status;
}

async function uploadFiles(ctx, files, dropzone) {
  if (!files.length) return;
  if (dropzone?.dataset.uploading === 'true') return;
  const request = ctx.deps.captureRequestContext(['terrarium']);
  const url = ctx.deps.apiPathForTerrarium('/api/upload', request.terrarium);
  const statusEl = getUploadStatus(dropzone);
  const progressText = dropzone?.querySelector('.upload-dropzone-text') || null;
  const idleText = progressText ? progressText.innerHTML : '';
  setUploading(dropzone, true);
  try {
    for (const [index, file] of files.entries()) {
      if (!ctx.deps.requestContextIsCurrent(request)) throw new Error('Upload context changed. Remaining photos were not uploaded; select them again in the intended enclosure.');
      // A batch belongs to the enclosure captured before its first request, not whichever
      // enclosure happens to be active when a preceding file finishes.
      const progressMessage = `Uploading ${index + 1} of ${files.length}…`;
      if (progressText) progressText.textContent = progressMessage;
      if (statusEl) statusEl.textContent = progressMessage;
      const body = new FormData();
      body.append('photo', file);
      body.append('lastModified', file.lastModified);
      const response = await fetch(url, { method: 'POST', body });
      if (!response.ok) throw new Error(`Could not upload ${file.name}.`);
    }
    ctx.actions.showToast('Photos uploaded. Originals are retained without analysis.', 'success');
  } catch (error) {
    ctx.actions.showToast(error.message, 'error');
  } finally {
    setUploading(dropzone, false);
    if (progressText) progressText.innerHTML = idleText;
    if (statusEl) statusEl.textContent = '';
    if (ctx.deps.requestContextIsCurrent(request)) {
      await ctx.actions.refreshTimeline();
    }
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
