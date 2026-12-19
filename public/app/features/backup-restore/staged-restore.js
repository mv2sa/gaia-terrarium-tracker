import { requirePorts } from '../../core/ports.js';
import { prepareFieldDraftCommit } from '../../core/field-drafts.js';
import { experimentalIdentityKey, experimentalRecoveryAuthorityVerified } from '../../core/experimental-access.js';
import { SETTINGS_DIRTY_CONTAINER_IDS } from '../settings/constants.js';
import { stagedRestoreSummary, validateStagedPreview } from './selective-view.js';
import { DORMANT_NOTICE } from './sensor-authority-view.js';
import { describeRestoreError, RESTORE_PHASE_COPY } from './restore-copy.js';
import { replacementLines, restoreBlock, restoreConsequences } from './change-review.js';
import {
  isValidRestoreJob,
  isValidRestoreMode,
  isSameRestoreArchive,
  isProtectedRestoreJob,
  readRestorePointer,
  writeRestorePointer,
  summarizeRestoreConflicts,
  validateRestoreApplyReceipt,
  createRestoreJobClient
} from './restore-session.js';
import { captureRestoreMaterial, wipeMaterialPayload } from './restore-material.js';

const bindings = new WeakMap();
const RECOVERY_AUTHORITY_UNAVAILABLE = 'The current account or Demo scope could not be verified. No restore material was sent. Check the same job and try again.';
const COMPLETION_PENDING_MESSAGE = 'Restore files are applied, but completion is not recorded. Care entries remain paused. Finish this same restore to record completion.';
const COMPLETION_UNVERIFIED_MESSAGE = 'Restore completion could not be verified. Care entries may remain paused. Refresh status before finishing this same archive.';
const KEY_ACCOUNTING_WARNING = 'Managed key accounting is uncertain. The restored files remain applied; do not reapply them. Review key status separately.';
const SELECTIVE_CONFLICT_ERROR = Object.freeze({ code: 'RESTORE_CONFLICT' });
const CANCEL_REQUIRED_COPY = 'Restore interrupted. Cancel this staged restore and upload a fresh ZIP for review. Cancellation does not undo earlier files.';
const SELECTIVE_CONFLICT_COPY = 'This restore stopped because of a conflict in its saved additive mode. Use Cancel staged restore before starting another restore. Cancelling does not undo files already restored.';
const RECOVERY_GUIDANCE = Symbol('verified restore guidance');
const VERIFY_EVIDENCE_COPY = 'Gaia could not verify how this staged restore can continue. Use Refresh restore status to check the same restore.';
const VERIFY_EVIDENCE_HELP = 'Use Refresh restore status to check this same staged restore. No new archive is needed to check its status.';

function safeLocalError(message, extra = {}) {
  const error = new Error(message);
  error.safeCopy = true;
  Object.assign(error, extra);
  return error;
}

function selectiveRecoveryGuidance(status, previous) {
  if (status.status !== 'interrupted' || isProtectedRestoreJob(status)) return null;
  const selective = status.restore_scope === 'selective';
  const described = Object.hasOwn(status, 'recovery_guidance');
  const known = previous[RECOVERY_GUIDANCE] || previous.error === SELECTIVE_CONFLICT_ERROR;
  const legacyBlock = selective && status.recovery_required === true
    && ['RESTORE_JOB_RECOVERY_PROOF_REQUIRED', 'RESTORE_REGISTRY_PROOF_REQUIRED'].includes(status.error?.code);
  if (!described && !known && !legacyBlock) return null;
  if (!described || !selective || status.recovery_required !== true || !isValidRestoreMode(status.mode)
    || (isValidRestoreMode(previous.mode) && previous.mode !== status.mode)
    || status.protected_scope !== undefined || (status.completion_pending !== undefined && status.completion_pending !== false)) return 'verify_evidence';
  if (status.recovery_guidance === 'review_to_resume') return 'review_to_resume';
  if (status.recovery_guidance === 'cancel_additive_conflict' && status.mode === 'additive') return 'cancel_additive_conflict';
  return 'verify_evidence';
}

function verifiedPreview(value) {
  try { return validateStagedPreview(value); }
  catch (error) {
    error.safeCopy = true;
    throw error;
  }
}

export function renderRestoreConflicts(doc, container, previewData, errorDetails) {
  if (!container) return;
  const summary = summarizeRestoreConflicts(previewData || {}, errorDetails || {});
  if (!summary.hasConflicts) {
    container.replaceChildren();
    container.hidden = true;
    return;
  }
  container.replaceChildren();
  const heading = doc.createElement('strong');
  heading.className = 'restore-conflicts-heading';
  heading.textContent = 'Conflicts detected in this restore';
  const list = doc.createElement('ul');
  list.className = 'restore-conflicts-list';
  const addRow = (label, detail) => {
    const li = doc.createElement('li');
    li.className = 'restore-conflict-row';
    const badge = doc.createElement('span');
    badge.className = 'setup-check-badge warning';
    badge.textContent = label;
    const text = doc.createElement('span');
    text.textContent = detail;
    li.append(badge, text);
    list.appendChild(li);
  };
  if (summary.terrariumConflicts.length) {
    addRow(`${summary.terrariumConflicts.length} enclosure conflict${summary.terrariumConflicts.length === 1 ? '' : 's'}`,
      `Enclosure IDs to review: ${summary.terrariumConflicts.join(', ')}.`);
  }
  if (summary.fileConflictCount > 0) {
    addRow(`${summary.fileConflictCount} file conflict${summary.fileConflictCount === 1 ? '' : 's'}`,
      'Overwrite can remove records added after this backup. Review the affected dates and files before continuing.');
    for (const line of replacementLines(previewData)) {
      const li = doc.createElement('li');
      li.className = 'restore-conflict-row';
      li.textContent = line;
      list.appendChild(li);
    }
  }
  if (summary.roomReferenceConflicts.length) {
    addRow('Room Reference conflict', `Existing ambient/reference zone: ${summary.roomReferenceConflicts.join(', ')}.`);
  }
  if (summary.hasRoleConflict || summary.roleConflicts.length) {
    addRow('Enclosure role conflict', `Role mismatch cannot be silently overwritten: ${summary.roleConflicts.join(', ') || 'role mismatch'}.`);
  }
  if (summary.archiveScope === 'keeper_continuity' && summary.totalFiles === 0) {
    addRow('Continuity conflict', 'Conflicting continuity record IDs were reported and cannot be overwritten.');
  }
  container.append(heading, list);
  container.hidden = false;
}

function setProgressDisplay(el, phase, percent = null, detail = '') {
  if (!el.progress) return;
  if (!phase || phase === 'idle') {
    el.progress.hidden = true;
    if (el.progressLabel) el.progressLabel.textContent = '';
    if (el.progressDetail) el.progressDetail.textContent = '';
    if (el.progressBar) el.progressBar.value = 0;
    return;
  }
  if (el.progressLabel) el.progressLabel.textContent = RESTORE_PHASE_COPY[phase] || RESTORE_PHASE_COPY.idle;
  if (el.progressDetail) el.progressDetail.textContent = detail;
  if (el.progressBar) {
    if (typeof percent === 'number') el.progressBar.value = Math.max(0, Math.min(100, percent));
    else el.progressBar.removeAttribute('value');
  }
  el.progress.hidden = false;
}

