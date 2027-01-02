import { requirePorts } from '../../core/ports.js';
import { showStatusToast } from '../../core/ui-primitives.js';
import { UNVERIFIED_CHOICES, validateOptions, renderChoices, selectionSummary, exportProgress, limitFailureSummary } from './selective-view.js';
import { authoritySelectionValid, syncAuthorityChoice } from './sensor-authority-view.js';
import { validateDestinationSource } from './destinations-view.js';
import { fetchVerifiedArchive } from './download-verification.js';

const bindings = new WeakMap();

function safeExportError(code, status) {
  if (status === 401 || status === 403) return 'Your Owner session or permission changed. Sign in again before creating a backup.';
  if (status === 409 && code === 'BACKUP_EXPORT_JOB_ACTIVE') return 'Another backup is running. Try again when it finishes.';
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
  return expectedSet.size === expected.length && new Set(actual).size === actual.length && actual.every(value => expectedSet.has(value));
}

function verifyJobEncryptionChoice(job, request, { allowMissingOnQueued = false } = {}) {
  const managed = Boolean(request.encryption);
  if (!managed) {
    if (job.encryption !== undefined && job.encryption !== null) {
      throw new Error('The settled archive encryption metadata did not match the explicit plain choice. No alternate source was used.');
    }
    return;
  }
  if (allowMissingOnQueued && job.encryption === undefined) return;
  if (job.encryption?.mode !== 'managed-key') {
    throw new Error('The managed ciphertext source could not be matched to the explicit encryption choice. No plaintext fallback was used.');
  }
  if (['modelId', 'keyId', 'fingerprint', 'expectedRevision'].some(key =>
    job.encryption[key] !== request.encryption[key])) {
    throw new Error('The settled ciphertext key selection did not match the explicit request. No alternate key or plaintext fallback was used.');
  }
}

function verifyAcceptedExportJob(data, request) {
  const jobId = typeof data?.job_id === 'string' ? data.job_id.trim() : '';
  if (!jobId) throw new Error('The server did not return a backup job. Refresh status before continuing.');
  if (data.archive_scope !== undefined && data.archive_scope !== 'selective') {
    throw new Error('The server returned an unexpected backup archive type. No file was downloaded.');
  }
  if (data.selection !== undefined && (!sameSelection(data.selection?.terrariums, request.terrariums)
      || !sameSelection(data.selection?.categories, request.categories))) {
    throw new Error('The server returned a backup job with a different selection than requested. No file was downloaded.');
  }
  verifyJobEncryptionChoice(data, request, { allowMissingOnQueued: data.status !== 'ready' });
  return jobId;
}

function verifyReadyExportJob(job, request, acceptedJobId = null) {
  if (!request || request.format_version !== 2 || !job || typeof job !== 'object') {
    throw new Error('The settled backup job could not be verified. No file was downloaded.');
  }
  if (acceptedJobId && job.job_id !== acceptedJobId) {
    throw new Error('The server returned a different backup job than requested. No file was downloaded.');
  }
  if (job.status !== 'ready' || job.archive_scope !== 'selective' || !/^[a-f0-9]{64}$/.test(job.sha256)
      || !sameSelection(job.selection?.terrariums, request.terrariums)
      || !sameSelection(job.selection?.categories, request.categories)) {
    throw new Error('The completed backup did not match the requested enclosures, categories, or archive type. No file was downloaded.');
  }
  verifyJobEncryptionChoice(job, request, { allowMissingOnQueued: false });
  return job;
}

export function settledDestinationSource(job, request) {
  if (!request || request.format_version !== 2 || request.categories?.includes('sensor_authority')
      || job?.status !== 'ready' || job.archive_scope !== 'selective'
      || !sameSelection(job.selection?.terrariums, request.terrariums)
      || !sameSelection(job.selection?.categories, request.categories)) {
    throw new Error('Only this settled selective-v2 application archive can be prepared for a destination. Protected, continuity, and canonical sensor-history exports are not eligible.');
  }
  verifyJobEncryptionChoice(job, request, { allowMissingOnQueued: false });
  return validateDestinationSource({
    job_id: job.job_id,
    sha256: job.sha256,
    bytes: job.bytes?.archive,
    encryption: request.encryption ? 'managed' : 'plain'
  });
}

