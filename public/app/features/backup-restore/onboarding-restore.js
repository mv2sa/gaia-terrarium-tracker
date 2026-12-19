import { requirePorts } from '../../core/ports.js';
import { validateStagedPreview } from './selective-view.js';
import { DORMANT_NOTICE } from './sensor-authority-view.js';
import { restoreKeyChoices, validateBackupKeyStatus } from './owner-workflow-contract.js';
import { describeRestoreError, RESTORE_PHASE_COPY } from './restore-copy.js';
import {
  isValidRestoreJob,
  isValidRestoreMode,
  isSameRestoreArchive,
  isProtectedRestoreJob,
  readRestorePointer,
  writeRestorePointer,
  validateRestoreApplyReceipt,
  createRestoreJobClient
} from './restore-session.js';
import {
  captureRestoreMaterial,
  wipeMaterialPayload,
  confirmStandaloneRestoreMaterial
} from './restore-material.js';
import { renderRestoreConflicts } from './staged-restore.js';
import {
  buildOnboardingRestoreDom,
  renderOnboardingPreviewSummary,
  formatOnboardingRestoreAuditSummary
} from './onboarding-restore-dom.js';

const COMPLETION_PENDING_COPY = 'Restore files are applied, but completion is not recorded. Care entries remain paused. Finish this same restore to record completion.';
const COMPLETION_UNVERIFIED_COPY = 'Restore completion could not be verified. Care entries may remain paused. Refresh status before finishing this same archive.';
const PROTECTED_FIRST_RUN_HEADING = 'Protected resident archive cannot start a new installation';
const PROTECTED_FIRST_RUN_MESSAGE = 'Protected archived-resident exports only restore into an existing matching terrarium and cannot bootstrap your first enclosure.';
const PROTECTED_FIRST_RUN_NEXT = 'Create or restore a main enclosure backup first, or manage an existing protected restore in Settings → Data & Support → Protected profile restore.';
const KEY_ACCOUNTING_COPY = 'Managed key accounting is uncertain. The restored files remain applied; do not reapply them. Review key status in Settings after opening the dashboard.';
const SELECTIVE_CONFLICT_COPY = 'This restore stopped because of a conflict in its saved additive mode. Cancel this staged restore before starting another restore. Cancelling does not undo files already restored.';
const VERIFY_EVIDENCE_COPY = 'Gaia could not verify how this staged restore can continue. Refresh status to check the same restore.';

function safeError(message, extra = {}) {
  return Object.assign(new Error(message), { safeCopy: true }, extra);
}

function validCompletionEvidence(result) {
  return (result.completion_pending === undefined || typeof result.completion_pending === 'boolean')
    && !(result.persistence_warning && result.completion_pending === false);
}