function showErrorDisplay(el, info) {
  if (!el.errorBanner) return;
  const kind = info?.kind || 'generic';
  el.errorBanner.dataset.kind = kind;
  if (el.errorHeading) el.errorHeading.textContent = info?.heading || 'Restore needs attention';
  if (el.errorMessage) el.errorMessage.textContent = info?.message || '';
  if (el.errorNext) {
    el.errorNext.textContent = info?.nextStep || '';
    el.errorNext.hidden = !info?.nextStep;
  }
  el.errorBanner.hidden = false;
  if (el.materialFields) {
    el.materialFields.classList.toggle('restore-material-highlight', info?.needsMaterial === true);
    if (info?.needsMaterial === true) el.materialFields.scrollIntoView?.({ block: 'nearest' });
  }
}

function clearErrorDisplay(el) {
  if (el.errorBanner) {
    el.errorBanner.hidden = true;
    delete el.errorBanner.dataset.kind;
    if (el.errorHeading) el.errorHeading.textContent = '';
    if (el.errorMessage) el.errorMessage.textContent = '';
    if (el.errorNext) { el.errorNext.textContent = ''; el.errorNext.hidden = true; }
  }
  el.materialFields?.classList.remove('restore-material-highlight');
}

function queryElements(d) {
  const ids = {
    file: 'restore-archive-file', mode: 'restore-mode', preview: 'btn-restore-dry-run', apply: 'btn-restore-apply',
    output: 'restore-preview-output', accountingWarning: 'restore-key-accounting-warning',
    cancel: 'btn-staged-restore-cancel', refresh: 'btn-staged-restore-refresh', recovery: 'staged-restore-recovery',
    materialFields: 'restore-material-fields', materialHelp: 'restore-material-help', passphrase: 'restore-passphrase',
    recoveryFile: 'restore-recovery-file', managedKey: 'restore-managed-key', managedKeyPanel: 'restore-managed-key-panel',
    managedKeySummary: 'restore-managed-key-summary', passphrasePanel: 'restore-passphrase-panel',
    recoveryPanel: 'restore-recovery-file-panel', progress: 'staged-restore-progress',
    progressLabel: 'staged-restore-progress-label', progressDetail: 'staged-restore-progress-detail',
    progressBar: 'staged-restore-progress-bar', errorBanner: 'staged-restore-error-banner',
    errorHeading: 'staged-restore-error-heading', errorMessage: 'staged-restore-error-message',
    errorNext: 'staged-restore-error-next', conflicts: 'staged-restore-conflicts'
  };
  return Object.fromEntries(Object.entries(ids).map(([key, id]) => [key, d.getElementById(id)]));
}