function buildSelectionFingerprint(terrariums, categories, encryptionMode, managedSelection) {
  const sortedZones = [...terrariums].sort();
  const sortedCategories = [...categories].sort();
  const key = encryptionMode === 'managed-key' && managedSelection
    ? [managedSelection.modelId, managedSelection.keyId, managedSelection.fingerprint, managedSelection.expectedRevision]
    : null;
  return JSON.stringify({ terrariums: sortedZones, categories: sortedCategories, encryptionMode, key });
}

function destinationPreparationHelpCopy({ sensorHistorySelected, preparationState }) {
  if (sensorHistorySelected) {
    return 'Canonical sensor history uses a separate recovery scope and cannot be copied through this workflow. Deselect it to prepare an eligible archive.';
  }
  switch (preparationState?.reason) {
    case 'retention-busy':
      return 'Wait for retention to finish before preparing an archive for a destination.';
    case 'preparing':
      return 'Preparing the archive. No destination copy has started.';
    case 'busy':
      return 'A destination copy is in progress. Wait for it to finish before preparing another archive.';
    case 'unresolved-attempt':
      return 'An earlier destination attempt is unresolved. Refresh or reconcile that same attempt before preparing another source.';
    case 'disabled':
      return 'Manual copy is off. Backup and restore are unaffected.';
    case 'invalid-configuration':
      return 'Destination configuration is invalid. Refresh destinations or ask an administrator to review it.';
    case 'unavailable':
      return 'Manual copy requires an authenticated Owner session with reachable destinations. Create & download remains available.';
    case 'inactive':
      return 'Open Data & Support to prepare an archive for a registered destination.';
    case 'checking':
      return 'Checking registered destinations…';
    default:
      return 'Prepare without downloading, then choose one destination.';
  }
}

