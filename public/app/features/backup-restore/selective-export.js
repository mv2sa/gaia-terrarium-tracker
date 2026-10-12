import { requirePorts } from '../../core/ports.js';
import { validateOptions, renderChoices, selectionSummary, exportProgress, limitFailureSummary } from './selective-view.js';
import { authoritySelectionValid, syncAuthorityChoice } from './sensor-authority-view.js';

const bindings = new WeakMap();

export function createSelectiveExportController(ctx, capabilities) {
  const ports = Object.freeze({ ...requirePorts('selective-backup', capabilities, ['fetch', 'currentRole', 'showToast', 'isRestoreActive', 'syncRestore', 'navigateProtectedProfile']), document: capabilities.document, window: capabilities.window });
  const d = ports.document;
  const el = Object.fromEntries(Object.entries({ root: 'backup-selective', enclosures: 'backup-enclosures', categories: 'backup-categories', status: 'backup-options-status', retry: 'backup-options-retry', summary: 'backup-selection-summary', limits: 'backup-size-limits', button: 'btn-download-backup', progress: 'backup-export-progress', choices: 'backup-selection-fields' }).map(([key, id]) => [key, d.getElementById(id)]));
  if (!el.root) return null;
  const model = ctx.state.selectiveBackup = { metadata: null, terrariums: new Set(), categories: new Set(), generation: 0, status: 'idle', operation: null, registry: null };
  let controller;
  let observer;
  let disposed = false;
  const allowed = () => !disposed && ctx.state.backupAvailabilityKnown === true && ctx.state.demoModeActive !== true && ports.currentRole() === 'owner';
  const current = generation => allowed() && generation === model.generation && model.registry === ctx.state.terrariumsRegistry;

  function render() {
    const busy = Boolean(ctx.state.dataProtectionBusy) || ports.isRestoreActive();
    el.button.disabled = !allowed() || !model.metadata || !model.terrariums.size || !authoritySelectionValid(model) || busy;
    el.choices.disabled = !model.metadata || busy;
    el.root.setAttribute('aria-busy', String(model.status === 'loading' || model.operation === 'export'));
    el.summary.textContent = selectionSummary(model);
    syncAuthorityChoice(el.categories, model);
    const empty = Boolean(model.metadata && (!model.terrariums.size || !authoritySelectionValid(model)));
    if (el.summary.classList.contains('backup-selection-empty') !== empty) el.summary.classList.toggle('backup-selection-empty', empty);
    const hideRetry = model.status !== 'error';
    if (el.retry.hidden !== hideRetry) el.retry.hidden = hideRetry;
    el.retry.disabled = busy;
  }

  function reset() {
    model.generation++;
    controller?.abort();
    model.metadata = null;
    model.status = 'idle';
    model.terrariums.clear(); model.categories.clear();
    model.registry = ctx.state.terrariumsRegistry;
    el.enclosures.replaceChildren(); el.categories.replaceChildren();
    el.limits.textContent = '';
    el.status.textContent = 'Loading backup choices…';
    if (model.operation === 'export') ctx.state.dataProtectionBusy = false;
    model.operation = null;
    el.button.textContent = 'Create & download backup';
    el.progress.hidden = true;
    render();
  }

  async function load() {
    if (!allowed() || model.status === 'loading' || ctx.state.dataProtectionBusy) return;
    reset();
    model.status = 'loading';
    const generation = model.generation;
    controller = new AbortController();
    render();
    try {
      const response = await ports.fetch('/api/backup/export/options', { cache: 'no-store', signal: controller.signal });
      if (!response.ok) throw new Error('Backup choices are unavailable. Retry to load the registered enclosures.');
      const data = validateOptions(await response.json());
      if (!current(generation)) return;
      model.metadata = data;
      model.terrariums = new Set(data.terrariums.map(t => t.id));
      model.categories = new Set(data.categories.filter(c => c.available && (c.mandatory || c.selected_by_default)).map(c => c.id));
      model.status = 'ready';
      renderChoices(el, model);
      el.status.textContent = data.terrariums.length ? 'Choose what travels with this backup.' : 'No registered enclosures or reference zones are available.';
      el.status.classList.remove('backup-status-error');
    } catch (error) {
      if (!current(generation)) return;
      model.status = 'error';
      el.status.textContent = error.message;
      el.status.classList.add('backup-status-error');
    } finally { if (current(generation)) render(); }
  }

  function sync() {
    if (!allowed() || model.registry !== ctx.state.terrariumsRegistry) {
      if (model.metadata || model.status !== 'idle' || model.operation) reset();
    }
    render();
    if (allowed() && model.status === 'idle' && el.root.getClientRects().length && !el.root.closest('[hidden]')) void load();
  }

  async function read(response) {
    const data = await response.json();
    if (!response.ok) throw Object.assign(new Error(data.error || 'Backup export could not be completed.'), { code: data.code, details: data.details });
    return data;
  }

  async function pause(signal) {
    await new Promise((resolve, reject) => {
      const abort = () => { clearTimeout(timer); reject(new DOMException('Stopped', 'AbortError')); };
      const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, 750);
      signal.addEventListener('abort', abort, { once: true });
    });
  }

  async function download(jobId, signal, generation) {
    const response = await ports.fetch(`/api/backup/export/jobs/${encodeURIComponent(jobId)}/download`, { signal });
    if (!response.ok) await read(response);
    const blob = await response.blob();
    if (!current(generation)) return;
    const url = ports.window.URL.createObjectURL(blob);
    const link = d.createElement('a');
    link.href = url;
    link.download = /filename="([^"]+)"/.exec(response.headers.get('content-disposition') || '')?.[1] || 'gaia-backup.zip';
    d.body.append(link); link.click(); link.remove();
    ports.window.URL.revokeObjectURL(url);
  }

  async function start() {
    render();
    if (el.button.disabled) return;
    const generation = model.generation;
    controller = new AbortController();
    const signal = controller.signal;
    model.operation = 'export'; ctx.state.dataProtectionBusy = true;
    el.progress.classList.remove('backup-status-error');
    el.progress.hidden = false; el.progress.textContent = 'Starting selected backup…';
    el.button.textContent = 'Preparing backup…'; render();
    ports.syncRestore();
    try {
      const response = await ports.fetch('/api/backup/export/jobs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ format_version: 2, terrariums: [...model.terrariums], categories: [...model.categories] }), signal });
      const data = await response.json();
      if (!current(generation)) return;
      if (!response.ok && !(response.status === 409 && data.active_job_id)) throw Object.assign(new Error(data.error || 'Backup could not be started.'), { code: data.code, details: data.details });
      let job = response.ok ? data : { job_id: data.active_job_id, status: 'running', phase: 'existing' };
      const attachedNotice = response.ok ? '' : 'Following the backup already in progress. Its selection may differ from these choices.\n';
      if (!job.job_id) throw new Error('The server did not return a backup job. Retry before downloading.');
      if (!response.ok) el.progress.textContent = 'Following the backup already in progress. Its selection may differ from these choices.';
      while (current(generation)) {
        if (job.status === 'failed' || job.phase === 'failed') throw Object.assign(new Error(job.error?.message || 'Backup export failed.'), { code: job.error?.code, details: job.error?.details });
        el.progress.textContent = attachedNotice + exportProgress(job);
        if (job.status === 'ready') break;
        await pause(signal);
        job = await read(await ports.fetch(`/api/backup/export/jobs/${encodeURIComponent(job.job_id)}`, { signal }));
      }
      if (!current(generation)) return;
      el.button.textContent = 'Downloading…';
      await download(job.job_id, signal, generation);
      if (!current(generation)) return;
      el.progress.textContent = attachedNotice + exportProgress(job, true);
      ports.showToast('Backup download started.', 'success');
    } catch (error) {
      if (!current(generation)) return;
      el.progress.textContent = error.code === 'BACKUP_V2_LIMIT_EXCEEDED'
        ? limitFailureSummary(error.details, model.metadata, model.categories)
        : `Backup unavailable. ${error.message} You can try creating the backup again.`;
      el.progress.classList.add('backup-status-error');
      ports.showToast('Backup could not be downloaded. Review the backup status.', 'error');
    } finally {
      if (current(generation)) {
        model.operation = null; ctx.state.dataProtectionBusy = false;
        el.button.textContent = 'Create & download backup'; render();
        ports.syncRestore();
      }
    }
  }

  function bind({ signal } = {}) {
    bindings.get(el.root)?.dispose();
    const binding = new AbortController();
    const options = { signal: binding.signal };
    el.retry.addEventListener('click', () => void load(), options);
    el.button.addEventListener('click', () => void start(), options);
    d.getElementById('backup-protected-profile-link')?.addEventListener('click', event => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      if (allowed() && !ctx.state.dataProtectionBusy) void ports.navigateProtectedProfile();
    }, options);
    el.choices.addEventListener('change', event => {
      const input = event.target;
      const tid = input.dataset.backupTerrarium;
      const cid = input.dataset.backupCategory;
      const set = tid ? model.terrariums : model.categories;
      if (!tid && (!cid || !model.metadata?.categories.some(c => c.id === cid && c.available && !c.mandatory))) return;
      if (input.checked) set.add(tid || cid); else set.delete(tid || cid);
      render();
    }, options);
    observer = new ports.window.MutationObserver(sync);
    observer.observe(d.getElementById('tab-settings') || el.root.parentElement, { attributes: true, attributeFilter: ['hidden', 'class'], subtree: true });
    const dispose = () => { reset(); disposed = true; binding.abort(); observer.disconnect(); bindings.delete(el.root); };
    bindings.set(el.root, { dispose });
    signal?.addEventListener('abort', dispose, { once: true });
    if (signal?.aborted) dispose(); else sync();
    return dispose;
  }
  return { bind, load, sync, reset, start, model };
}