export function createStagedRestoreController(ctx, capabilities) {
  const ports = Object.freeze({ ...requirePorts('staged-backup-restore', capabilities, ['fetch', 'currentRole', 'showToast', 'showConfirmDialog', 'anySettingsFormDirty', 'confirmDiscardSettingsChanges', 'onApplied', 'adoptProtectedJob', 'isProtectedActive', 'syncExport', 'getManagedRestoreSelections', 'confirmRestoreMaterial', 'cancelRestoreMaterial', 'refreshKeyStatus', 'isExperimentalEnabled', 'isRecoveryAllowed']), document: capabilities.document, window: capabilities.window });
  const d = ports.document;
  const el = queryElements(d);
  const client = createRestoreJobClient({ fetch: ports.fetch });
  const model = ctx.state.stagedBackupRestore = { job: null, preview: null, generation: 0, busy: false, epoch: null };
  let disposed = false;
  let requestController = null;
  let materialEpoch = ctx.state.evidenceEpoch || 0;
  let completionStatusUnverified = false;
  let verifiedKeyJob = null;
  let refreshOnReturn = false;
  let mayHaveWritten = false;
  let managedOptionsSignature = '';

  const baseAllowed = () => !disposed && ctx.state.backupAvailabilityKnown === true
    && !ctx.state.demoModeActive && ports.currentRole() === 'owner';
  const completionPending = () => model.job?.completion_pending === true;
  const active = () => Boolean(model.job && (completionPending() || model.job.workspacePending || !['applied', 'aborted'].includes(model.job.status)));
  const allowed = () => baseAllowed() && (ports.isExperimentalEnabled() || Boolean(model.busy) || active());
  const recoveryAdmission = () => baseAllowed() && ports.isRecoveryAllowed() && !model.job;
  const current = generation => allowed() && generation === model.generation && model.epoch === (ctx.state.evidenceEpoch || 0);
  const canStart = () => !ctx.state.retentionWriteBusy && allowed() && (ports.isExperimentalEnabled() || experimentalRecoveryAuthorityVerified(ctx));
  const evidenceUnverified = () => model.job?.[RECOVERY_GUIDANCE] === 'verify_evidence';
  const cancelConflict = () => model.job?.cancel_required === true || model.job?.error === SELECTIVE_CONFLICT_ERROR || model.job?.[RECOVERY_GUIDANCE] === 'cancel_additive_conflict';

  function rememberJob(job) {
    verifiedKeyJob = { id: job.id, sha256: job.sha256, epoch: model.epoch, identity: experimentalIdentityKey(ctx) };
  }

  function verifiedArchive() {
    return verifiedKeyJob !== null && isSameRestoreArchive(model.job, verifiedKeyJob)
      && verifiedKeyJob.epoch === (ctx.state.evidenceEpoch || 0) && verifiedKeyJob.identity === experimentalIdentityKey(ctx);
  }

  function mayChooseRecoveryKey() {
    return canStart() && verifiedArchive() && !cancelConflict() && !evidenceUnverified()
      && ['uploaded', 'previewed', 'interrupted'].includes(model.job.status);
  }

  function managedChoices() {
    return ports.isExperimentalEnabled() || mayChooseRecoveryKey() ? ports.getManagedRestoreSelections() : [];
  }

  function materialSource() {
    return d.querySelector('[name="restore-material-source"]:checked')?.value || 'none';
  }

  async function materialSourceChanged() {
    syncMaterialFields();
    if (materialSource() !== 'managed-key' || ports.isExperimentalEnabled() || !mayChooseRecoveryKey()
      || model.busy || ctx.state.dataProtectionBusy || ports.isProtectedActive() || managedChoices().length) return;
    try { await ports.refreshKeyStatus(); } catch { /* Choosing it again can retry. */ }
    if (!disposed) syncMaterialFields();
  }

  function syncMaterialFields() {
    const source = materialSource();
    if (el.passphrasePanel) el.passphrasePanel.hidden = source !== 'passphrase';
    if (el.managedKeyPanel) el.managedKeyPanel.hidden = source !== 'managed-key';
    if (el.recoveryPanel) el.recoveryPanel.hidden = source !== 'recovery-file';
    if (!el.managedKey) return;
    const selected = el.managedKey.value;
    const choices = managedChoices();
    const signature = choices.map(item => `${item.selection.keyId}:${item.selection.fingerprint}:${item.selection.expectedRevision}`).join('|');
    if (signature !== managedOptionsSignature) {
      managedOptionsSignature = signature;
      el.managedKey.replaceChildren();
      const prompt = d.createElement('option');
      prompt.value = '';
      prompt.textContent = choices.length ? 'Choose one key generation' : 'No decryptable managed key is available';
      el.managedKey.appendChild(prompt);
      for (const item of choices) {
        const option = d.createElement('option');
        option.value = item.selection.keyId;
        option.textContent = `Generation ${item.generation} · ${item.role === 'active' ? 'active' : 'decrypt-only'} · ${item.fingerprint.slice(0, 12)}…`;
        el.managedKey.appendChild(option);
      }
      el.managedKey.value = choices.some(item => item.selection.keyId === selected) ? selected : '';
    }
    el.managedKey.disabled = choices.length === 0;
    const choice = choices.find(item => item.selection.keyId === el.managedKey.value);
    if (el.managedKeySummary) {
      el.managedKeySummary.textContent = choice
        ? `Generation ${choice.generation} · ${choice.role} · fingerprint ${choice.fingerprint} · current key state revision ${choice.selection.expectedRevision}. Only this key will be tried.`
        : 'Choose one acknowledged active or decrypt-only key. No other key is tried automatically.';
    }
  }

  function clearMaterialInputs() {
    if (el.passphrase) el.passphrase.value = '';
    if (el.recoveryFile) el.recoveryFile.value = '';
    if (el.managedKey) el.managedKey.value = '';
    const none = d.querySelector('[name="restore-material-source"][value="none"]');
    if (none) none.checked = true;
    syncMaterialFields();
  }

  function clearOnViewChange() {
    ports.cancelRestoreMaterial();
    clearMaterialInputs();
    setProgressDisplay(el, 'idle');
    if (model.busy) {
      model.generation++;
      requestController?.abort();
      requestController = null;
      model.busy = false;
      ctx.state.dataProtectionBusy = false;
      model.preview = null;
      el.output.textContent = 'The restore request was interrupted by a view change. The same staged archive remains available; refresh its status before continuing.';
    }
    render();
  }

  async function captureMaterial() {
    const source = materialSource();
    if (source === 'managed-key') {
      const choice = managedChoices().find(item => item.selection.keyId === el.managedKey.value);
      if (!choice) throw safeLocalError('Choose an available key generation. No other key or plaintext fallback will be tried.', { kind: 'material-required', needsMaterial: true });
      return captureRestoreMaterial({ source, managedChoice: choice, cryptoApi: ports.window.crypto });
    }
    return captureRestoreMaterial({
      source,
      passphrase: el.passphrase?.value ?? '',
      recoveryFile: el.recoveryFile?.files?.[0] || null,
      cryptoApi: ports.window.crypto
    });
  }

  function beginRequest() {
    requestController?.abort();
    requestController = new AbortController();
    return requestController;
  }

  async function postRestoreAction(job, phase, mode, material, signal, completionOnly = false) {
    const assertDispatch = () => {
      if (signal.aborted || !canStart() || !isSameRestoreArchive(model.job, job)) throw safeLocalError(RECOVERY_AUTHORITY_UNAVAILABLE);
    };
    assertDispatch();
    const send = async keyConfirmation => {
      assertDispatch();
      if (phase === 'apply') mayHaveWritten = true;
      const conflictJobId = phase === 'apply' && mode === 'additive' && model.preview?.archive_scope === 'selective'
        && !completionPending() && !ports.isProtectedActive() && verifiedArchive()
        && model.job.protected_scope === undefined ? job.id : null;
      return phase === 'apply'
        ? client.apply(job, mode, material.payload, { keyConfirmation, signal, conflictJobId, completionOnly })
        : client.preview(job, material.payload, { keyConfirmation, signal });
    };
    if (material.source !== 'managed-key' && material.source !== 'recovery-file') return send(null);
    return ports.confirmRestoreMaterial({
      expectedRevision: material.expectedRevision,
      jobId: job.id,
      sha256: job.sha256,
      phase,
      sourceSha256: material.sourceSha256,
      summary: material.summary,
      run: ({ request: keyRequest, grant }) => send({ request: keyRequest, grant })
    });
  }

  function persist() {
    writeRestorePointer(ports.window.localStorage, active() ? model.job : null);
  }

  function render() {
    const currentEpoch = ctx.state.evidenceEpoch || 0;
    if (materialEpoch !== currentEpoch && !model.job?.reloadingWorkspace) {
      materialEpoch = currentEpoch;
      model.generation++;
      requestController?.abort();
      requestController = null;
      if (model.busy) ctx.state.dataProtectionBusy = false;
      model.busy = false;
      model.preview = null;
      setProgressDisplay(el, 'idle');
      ports.cancelRestoreMaterial?.();
      clearMaterialInputs();
    }
    const external = ctx.state.dataProtectionBusy && !model.busy;
    const blocked = !canStart() || model.busy || external || ports.isProtectedActive();
    const stale = active() && model.epoch !== (ctx.state.evidenceEpoch || 0);
    const pending = completionPending();
    if (pending || mayHaveWritten || model.job?.workspacePending) holdEditors();
    else if (!model.busy && !active()) releaseEditors();
    const reviewBlocked = cancelConflict() || evidenceUnverified();
    const reviewExisting = active() && !pending && !reviewBlocked && !model.job.workspacePending && !['applying', 'aborting', 'applied'].includes(model.job?.status);
    const conflict = pending ? '' : restoreBlock(model.preview, el.mode.value, model.job?.status === 'interrupted');
    const hasArchive = Boolean(el.file.files?.[0]);
    el.file.closest('.data-protection-row')?.toggleAttribute('data-existing-restore', active() || model.busy);
    if ((pending || model.job?.status === 'interrupted') && isValidRestoreMode(model.job.mode)) el.mode.value = model.job.mode;
    el.preview.disabled = blocked || (active() ? !reviewExisting : !hasArchive);
    el.preview.textContent = reviewExisting ? (model.job?.status === 'interrupted' ? 'Review to prepare resume' : 'Review staged archive') : 'Preview archive';
    el.apply.disabled = blocked || stale || reviewBlocked || Boolean(conflict) || (pending
      ? completionStatusUnverified || !verifiedArchive() || !isValidRestoreMode(model.job.mode)
      : !model.preview || !['previewed', 'interrupted'].includes(model.job?.status));
    el.apply.textContent = pending ? 'Finish restore' : model.job?.status === 'interrupted' && !reviewBlocked ? 'Resume restore' : 'Apply Restore';
    el.mode.disabled = blocked || pending || model.job?.status === 'interrupted' || model.preview?.archive_scope === 'keeper_continuity';
    el.cancel.hidden = !active() || pending || model.job?.workspacePending || model.job?.status === 'applied' || isProtectedRestoreJob(model.job);
    el.cancel.disabled = blocked || el.cancel.hidden || !verifiedArchive() || ['applying', 'aborting'].includes(model.job?.status);
    el.refresh.hidden = !active(); el.refresh.disabled = blocked;
    el.file.disabled = blocked || active();
    el.materialFields.disabled = blocked || reviewBlocked;
    const recovery = active() && (reviewBlocked || pending || !model.preview || stale || conflict);
    el.recovery.hidden = !recovery;
    if (model.job?.reloadingWorkspace) el.recovery.hidden = true;
    else if (model.job?.workspacePending) el.recovery.textContent = 'Refresh restore status to reload the workspace before editing.';
    else if (recovery) el.recovery.textContent = cancelConflict()
      ? (stale || !verifiedArchive() ? 'Use Refresh restore status to verify this staged restore before cancelling.'
        : 'If cancellation does not complete, use Refresh restore status to check the same restore.')
      : evidenceUnverified() ? VERIFY_EVIDENCE_HELP
        : stale ? 'Restore context changed. Refresh status and review the archive again before applying.'
          : pending ? (completionStatusUnverified || !verifiedArchive()
            ? 'Restore completion status could not be verified. Use Refresh restore status before finishing this archive.'
            : 'Finish this same staged archive to record completion. Already-restored files are not rolled back.')
            : conflict || (model.job?.status === 'interrupted' ? 'This same staged archive was interrupted. Re-enter one matching material source, review it again, then resume. Earlier files may already be written.'
              : 'A staged archive needs a fresh review. Re-enter material for each preview or apply; the original upload stays on the server.');
    syncMaterialFields();
    ports.syncExport();
  }

  function busy(value) {
    model.busy = value; ctx.state.dataProtectionBusy = value; render();
  }

  // Keep recovery controls usable while the affected editors are fenced. Never remove a
  // pre-existing inert state owned by another feature.
  const heldEditors = new Set();
  const holdNotice = d.createElement('p');
  holdNotice.dataset.restoreEditorHold = '';
  holdNotice.className = 'section-desc';
  holdNotice.setAttribute('role', 'status');
  holdNotice.textContent = 'Settings editing is paused for restore. Go to Data & Support → Refresh restore status before editing.';
  function holdEditors() {
    if (!holdNotice.isConnected) (d.querySelector('#tab-settings .settings-container') || d.body).prepend(holdNotice);
    for (const id of Object.values(SETTINGS_DIRTY_CONTAINER_IDS)) {
      const editor = d.getElementById(id);
      if (!editor || (editor.hasAttribute('inert') && !editor.hasAttribute('data-markdown-hold'))) continue;
      editor.setAttribute('inert', '');
      editor.dataset.restoreHeld = '';
      heldEditors.add(editor);
    }
  }
  function releaseEditors() {
    mayHaveWritten = false;
    holdNotice.remove();
    for (const editor of heldEditors) {
      if (!editor.hasAttribute('data-markdown-only')) editor.removeAttribute('inert');
      editor.removeAttribute('data-restore-held');
    }
    heldEditors.clear();
  }

  function restoreReviewFocus(target, requestGeneration, expectedJob) {
    if (!target || !current(requestGeneration) || model.job !== expectedJob || model.busy) return;
    const activeEl = d.activeElement;
    const ownerConfirmation = d.getElementById('backup-key-confirmation');
    const focusIsOnReviewControl = activeEl === target;
    const focusWasReleased = !activeEl || activeEl === d.body || !activeEl.isConnected || focusIsOnReviewControl
      || (ownerConfirmation?.hidden && ownerConfirmation.contains(activeEl));
    if (!focusWasReleased || (focusIsOnReviewControl && !target.disabled)) return;
    const destination = target.isConnected && !target.disabled ? target : el.output;
    if (destination?.isConnected && !destination.disabled) destination.focus();
  }

  function reset() {
    releaseEditors();
    model.generation++;
    requestController?.abort();
    requestController = null;
    ports.cancelRestoreMaterial?.();
    if (model.busy) ctx.state.dataProtectionBusy = false;
    model.busy = false; model.preview = null; model.job = null;
    completionStatusUnverified = false;
    verifiedKeyJob = null;
    refreshOnReturn = false;
    model.epoch = ctx.state.evidenceEpoch || 0;
    materialEpoch = model.epoch;
    clearMaterialInputs();
    setProgressDisplay(el, 'idle');
    clearErrorDisplay(el);
    renderRestoreConflicts(d, el.conflicts, null, null);
    el.output.textContent = 'No restore preview run yet.';
    el.accountingWarning.textContent = '';
    el.accountingWarning.hidden = true;
    render();
  }

  function showKeyAccountingWarning(warning) {
    if (!warning) return;
    el.accountingWarning.textContent = warning.code === 'BACKUP_KEY_ACCOUNTING_UNCERTAIN'
      ? KEY_ACCOUNTING_WARNING
      : 'Restore key accounting could not be verified. Restored files remain applied; do not reapply them. Review key status separately.';
    el.accountingWarning.hidden = false;
  }

  function showPendingCompletion({ unverified = false } = {}) {
    const message = unverified ? COMPLETION_UNVERIFIED_MESSAGE : COMPLETION_PENDING_MESSAGE;
    const replayCopy = 'Finishing records completion only; it does not upload, decrypt, or reapply the archive.';
    el.output.textContent = model.preview
      ? `${message}\n\n${stagedRestoreSummary(model.preview)}\n\n${replayCopy}`
      : `${message}\n\nThe same staged archive remains available. ${replayCopy}`;
  }

  async function handoffProtectedResult(result, generation, actorIdentity) {
    const handoffCurrent = () => current(generation) && isSameRestoreArchive(model.job, result) && experimentalIdentityKey(ctx) === actorIdentity;
    if (!handoffCurrent()) return;
    const adopted = await ports.adoptProtectedJob(result, { current: handoffCurrent });
    if (!handoffCurrent() || adopted?.accepted !== true) return;
    model.job = null;
    model.preview = null;
    if (adopted.pointerStored) persist();
  }

  async function preview() {
    const focusTarget = d.activeElement === el.preview ? el.preview : null;
    render();
    if (el.preview.disabled) return;
    const existing = active();
    const file = existing ? null : el.file.files?.[0];
    if (!existing && !file) return;
    const generation = ++model.generation;
    model.epoch = ctx.state.evidenceEpoch || 0;
    const actorIdentity = experimentalIdentityKey(ctx);
    materialEpoch = model.epoch;
    const controller = beginRequest();
    let material = null;
    let job = existing ? model.job : null;
    let restoreFocus = null;
    let appliedStatus;
    model.preview = null;
    clearErrorDisplay(el);
    renderRestoreConflicts(d, el.conflicts, null, null);
    busy(true);
    setProgressDisplay(el, existing ? 'validating' : 'uploading', existing ? 55 : 25,
      existing ? 'Reviewing the same staged ZIP…' : 'Uploading backup ZIP once…');
    el.output.textContent = existing
      ? 'Reviewing the same staged ZIP. Re-enter one matching material source; no new archive will be uploaded.'
      : 'Uploading the archive once. Material is sent only for this preview and is cleared afterward…';
    try {
      if (!existing) {
        if (ctx.state.retentionWriteBusy) throw safeLocalError('Wait for retention to finish before starting a restore.');
        const uploaded = await client.upload(file, { signal: controller.signal });
        if (!current(generation) || el.file.files?.[0] !== file) return;
        if (!isValidRestoreJob(uploaded)) throw safeLocalError('The staged archive confirmation could not be verified. Choose the archive and preview again.');
        model.job = uploaded; job = uploaded; rememberJob(uploaded); persist();
      }
      if (!isValidRestoreJob(job)) throw safeLocalError('The staged archive confirmation could not be verified. Refresh status before continuing.');
      setProgressDisplay(el, 'validating', 65, 'Checking checksums and archive structure…');
      material = await captureMaterial();
      if (!current(generation)) return;
      if (focusTarget && (material.source === 'managed-key' || material.source === 'recovery-file')) {
        restoreFocus = { target: focusTarget, generation, job: model.job };
      }
      const result = await postRestoreAction(job, 'preview', null, material, controller.signal);
      if (result === null) {
        if (current(generation)) el.output.textContent = 'Owner confirmation was cancelled. The same staged archive remains on the server; nothing was applied.';
        return;
      }
      if (!current(generation)) return;
      if (!isValidRestoreJob(result) || result.id !== job.id || result.sha256 !== job.sha256 || !result.preview) throw safeLocalError('The preview does not match the uploaded archive. Nothing was applied.');
      verifiedPreview(result.preview);
      if (result.preview.archive_scope === 'protected_resident_profile') {
        restoreFocus = null;
        await handoffProtectedResult(result, generation, actorIdentity);
        return;
      }
      // Another tab may have applied the upload, or our Apply reply was lost.
      // Reconcile the returned job status instead of offering the old review.
      const guidance = selectiveRecoveryGuidance(result, job);
      if (result.status === 'applied' || result.cancel_required === true ||
          guidance === 'cancel_additive_conflict' || guidance === 'verify_evidence') {
        appliedStatus = { ...result };
        delete appliedStatus.preview;
        return;
      }
      model.job = { ...job, ...result, ...(result.status === 'interrupted' && isValidRestoreMode(job.mode) ? { mode: job.mode } : {}) };
      rememberJob(model.job);
      if (restoreFocus) restoreFocus.job = model.job;
      model.preview = result.preview;
      el.output.textContent = stagedRestoreSummary(result.preview);
      renderRestoreConflicts(d, el.conflicts, result.preview, null);
      if (result.preview.archive_scope === 'keeper_continuity') el.mode.value = 'additive';
      if (result.status === 'interrupted') {
        mayHaveWritten = true;
        el.output.textContent += '\nRestore interrupted. Earlier files may already be written; this does not roll them back. Review this same archive again before resuming.';
      }
      persist();
      if (!cancelConflict()) ports.showToast('Restore preview ready. Review it before applying.', 'success');
    } catch (error) {
      if (current(generation)) {
        const message = error?.safeCopy === true ? error.message : 'The staged archive could not be verified. Refresh status before continuing.';
        el.output.textContent = `Restore preview unavailable. ${message}`;
        const info = error?.kind ? error : describeRestoreError({ status: error?.status || 0 }, { code: error?.code || '' });
        showErrorDisplay(el, { ...info, message });
        if (error?.details) renderRestoreConflicts(d, el.conflicts, null, error.details);
      }
    } finally {
      wipeMaterialPayload(material);
      material = null;
      clearMaterialInputs();
      setProgressDisplay(el, 'idle');
      if (generation === model.generation) busy(false);
      if (requestController === controller) requestController = null;
      if (appliedStatus && current(generation) && model.job === job && experimentalIdentityKey(ctx) === actorIdentity) {
        await reconcileStatus(appliedStatus);
      }
      if (restoreFocus) restoreReviewFocus(restoreFocus.target, restoreFocus.generation, restoreFocus.job);
    }
  }

  async function completeRestore(result, { pending, commitFile, commitMode, currentRequest, recovered = false }) {
    completionStatusUnverified = false;
    model.preview = null;
    model.job.workspacePending = true;
    // Keep the draft intact if the keeper defers reloading, but don't allow
    // the pre-restore form to be saved over the newly confirmed records.
    holdEditors();
    persist();
    renderRestoreConflicts(d, el.conflicts, null, null);
    if (recovered && ports.anySettingsFormDirty()) {
      const discard = await ports.confirmDiscardSettingsChanges({ reason: 'reload restored data', resetOnConfirm: false });
      if (!currentRequest() || !discard) return;
    }
    const count = result.files_written?.length ?? result.files_written_count;
    const written = Number.isSafeInteger(count) && count >= 0 ? `: ${count} file(s) written` : '';
    const keyWarning = model.job.key_accounting_warning;
    const expired = result.status === 'expired';
    const cancelled = result.status === 'aborted';
    const receipt = expired ? 'The staged archive expired. The workspace was reloaded, but the restore outcome could not be verified.'
      : cancelled ? 'Staged restore cancelled. Already-restored files remain in place.' : result.archive_scope === 'keeper_continuity'
      ? `Keeper continuity restored: ${result.additions} additions; ${result.no_ops} already present. Accounts and access stay unchanged.`
      : `${pending ? 'Restore completion recorded' : 'Restore applied'}${written}.\n${result.preview ? stagedRestoreSummary(result.preview) : ''}`;
    // fetchTerrariums invalidates the evidence epoch as part of this refresh.
    // Keep the operation fenced by controller generation, job and actor instead.
    const completedJob = model.job;
    const generation = model.generation;
    const actor = experimentalIdentityKey(ctx);
    const sameWorkspace = () => model.generation === generation && model.job === completedJob &&
      experimentalIdentityKey(ctx) === actor && canStart();
    completedJob.reloadingWorkspace = true;
    const outcome = expired ? 'Restore outcome unknown.' : cancelled ? 'Restore cancelled.' : 'Restore applied.';
    el.output.textContent = `${cancelled || expired ? outcome : 'Changes applied.'} Reloading the workspace before editing…`;
    el.recovery.hidden = true;
    try {
      if (await ports.onApplied(result) !== true) throw new Error('Workspace reload incomplete');
      if (keyWarning && !recovered && sameWorkspace()) {
        try { await ports.refreshKeyStatus(); } catch { /* Keep warning visible. */ }
      }
    } catch {
      if (sameWorkspace()) el.output.textContent = `${outcome} The workspace could not reload. Refresh restore status before editing; do not reapply.`;
      return;
    } finally {
      delete completedJob.reloadingWorkspace;
    }
    if (!sameWorkspace()) return;
    releaseEditors();
    materialEpoch = model.epoch = ctx.state.evidenceEpoch || 0;
    commitFile();
    commitMode();
    delete model.job.workspacePending;
    if (cancelled || expired) model.job = null;
    persist();
    // Publish the receipt in the same turn as clearing recovery and releasing the picker.
    el.output.textContent = receipt;
    if (!keyWarning && !cancelled && !expired) {
      ports.showToast(pending ? 'The staged restore completion was recorded.' : 'The staged restore was applied.', 'success');
    }
  }

  function refresh() {
    return reconcileStatus();
  }

  async function reconcileStatus(appliedStatus) {
    if (!canStart() || !active() || model.busy || ctx.state.dataProtectionBusy || ports.isProtectedActive()) return;
    verifiedKeyJob = null;
    model.epoch = ctx.state.evidenceEpoch || 0;
    materialEpoch = model.epoch;
    const generation = ++model.generation;
    const actorIdentity = experimentalIdentityKey(ctx);
    const requestedJob = model.job;
    const commitFile = prepareFieldDraftCommit(el.file, { owner: 'backup-restore' });
    const commitMode = prepareFieldDraftCommit(el.mode, { owner: 'backup-restore' });
    const statusCurrent = () => current(generation) && canStart() && !ports.isProtectedActive()
      && isSameRestoreArchive(model.job, requestedJob) && experimentalIdentityKey(ctx) === actorIdentity;
    const controller = beginRequest();
    clearErrorDisplay(el);
    busy(true);
    setProgressDisplay(el, 'validating', null, 'Checking staged restore status…');
    try {
      const cancelled = requestedJob.workspacePending && requestedJob.status === 'aborted';
      const status = cancelled ? requestedJob : appliedStatus ?? await client.status(requestedJob.id, { signal: controller.signal });
      if (!statusCurrent()) return;
      if (!isValidRestoreJob(status) || !isSameRestoreArchive(status, requestedJob)) throw safeLocalError('The staged archive no longer matches its confirmation.');
      const previous = model.job;
      if (previous.workspacePending && (status.status !== previous.status || isProtectedRestoreJob(status))) {
        throw safeLocalError('This restore was already applied. Reload the workspace before editing; do not reapply.');
      }
      if (status.status === 'applied' && ((status.mode !== undefined && !isValidRestoreMode(status.mode)) ||
          (isValidRestoreMode(previous.mode) && status.mode !== previous.mode))) {
        throw safeLocalError('The applied mode could not be verified. Refresh status before continuing.');
      }
      const guidance = selectiveRecoveryGuidance(status, previous);
      if (['interrupted', 'applying', 'aborting'].includes(status.status)) mayHaveWritten = true;
      if (status.status === 'failed' && status.live_writes_performed === false && status.files_written_count === 0 &&
          !status.recovery_required && !completionPending()) releaseEditors();
      const completionMismatch = guidance && status.completion_pending !== undefined && status.completion_pending !== false;
      if (completionMismatch && completionPending()) throw safeLocalError('Restore completion status is ambiguous. Refresh status before finishing this archive.');
      const pending = status.status === 'applied'
        && (status.completion_pending === true || Boolean(status.persistence_warning) || completionPending());
      const mode = isValidRestoreMode(status.mode) && !(guidance && isValidRestoreMode(previous.mode)) ? status.mode : previous.mode;
      const keyWarning = status.key_accounting_warning || previous.key_accounting_warning;
      const persistenceWarning = status.persistence_warning || (pending ? previous.persistence_warning : null);
      model.job = { ...status, id: previous.id, sha256: previous.sha256,
        ...(isValidRestoreMode(mode) ? { mode } : {}),
        ...(guidance ? { [RECOVERY_GUIDANCE]: guidance } : {}),
        ...(keyWarning ? { key_accounting_warning: keyWarning } : {}),
        ...(persistenceWarning ? { persistence_warning: persistenceWarning } : {}),
        ...(pending ? { completion_pending: true } : {}) };
      if (status.status !== 'applied') delete model.job.completion_pending;
      showKeyAccountingWarning(keyWarning);
      if (keyWarning && canStart()) {
        try { await ports.refreshKeyStatus(); } catch { /* Keep the restore and key warnings visible. */ }
        if (!statusCurrent()) return;
      }
      const hasCompletionMarker = status.completion_pending !== undefined;
      const malformedCompletionMarker = status.status === 'applied' && hasCompletionMarker && typeof status.completion_pending !== 'boolean';
      const conflictingCompletionStatus = status.status === 'applied' && Boolean(status.persistence_warning) && status.completion_pending === false;
      if (malformedCompletionMarker || conflictingCompletionStatus) {
        model.job.completion_pending = true;
        completionStatusUnverified = true;
        persist();
        throw safeLocalError('Restore completion status is ambiguous. Refresh status before finishing this archive.');
      }
      completionStatusUnverified = status.status === 'applied' ? !hasCompletionMarker && completionStatusUnverified : false;
      if (!completionMismatch && (!guidance || status.protected_scope === undefined)) rememberJob(model.job);
      model.preview = null;
      if ((status.status === 'applied' || (status.status === 'aborted' && mayHaveWritten)) && !pending && !isProtectedRestoreJob(status)) {
        await completeRestore(status, { recovered: true, currentRequest: statusCurrent, commitFile, commitMode });
        return;
      }
      persist();
      if (isProtectedRestoreJob(model.job) && status.status === 'interrupted') {
        el.output.textContent = 'This protected restore is interrupted. Use protected recovery to review its status or roll it back.';
        await handoffProtectedResult(model.job, generation, actorIdentity);
        return;
      }
      if (!active()) {
        el.output.textContent = status.status === 'applied' && keyWarning
          ? 'Restore applied. The restored data remains in place. Do not apply this archive again.'
          : `Restore ${status.status}.`;
        return;
      }
      if (['applying', 'aborting'].includes(status.status)) { el.output.textContent = 'This restore is already in progress. Refresh status to check its outcome; do not start another restore.'; return; }
      if ((pending || (!guidance && status.status === 'interrupted')) && !isValidRestoreMode(mode)) throw safeLocalError('The original restore mode could not be verified. Refresh status before continuing.');
      if (pending) showPendingCompletion({ unverified: completionStatusUnverified });
      else if (status.cancel_required === true) el.output.textContent = CANCEL_REQUIRED_COPY;
      else if (guidance === 'cancel_additive_conflict') el.output.textContent = SELECTIVE_CONFLICT_COPY;
      else if (guidance === 'verify_evidence') el.output.textContent = VERIFY_EVIDENCE_COPY;
      else if (status.status === 'interrupted') el.output.textContent = 'Restore interrupted. Earlier files may already be written; this does not roll them back. Re-enter one matching material source and review this same staged archive before resuming; no new ZIP will be uploaded.';
      else el.output.textContent = 'The staged archive is still available. Re-enter any required material and review the exact uploaded bytes before applying.';
      if (isValidRestoreMode(mode)) el.mode.value = mode;
    } catch (error) {
      if (statusCurrent()) {
        model.preview = null;
        if (completionPending()) {
          completionStatusUnverified = true;
          showPendingCompletion({ unverified: true });
        } else if (error.code === 'RESTORE_JOB_NOT_FOUND' && (requestedJob.workspacePending || mayHaveWritten)) {
          // The short-lived staged archive can expire while a confirmed restore's reads are
          // offline. Its in-memory receipt still permits a read-only reload, never another Apply.
          if (!requestedJob.workspacePending) requestedJob.status = 'expired';
          await completeRestore(requestedJob, { recovered: true, currentRequest: statusCurrent, commitFile, commitMode });
        } else if (error.code === 'RESTORE_JOB_NOT_FOUND') {
          model.job = null; persist();
          el.output.textContent = 'The staged archive expired or is no longer available. Choose a ZIP and preview it again.';
        } else {
          const message = error?.safeCopy === true ? error.message : 'The staged archive status could not be verified.';
          el.output.textContent = `Restore status unavailable. ${message} Refresh status to retry.`;
        }
      }
    } finally {
      clearMaterialInputs();
      setProgressDisplay(el, 'idle');
      if (generation === model.generation) busy(false);
      if (requestController === controller) requestController = null;
    }
  }

  function handleApplyError(error, job, restoreFocus) {
    if (error?.details?.refusedJobId === job.id && job.status === 'previewed' && !completionPending()) {
      releaseEditors();
      const message = error.code === 'RESTORE_REVIEW_CHANGED'
        ? 'This review changed. Nothing was written by this request. Review the same staged archive again.'
        : 'Nothing was written. Local data conflicts with this preview. Review the same staged archive again or cancel and choose another ZIP.';
      model.preview = null;
      model.job = { ...job, status: 'failed' };
      el.output.textContent = message;
      renderRestoreConflicts(d, el.conflicts, null, error.details);
      return;
    }
    if (error?.restoreConflict !== true) verifiedKeyJob = null;
    if (completionPending()) {
      completionStatusUnverified = true;
      model.preview = null;
      const info = error?.kind ? error : describeRestoreError({ status: error?.status || 0 }, { code: error?.code || '' });
      if (error?.code === 'RESTORE_JOB_NOT_APPLIED') el.output.textContent = info.message;
      else showPendingCompletion({ unverified: true });
      showErrorDisplay(el, { ...info, message: error?.safeCopy === true ? error.message : info.message });
      return;
    }
    if (error?.restoreConflict === true && canStart() && !ports.isProtectedActive()
      && isSameRestoreArchive(model.job, job) && verifiedArchive() && model.job.protected_scope === undefined) {
      model.job = { ...model.job, status: 'interrupted', error: SELECTIVE_CONFLICT_ERROR };
      if (restoreFocus) restoreFocus.job = model.job;
      model.preview = null;
      el.output.textContent = SELECTIVE_CONFLICT_COPY;
      showErrorDisplay(el, { kind: 'conflict', heading: 'Restore conflict', message: SELECTIVE_CONFLICT_COPY, nextStep: 'Use Cancel staged restore before starting another restore.' });
      if (error?.details) renderRestoreConflicts(d, el.conflicts, null, error.details);
      return;
    }
    const message = error?.safeCopy === true ? error.message : 'The restore result could not be verified. Earlier files may already be restored. Refresh status before continuing.';
    el.output.textContent = `Restore did not complete. ${message}`;
    const info = error?.kind ? error : describeRestoreError({ status: error?.status || 0 }, { code: error?.code || '' });
    showErrorDisplay(el, { ...info, message: info.kind === 'conflict' ? '' : message });
    if (error?.details) renderRestoreConflicts(d, el.conflicts, null, error.details);
    model.preview = null;
  }

  async function apply() {
    const focusTarget = d.activeElement === el.apply ? el.apply : null;
    render();
    if (el.apply.disabled) return;
    const generation = model.generation;
    const job = model.job;
    const pending = completionPending();
    const mode = pending || job.status === 'interrupted' ? job.mode : el.mode.value;
    const dormantNotice = model.preview?.sensor_authority ? `\n\nCanonical sensor history: ${DORMANT_NOTICE}` : '';
    const confirmed = await ports.showConfirmDialog({
      title: pending ? 'Finish this restore?' : job.status === 'interrupted' ? 'Resume this restore?' : 'Apply this staged restore?',
      message: pending ? `Files are already applied. Finish records completion for the same staged archive in its original ${mode} mode. It does not upload, decrypt, or reapply the archive. Care entries resume only after completion is recorded.${dormantNotice}\n\nArchive confirmation: ${job.sha256}`
        : `${restoreConsequences(model.preview, mode)}${dormantNotice}\n\nArchive confirmation: ${job.sha256}`,
      confirmLabel: pending ? 'Finish restore' : job.status === 'interrupted' ? 'Resume restore' : 'Apply restore',
      cancelLabel: 'Cancel', variant: 'danger', icon: '⚠️', scrollable: true, reviewLabel: 'Restore confirmation details'
    });
    const stillConfirmed = () => canStart() && current(generation) && model.job === job && el.mode.value === mode;
    if (!confirmed || !stillConfirmed()) { clearMaterialInputs(); return; }
    if (ports.anySettingsFormDirty() && !await ports.confirmDiscardSettingsChanges({ reason: 'apply this staged restore', resetOnConfirm: false })) { clearMaterialInputs(); return; }
    if (!stillConfirmed() || ctx.state.dataProtectionBusy) { clearMaterialInputs(); return; }
    model.job = { ...job, mode }; persist();
    const commitFile = prepareFieldDraftCommit(el.file, { owner: 'backup-restore' });
    const commitMode = prepareFieldDraftCommit(el.mode, { owner: 'backup-restore' });
    const requestGeneration = ++model.generation;
    const controller = beginRequest();
    let material = null;
    let restoreFocus = null;
    clearErrorDisplay(el);
    holdEditors();
    busy(true);
    setProgressDisplay(el, pending ? 'finishing' : 'applying', pending ? 85 : 75,
      pending ? 'Recording restore completion…' : 'Applying reviewed files… Keep this page open.');
    el.output.textContent = pending ? 'Recording completion for this same staged archive… Keep this page open.' : 'Applying the reviewed staged archive… Keep this page open.';
    try {
      material = pending ? { source: 'none', payload: Object.create(null) } : await captureMaterial();
      if (!current(requestGeneration)) return;
      if (focusTarget && (material.source === 'managed-key' || material.source === 'recovery-file')) {
        restoreFocus = { target: focusTarget, generation: requestGeneration, job: model.job };
      }
      const result = await postRestoreAction(job, 'apply', mode, material, controller.signal, pending);
      if (result === null) {
        if (current(requestGeneration)) el.output.textContent = 'Owner confirmation was cancelled. The applied files and staged archive remain unchanged.';
        return;
      }
      if (!current(requestGeneration)) return;
      const receipt = validateRestoreApplyReceipt(result, job, mode, { allowContinuity: true });
      if (!receipt.valid) {
        verifiedKeyJob = null; model.preview = null; completionStatusUnverified = true;
        if (pending) model.job = { ...job, completion_pending: true };
        persist();
        throw safeLocalError('The restore completion response could not be verified. Refresh status before continuing.');
      }
      const keyWarning = result.key_accounting_warning || job.key_accounting_warning;
      const pendingCompletion = receipt.pending;
      const appliedJob = { ...job, ...result, id: job.id, sha256: job.sha256, mode, status: 'applied',
        ...(keyWarning ? { key_accounting_warning: keyWarning } : {}) };
      showKeyAccountingWarning(keyWarning);
      if (pendingCompletion) {
        model.job = { ...appliedJob, completion_pending: true };
        if (restoreFocus) restoreFocus.job = model.job;
        completionStatusUnverified = false;
        persist();
        showPendingCompletion({ unverified: completionStatusUnverified
          || (result.persistence_warning && result.persistence_warning.code !== 'RESTORE_APPLY_PERSIST_FAILED') });
        if (keyWarning) { try { await ports.refreshKeyStatus(); } catch { /* Keep warnings visible. */ } }
        return;
      }
      model.job = { ...appliedJob, completion_pending: false };
      if (restoreFocus) restoreFocus.job = model.job;
      delete model.job.persistence_warning;
      await completeRestore(result, { pending, commitFile, commitMode,
        currentRequest: () => current(requestGeneration) && isSameRestoreArchive(model.job, job) });
    } catch (error) {
      if (!current(requestGeneration)) return;
      handleApplyError(error, job, restoreFocus);
    } finally {
      if (!mayHaveWritten && !model.job?.workspacePending && !completionPending() && (requestGeneration === model.generation || !model.busy)) releaseEditors();
      wipeMaterialPayload(material);
      material = null;
      clearMaterialInputs();
      setProgressDisplay(el, 'idle');
      if (requestGeneration === model.generation) busy(false);
      if (requestController === controller) requestController = null;
      if (restoreFocus) restoreReviewFocus(restoreFocus.target, restoreFocus.generation, restoreFocus.job);
    }
  }

  async function cancel() {
    if (!canStart() || !active() || !verifiedArchive() || isProtectedRestoreJob(model.job) || model.job.workspacePending || model.job.status === 'applied' || model.busy || ctx.state.dataProtectionBusy) return;
    const generation = model.generation;
    const job = model.job;
    const confirmed = await ports.showConfirmDialog({ title: 'Cancel this staged restore?', message: 'Cancelling does not undo files already restored. Wait for cancellation to finish before starting another restore.', confirmLabel: 'Cancel restore', cancelLabel: 'Keep staged restore', variant: 'danger' });
    if (!confirmed || !canStart() || !current(generation) || model.job !== job || ctx.state.dataProtectionBusy) { clearMaterialInputs(); return; }
    const requestGeneration = ++model.generation;
    const controller = beginRequest();
    const commitFile = prepareFieldDraftCommit(el.file, { owner: 'backup-restore' });
    const commitMode = prepareFieldDraftCommit(el.mode, { owner: 'backup-restore' });
    busy(true);
    try {
      const result = await client.abort(job.id, { signal: controller.signal });
      if (!current(requestGeneration)) return;
      if (result.status !== 'aborted' || (result.id && result.id !== job.id)) throw safeLocalError('Cancellation is not complete. Refresh status.');
      if (mayHaveWritten) {
        model.job = { ...job, status: 'aborted', completion_pending: false };
        delete model.job.cancel_required;
        await completeRestore(model.job, { recovered: true, currentRequest: () => current(requestGeneration), commitFile, commitMode });
        return;
      }
      model.job = null; model.preview = null; persist();
      clearErrorDisplay(el);
      renderRestoreConflicts(d, el.conflicts, null, null);
      commitFile();
      commitMode();
      el.output.textContent = 'Staged restore cancelled. Already-restored files remain in place.';
      clearMaterialInputs();
    } catch (error) {
      if (current(requestGeneration)) el.output.textContent = `Restore could not be cancelled. ${error?.safeCopy === true ? error.message : 'Refresh status before continuing.'}`;
    } finally {
      clearMaterialInputs();
      if (requestGeneration === model.generation) busy(false);
      if (requestController === controller) requestController = null;
    }
  }

  async function recover() {
    if ((!ports.isExperimentalEnabled() && !recoveryAdmission()) || model.job || ports.isProtectedActive()) return;
    if (!ports.isExperimentalEnabled() && !experimentalRecoveryAuthorityVerified(ctx)) return;
    const record = readRestorePointer(ports.window.localStorage);
    if (!isValidRestoreJob(record)) return;
    model.job = { id: record.id, sha256: record.sha256, ...(isValidRestoreMode(record.mode) ? { mode: record.mode } : {}),
      ...(record.completion_pending === true ? { status: 'applied', completion_pending: true } : {}) };
    await refresh();
    if (allowed() && model.job && model.epoch !== (ctx.state.evidenceEpoch || 0)) await refresh();
  }

  function sync() {
    render();
    if (!refreshOnReturn || !canStart() || !model.job || model.busy || ctx.state.dataProtectionBusy || ports.isProtectedActive()) return;
    refreshOnReturn = false;
    void refresh();
  }

  function bind({ signal } = {}) {
    bindings.get(el.file)?.();
    const binding = new AbortController(); const options = { signal: binding.signal };
    el.preview.addEventListener('click', () => void preview(), options);
    el.apply.addEventListener('click', () => void apply(), options);
    el.cancel.addEventListener('click', () => void cancel(), options);
    el.refresh.addEventListener('click', () => void refresh(), options);
    d.querySelectorAll('[name="restore-material-source"]').forEach(input => input.addEventListener('change', () => void materialSourceChanged(), options));
    el.managedKey?.addEventListener('change', syncMaterialFields, options);
    d.getElementById('terrarium-picker-list')?.addEventListener('click', () => queueMicrotask(render), options);
    d.getElementById('terrarium-switcher')?.addEventListener('change', () => queueMicrotask(render), options);
    d.getElementById('date-select')?.addEventListener('change', () => queueMicrotask(render), options);
    d.querySelector('.sidebar-nav')?.addEventListener('click', event => {
      const tab = event.target.closest('[data-tab]');
      if (tab && tab.dataset.tab !== 'tab-settings') clearOnViewChange();
    }, options);
    d.getElementById('settings-subpage-nav')?.addEventListener('click', event => {
      const subpage = event.target.closest('[data-settings-sub-page]');
      if (subpage && subpage.dataset.settingsSubPage !== 'data-support') clearOnViewChange();
    }, options);
    ports.window.addEventListener('popstate', clearOnViewChange, options);
    ports.window.addEventListener('pagehide', event => {
      if (!event.persisted) { reset(); return; }
      ports.cancelRestoreMaterial?.();
      clearMaterialInputs();
      setProgressDisplay(el, 'idle');
      verifiedKeyJob = null;
      refreshOnReturn = Boolean(model.job);
      if (model.busy) {
        model.generation++;
        requestController?.abort();
        requestController = null;
        model.busy = false;
        ctx.state.dataProtectionBusy = false;
        model.preview = null;
      }
      render();
    }, options);
    ports.window.addEventListener('pageshow', event => {
      if (event.persisted) sync();
      else render();
    }, options);
    el.file.addEventListener('change', () => {
      if (active() || ports.isProtectedActive()) { el.file.value = ''; ports.showToast(completionPending() ? 'Finish this restore before choosing another archive. Care entries remain paused.' : 'Finish or cancel the staged restore before choosing another archive.', 'error'); }
      else { reset(); el.output.textContent = 'Preview the selected archive before applying.'; }
      render();
    }, options);
    el.mode.addEventListener('change', render, options);
    const dispose = () => { reset(); disposed = true; binding.abort(); bindings.delete(el.file); };
    bindings.set(el.file, dispose);
    signal?.addEventListener('abort', dispose, { once: true });
    if (signal?.aborted) dispose(); else render();
    return dispose;
  }
  return { bind, preview, apply, cancel, refresh, recover, reset, sync, active, model };
}