export function createSelectiveExportController(ctx, capabilities) {
  const ports = Object.freeze({ ...requirePorts('selective-backup', capabilities, ['fetch', 'currentRole', 'showToast', 'isRestoreActive', 'syncRestore', 'navigateProtectedProfile', 'getManagedSelection', 'getManagedSelectionSummary', 'isExperimentalEnabled']), document: capabilities.document, window: capabilities.window,
    getDestinationPreparationState: capabilities.getDestinationPreparationState,
    onSelectionChanged: capabilities.onSelectionChanged,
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
  let selectionFingerprint;
  let selectionRevision = 0;
  const surfaceAllowed = () => !disposed && ctx.state.backupAvailabilityKnown === true
    && ctx.state.demoModeActive !== true && ports.currentRole() === 'owner';
  const allowed = () => surfaceAllowed() && (ports.isExperimentalEnabled() || Boolean(model.operation));
  const current = generation => surfaceAllowed() && generation === model.generation && model.registry === ctx.state.terrariumsRegistry;

  function resolveDestinationPreparationState() {
    if (typeof ports.getDestinationPreparationState === 'function') {
      const state = ports.getDestinationPreparationState();
      if (state && typeof state === 'object') return state;
    }
    if (typeof ports.isDestinationPreparationBlocked === 'function') {
      const blocked = ports.isDestinationPreparationBlocked();
      if (blocked && typeof blocked === 'object') return blocked;
      return blocked === true ? { blocked: true, reason: 'unresolved-attempt' } : { blocked: false, reason: 'ready' };
    }
    return { blocked: false, reason: 'ready' };
  }

  function currentEncryptionMode() {
    return el.encryption?.querySelector('[name="backup-encryption-mode"]:checked')?.value || 'plain';
  }

  function currentSelectionFingerprint() {
    const mode = currentEncryptionMode();
    return buildSelectionFingerprint(model.terrariums, model.categories, mode, mode === 'managed-key' ? ports.getManagedSelection() : null);
  }

  function renderSelection(busy) {
    const summary = selectionSummary(model);
    const unavailable = !model.metadata;
    // The settings observer also watches hidden attributes. Only publish transitions.
    for (const [node, hidden] of [[el.choices, unavailable], [el.limits, unavailable],
      [el.summary, !summary], [el.retry, model.status !== 'error']]) {
      if (node.hidden !== hidden) node.hidden = hidden;
    }
    el.choices.disabled = unavailable || busy;
    el.retry.disabled = busy;
    if (el.summary.textContent !== summary) el.summary.textContent = summary;
    syncAuthorityChoice(el.categories, model);
    const empty = Boolean(summary && (!model.terrariums.size || !authoritySelectionValid(model)));
    if (el.summary.classList.contains('backup-selection-empty') !== empty) el.summary.classList.toggle('backup-selection-empty', empty);
  }

  function render() {
    const busy = Boolean(model.operation || ctx.state.dataProtectionBusy || ctx.state.retentionWriteBusy) || ports.isRestoreActive();
    const encryptionMode = currentEncryptionMode();
    const managedSelection = encryptionMode === 'managed-key' ? ports.getManagedSelection() : null;
    const managedAvailable = Boolean(ports.getManagedSelection());
    if (el.encryption) el.encryption.disabled = busy;
    const managedRadio = el.encryption?.querySelector('[name="backup-encryption-mode"][value="managed-key"]');
    if (managedRadio) managedRadio.disabled = !managedAvailable || busy;
    if (el.encryptionSummary) {
      const keySummary = ports.getManagedSelectionSummary();
      let description;
      if (encryptionMode === 'managed-key') {
        description = managedSelection && keySummary
          ? `Selected: encrypted ZIP · key generation ${keySummary.generation} · fingerprint ${keySummary.fingerprint} · key state revision ${managedSelection.expectedRevision}. No other key or plaintext fallback will be used.`
          : 'Managed encryption is selected but no current acknowledged active key is available. No request will be sent and the backup will not fall back to plaintext. Refresh key status or explicitly choose unencrypted export.';
      } else {
        description = `Selected: unencrypted ZIP · anyone with the file can read it.${managedAvailable && keySummary ? ` Managed encryption is also available with active key generation ${keySummary.generation}; choose it explicitly if desired.` : ' Managed encryption is unavailable until an acknowledged active key is ready.'}`;
      }
      if (el.encryptionSummary.textContent !== description) el.encryptionSummary.textContent = description;
    }
    el.button.disabled = !ports.isExperimentalEnabled() || !allowed() || !model.metadata || !model.terrariums.size || !authoritySelectionValid(model) || busy || (encryptionMode === 'managed-key' && !managedSelection);
    const sensorHistorySelected = model.categories.has('sensor_authority');
    const preparationState = resolveDestinationPreparationState();
    const destinationBlocked = preparationState.blocked === true;
    if (el.prepare) el.prepare.disabled = el.button.disabled || sensorHistorySelected || destinationBlocked;
    if (el.prepareHelp) {
      el.prepareHelp.textContent = destinationPreparationHelpCopy({ sensorHistorySelected, preparationState });
    }
    el.root.setAttribute('aria-busy', String(model.status === 'loading' || model.operation === 'export' || model.operation === 'destination-export'));
    renderSelection(busy);
    // Both Owner status callbacks, registry resets, reloaded choices and form
    // controls converge here. Publish before notifying: the destination panel
    // can synchronously call sync() while it clears the old acknowledgement.
    const fingerprint = buildSelectionFingerprint(model.terrariums, model.categories, encryptionMode, managedSelection);
    if (fingerprint !== selectionFingerprint) {
      selectionFingerprint = fingerprint;
      selectionRevision++;
      ports.onSelectionChanged?.({ reason: 'selection', fingerprint });
    }
  }

  function setActionLabel(button, label) {
    if (!button) return;
    // Keep legacy text-node shells usable without replacing their child elements.
    const slot = button.querySelector('[data-backup-action-label]');
    if (slot) slot.textContent = label;
    else if (button.firstChild?.nodeType === Node.TEXT_NODE) button.firstChild.textContent = `${label} `;
    else button.prepend(`${label} `);
  }

  function reset({ loading = false } = {}) {
    const interruptedPreparation = model.operation === 'destination-export';
    model.generation++;
    controller?.abort();
    model.metadata = null;
    // Clearing a source can synchronously re-enter sync(). Claim this load
    // before notifying the other controller to avoid a second options read.
    model.status = loading ? 'loading' : 'idle';
    model.terrariums.clear(); model.categories.clear();
    model.registry = ctx.state.terrariumsRegistry;
    const keepFocus = loading && (d.activeElement === el.retry || el.choices.contains(d.activeElement));
    el.status.hidden = false;
    el.status.classList.remove('backup-status-error');
    el.status.textContent = 'Loading backup choices…';
    if (keepFocus) el.status.focus();
    el.enclosures.replaceChildren(); el.categories.replaceChildren();
    el.limits.textContent = '';
    if (model.operation === 'export' || model.operation === 'destination-export') ctx.state.dataProtectionBusy = false;
    model.operation = null;
    setActionLabel(el.button, 'Create & download backup');
    if (interruptedPreparation) {
      setActionLabel(el.prepare, 'Prepare for a registered destination');
      ports.onDestinationPreparationState?.('unavailable');
    }
    el.progress.hidden = true;
    render();
  }

  async function load() {
    if (!ports.isExperimentalEnabled() || !allowed() || model.status === 'loading' || ctx.state.dataProtectionBusy) return;
    reset({ loading: true });
    const generation = model.generation;
    controller = new AbortController();
    let failure = 'Backup choices are unavailable. Retry to load the registered enclosures.';
    let data;
    try {
      const response = await ports.fetch('/api/backup/export/options', { cache: 'no-store', signal: controller.signal });
      if (!response.ok) throw new Error(failure);
      failure = UNVERIFIED_CHOICES;
      data = validateOptions(await response.json());
    } catch {
      if (!current(generation)) return;
      model.status = 'error';
      el.status.textContent = failure;
      el.status.classList.add('backup-status-error');
      render();
      return;
    }
    if (!current(generation)) return;
    model.metadata = data;
    model.terrariums = new Set(data.terrariums.map(t => t.id));
    model.categories = new Set(data.categories.filter(c => c.available && (c.mandatory || c.selected_by_default)).map(c => c.id));
    model.status = 'ready';
    renderChoices(el, model);
    render();
    if (!current(generation)) return;
    if (!model.metadata.terrariums.length) {
      el.status.textContent = 'No registered enclosures or reference zones are available.';
      return;
    }
    if (d.activeElement === el.status) {
      const target = el.choices.disabled ? el.summary : el.enclosures.querySelector('input');
      target.focus();
    }
    el.status.textContent = '';
    el.status.hidden = true;
  }

  function sync() {
    if (disposed) return;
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

  async function download(job, signal, generation) {
    const { blob, disposition } = await fetchVerifiedArchive(ports.fetch, job, signal);
    if (!current(generation)) return;
    const url = ports.window.URL.createObjectURL(blob);
    const link = d.createElement('a');
    link.href = url;
    link.download = /filename="([^"]+)"/.exec(disposition)?.[1] || 'gaia-backup.zip';
    d.body.append(link); link.click(); link.remove();
    ports.window.URL.revokeObjectURL(url);
  }

  function preparedSourceMeta(source, request, fingerprint) {
    const labels = request.terrariums.map(id => model.metadata?.terrariums.find(item => item.id === id)?.name || id);
    return Object.freeze({
      job_id: source.job_id,
      sha256: source.sha256,
      bytes: source.bytes,
      encryption: source.encryption,
      terrariums: Object.freeze([...request.terrariums]),
      terrariumLabels: Object.freeze(labels),
      categories: Object.freeze([...request.categories]),
      selectionFingerprint: fingerprint
    });
  }

  async function start({ forDestination = false } = {}) {
    render();
    const sourceButtonDisabled = el.prepare?.disabled === true;
    if (forDestination ? sourceButtonDisabled : el.button.disabled) return;
    const originalSelection = selectionRevision;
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
    } else {
      ports.onSelectionChanged?.({ reason: 'download', fingerprint: currentSelectionFingerprint() });
    }
    el.progress.classList.remove('backup-status-error');
    el.progress.hidden = false; el.progress.textContent = 'Starting selected backup…';
    if (forDestination) setActionLabel(el.prepare, 'Preparing source…');
    else setActionLabel(el.button, 'Preparing backup…');
    render();
    ports.syncRestore();
    try {
      const request = { format_version: 2, terrariums: [...model.terrariums], categories: [...model.categories] };
      const encryptionMode = currentEncryptionMode();
      if (encryptionMode === 'managed-key') {
        const encryption = ports.getManagedSelection();
        if (!encryption) throw new Error('Managed encryption is no longer available. No archive was started and no plaintext fallback was sent. Refresh key status or explicitly choose unencrypted export.');
        request.encryption = encryption;
      }
      const fingerprint = buildSelectionFingerprint(request.terrariums, request.categories, encryptionMode, request.encryption || null);
      if (ctx.state.retentionWriteBusy) throw new Error('Wait for retention to finish before starting a backup.');
      const response = await ports.fetch('/api/backup/export/jobs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request), signal });
      const data = await response.json().catch(() => ({}));
      if (!current(generation)) return;
      if (!response.ok) {
        if (response.status === 409 && (data.code === 'BACKUP_EXPORT_JOB_ACTIVE' || data.active_job_id)) {
          throw new Error(forDestination
            ? 'Another backup is running. Try again when it finishes. No existing job was attached.'
            : 'Another backup is running. Try again when it finishes.');
        }
        throw Object.assign(new Error(safeExportError(data.code, response.status)), { code: data.code, details: data.details });
      }
      let job = data;
      const acceptedJobId = verifyAcceptedExportJob(job, request);
      while (current(generation)) {
        if (job.job_id !== acceptedJobId || (job.archive_scope !== undefined && job.archive_scope !== 'selective')) {
          throw new Error('The server returned a different backup job than requested. No file was downloaded.');
        }
        if (job.status === 'failed' || job.phase === 'failed') throw Object.assign(new Error(safeExportError(job.error?.code, job.error?.status)), { code: job.error?.code, details: job.error?.details });
        if (job.status === 'ready') break;
        el.progress.textContent = exportProgress({ ...job, error: safeJobError(job) });
        await pause(signal);
        job = await read(await ports.fetch(`/api/backup/export/jobs/${encodeURIComponent(acceptedJobId)}`, { signal }));
      }
      if (!current(generation)) return;
      if (forDestination) {
        if (originalSelection !== selectionRevision || fingerprint !== currentSelectionFingerprint()) {
          throw new Error('Backup selection changed. Prepare a new archive before copying.');
        }
        const source = settledDestinationSource(job, request);
        if (job.job_id !== acceptedJobId) throw new Error('The server returned a different backup job than requested. No source was attached.');
        const accepted = ports.onSettledDestinationSource?.(source, preparedSourceMeta(source, request, fingerprint));
        if (!accepted) {
          throw new Error('The registered-destination controller did not accept this exact settled source. No browser download was started.');
        }
        if (!current(generation)) return;
        const custodyLine = source.encryption === 'managed'
          ? 'Encrypted with the selected managed key. Keep its separate recovery file available for restore.'
          : 'This archive is unencrypted; anyone with the ZIP can read it.';
        reportResult(`${exportProgress({ ...job, error: safeJobError(job) })}\n${custodyLine}\nSource ready for one registered destination. No browser download was started.`,
          'A settled archive is ready to copy to one registered destination.', 'success');
      } else {
        verifyReadyExportJob(job, request, acceptedJobId);
        setActionLabel(el.button, 'Downloading…');
        await download(job, signal, generation);
        if (!current(generation)) return;
        reportResult(exportProgress({ ...job, error: safeJobError(job) }, true),
          job.encryption?.mode === 'managed-key' ? 'Encrypted backup download started.' : 'Backup download started.', 'success');
      }
    } catch (error) {
      if (!current(generation)) return;
      if (forDestination) ports.onDestinationPreparationState('unavailable');
      const detail = error.code === 'BACKUP_V2_LIMIT_EXCEEDED'
        ? limitFailureSummary(error.details, model.metadata, model.categories)
        : `Backup unavailable. ${error?.message && !String(error.message).includes('/') ? error.message : 'Refresh key status and try again. No plaintext fallback was attempted.'}`;
      el.progress.classList.add('backup-status-error');
      reportResult(detail, 'Backup could not be downloaded. Review the backup status.', 'error');
    } finally {
      if (current(generation)) {
        model.operation = null; ctx.state.dataProtectionBusy = false;
        setActionLabel(el.button, 'Create & download backup');
        setActionLabel(el.prepare, 'Prepare for a registered destination');
        render();
        ports.syncRestore();
      }
    }
  }

  function prepareForDestination() { return start({ forDestination: true }); }

  function reportResult(detail, message, type) {
    showStatusToast(ports.showToast, el.progress, message, type, () => { el.progress.textContent = detail; });
  }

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
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      reset();
      binding.abort();
      observer.disconnect();
      bindings.delete(el.root);
    };
    bindings.set(el.root, { dispose });
    signal?.addEventListener('abort', dispose, { once: true });
    if (signal?.aborted) dispose(); else sync();
    return dispose;
  }
  return { bind, load, sync, reset, start, prepareForDestination, currentSelectionFingerprint, model };
}
