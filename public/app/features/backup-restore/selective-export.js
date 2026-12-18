import { requirePorts } from '../../core/ports.js';
import { validateOptions, renderChoices, selectionSummary, exportProgress, limitFailureSummary } from './selective-view.js';
import { authoritySelectionValid, syncAuthorityChoice } from './sensor-authority-view.js';
import { validateDestinationSource } from './destinations-view.js';

const bindings = new WeakMap();

function safeExportError(code, status) {
  if (status === 401 || status === 403) return 'Your Owner session or permission changed. Sign in again before creating a backup.';
  if (status === 429) return 'The backup service is receiving too many requests. Wait before trying again.';
  if (code === 'BACKUP_V2_LIMIT_EXCEEDED') return 'This selection exceeds the archive limits. Review the selected scope and create smaller archives.';
  if (code === 'BACKUP_EXPORT_DISK_FULL') return 'There is not enough free space to complete this backup. No plaintext fallback was attempted.';
  if (code === 'BACKUP_KEY_SELECTION_UNAVAILABLE') return 'The selected managed key is unavailable. Refresh key status; no plaintext fallback was attempted.';
  if (code === 'BACKUP_KEY_MANAGEMENT_UNAVAILABLE') return 'Managed encryption is unavailable on this installation. No plaintext fallback was attempted.';
  return 'The backup could not be completed. Refresh status before trying again; no plaintext fallback was attempted.';
}

function safeJobError(job) {
  const code = typeof job?.error?.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(job.error.code) ? job.error.code : '';
  return job?.error ? { code, message: safeExportError(code, job.error.status) } : undefined;
}

function sameSelection(actual, expected) {
  if (!Array.isArray(actual) || !Array.isArray(expected) || actual.length !== expected.length) return false;
  const expectedSet = new Set(expected);
  return expectedSet.size === expected.length && actual.every(value => expectedSet.has(value));
}

export function settledDestinationSource(job, request) {
  if (!request || request.format_version !== 2 || request.categories?.includes('sensor_authority')
      || job?.status !== 'ready' || job.archive_scope !== 'selective'
      || !sameSelection(job.selection?.terrariums, request.terrariums)
      || !sameSelection(job.selection?.categories, request.categories)) {
    throw new Error('Only this settled selective-v2 application archive can be prepared for a destination. Protected, continuity, and canonical sensor-history exports are not eligible.');
  }
  const managed = Boolean(request.encryption);
  if (managed && job.encryption?.mode !== 'managed-key') {
    throw new Error('The managed ciphertext source could not be matched to the explicit encryption choice. No plaintext fallback was used.');
  }
  if (!managed && job.encryption !== undefined && job.encryption !== null) {
    throw new Error('The settled archive encryption metadata did not match the explicit plain choice. No alternate source was used.');
  }
  if (managed && ['modelId', 'keyId', 'fingerprint', 'expectedRevision'].some(key =>
    job.encryption[key] !== request.encryption[key])) {
    throw new Error('The settled ciphertext key selection did not match the explicit request. No alternate key or plaintext fallback was used.');
  }
  return validateDestinationSource({
    job_id: job.job_id,
    sha256: job.sha256,
    bytes: job.bytes?.archive,
    encryption: managed ? 'managed' : 'plain'
  });
}

