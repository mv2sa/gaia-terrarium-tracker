import { requirePorts } from '../../core/ports.js';
import { experimentalIdentityKey } from '../../core/experimental-access.js';
import { showScopedToast } from '../../core/ui-primitives.js';
import { captureRecordActor } from '../evidence/record-actor.js';
import { validateStagedPreview } from './selective-view.js';
import { DORMANT_NOTICE } from './sensor-authority-view.js';
import { restoreKeyChoices, validateBackupKeyStatus } from './owner-workflow-contract.js';
import { describeRestoreError, RESTORE_PHASE_COPY } from './restore-copy.js';
import {
  isValidRestoreJob,
  isValidRestoreMode,
  acceptsRestoreMode,
  pendingSelectiveFinish,
  reviewedRestoreStatus,
  restoreStatusFields,
  observeRestoreEvidence,
  reviewedMode,
  isSameRestoreArchive,
  newerRestoreFinish,
  isProtectedRestoreJob,
  cancellationBlocked,
  restoreWriteEvidence,
  acceptsAbortStatus,
  CANCELLATION_UNCONFIRMED,
  cancellationRefusal,
  unavailableRestoreStatus,
  confirmedCancellation,
  confirmedNoWrites,
  readRestorePointer,
  recoveryChecks,
  restorePointer,
  restoreStorage,
  watchRestoreReference,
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

const bindings = new WeakMap();
const detached = new WeakMap();

export function hasDetachedOnboardingRestore(ctx, mount) {
  return !ctx.state?.experimentalFeatures?.scopeChanged && detached.get(mount)?.identity === experimentalIdentityKey(ctx);
}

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
  bindings.get(ports.mount)?.();
  const identity = experimentalIdentityKey(ctx);
  const remembered = hasDetachedOnboardingRestore(ctx, ports.mount) ? detached.get(ports.mount).pointer : null;
  detached.delete(ports.mount);
  const ui = buildOnboardingRestoreDom(d, ports.mount);
  const client = createRestoreJobClient({ fetch: ports.fetch });
  const reference = watchRestoreReference();
  const storage = () => restoreStorage(ports.window);
  const saved = remembered && reference.recover(storage(), remembered);
  // A dispatch can appear between disposal and rebind. A known Finish still
  // takes precedence over a mode-only pointer for the same archive.
  const preferSaved = saved?.completion_pending || (saved?.mode && !remembered.completion_pending);
  const inherited = remembered && (!saved || isSameRestoreArchive(saved, remembered))
    ? (preferSaved ? { ...saved, ...recoveryChecks(remembered) } : remembered) : null;
  const listenerController = new AbortController();
  const state = {
    open: false, disposed: false, busy: false, generation: 0,
    job: inherited, preview: null, appliedResult: null,
    protectedRefused: false, continuityRefused: false, cancelConflict: false, evidenceUnverified: Boolean(inherited),
    completionUnverified: false, managedChoices: [], keyStatusLoaded: false,
    pendingConfirm: null, verifiedJob: null, refreshOnReturn: false
  };
  let requestController = null;

  const finishRequired = () => state.job?.completion_pending === true;
  const needsEvidence = job => finishRequired() || isValidRestoreMode(job.mode) || reference.shared(job) ||
    restoreWriteEvidence(job) || job.checkAbort;
  const completionPending = () => finishRequired() && (state.job.status !== 'interrupted' || pendingSelectiveFinish(state.job));
  const hasActiveJob = () => Boolean(state.job && (completionPending() || !['applied', 'aborted'].includes(state.job.status)));
  const isBusy = () => state.busy || Boolean(state.pendingConfirm);
  const isJobVerified = () => Boolean(state.verifiedJob && state.job && isSameRestoreArchive(state.verifiedJob, state.job));
  const selectedSource = () => Object.entries(ui.material.radios).find(([, r]) => r.checked)?.[0] || 'none';

  function announce(message, tone) {
    const { job, generation } = state;
    showScopedToast(ports.showToast, message, tone, () => {
      if (state.disposed || state.generation !== generation || state.job !== job) return false;
      const saved = readRestorePointer(storage());
      return !saved || (isSameRestoreArchive(saved, job) && !newerRestoreFinish(saved, job) && (!saved.mode || saved.mode === job.mode));
    });
  }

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

  function ownsPointer(expected, store = storage()) {
    if (state.disposed) return false;
    const current = reference.read(store);
    if (!reference.changed(current, expected) && (!current || isSameRestoreArchive(current, expected))) return true;
    // A replacement is only a reference. Drop all decisions made for the
    // previous review, including any in-flight key grant or success panel.
    state.job = isSameRestoreArchive(current, expected) ? { ...current, ...recoveryChecks(expected, current) } : current || expected;
    state.appliedResult = null;
    state.protectedRefused = state.continuityRefused = state.cancelConflict = false;
    state.hadDormantAuthority = false;
    state.evidenceUnverified = state.completionUnverified = true;
    interruptPendingWork();
    ui.fileInput.value = '';
    if (!isSameRestoreArchive(state.job, expected)) ui.keyWarning.hidden = true;
    renderOnboardingPreviewSummary(d, ui, null, null);
    renderRestoreConflicts(d, ui.conflicts, null, null);
    showError({ message: 'The saved restore changed. Refresh status before continuing.' });
    return false;
  }

  function persistPointer(expected = state.job) {
    const store = storage();
    if (!ownsPointer(expected, store)) return false;
    reference.written(store, hasActiveJob() ? state.job : null);
    return true;
  }

  function beginRequest() {
    requestController?.abort();
    const controller = new AbortController();
    requestController = controller;
    const generation = ++state.generation;
    const sameActor = captureRecordActor(ctx);
    const current = () => {
      if (controller.signal.aborted || generation !== state.generation || state.disposed) return false;
      if (sameActor()) return ownsPointer(state.job);
      interruptPendingWork();
      return false;
    };
    return { controller, gen: generation, current };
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

  function requestOwnerConfirmation({ job, phase, material, signal, current }) {
    return new Promise(resolve => {
      state.pendingConfirm = { job, phase, material, signal, current, resolve };
      ui.ownerConfirm.title.textContent = `Confirm ${phase} with Owner password`;
      ui.ownerConfirm.copy.textContent = `${material.summary}. Bound to archive ${job.sha256.slice(0, 16)}… (${phase}).`;
      ui.ownerConfirm.password.value = '';
      ui.ownerConfirm.error.textContent = '';
      ui.ownerConfirm.error.hidden = true;
      ui.ownerConfirm.submit.disabled = false;
      ui.ownerConfirm.cancel.disabled = false;
      ui.ownerConfirm.form.hidden = false;
      ports.onBusyChange(true);
      render();
      ui.ownerConfirm.password.focus();
    });
  }

  async function handleOwnerConfirmSubmit(event) {
    event.preventDefault();
    const pending = state.pendingConfirm;
    if (!pending || !pending.current()) return;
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
      if (state.pendingConfirm !== pending || !pending.current()) return;
      state.pendingConfirm = null;
      ui.ownerConfirm.form.hidden = true;
      ports.onBusyChange(isBusy());
      pending.resolve({ request: confirmation.request, grant: confirmation.grant });
    } catch (error) {
      if (state.pendingConfirm !== pending || !pending.current()) return;
      ui.ownerConfirm.error.textContent = error?.safeCopy ? error.message : 'Owner password confirmation failed. Try again.';
      ui.ownerConfirm.error.hidden = false;
      ui.ownerConfirm.password.focus();
    } finally {
      if (!pending.signal.aborted && !state.disposed && (!state.pendingConfirm || state.pendingConfirm === pending)) {
        ui.ownerConfirm.submit.disabled = false;
        ui.ownerConfirm.cancel.disabled = false;
        render();
      }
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
    ui.selectPanel.hidden = applied || pending || state.protectedRefused || state.job?.missing === true;
    ui.fileInput.disabled = state.busy || active || confirmVisible;
    ui.material.fields.disabled = state.busy || confirmVisible || state.cancelConflict || state.evidenceUnverified;
    const retryMode = reviewedMode(state.job);
    if (retryMode) ui.modeSelect.value = retryMode;
    ui.modeSelect.disabled = state.busy || confirmVisible || pending || Boolean(retryMode) || state.job?.status === 'interrupted'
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
    ui.cancelBtn.hidden = !active || pending || applied || confirmVisible || state.protectedRefused || cancellationBlocked(state.job);
    ui.cancelBtn.disabled = state.busy || !isJobVerified() || ['applying', 'aborting'].includes(state.job?.status);

    const showRecovery = active && !applied && !state.busy && !state.job?.missing &&
      (pending || state.job?.status === 'interrupted' || !state.preview || state.cancelConflict || state.evidenceUnverified);
    ui.recoveryNote.hidden = !showRecovery;
    if (showRecovery) {
      ui.recoveryNote.textContent = pending ? (state.completionUnverified || !isJobVerified() ? COMPLETION_UNVERIFIED_COPY : COMPLETION_PENDING_COPY)
        : state.job?.checkAbort ? 'Earlier files may remain applied. Refresh status to check this restore.'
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
    if (state.busy || !ownsPointer(state.job) || completionPending() || state.evidenceUnverified) return;
    const existing = hasActiveJob();
    const file = existing ? null : ui.fileInput.files?.[0];
    if (!existing && !file) return;
    const { gen, controller, current } = beginRequest();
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
        if (!current()) return;
        if (!isValidRestoreJob(uploaded)) throw safeError('The staged archive confirmation could not be verified. Choose the ZIP and try again.');
        state.job = uploaded;
        state.verifiedJob = { id: uploaded.id, sha256: uploaded.sha256 };
        job = uploaded;
        if (!persistPointer()) return;
        if (isProtectedRestoreJob(job)) {
          state.protectedRefused = true;
          showError({ kind: 'unsupported-version', heading: PROTECTED_FIRST_RUN_HEADING, message: PROTECTED_FIRST_RUN_MESSAGE, nextStep: PROTECTED_FIRST_RUN_NEXT });
          return;
        }
      }
      setProgress('validating', 60, 'Checking checksums and archive contents…');
      material = await captureCurrentMaterial();
      if (!current()) return;
      let keyConfirmation = null;
      if (material.source === 'recovery-file' || material.source === 'managed-key') {
        keyConfirmation = await requestOwnerConfirmation({ job, phase: 'preview', material, signal: controller.signal, current });
        if (!keyConfirmation || !current()) return;
      }
      setProgress('validating', 75, 'Reading backup preview…');
      const reply = await client.preview(job, material.payload, { keyConfirmation, signal: controller.signal });
      if (!current()) return;
      const result = reviewedRestoreStatus(existing ? job : null, reply);
      if (!isValidRestoreJob(result) || !isSameRestoreArchive(result, job) || !result.preview) {
        throw safeError('The preview does not match the uploaded archive. Nothing was applied.');
      }
      try { validateStagedPreview(result.preview); } catch (err) { throw safeError(err.message); }
      if (result.status === 'applied' || result.status === 'interrupted') {
        adoptStatus(result, job);
        if (result.status === 'applied' || state.cancelConflict || state.evidenceUnverified) return;
      }
      if (finishRequired() && result.status !== 'interrupted') throw safeError(COMPLETION_UNVERIFIED_COPY);
      if (!acceptsRestoreMode(job, result, !existing)) throw safeError(VERIFY_EVIDENCE_COPY);
      state.job = { ...job, ...result, ...restoreStatusFields(job, result), ...(finishRequired() ? { completion_pending: true } : {}) };
      state.verifiedJob = { id: result.id, sha256: result.sha256 };
      if (!persistPointer(job)) return;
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
      announce('Backup preview ready. Review before restoring.', 'success');
    } catch (error) {
      if (!current()) return;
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
    if (state.busy || !state.job || !ownsPointer(state.job) || state.evidenceUnverified) return;
    const job = state.job;
    const pending = completionPending();
    if (!pending && !state.preview) return;
    if (state.continuityRefused || (pending && (!isJobVerified() || state.completionUnverified || !isValidRestoreMode(job.mode)))) return;
    const mode = pending || job.status === 'interrupted' ? job.mode : reviewedMode(job) || ui.modeSelect.value;
    if (!isValidRestoreMode(mode)) return;
    const zones = (state.preview?.terrariums || []).map(t => t.name || t.id).join(', ');
    const dormant = state.preview?.sensor_authority ? `\n\nCanonical sensor history: ${DORMANT_NOTICE}` : '';
    const { gen, controller, current } = beginRequest();
    const confirmed = await ports.showConfirmDialog({
      signal: controller.signal,
      title: pending ? 'Finish this restore?' : job.status === 'interrupted' ? 'Resume this restore?' : 'Restore this backup?',
      message: pending
        ? `Files are already applied. Finish records completion for this archive in ${mode} mode without re-uploading or reapplying.${dormant}\n\nArchive SHA-256: ${job.sha256}`
        : `${mode === 'overwrite' ? 'Explicit overwrite may replace listed conflicting files.' : 'Additive mode refuses conflicts with existing files.'}${zones ? `\nEnclosures / zones: ${zones}.` : ''}${dormant}\n\nArchive SHA-256: ${job.sha256}`,
      confirmLabel: pending ? 'Finish restore' : job.status === 'interrupted' ? 'Resume restore' : 'Restore backup',
      cancelLabel: 'Cancel', variant: 'danger', icon: '⚠️', scrollable: true, reviewLabel: 'Restore confirmation details'
    });
    if (!current() || state.job !== job) return;
    if (!confirmed || (!pending && job.status !== 'interrupted' && ui.modeSelect.value !== mode)) {
      clearMaterialInputs();
      requestController = null;
      return;
    }
    state.job = { ...job, mode };
    if (!persistPointer(job)) return;
    let material = null;
    clearError();
    setBusy(true);
    setProgress(pending ? 'finishing' : 'applying', pending ? 85 : 70,
      pending ? 'Recording restore completion…' : 'Writing reviewed backup files… Keep this window open.');
    try {
      material = pending ? { source: 'none', payload: Object.create(null) } : await captureCurrentMaterial();
      if (!current()) return;
      let keyConfirmation = null;
      if (!pending && (material.source === 'recovery-file' || material.source === 'managed-key')) {
        keyConfirmation = await requestOwnerConfirmation({ job, phase: 'apply', material, signal: controller.signal, current });
        if (!keyConfirmation || !current()) return;
      }
      const conflictJobId = !pending && mode === 'additive' && state.preview?.archive_scope === 'selective' ? job.id : null;
      if (!current()) return;
      const result = await client.apply(job, mode, material.payload, { keyConfirmation, signal: controller.signal, conflictJobId, completionOnly: pending });
      const receipt = validateRestoreApplyReceipt(result, job, mode, { allowContinuity: false });
      if (receipt.pending && gen === state.generation) state.job.completion_pending = true;
      if (!current()) return;
      if (!receipt.valid) {
        state.verifiedJob = null;
        state.preview = null;
        state.completionUnverified = true;
        if (result.completion_pending !== undefined || result.persistence_warning) {
          state.job = { ...job, mode, status: 'applied', completion_pending: true };
        }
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
      if (!persistPointer(job)) return;
      renderRestoreConflicts(d, ui.conflicts, null, null);
      announce('Backup restored successfully.', 'success');
    } catch (error) {
      if (!current()) return;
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
      nextStep: cancellationBlocked(state.job) || state.job.status === 'applied'
        ? 'Return to setup. Check this restore in Settings → Data & Support on the original installation.'
        : 'Cancel this staged restore or return to setup, restore a main enclosure backup or create a terrarium first, then import keeper continuity in Settings → Data & Support.' });
  }

  function adoptStatus(status, job) {
    const disputed = observeRestoreEvidence(job, status);
    if (disputed) {
      state.job = disputed;
      state.preview = state.verifiedJob = null;
      state.completionUnverified = true;
      persistPointer(job);
      throw safeError(COMPLETION_UNVERIFIED_COPY);
    }
    if (!acceptsAbortStatus(job, status)) {
      throw safeError(CANCELLATION_UNCONFIRMED);
    }
    if (finishRequired() && !pendingSelectiveFinish(status) && (!['applied', 'interrupted'].includes(status.status) ||
        !isValidRestoreMode(status.mode) || status.protected_scope !== undefined || status.cleanup_warning ||
        (status.status === 'applied' && status.recovery_required) ||
        (status.status === 'interrupted' && (status.persistence_warning ||
          (status.completion_pending !== undefined && status.completion_pending !== false))))) {
      throw safeError(COMPLETION_UNVERIFIED_COPY);
    }
    if (!acceptsRestoreMode(job, status)) {
      state.evidenceUnverified = true;
      if (status.restore_scope === 'keeper_continuity' && status.status === 'interrupted') {
        state.verifiedJob = null;
        state.job = { ...job, restore_scope: 'keeper_continuity', continuity_abort_allowed: false };
        return refuseContinuity();
      }
      throw safeError(status.status === 'interrupted' ? VERIFY_EVIDENCE_COPY : 'The restore mode changed. Refresh status before continuing.');
    }
    state.verifiedJob = { id: status.id, sha256: status.sha256 };
    const fields = restoreStatusFields(job, status);
    state.cancelConflict = fields.cancel_required || status.cancel_required === true || status.recovery_guidance === 'cancel_additive_conflict';
    state.evidenceUnverified = ['applying', 'aborting'].includes(status.status) || (status.status === 'interrupted' && !state.cancelConflict &&
      (!isValidRestoreMode(status.mode) || (Object.hasOwn(status, 'recovery_guidance') && status.recovery_guidance !== 'review_to_resume') ||
       status.error?.code === 'RESTORE_JOB_RECOVERY_PROOF_REQUIRED'));
    const invalidCompletion = status.status === 'applied' && !validCompletionEvidence(status);
    const pending = pendingSelectiveFinish(status) || (status.status === 'applied' &&
      (finishRequired() || invalidCompletion || status.completion_pending === true || Boolean(status.persistence_warning)));
    state.job = { ...status, id: job.id, sha256: job.sha256, ...fields, ...(pending ? { completion_pending: true } : {}) };
    if (status.status !== 'applied' && !pending) {
      if (job.completion_pending) state.job.completion_pending = true;
      else delete state.job.completion_pending;
    }
    state.completionUnverified = invalidCompletion || (pending && !isValidRestoreMode(status.mode));
    if (status.key_accounting_warning) {
      ui.keyWarning.textContent = KEY_ACCOUNTING_COPY;
      ui.keyWarning.hidden = false;
    }
    state.preview = null;
    state.protectedRefused = isProtectedRestoreJob(state.job);
    state.continuityRefused = status.restore_scope === 'keeper_continuity';
    if (state.protectedRefused) {
      showError({ kind: 'unsupported-version', heading: PROTECTED_FIRST_RUN_HEADING, message: PROTECTED_FIRST_RUN_MESSAGE, nextStep: PROTECTED_FIRST_RUN_NEXT });
    } else if (state.continuityRefused) refuseContinuity();
    renderOnboardingPreviewSummary(d, ui, state.job, null);
    if (!persistPointer(job)) return;
    if (status.status === 'aborted' && !state.protectedRefused && !state.continuityRefused) {
      resetCompleted();
      showError({ heading: 'Staged restore cancelled', message: 'Earlier files may remain applied. Check your records before restoring again.' });
      return;
    }
    if (status.status === 'applied' && !pending && !state.protectedRefused && !state.continuityRefused) {
      state.appliedResult = status;
    }
  }

  async function runRefresh() {
    if (state.busy || !state.job || !ownsPointer(state.job)) return;
    const job = state.job;
    const { gen, controller, current } = beginRequest();
    clearError();
    setBusy(true);
    setProgress('validating', null, 'Checking staged restore status…');
    try {
      const status = await client.status(job.id, { signal: controller.signal });
      if (!current()) return;
      if (!isValidRestoreJob(status) || !isSameRestoreArchive(status, job)) {
        throw safeError('The staged archive no longer matches its confirmation.');
      }
      adoptStatus(status, job);
    } catch (error) {
      if (!current()) return;
      state.verifiedJob = null;
      state.preview = null;
      if (error?.code === 'RESTORE_JOB_NOT_FOUND') {
        if (needsEvidence(job) || error.status !== 404) {
          job.missing = true;
          renderOnboardingPreviewSummary(d, ui, null, null);
          state.completionUnverified = true;
          state.evidenceUnverified = true;
          showError({ message: finishRequired() ? 'Finish restore still needs completion evidence.' : 'Restore outcome unknown.',
            nextStep: 'Refresh status if the original job becomes available. Do not reapply.' });
          return;
        }
        state.job = null; state.protectedRefused = false; state.continuityRefused = false;
        state.cancelConflict = false; state.evidenceUnverified = false; state.completionUnverified = false;
        ui.fileInput.value = '';
        renderOnboardingPreviewSummary(d, ui, null, null);
        if (!persistPointer(job)) return;
        showError({ message: 'The staged archive expired or is no longer available. Choose a ZIP and preview it again.' });
        return;
      }
      if (completionPending()) state.completionUnverified = true;
      if (job.checkAbort && !finishRequired()) {
        showError({ kind: 'interrupted', message: unavailableRestoreStatus(job, error),
          nextStep: job.missing ? 'Refresh status if the original job becomes available. Do not reapply.' : '' });
        return;
      }
      const info = error?.kind ? error : describeRestoreError({ status: error?.status || 0 }, { code: error?.code || '' });
      showError({ ...info, message: error?.safeCopy ? error.message : info.message });
    } finally {
      if (gen === state.generation) { clearMaterialInputs(); setProgress('idle'); setBusy(false); }
      if (requestController === controller) requestController = null;
    }
  }

  async function runCancel() {
    if (state.busy || state.disposed || !hasActiveJob() || !isJobVerified() || completionPending() || state.protectedRefused || cancellationBlocked(state.job)) return;
    const job = state.job;
    if (['applying', 'aborting'].includes(job.status)) return;
    if (!ownsPointer(job)) return;
    const { gen, controller, current } = beginRequest();
    const confirmed = await ports.showConfirmDialog({
      signal: controller.signal,
      title: 'Cancel this staged restore?',
      message: 'Cancelling does not undo files already restored. Wait for cancellation to finish before starting another restore.',
      confirmLabel: 'Cancel restore', cancelLabel: 'Keep staged restore', variant: 'danger'
    });
    if (!current() || state.job !== job || !isJobVerified()) return;
    if (!confirmed) { requestController = null; return; }
    job.checkAbort = 'sent';
    state.verifiedJob = state.preview = null;
    state.evidenceUnverified = true;
    renderOnboardingPreviewSummary(d, ui, null, null);
    renderRestoreConflicts(d, ui.conflicts, null, null);
    setBusy(true);
    try {
      if (!current()) return;
      const result = await client.abort(job.id, { signal: controller.signal });
      if (!current()) return;
      if (result.status !== 'aborted' || (result.id && result.id !== job.id)) throw safeError(CANCELLATION_UNCONFIRMED);
      if (finishRequired()) {
        showError({ message: 'Cancellation cannot verify completion. Keep the original restore evidence.' });
        return;
      }
      job.checkAbort = 'aborted';
      const status = await client.status(job.id, { signal: controller.signal });
      if (!current()) return;
      if (isSameRestoreArchive(job, status) && status.status === 'applied') return adoptStatus(status, job);
      if (!confirmedCancellation(job, status)) throw safeError(CANCELLATION_UNCONFIRMED);
      if (!confirmedNoWrites(status)) return adoptStatus(status, job);
      state.job = null; state.preview = null; state.protectedRefused = false; state.continuityRefused = false;
      state.verifiedJob = null; state.completionUnverified = false;
      state.cancelConflict = false; state.evidenceUnverified = false;
      ui.fileInput.value = '';
      clearError();
      renderOnboardingPreviewSummary(d, ui, null, null);
      renderRestoreConflicts(d, ui.conflicts, null, null);
      if (!persistPointer(job)) return;
      announce('Staged restore cancelled.', 'info');
    } catch (error) {
      if (!current()) return;
      const refusal = job.checkAbort === 'sent' && cancellationRefusal(error);
      if (job.checkAbort === 'sent' && error?.code === 'RESTORE_JOB_ALREADY_APPLIED') job.checkAbort = 'applied';
      showError({ kind: 'interrupted', heading: refusal ? 'Could not cancel restore' : 'Restore needs attention',
        message: refusal || CANCELLATION_UNCONFIRMED });
    } finally {
      if (gen === state.generation) { clearMaterialInputs(); setBusy(false); }
      if (requestController === controller) requestController = null;
    }
  }

  async function recover() {
    if (state.disposed || state.busy) return;
    if (state.job === inherited && inherited) return runRefresh();
    if (state.job) return;
    const pointer = reference.recover(storage());
    if (!isValidRestoreJob(pointer)) return;
    state.job = { id: pointer.id, sha256: pointer.sha256, ...(isValidRestoreMode(pointer.mode) ? { mode: pointer.mode } : {}),
      ...(pointer.completion_pending === true ? { status: 'applied', completion_pending: true } : {}) };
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
    if (hasActiveJob()) ownsPointer(state.job);
    state.disposed = true;
    // The same mount can be rebound while storage is denied. Retain only
    // the unresolved reference, never the prior review or its authorization.
    if (hasActiveJob() && identity === experimentalIdentityKey(ctx) && needsEvidence(state.job)) {
      detached.set(ports.mount, { identity, pointer: { ...restorePointer(state.job), ...recoveryChecks(state.job) } });
    }
    bindings.delete(ports.mount);
    interruptPendingWork();
    listenerController.abort();
    ports.onBusyChange(false);
  }

  const opts = { signal: listenerController.signal };
  bindings.set(ports.mount, dispose);
  ports.window.addEventListener('storage', () => {
    if (state.open && (state.job || state.busy)) ownsPointer(state.job);
  }, opts);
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
    if (!state.appliedResult || !ownsPointer(state.job)) return;
    const result = state.appliedResult;
    close();
    ports.onComplete({ result, jumpDate: null });
  }, opts);
  ui.jumpLatestBtn.addEventListener('click', () => {
    if (!state.appliedResult || !ownsPointer(state.job)) return;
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
    render();
  }

  return Object.freeze({ open, close, recover, resetCompleted, interrupt: interruptPendingWork, isBusy, hasActiveJob, dispose });
}