export function createOnboardingRestoreController(ctx, capabilities) {
  if (!capabilities?.mount || !capabilities?.document || !capabilities?.window) {
    throw new TypeError('onboarding-restore requires mount, document, and window.');
  }
  const ports = Object.freeze({
    ...requirePorts('onboarding-restore', capabilities, [
      'fetch', 'showToast', 'showConfirmDialog', 'onBack', 'onComplete', 'onBusyChange'
    ]),
    mount: capabilities.mount,
    document: capabilities.document,
    window: capabilities.window
  });
  const d = ports.document;
  const ui = buildOnboardingRestoreDom(d, ports.mount);
  const client = createRestoreJobClient({ fetch: ports.fetch });
  const listenerController = new AbortController();
  const state = {
    open: false, disposed: false, busy: false, generation: 0,
    job: null, preview: null, appliedResult: null,
    protectedRefused: false, continuityRefused: false, cancelConflict: false, evidenceUnverified: false,
    completionUnverified: false, managedChoices: [], keyStatusLoaded: false,
    pendingConfirm: null, verifiedJob: null, refreshOnReturn: false
  };
  let requestController = null;

  const completionPending = () => state.job?.completion_pending === true;
  const hasActiveJob = () => Boolean(state.job && (completionPending() || !['applied', 'aborted'].includes(state.job.status)));
  const isBusy = () => state.busy || Boolean(state.pendingConfirm);
  const isJobVerified = () => Boolean(state.verifiedJob && state.job && isSameRestoreArchive(state.verifiedJob, state.job));
  const selectedSource = () => Object.entries(ui.material.radios).find(([, r]) => r.checked)?.[0] || 'none';

  function setBusy(value) {
    const prev = isBusy();
    state.busy = value;
    if (isBusy() !== prev) ports.onBusyChange(isBusy());
    render();
  }

  function setProgress(phase, percent = null, detail = '') {
    if (!phase || phase === 'idle') {
      ui.progress.hidden = true;
      ui.progressLabel.textContent = '';
      ui.progressDetail.textContent = '';
      ui.progressBar.value = 0;
      return;
    }
    ui.progressLabel.textContent = RESTORE_PHASE_COPY[phase] || RESTORE_PHASE_COPY.idle;
    ui.progressDetail.textContent = detail;
    if (typeof percent === 'number') ui.progressBar.value = Math.max(0, Math.min(100, percent));
    else ui.progressBar.removeAttribute('value');
    ui.progress.hidden = false;
  }

  function showError(info) {
    ui.errorBanner.dataset.kind = info?.kind || 'generic';
    ui.errorHeading.textContent = info?.heading || 'Restore needs attention';
    ui.errorMessage.textContent = info?.message || '';
    ui.errorNext.textContent = info?.nextStep || '';
    ui.errorNext.hidden = !info?.nextStep;
    ui.errorBanner.hidden = false;
    const highlight = info?.needsMaterial === true;
    ui.material.fields.classList.toggle('restore-material-highlight', highlight);
    if (highlight) ui.material.fields.scrollIntoView?.({ block: 'nearest' });
  }

  function clearError() {
    ui.errorBanner.hidden = true;
    delete ui.errorBanner.dataset.kind;
    ui.errorHeading.textContent = '';
    ui.errorMessage.textContent = '';
    ui.errorNext.textContent = '';
    ui.material.fields.classList.remove('restore-material-highlight');
  }

  function clearMaterialInputs() {
    ui.material.passphrase.value = '';
    ui.material.recoveryFile.value = '';
    ui.material.managedKey.value = '';
    ui.ownerConfirm.password.value = '';
    ui.material.radios.none.checked = true;
    syncMaterialPanels();
  }

  function syncMaterialPanels() {
    const src = selectedSource();
    ui.material.passphrasePanel.hidden = src !== 'passphrase';
    ui.material.recoveryPanel.hidden = src !== 'recovery-file';
    ui.material.managedPanel.hidden = src !== 'managed-key';
    const hasChoices = state.managedChoices.length > 0;
    ui.material.radios['managed-key'].disabled = !hasChoices;
    ui.material.managedKey.disabled = !hasChoices;
    const choice = state.managedChoices.find(c => c.selection.keyId === ui.material.managedKey.value);
    ui.material.managedSummary.textContent = choice
      ? `Generation ${choice.generation} · ${choice.role} · fingerprint ${choice.fingerprint.slice(0, 16)}… · revision ${choice.selection.expectedRevision}. Only this key will be tried.`
      : hasChoices
        ? 'Choose one acknowledged active or decrypt-only key. No other key is tried automatically.'
        : 'Managed backup keys are unavailable on this installation. Use Passphrase or Recovery file if your archive is encrypted.';
  }

  function populateManagedChoices(choices) {
    state.managedChoices = choices;
    ui.material.managedKey.replaceChildren();
    const prompt = d.createElement('option');
    prompt.value = '';
    prompt.textContent = choices.length ? 'Choose one key generation' : 'No decryptable managed key is available';
    ui.material.managedKey.appendChild(prompt);
    for (const item of choices) {
      const opt = d.createElement('option');
      opt.value = item.selection.keyId;
      opt.textContent = `Generation ${item.generation} · ${item.role === 'active' ? 'active' : 'decrypt-only'} · ${item.fingerprint.slice(0, 12)}…`;
      ui.material.managedKey.appendChild(opt);
    }
    syncMaterialPanels();
  }

  function canQueryManagedKeys() {
    const auth = ctx?.state?.auth;
    return auth?.enabled === true && auth.authenticated === true
      && typeof auth.userId === 'string' && auth.userId.trim().length > 0
      && auth.role === 'owner' && ctx?.state?.demoModeActive !== true;
  }

  async function loadManagedKeyStatus() {
    if (state.keyStatusLoaded || state.disposed) return;
    state.keyStatusLoaded = true;
    if (!canQueryManagedKeys()) {
      populateManagedChoices([]);
      return;
    }
    try {
      const resp = await ports.fetch('/api/backup/keys/status', { cache: 'no-store' });
      if (!resp.ok) return populateManagedChoices([]);
      const raw = await resp.json().catch(() => null);
      if (!raw || state.disposed) return;
      const valid = validateBackupKeyStatus(raw);
      populateManagedChoices(restoreKeyChoices(valid));
    } catch {
      if (!state.disposed) populateManagedChoices([]);
    }
  }

  function persistPointer() {
    writeRestorePointer(ports.window.localStorage, hasActiveJob() ? state.job : null);
  }

  function cancelPendingConfirm() {
    const prior = state.pendingConfirm;
    state.pendingConfirm = null;
    ui.ownerConfirm.form.hidden = true;
    ui.ownerConfirm.password.value = '';
    ui.ownerConfirm.error.textContent = '';
    ui.ownerConfirm.error.hidden = true;
    if (prior) {
      ports.onBusyChange(isBusy());
      prior.resolve(null);
    }
  }

  function interruptPendingWork() {
    state.generation++;
    requestController?.abort();
    requestController = null;
    cancelPendingConfirm();
    clearMaterialInputs();
    state.verifiedJob = null;
    state.preview = null;
    state.busy = false;
    setProgress('idle');
    ports.onBusyChange(false);
    render();
  }

  function requestOwnerConfirmation({ job, phase, material, signal }) {
    return new Promise(resolve => {
      state.pendingConfirm = { job, phase, material, signal, resolve };
      ui.ownerConfirm.title.textContent = `Confirm ${phase} with Owner password`;
      ui.ownerConfirm.copy.textContent = `${material.summary}. Bound to archive ${job.sha256.slice(0, 16)}… (${phase}).`;
      ui.ownerConfirm.password.value = '';
      ui.ownerConfirm.error.textContent = '';
      ui.ownerConfirm.error.hidden = true;
      ui.ownerConfirm.form.hidden = false;
      ports.onBusyChange(true);
      render();
      ui.ownerConfirm.password.focus();
    });
  }

  async function handleOwnerConfirmSubmit(event) {
    event.preventDefault();
    const pending = state.pendingConfirm;
    if (!pending) return;
    const password = ui.ownerConfirm.password.value;
    if (!password.length) {
      ui.ownerConfirm.error.textContent = 'Enter your Owner password to continue.';
      ui.ownerConfirm.error.hidden = false;
      ui.ownerConfirm.password.focus();
      return;
    }
    ui.ownerConfirm.password.value = '';
    ui.ownerConfirm.submit.disabled = true;
    ui.ownerConfirm.cancel.disabled = true;
    ui.ownerConfirm.error.hidden = true;
    setProgress('confirming', 45, 'Verifying Owner password…');
    try {
      const confirmation = await confirmStandaloneRestoreMaterial({
        fetch: ports.fetch,
        windowObj: ports.window,
        jobId: pending.job.id,
        sha256: pending.job.sha256,
        phase: pending.phase,
        sourceSha256: pending.material.sourceSha256,
        expectedRevision: pending.material.expectedRevision ?? 0,
        password,
        signal: pending.signal
      });
      if (state.pendingConfirm !== pending || pending.signal.aborted || state.disposed) return;
      state.pendingConfirm = null;
      ui.ownerConfirm.form.hidden = true;
      ports.onBusyChange(isBusy());
      pending.resolve({ request: confirmation.request, grant: confirmation.grant });
    } catch (error) {
      if (state.pendingConfirm !== pending || pending.signal.aborted || state.disposed) return;
      ui.ownerConfirm.error.textContent = error?.safeCopy ? error.message : 'Owner password confirmation failed. Try again.';
      ui.ownerConfirm.error.hidden = false;
      ui.ownerConfirm.password.focus();
    } finally {
      ui.ownerConfirm.submit.disabled = false;
      ui.ownerConfirm.cancel.disabled = false;
      render();
    }
  }

  function renderSteps(applied, active) {
    ui.step1.className = `onboarding-step ${applied || state.preview ? 'done' : 'active'}`;
    ui.step2.className = `onboarding-step ${applied ? 'done' : (state.preview || active ? 'active' : '')}`;
    ui.step3.className = `onboarding-step ${applied ? 'active done' : ''}`;
  }

  function primaryMode() {
    if (state.appliedResult || state.pendingConfirm) return { hidden: true };
    if (state.protectedRefused || state.continuityRefused || state.cancelConflict || state.evidenceUnverified) return { hidden: true };
    if (completionPending()) return { hidden: false, label: 'Finish restore', action: 'apply', disabled: state.busy || !isJobVerified() || state.completionUnverified || !isValidRestoreMode(state.job?.mode) };
    if (state.job?.status === 'interrupted') {
      if (state.preview) return { hidden: false, label: 'Resume restore', action: 'apply', disabled: state.busy };
      return { hidden: false, label: 'Review to prepare resume', action: 'preview', disabled: state.busy };
    }
    if (state.preview && state.job?.status === 'previewed') {
      return { hidden: false, label: 'Restore backup', action: 'apply', disabled: state.busy };
    }
    if (hasActiveJob()) {
      return { hidden: false, label: 'Preview backup', action: 'preview', disabled: state.busy };
    }
    return { hidden: false, label: 'Preview backup', action: 'preview', disabled: state.busy || !ui.fileInput.files?.[0] };
  }

  function render() {
    const active = hasActiveJob();
    const pending = completionPending();
    const applied = Boolean(state.appliedResult && !pending);
    const confirmVisible = Boolean(state.pendingConfirm);
    renderSteps(applied, active);

    ui.backBtn.disabled = state.busy || confirmVisible || (active && !state.protectedRefused && !state.continuityRefused);
    ui.selectPanel.hidden = applied || pending || state.protectedRefused;
    ui.fileInput.disabled = state.busy || active || confirmVisible;
    ui.material.fields.disabled = state.busy || confirmVisible || state.cancelConflict || state.evidenceUnverified;
    ui.modeSelect.disabled = state.busy || confirmVisible || pending || state.job?.status === 'interrupted'
      || state.preview?.archive_scope === 'keeper_continuity';
    if ((pending || state.job?.status === 'interrupted') && isValidRestoreMode(state.job?.mode)) {
      ui.modeSelect.value = state.job.mode;
    }

    const pMode = primaryMode();
    ui.actions.hidden = applied || confirmVisible;
    ui.primaryBtn.hidden = Boolean(pMode.hidden);
    if (!pMode.hidden) {
      ui.primaryBtn.textContent = pMode.label;
      ui.primaryBtn.dataset.action = pMode.action;
      ui.primaryBtn.disabled = Boolean(pMode.disabled);
    }
    ui.refreshBtn.hidden = !active || applied || confirmVisible;
    ui.refreshBtn.disabled = state.busy;
    ui.cancelBtn.hidden = !active || pending || applied || confirmVisible || state.protectedRefused || isProtectedRestoreJob(state.job);
    ui.cancelBtn.disabled = state.busy || !isJobVerified() || ['applying', 'aborting'].includes(state.job?.status);

    const showRecovery = active && !applied && (pending || state.job?.status === 'interrupted' || !state.preview || state.cancelConflict || state.evidenceUnverified);
    ui.recoveryNote.hidden = !showRecovery;
    if (showRecovery) {
      ui.recoveryNote.textContent = pending ? (state.completionUnverified || !isJobVerified() ? COMPLETION_UNVERIFIED_COPY : COMPLETION_PENDING_COPY)
        : state.job?.cancel_required ? 'Cancel this staged restore and review a fresh upload. Earlier files may already be restored.'
        : state.cancelConflict ? SELECTIVE_CONFLICT_COPY
          : state.evidenceUnverified ? VERIFY_EVIDENCE_COPY
            : state.job?.status === 'interrupted' ? 'This staged restore was interrupted. Earlier files may already be written. Re-enter matching decryption material if encrypted, review the same staged archive, then resume.'
              : 'A staged archive is waiting on the server. Review it before applying, or cancel it to choose a different ZIP.';
    }

    ui.completePanel.hidden = !applied;
    if (applied) {
      ui.reviewPanel.hidden = true;
      const latestDate = state.appliedResult.restore_audit?.view_latest_data_date || '';
      ui.completeSummary.textContent = formatOnboardingRestoreAuditSummary(state.appliedResult);
      const showDormant = Boolean(state.appliedResult.preview?.sensor_authority || state.hadDormantAuthority);
      ui.completeDormant.textContent = showDormant ? `Canonical sensor history (dormant): ${DORMANT_NOTICE}` : '';
      ui.completeDormant.hidden = !showDormant;
      ui.jumpLatestBtn.hidden = !latestDate;
      if (latestDate) ui.jumpLatestBtn.textContent = `View latest restored data (${latestDate})`;
    }
    syncMaterialPanels();
  }

  async function captureCurrentMaterial() {
    const source = selectedSource();
    if (source === 'managed-key') {
      const choice = state.managedChoices.find(c => c.selection.keyId === ui.material.managedKey.value);
      if (!choice) throw safeError('Choose an available key generation. No other key will be tried.', { kind: 'material-required', needsMaterial: true });
      return captureRestoreMaterial({ source, managedChoice: choice, cryptoApi: ports.window.crypto });
    }
    return captureRestoreMaterial({
      source,
      passphrase: ui.material.passphrase.value,
      recoveryFile: ui.material.recoveryFile.files?.[0] || null,
      cryptoApi: ports.window.crypto
    });
  }

  async function runPreview() {
    if (state.busy || state.disposed) return;
    const existing = hasActiveJob();
    const file = existing ? null : ui.fileInput.files?.[0];
    if (!existing && !file) return;
    const gen = ++state.generation;
    requestController?.abort();
    const controller = new AbortController();
    requestController = controller;
    let material = null;
    clearError();
    renderRestoreConflicts(d, ui.conflicts, null, null);
    setBusy(true);
    setProgress(existing ? 'validating' : 'uploading', existing ? 55 : 25,
      existing ? 'Reviewing the staged archive…' : 'Uploading backup ZIP once…');
    try {
      let job = existing ? state.job : null;
      if (!existing) {
        state.continuityRefused = false;
        const uploaded = await client.upload(file, { signal: controller.signal });
        if (gen !== state.generation || state.disposed || controller.signal.aborted) return;
        if (!isValidRestoreJob(uploaded)) throw safeError('The staged archive confirmation could not be verified. Choose the ZIP and try again.');
        state.job = uploaded;
        state.verifiedJob = { id: uploaded.id, sha256: uploaded.sha256 };
        job = uploaded;
        persistPointer();
        if (isProtectedRestoreJob(job)) {
          state.protectedRefused = true;
          showError({ kind: 'unsupported-version', heading: PROTECTED_FIRST_RUN_HEADING, message: PROTECTED_FIRST_RUN_MESSAGE, nextStep: PROTECTED_FIRST_RUN_NEXT });
          return;
        }
      }
      setProgress('validating', 60, 'Checking checksums and archive contents…');
      material = await captureCurrentMaterial();
      if (gen !== state.generation || state.disposed || controller.signal.aborted) return;
      let keyConfirmation = null;
      if (material.source === 'recovery-file' || material.source === 'managed-key') {
        keyConfirmation = await requestOwnerConfirmation({ job, phase: 'preview', material, signal: controller.signal });
        if (!keyConfirmation || gen !== state.generation || state.disposed || controller.signal.aborted) return;
      }
      setProgress('validating', 75, 'Reading backup preview…');
      const result = await client.preview(job, material.payload, { keyConfirmation, signal: controller.signal });
      if (gen !== state.generation || state.disposed || controller.signal.aborted) return;
      if (!isValidRestoreJob(result) || !isSameRestoreArchive(result, job) || !result.preview) {
        throw safeError('The preview does not match the uploaded archive. Nothing was applied.');
      }
      try { validateStagedPreview(result.preview); } catch (err) { throw safeError(err.message); }
      if (result.status === 'applied' || result.status === 'interrupted') {
        adoptStatus(result, job);
        if (result.status === 'applied' || state.cancelConflict || state.evidenceUnverified) return;
      }
      state.job = { ...job, ...result, ...(isValidRestoreMode(job.mode) ? { mode: job.mode } : {}) };
      state.verifiedJob = { id: result.id, sha256: result.sha256 };
      persistPointer();
      if (isProtectedRestoreJob(state.job) || result.preview.archive_scope === 'protected_resident_profile') {
        state.protectedRefused = true;
        state.preview = null;
        renderOnboardingPreviewSummary(d, ui, state.job, null);
        showError({ kind: 'unsupported-version', heading: PROTECTED_FIRST_RUN_HEADING, message: PROTECTED_FIRST_RUN_MESSAGE, nextStep: PROTECTED_FIRST_RUN_NEXT });
        return;
      }
      if (result.preview.archive_scope === 'keeper_continuity') {
        refuseContinuity();
        return;
      }
      state.protectedRefused = false;
      state.preview = result.preview;
      state.hadDormantAuthority = Boolean(result.preview.sensor_authority);
      renderOnboardingPreviewSummary(d, ui, state.job, result.preview);
      renderRestoreConflicts(d, ui.conflicts, result.preview, null);
      ports.showToast('Backup preview ready. Review before restoring.', 'success');
    } catch (error) {
      if (gen !== state.generation || state.disposed) return;
      const info = error?.kind ? error : describeRestoreError({ status: error?.status || 0 }, { code: error?.code || '' });
      showError({ ...info, message: error?.safeCopy ? error.message : info.message });
      if (error?.details) renderRestoreConflicts(d, ui.conflicts, null, error.details);
    } finally {
      wipeMaterialPayload(material);
      if (gen === state.generation) { clearMaterialInputs(); setProgress('idle'); setBusy(false); }
      if (requestController === controller) requestController = null;
    }
  }

  async function runApply() {
    if (state.busy || state.disposed || !state.job) return;
    const job = state.job;
    const pending = completionPending();
    if (state.continuityRefused || (pending && (!isJobVerified() || state.completionUnverified || !isValidRestoreMode(job.mode)))) return;
    const mode = pending || job.status === 'interrupted' ? (job.mode || 'additive') : ui.modeSelect.value;
    const zones = (state.preview?.terrariums || []).map(t => t.name || t.id).join(', ');
    const dormant = state.preview?.sensor_authority ? `\n\nCanonical sensor history: ${DORMANT_NOTICE}` : '';
    const confirmGen = state.generation;
    const confirmed = await ports.showConfirmDialog({
      title: pending ? 'Finish this restore?' : job.status === 'interrupted' ? 'Resume this restore?' : 'Restore this backup?',
      message: pending
        ? `Files are already applied. Finish records completion for this archive in ${mode} mode without re-uploading or reapplying.${dormant}\n\nArchive SHA-256: ${job.sha256}`
        : `${mode === 'overwrite' ? 'Explicit overwrite may replace listed conflicting files.' : 'Additive mode refuses conflicts with existing files.'}${zones ? `\nEnclosures / zones: ${zones}.` : ''}${dormant}\n\nArchive SHA-256: ${job.sha256}`,
      confirmLabel: pending ? 'Finish restore' : job.status === 'interrupted' ? 'Resume restore' : 'Restore backup',
      cancelLabel: 'Cancel', variant: 'danger', icon: '⚠️', scrollable: true, reviewLabel: 'Restore confirmation details'
    });
    if (!confirmed || state.disposed || state.job !== job || confirmGen !== state.generation) { clearMaterialInputs(); return; }
    state.job = { ...job, mode };
    persistPointer();
    const gen = ++state.generation;
    requestController?.abort();
    const controller = new AbortController();
    requestController = controller;
    let material = null;
    clearError();
    setBusy(true);
    setProgress(pending ? 'finishing' : 'applying', pending ? 85 : 70,
      pending ? 'Recording restore completion…' : 'Writing reviewed backup files… Keep this window open.');
    try {
      material = pending ? { source: 'none', payload: Object.create(null) } : await captureCurrentMaterial();
      if (gen !== state.generation || state.disposed || controller.signal.aborted) return;
      let keyConfirmation = null;
      if (!pending && (material.source === 'recovery-file' || material.source === 'managed-key')) {
        keyConfirmation = await requestOwnerConfirmation({ job, phase: 'apply', material, signal: controller.signal });
        if (!keyConfirmation || gen !== state.generation || state.disposed || controller.signal.aborted) return;
      }
      const conflictJobId = !pending && mode === 'additive' && state.preview?.archive_scope === 'selective' ? job.id : null;
      const result = await client.apply(job, mode, material.payload, { keyConfirmation, signal: controller.signal, conflictJobId, completionOnly: pending });
      if (gen !== state.generation || state.disposed || controller.signal.aborted) return;
      const receipt = validateRestoreApplyReceipt(result, job, mode, { allowContinuity: false });
      if (!receipt.valid) {
        state.verifiedJob = null;
        state.preview = null;
        state.completionUnverified = true;
        persistPointer();
        throw safeError('Restore completion could not be verified. Refresh status before continuing.', { unreadableSuccess: true });
      }
      if (result.key_accounting_warning) {
        ui.keyWarning.textContent = KEY_ACCOUNTING_COPY;
        ui.keyWarning.hidden = false;
      }
      const isPending = receipt.pending;
      if (isPending) {
        state.verifiedJob = { id: job.id, sha256: job.sha256 };
        state.job = { ...job, ...result, id: job.id, sha256: job.sha256, mode, status: 'applied', completion_pending: true };
        state.completionUnverified = Boolean(result.persistence_warning && result.persistence_warning.code !== 'RESTORE_APPLY_PERSIST_FAILED');
        persistPointer();
        return;
      }
      state.job = { ...job, ...result, id: job.id, sha256: job.sha256, mode, status: 'applied', completion_pending: false };
      state.preview = null;
      state.appliedResult = result;
      persistPointer();
      renderRestoreConflicts(d, ui.conflicts, null, null);
      ports.showToast('Backup restored successfully.', 'success');
    } catch (error) {
      if (gen !== state.generation || state.disposed) return;
      if (error?.restoreConflict !== true) { state.verifiedJob = null; state.preview = null; }
      if (completionPending()) state.completionUnverified = true;
      if (error?.unreadableSuccess) {
        state.completionUnverified = true;
        state.verifiedJob = null;
        state.preview = null;
        state.evidenceUnverified = true;
      }
      if (error?.restoreConflict === true) {
        state.job = { ...state.job, status: 'interrupted' };
        state.cancelConflict = true;
        state.preview = null;
        showError({ kind: 'conflict', heading: 'Restore conflict', message: SELECTIVE_CONFLICT_COPY, nextStep: 'Cancel this staged restore before starting another.' });
      } else {
        const info = error?.kind ? error : describeRestoreError({ status: error?.status || 0 }, { code: error?.code || '' });
        showError({ ...info, message: error?.safeCopy ? error.message : info.message });
      }
      if (error?.details) renderRestoreConflicts(d, ui.conflicts, null, error.details);
    } finally {
      wipeMaterialPayload(material);
      if (gen === state.generation) { clearMaterialInputs(); setProgress('idle'); setBusy(false); }
      if (requestController === controller) requestController = null;
    }
  }

  function refuseContinuity() {
    state.continuityRefused = true;
    state.preview = null;
    renderOnboardingPreviewSummary(d, ui, state.job, null);
    showError({ kind: 'unsupported-version', heading: 'Keeper continuity archive cannot start a new installation',
      message: 'Keeper continuity archives restore historical attribution records only and do not create enclosures.',
      nextStep: 'Cancel this staged restore or return to setup, restore a main enclosure backup or create a terrarium first, then import keeper continuity in Settings → Data & Support.' });
  }

  function adoptStatus(status, job) {
    if (isValidRestoreMode(job.mode) && status.mode && status.mode !== job.mode) {
      throw safeError('The restore mode changed. Refresh status before continuing.');
    }
    state.verifiedJob = { id: status.id, sha256: status.sha256 };
    state.cancelConflict = status.cancel_required === true || status.recovery_guidance === 'cancel_additive_conflict';
    state.evidenceUnverified = status.status === 'interrupted' && !state.cancelConflict &&
      ((Object.hasOwn(status, 'recovery_guidance') && status.recovery_guidance !== 'review_to_resume') ||
       status.error?.code === 'RESTORE_JOB_RECOVERY_PROOF_REQUIRED');
    const invalidCompletion = status.status === 'applied' && !validCompletionEvidence(status);
    const pending = status.status === 'applied' && (invalidCompletion || status.completion_pending === true || Boolean(status.persistence_warning));
    state.job = { ...status, id: job.id, sha256: job.sha256, ...(isValidRestoreMode(status.mode || job.mode) ? { mode: status.mode || job.mode } : {}), ...(pending ? { completion_pending: true } : {}) };
    if (status.status !== 'applied') delete state.job.completion_pending;
    state.completionUnverified = invalidCompletion;
    state.preview = null;
    state.protectedRefused = isProtectedRestoreJob(state.job);
    state.continuityRefused = status.restore_scope === 'keeper_continuity';
    if (state.protectedRefused) {
      showError({ kind: 'unsupported-version', heading: PROTECTED_FIRST_RUN_HEADING, message: PROTECTED_FIRST_RUN_MESSAGE, nextStep: PROTECTED_FIRST_RUN_NEXT });
    } else if (state.continuityRefused) refuseContinuity();
    renderOnboardingPreviewSummary(d, ui, state.job, null);
    persistPointer();
    if (status.status === 'applied' && !pending && !state.protectedRefused && !state.continuityRefused) {
      state.appliedResult = status;
    }
  }

  async function runRefresh() {
    if (state.busy || state.disposed || !state.job) return;
    const job = state.job;
    const gen = ++state.generation;
    requestController?.abort();
    const controller = new AbortController();
    requestController = controller;
    clearError();
    setBusy(true);
    setProgress('validating', null, 'Checking staged restore status…');
    try {
      const status = await client.status(job.id, { signal: controller.signal });
      if (gen !== state.generation || state.disposed || controller.signal.aborted) return;
      if (!isValidRestoreJob(status) || !isSameRestoreArchive(status, job)) {
        throw safeError('The staged archive no longer matches its confirmation.');
      }
      adoptStatus(status, job);
    } catch (error) {
      if (gen !== state.generation || state.disposed) return;
      state.verifiedJob = null;
      state.preview = null;
      if (error?.code === 'RESTORE_JOB_NOT_FOUND') {
        state.job = null; state.protectedRefused = false; state.continuityRefused = false;
        state.cancelConflict = false; state.evidenceUnverified = false; state.completionUnverified = false;
        ui.fileInput.value = '';
        renderOnboardingPreviewSummary(d, ui, null, null);
        persistPointer();
        showError({ message: 'The staged archive expired or is no longer available. Choose a ZIP and preview it again.' });
        return;
      }
      if (completionPending()) state.completionUnverified = true;
      const info = error?.kind ? error : describeRestoreError({ status: error?.status || 0 }, { code: error?.code || '' });
      showError({ ...info, message: error?.safeCopy ? error.message : info.message });
    } finally {
      if (gen === state.generation) { clearMaterialInputs(); setProgress('idle'); setBusy(false); }
      if (requestController === controller) requestController = null;
    }
  }

  async function runCancel() {
    if (state.busy || state.disposed || !hasActiveJob() || !isJobVerified() || completionPending() || state.protectedRefused || isProtectedRestoreJob(state.job)) return;
    const job = state.job;
    const confirmGen = state.generation;
    const confirmed = await ports.showConfirmDialog({
      title: 'Cancel this staged restore?',
      message: 'Cancelling removes the staged upload and releases the restore lock. It does not undo files already restored.',
      confirmLabel: 'Cancel restore', cancelLabel: 'Keep staged restore', variant: 'danger'
    });
    if (!confirmed || state.disposed || state.job !== job || confirmGen !== state.generation || !isJobVerified()) return;
    const gen = ++state.generation;
    requestController?.abort();
    const controller = new AbortController();
    requestController = controller;
    setBusy(true);
    try {
      const result = await client.abort(job.id, { signal: controller.signal });
      if (gen !== state.generation || state.disposed || controller.signal.aborted) return;
      if (result.status !== 'aborted') throw safeError('Cancellation is not complete. Refresh status.');
      state.job = null; state.preview = null; state.protectedRefused = false; state.continuityRefused = false;
      state.verifiedJob = null; state.completionUnverified = false;
      state.cancelConflict = false; state.evidenceUnverified = false;
      ui.fileInput.value = '';
      clearError();
      renderOnboardingPreviewSummary(d, ui, null, null);
      renderRestoreConflicts(d, ui.conflicts, null, null);
      persistPointer();
      ports.showToast('Staged restore cancelled.', 'info');
    } catch (error) {
      if (gen !== state.generation || state.disposed) return;
      showError({ kind: 'interrupted', heading: 'Could not cancel restore', message: error?.safeCopy ? error.message : 'Refresh status before continuing.', nextStep: 'Refresh status.' });
    } finally {
      if (gen === state.generation) { clearMaterialInputs(); setBusy(false); }
      if (requestController === controller) requestController = null;
    }
  }

  async function recover() {
    if (state.disposed || state.job) return;
    const pointer = readRestorePointer(ports.window.localStorage);
    if (!isValidRestoreJob(pointer)) return;
    state.job = { id: pointer.id, sha256: pointer.sha256, ...(isValidRestoreMode(pointer.mode) ? { mode: pointer.mode } : {}),
      ...(pointer.completion_pending === true ? { status: 'applied', completion_pending: true } : {}) };
    render();
    await runRefresh();
  }

  function open({ recoverExisting = false } = {}) {
    if (state.disposed) return;
    state.open = true;
    ports.mount.hidden = false;
    render();
    void loadManagedKeyStatus();
    if (recoverExisting) {
      void recover();
      (ui.refreshBtn.hidden ? ui.primaryBtn : ui.refreshBtn).focus?.({ preventScroll: true });
      return;
    }
    (ui.fileInput.disabled ? ui.primaryBtn : ui.fileInput).focus?.({ preventScroll: true });
  }

  function close() {
    interruptPendingWork();
    state.open = false;
    ports.mount.hidden = true;
    ports.onBusyChange(false);
  }

  function dispose() {
    if (state.disposed) return;
    state.disposed = true;
    interruptPendingWork();
    listenerController.abort();
    ports.onBusyChange(false);
  }

  const opts = { signal: listenerController.signal };
  ui.backBtn.addEventListener('click', () => { if (!isBusy() && (!hasActiveJob() || state.protectedRefused || state.continuityRefused)) { close(); ports.onBack(); } }, opts);
  ui.fileInput.addEventListener('change', () => { if (!hasActiveJob()) state.continuityRefused = false; clearError(); render(); }, opts);
  Object.values(ui.material.radios).forEach(r => r.addEventListener('change', syncMaterialPanels, opts));
  ui.material.managedKey.addEventListener('change', syncMaterialPanels, opts);
  ui.ownerConfirm.form.addEventListener('submit', e => void handleOwnerConfirmSubmit(e), opts);
  ui.ownerConfirm.cancel.addEventListener('click', cancelPendingConfirm, opts);
  ui.primaryBtn.addEventListener('click', () => {
    if (ui.primaryBtn.dataset.action === 'apply') void runApply();
    else void runPreview();
  }, opts);
  ui.refreshBtn.addEventListener('click', () => void runRefresh(), opts);
  ui.cancelBtn.addEventListener('click', () => void runCancel(), opts);
  ui.openDashBtn.addEventListener('click', () => {
    const result = state.appliedResult;
    close();
    ports.onComplete({ result, jumpDate: null });
  }, opts);
  ui.jumpLatestBtn.addEventListener('click', () => {
    const result = state.appliedResult;
    const jumpDate = result?.restore_audit?.view_latest_data_date || null;
    close();
    ports.onComplete({ result, jumpDate });
  }, opts);
  ports.window.addEventListener('pagehide', event => {
    state.refreshOnReturn = event.persisted && Boolean(state.job);
    interruptPendingWork();
  }, opts);
  ports.window.addEventListener('pageshow', event => {
    if (event.persisted && state.open && state.refreshOnReturn && state.job) {
      state.refreshOnReturn = false;
      void runRefresh();
    }
  }, opts);

  function resetCompleted() {
    state.job = null; state.preview = null; state.appliedResult = null; state.verifiedJob = null;
    state.hadDormantAuthority = false; state.protectedRefused = false; state.continuityRefused = false;
    state.cancelConflict = false; state.evidenceUnverified = false; state.completionUnverified = false;
    ui.fileInput.value = '';
    clearError();
    renderOnboardingPreviewSummary(d, ui, null, null);
    persistPointer();
    render();
  }

  return Object.freeze({ open, close, recover, resetCompleted, interrupt: interruptPendingWork, isBusy, hasActiveJob, dispose });
}