export function createSelectiveExportController(ctx, capabilities) {
  const ports = Object.freeze({ ...requirePorts('selective-backup', capabilities, ['fetch', 'currentRole', 'showToast', 'isRestoreActive', 'syncRestore', 'navigateProtectedProfile', 'getManagedSelection', 'getManagedSelectionSummary', 'isExperimentalEnabled']), document: capabilities.document, window: capabilities.window,
    isDestinationPreparationBlocked: capabilities.isDestinationPreparationBlocked,
    onDestinationPreparationState: capabilities.onDestinationPreparationState,
    onSettledDestinationSource: capabilities.onSettledDestinationSource });
  const d = ports.document;
  const el = Object.fromEntries(Object.entries({ root: 'backup-selective', enclosures: 'backup-enclosures', categories: 'backup-categories', status: 'backup-options-status', retry: 'backup-options-retry', summary: 'backup-selection-summary', limits: 'backup-size-limits', button: 'btn-download-backup', prepare: 'btn-prepare-backup-destination', prepareHelp: 'backup-destination-preparation-help', progress: 'backup-export-progress', choices: 'backup-selection-fields', encryption: 'backup-encryption-choice', encryptionSummary: 'backup-encryption-summary' }).map(([key, id]) => [key, d.getElementById(id)]));
  if (!el.root) return null;
  const model = ctx.state.selectiveBackup = { metadata: null, terrariums: new Set(), categories: new Set(), generation: 0, status: 'idle', operation: null, registry: null };
  let controller;
  let observer;
  let disposed = false;
  const surfaceAllowed = () => !disposed && ctx.state.backupAvailabilityKnown === true
    && ctx.state.demoModeActive !== true && ports.currentRole() === 'owner';
  const allowed = () => surfaceAllowed() && (ports.isExperimentalEnabled() || Boolean(model.operation));
  const current = generation => surfaceAllowed() && generation === model.generation && model.registry === ctx.state.terrariumsRegistry;

  function render() {
    const busy = Boolean(ctx.state.dataProtectionBusy || ctx.state.retentionWriteBusy) || ports.isRestoreActive();
    const encryptionMode = el.encryption?.querySelector('[name="backup-encryption-mode"]:checked')?.value || 'plain';
    const managedSelection = encryptionMode === 'managed-key' ? ports.getManagedSelection() : null;
    const managedAvailable = Boolean(ports.getManagedSelection());
    const managedRadio = el.encryption?.querySelector('[name="backup-encryption-mode"][value="managed-key"]');
    if (managedRadio) managedRadio.disabled = !managedAvailable || busy;
    if (el.encryptionSummary) {
      const keySummary = ports.getManagedSelectionSummary();
      if (encryptionMode === 'managed-key') {
        el.encryptionSummary.textContent = managedSelection && keySummary
          ? `Selected: encrypted ZIP · key generation ${keySummary.generation} · fingerprint ${keySummary.fingerprint} · key state revision ${managedSelection.expectedRevision}. No other key or plaintext fallback will be used.`
          : 'Managed encryption is selected but no current acknowledged active key is available. No request will be sent and the backup will not fall back to plaintext. Refresh key status or explicitly choose unencrypted export.';
      } else {
        el.encryptionSummary.textContent = `Selected: unencrypted ZIP · anyone with the file can read it.${managedAvailable && keySummary ? ` Managed encryption is also available with active key generation ${keySummary.generation}; choose it explicitly if desired.` : ' Managed encryption is unavailable until an acknowledged active key is ready.'}`;
      }
    }
    el.button.disabled = !ports.isExperimentalEnabled() || !allowed() || !model.metadata || !model.terrariums.size || !authoritySelectionValid(model) || busy || (encryptionMode === 'managed-key' && !managedSelection);
    const sensorHistorySelected = model.categories.has('sensor_authority');
    const destinationBlocked = ports.isDestinationPreparationBlocked?.() === true;
    if (el.prepare) el.prepare.disabled = el.button.disabled || sensorHistorySelected || destinationBlocked;
    if (el.prepareHelp) {
      el.prepareHelp.textContent = sensorHistorySelected
        ? 'Canonical sensor history uses a separate recovery scope and cannot be copied through this workflow. Deselect it to prepare an eligible archive.'
        : destinationBlocked
          ? 'An earlier destination attempt is unresolved. Refresh or reconcile that same attempt before preparing another source.'
          : 'Prepare the same selected archive without starting a browser download. Then choose one registered destination below.';
    }
    el.choices.disabled = !model.metadata || busy;
    el.root.setAttribute('aria-busy', String(model.status === 'loading' || model.operation === 'export' || model.operation === 'destination-export'));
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
    if (model.operation === 'export' || model.operation === 'destination-export') ctx.state.dataProtectionBusy = false;
    model.operation = null;
    el.button.textContent = 'Create & download backup';
    el.progress.hidden = true;
    render();
  }

  async function load() {
    if (!ports.isExperimentalEnabled() || !allowed() || model.status === 'loading' || ctx.state.dataProtectionBusy) return;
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
    if (!surfaceAllowed() || model.registry !== ctx.state.terrariumsRegistry) {
      if (model.metadata || model.status !== 'idle' || model.operation) reset();
    }
    render();
    if (ports.isExperimentalEnabled() && allowed() && model.status === 'idle' && el.root.getClientRects().length && !el.root.closest('[hidden]')) void load();
  }

  async function read(response) {
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(safeExportError(data.code, response.status)), { code: data.code, details: data.details });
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

  async function start({ forDestination = false } = {}) {
    render();
    const sourceButtonDisabled = el.prepare?.disabled === true;
    if (forDestination ? sourceButtonDisabled : el.button.disabled) return;
    if (forDestination && typeof ports.onDestinationPreparationState !== 'function') {
      el.progress.hidden = false;
      el.progress.textContent = 'The registered-destination workflow is unavailable. No archive was started or downloaded.';
      el.progress.classList.add('backup-status-error');
      return;
    }
    const generation = model.generation;
    controller = new AbortController();
    const signal = controller.signal;
    model.operation = forDestination ? 'destination-export' : 'export'; ctx.state.dataProtectionBusy = true;
    if (forDestination) {
      const started = ports.onDestinationPreparationState('preparing');
      if (started === false) {
        model.operation = null;
        ctx.state.dataProtectionBusy = false;
        render();
        return;
      }
    }
    el.progress.classList.remove('backup-status-error');
    el.progress.hidden = false; el.progress.textContent = 'Starting selected backup…';
    if (forDestination) el.prepare.textContent = 'Preparing source…';
    else el.button.textContent = 'Preparing backup…';
    render();
    ports.syncRestore();
    try {
      const request = { format_version: 2, terrariums: [...model.terrariums], categories: [...model.categories] };
      const encryptionMode = el.encryption?.querySelector('[name="backup-encryption-mode"]:checked')?.value || 'plain';
      if (encryptionMode === 'managed-key') {
        const encryption = ports.getManagedSelection();
        if (!encryption) throw new Error('Managed encryption is no longer available. No archive was started and no plaintext fallback was sent. Refresh key status or explicitly choose unencrypted export.');
        request.encryption = encryption;
      }
      if (ctx.state.retentionWriteBusy) throw new Error('Wait for retention to finish before starting a backup.');
      const response = await ports.fetch('/api/backup/export/jobs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request), signal });
      const data = await response.json().catch(() => ({}));
      if (!current(generation)) return;
      if (!response.ok && forDestination && response.status === 409 && data.active_job_id) {
        throw new Error('Another backup export is already running. No existing job was attached; wait, then prepare a new settled source.');
      }
      if (!response.ok && !(response.status === 409 && data.active_job_id)) throw Object.assign(new Error(safeExportError(data.code, response.status)), { code: data.code, details: data.details });
      let job = response.ok ? data : { job_id: data.active_job_id, status: 'running', phase: 'existing' };
      const attachedNotice = response.ok ? '' : 'Following the backup already in progress. Its selection may differ from these choices.\n';
      if (!job.job_id) throw new Error('The server did not return a backup job. Refresh status before continuing.');
      if (!response.ok) el.progress.textContent = 'Following the backup already in progress. Its selection may differ from these choices.';
      while (current(generation)) {
        if (job.status === 'failed' || job.phase === 'failed') throw Object.assign(new Error(safeExportError(job.error?.code, job.error?.status)), { code: job.error?.code, details: job.error?.details });
        el.progress.textContent = attachedNotice + exportProgress({ ...job, error: safeJobError(job) });
        if (job.status === 'ready') break;
        await pause(signal);
        job = await read(await ports.fetch(`/api/backup/export/jobs/${encodeURIComponent(job.job_id)}`, { signal }));
      }
      if (!current(generation)) return;
      if (forDestination) {
        const source = settledDestinationSource(job, request);
        const accepted = ports.onSettledDestinationSource?.(source);
        if (!accepted) throw new Error('The registered-destination controller did not accept this exact settled source. No browser download was started.');
        if (!current(generation)) return;
        el.progress.textContent = `${exportProgress({ ...job, error: safeJobError(job) })}\nSource ready for one registered destination. No browser download was started.`;
        ports.showToast('A settled archive is ready to copy to one registered destination.', 'success');
      } else {
        el.button.textContent = 'Downloading…';
        await download(job.job_id, signal, generation);
        if (!current(generation)) return;
        el.progress.textContent = attachedNotice + exportProgress({ ...job, error: safeJobError(job) }, true);
        ports.showToast('Backup download started.', 'success');
      }
    } catch (error) {
      if (!current(generation)) return;
      if (forDestination) ports.onDestinationPreparationState('unavailable');
      el.progress.textContent = error.code === 'BACKUP_V2_LIMIT_EXCEEDED'
        ? limitFailureSummary(error.details, model.metadata, model.categories)
        : `Backup unavailable. ${error?.message && !String(error.message).includes('/') ? error.message : 'Refresh key status and try again. No plaintext fallback was attempted.'}`;
      el.progress.classList.add('backup-status-error');
      ports.showToast('Backup could not be downloaded. Review the backup status.', 'error');
    } finally {
      if (current(generation)) {
        model.operation = null; ctx.state.dataProtectionBusy = false;
        el.button.textContent = 'Create & download backup'; render();
        if (el.prepare) el.prepare.textContent = 'Prepare for a registered destination';
        ports.syncRestore();
      }
    }
  }

  function prepareForDestination() { return start({ forDestination: true }); }

  function bind({ signal } = {}) {
    bindings.get(el.root)?.dispose();
    const binding = new AbortController();
    const options = { signal: binding.signal };
    el.retry.addEventListener('click', () => void load(), options);
    el.button.addEventListener('click', () => void start(), options);
    el.prepare?.addEventListener('click', () => void prepareForDestination(), options);
    d.getElementById('backup-protected-profile-link')?.addEventListener('click', event => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      if (ports.isExperimentalEnabled() && allowed() && !ctx.state.dataProtectionBusy) void ports.navigateProtectedProfile();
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
    el.encryption?.addEventListener('change', render, options);
    observer = new ports.window.MutationObserver(sync);
    observer.observe(d.getElementById('tab-settings') || el.root.parentElement, { attributes: true, attributeFilter: ['hidden', 'class'], subtree: true });
    const dispose = () => { reset(); disposed = true; binding.abort(); observer.disconnect(); bindings.delete(el.root); };
    bindings.set(el.root, { dispose });
    signal?.addEventListener('abort', dispose, { once: true });
    if (signal?.aborted) dispose(); else sync();
    return dispose;
  }
  return { bind, load, sync, reset, start, prepareForDestination, model };
}
