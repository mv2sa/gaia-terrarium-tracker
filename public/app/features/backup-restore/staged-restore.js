import { requirePorts } from '../../core/ports.js';
import { prepareFieldDraftCommit } from '../../core/field-drafts.js';
import { experimentalIdentityKey, experimentalRecoveryAuthorityVerified } from '../../core/experimental-access.js';
import { stagedRestoreSummary, validateStagedPreview } from './selective-view.js';
import { DORMANT_NOTICE } from './sensor-authority-view.js';
import { canonicalManagedSelection } from './owner-workflow-contract.js';

const STORAGE_KEY = 'terrarium_selective_restore_job_v2';
const bindings = new WeakMap();
const validJob = job => typeof job?.id === 'string' && Boolean(job.id) && typeof job.sha256 === 'string' && /^[a-f0-9]{64}$/.test(job.sha256);
const validMode = mode => ['additive', 'overwrite'].includes(mode);
const sameArchive = (left, right) => left?.id === right.id && left?.sha256 === right.sha256;
const protectedArchive = job => job?.protected_scope === 'protected_resident_profile';
const RECOVERY_AUTHORITY_UNAVAILABLE = 'The current account or Demo scope could not be verified. No restore material was sent. Check the same job and try again.';
const COMPLETION_PENDING_MESSAGE = 'Restore files are applied, but completion is not recorded. Care entries remain paused. Finish this same restore to record completion.';
const COMPLETION_UNVERIFIED_MESSAGE = 'Restore completion could not be verified. Care entries may remain paused. Refresh status before finishing this same archive.';
const KEY_ACCOUNTING_WARNING = 'Managed key accounting is uncertain. The restored files remain applied; do not reapply them. Review key status separately.';
// Match this object by identity only after binding the apply error to the job.
const SELECTIVE_CONFLICT_ERROR = Object.freeze({ code: 'RESTORE_CONFLICT' });
const SELECTIVE_CONFLICT_COPY = 'This restore stopped because of a conflict in its saved additive mode. Use Cancel staged restore before starting another restore. Cancelling does not undo files already restored.';
const RECOVERY_GUIDANCE = Symbol('verified restore guidance');
const VERIFY_EVIDENCE_COPY = 'Gaia could not verify how this staged restore can continue. Use Refresh restore status to check the same restore.';
const VERIFY_EVIDENCE_HELP = 'Use Refresh restore status to check this same staged restore. No new archive is needed to check its status.';
const RESTORE_ERROR_COPY = Object.freeze({
  BACKUP_KEY_CONFIRM_RATE_LIMITED: 'Too many recent Owner confirmations. Wait before trying again; no restore material was submitted.',
  BACKUP_KEY_CONFIRM_UNAVAILABLE: 'Fresh Owner password confirmation is unavailable. Sign in again or ask the administrator to review Local Auth.',
  BACKUP_KEY_CONFIRMATION_REQUIRED: 'Fresh Owner confirmation expired or did not match this staged archive and material. Re-enter the source and confirm again.',
  BACKUP_KEY_ARTIFACT_UNAVAILABLE: 'The recovery file is unavailable and was not regenerated. Refresh key status; the staged archive remains unchanged.',
  BACKUP_KEY_MATERIAL_REQUIRED: 'This archive needs one explicit decryption source. Choose a passphrase, one managed key, or its recovery file; no plaintext fallback was attempted.',
  BACKUP_KEY_MATERIAL_INVALID: 'The selected decryption source could not authenticate this archive. Nothing was applied; re-enter the exact matching material and review the same staged archive.',
  BACKUP_KEY_RECOVERY_FILE_INVALID: 'The recovery file could not be verified. Nothing was applied or imported; choose the matching file and review the same staged archive again.',
  BACKUP_KEY_INVALID_INPUT: 'The selected restore material or confirmation did not match the request. Nothing was applied; re-enter it and review the same staged archive again.',
  BACKUP_KEY_MANAGEMENT_UNAVAILABLE: 'Managed key material is unavailable on this installation. No other key or plaintext fallback was tried.',
  RESTORE_DISK_FULL: 'There is not enough free space to complete this restore. Earlier files may already be written; refresh status before continuing.',
  RESTORE_JOB_HASH_MISMATCH: 'The staged archive no longer matches its saved confirmation. Nothing further was applied.',
  RESTORE_JOB_NOT_FOUND: 'The staged archive expired or is no longer available. Choose a ZIP and preview it again.',
  RESTORE_LOCKED: 'Another restore currently holds the restore lock. Refresh status before starting another operation.',
  RESTORE_JOB_REQUIRED: 'The staged restore is not available. Choose the archive and preview it again.',
  RESTORE_REGISTRY_PROOF_REQUIRED: VERIFY_EVIDENCE_COPY,
  RESTORE_APPLY_INTERRUPTED: 'The restore was interrupted. Earlier files may already be written; refresh status and review the same staged archive before resuming.'
});

function safeLocalError(message) {
  const error = new Error(message);
  error.safeCopy = true;
  return error;
}

function safeRestoreError(response, data, conflictJobId) {
  const code = typeof data?.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(data.code) ? data.code : '';
  let message = RESTORE_ERROR_COPY[code] || 'Restore could not be completed. Refresh status before continuing; no automatic retry or fallback was attempted.';
  if (response.status === 401 || response.status === 403) message = 'Your Owner session or permission changed. Sign in with Owner access and review the staged archive again.';
  else if (response.status === 429) message = RESTORE_ERROR_COPY.BACKUP_KEY_CONFIRM_RATE_LIMITED;
  const error = new Error(message);
  error.code = code;
  error.safeCopy = true;
  if (conflictJobId && response.status === 409 && code === SELECTIVE_CONFLICT_ERROR.code
    && data.recovery_required === true && data.job_id === conflictJobId) error.restoreConflict = SELECTIVE_CONFLICT_ERROR;
  return error;
}

function selectiveRecoveryGuidance(status, previous) {
  if (status.status !== 'interrupted' || protectedArchive(status)) return null;
  const selective = status.restore_scope === 'selective';
  const described = Object.hasOwn(status, 'recovery_guidance');
  const known = previous[RECOVERY_GUIDANCE] || previous.error === SELECTIVE_CONFLICT_ERROR;
  // An old error can signal a problem, but is not proof of what action is safe.
  const legacyBlock = selective && status.recovery_required === true
    && ['RESTORE_JOB_RECOVERY_PROOF_REQUIRED', 'RESTORE_REGISTRY_PROOF_REQUIRED'].includes(status.error?.code);
  if (!described && !known && !legacyBlock) return null;
  if (!described || !selective || status.recovery_required !== true || !validMode(status.mode)
    || (validMode(previous.mode) && previous.mode !== status.mode)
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

async function sha256Hex(cryptoApi, bytes) {
  if (!cryptoApi?.subtle?.digest) throw safeLocalError('Secure browser hashing is unavailable. No restore request was sent.');
  try {
    const digest = new Uint8Array(await cryptoApi.subtle.digest('SHA-256', bytes));
    return [...digest].map(byte => byte.toString(16).padStart(2, '0')).join('');
  } catch { throw safeLocalError('Secure browser hashing failed. No restore request was sent.'); }
}

export function createStagedRestoreController(ctx, capabilities) {
  const ports = Object.freeze({ ...requirePorts('staged-backup-restore', capabilities, ['fetch', 'currentRole', 'showToast', 'showConfirmDialog', 'anySettingsFormDirty', 'confirmDiscardSettingsChanges', 'onApplied', 'adoptProtectedJob', 'isProtectedActive', 'syncExport', 'getManagedRestoreSelections', 'confirmRestoreMaterial', 'cancelRestoreMaterial', 'refreshKeyStatus', 'isExperimentalEnabled', 'isRecoveryAllowed']), document: capabilities.document, window: capabilities.window });
  const d = ports.document;
  const el = Object.fromEntries(Object.entries({ file: 'restore-archive-file', mode: 'restore-mode', preview: 'btn-restore-dry-run', apply: 'btn-restore-apply', output: 'restore-preview-output', accountingWarning: 'restore-key-accounting-warning', cancel: 'btn-staged-restore-cancel', refresh: 'btn-staged-restore-refresh', recovery: 'staged-restore-recovery', materialFields: 'restore-material-fields', materialHelp: 'restore-material-help', passphrase: 'restore-passphrase', recoveryFile: 'restore-recovery-file', managedKey: 'restore-managed-key', managedKeyPanel: 'restore-managed-key-panel', managedKeySummary: 'restore-managed-key-summary', passphrasePanel: 'restore-passphrase-panel', recoveryPanel: 'restore-recovery-file-panel' }).map(([key, id]) => [key, d.getElementById(id)]));
  const model = ctx.state.stagedBackupRestore = { job: null, preview: null, generation: 0, busy: false, epoch: null };
  let disposed = false;
  let requestController = null;
  let materialEpoch = ctx.state.evidenceEpoch || 0;
  let completionStatusUnverified = false;
  let verifiedKeyJob = null;
  let refreshOnReturn = false;
  const baseAllowed = () => !disposed && ctx.state.backupAvailabilityKnown === true
    && !ctx.state.demoModeActive && ports.currentRole() === 'owner';
  const allowed = () => baseAllowed() && (ports.isExperimentalEnabled() || Boolean(model.busy) || active());
  const recoveryAdmission = () => baseAllowed() && ports.isRecoveryAllowed() && !model.job;
  const completionPending = () => model.job?.completion_pending === true;
  const active = () => Boolean(model.job && (completionPending() || !['applied', 'aborted'].includes(model.job.status)));
  const current = generation => allowed() && generation === model.generation && model.epoch === (ctx.state.evidenceEpoch || 0);
  const url = suffix => `/api/backup/restore/jobs/${encodeURIComponent(model.job.id)}${suffix}`;
  const canStart = () => allowed() && (ports.isExperimentalEnabled() || experimentalRecoveryAuthorityVerified(ctx));
  const evidenceUnverified = () => model.job?.[RECOVERY_GUIDANCE] === 'verify_evidence';
  const cancelConflict = () => model.job?.error === SELECTIVE_CONFLICT_ERROR || model.job?.[RECOVERY_GUIDANCE] === 'cancel_additive_conflict';

  function rememberJob(job) {
    verifiedKeyJob = { id: job.id, sha256: job.sha256, epoch: model.epoch, identity: experimentalIdentityKey(ctx) };
  }

  function verifiedArchive() {
    return verifiedKeyJob !== null && sameArchive(model.job, verifiedKeyJob)
      && verifiedKeyJob.epoch === (ctx.state.evidenceEpoch || 0) && verifiedKeyJob.identity === experimentalIdentityKey(ctx);
  }

  function mayChooseRecoveryKey() {
    return canStart() && verifiedArchive() && !cancelConflict() && !evidenceUnverified()
      && ['uploaded', 'previewed', 'interrupted'].includes(model.job.status);
  }

  function managedChoices() {
    return ports.isExperimentalEnabled() || mayChooseRecoveryKey() ? ports.getManagedRestoreSelections() : [];
  }

  async function materialSourceChanged() {
    syncMaterialFields();
    if (materialSource() !== 'managed-key' || ports.isExperimentalEnabled() || !mayChooseRecoveryKey()
      || model.busy || ctx.state.dataProtectionBusy || ports.isProtectedActive() || managedChoices().length) return;
    try { await ports.refreshKeyStatus(); } catch { /* No key was selected; choosing it again can retry. */ }
    if (!disposed) syncMaterialFields();
  }

  function materialSource() {
    return d.querySelector('[name="restore-material-source"]:checked')?.value || 'none';
  }

  function syncMaterialFields() {
    const source = materialSource();
    if (el.passphrasePanel) el.passphrasePanel.hidden = source !== 'passphrase';
    if (el.managedKeyPanel) el.managedKeyPanel.hidden = source !== 'managed-key';
    if (el.recoveryPanel) el.recoveryPanel.hidden = source !== 'recovery-file';
    if (el.managedKey) {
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
        // A revision/fingerprint change invalidates the previous selection; never switch keys silently.
        el.managedKey.value = choices.some(item => item.selection.keyId === selected) ? selected : '';
      }
      el.managedKey.disabled = choices.length === 0;
      const choice = choices.find(item => item.selection.keyId === el.managedKey.value);
      el.managedKeySummary.textContent = choice
        ? `Generation ${choice.generation} · ${choice.role} · fingerprint ${choice.fingerprint} · current key state revision ${choice.selection.expectedRevision}. Only this key will be tried.`
        : 'Choose one acknowledged active or decrypt-only key. No other key is tried automatically.';
    }
  }

  let managedOptionsSignature = '';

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

  function hashBytes(bytes) {
    return sha256Hex(ports.window.crypto, bytes);
  }

  async function captureMaterial(phase, job) {
    const source = materialSource();
    if (source === 'none') return { source, payload: Object.create(null) };
    if (source === 'passphrase') {
      const passphrase = el.passphrase?.value ?? '';
      if (!passphrase.length) throw safeLocalError('Enter the exact backup passphrase. No restore request was sent.');
      const bytes = new TextEncoder().encode(passphrase);
      const withinLimit = bytes.byteLength <= 1024;
      bytes.fill(0);
      if (!withinLimit) throw safeLocalError('The passphrase must be no more than 1 KiB in UTF-8. No restore request was sent.');
      return { source, payload: { passphrase } };
    }
    if (source === 'managed-key') {
      const choice = managedChoices().find(item => item.selection.keyId === el.managedKey.value);
      if (!choice) throw safeLocalError('Choose an available key generation. No other key or plaintext fallback will be tried.');
      const selection = choice.selection;
      let canonical;
      try { canonical = canonicalManagedSelection(selection); }
      catch { throw safeLocalError('The selected managed key changed. Refresh key status and choose it again.'); }
      const bytes = new TextEncoder().encode(canonical);
      const sourceSha256 = await hashBytes(bytes);
      bytes.fill(0);
      return { source, payload: { managedKey: selection }, expectedRevision: selection.expectedRevision,
        sourceSha256, summary: `Managed key generation ${choice.generation} (${choice.fingerprint})` };
    }
    if (source === 'recovery-file') {
      const file = el.recoveryFile?.files?.[0];
      if (!file) throw safeLocalError('Choose the matching recovery file. No restore request was sent.');
      if (!Number.isSafeInteger(file.size) || file.size > 8192) throw safeLocalError('The recovery file must be 8 KiB or smaller. No restore request was sent.');
      let raw = null;
      let bytes = null;
      try {
        raw = await file.arrayBuffer();
        if (raw.byteLength > 8192) throw safeLocalError('The recovery file must be 8 KiB or smaller. No restore request was sent.');
        bytes = new Uint8Array(raw);
        const sourceSha256 = await hashBytes(bytes);
        let recoveryFile;
        try { recoveryFile = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
        catch { throw safeLocalError('The recovery file is not valid UTF-8. No recovery material was sent and nothing was applied.'); }
        return { source, payload: { recoveryFile }, expectedRevision: 0, sourceSha256,
          summary: 'The exact selected recovery-file bytes' };
      } finally {
        bytes?.fill(0);
        if (raw) new Uint8Array(raw).fill(0);
        raw = null;
        bytes = null;
      }
    }
    throw safeLocalError('Choose exactly one supported restore material source. No request was sent.');
  }

  function beginRequest() {
    requestController?.abort();
    requestController = new AbortController();
    return requestController;
  }

  async function postRestoreAction(path, job, phase, mode, material, signal) {
    const assertDispatch = () => {
      if (signal.aborted || !canStart() || !sameArchive(model.job, job)) throw safeLocalError(RECOVERY_AUTHORITY_UNAVAILABLE);
    };
    assertDispatch();
    const send = async keyConfirmation => {
      assertDispatch();
      const conflictJobId = phase === 'apply' && mode === 'additive' && model.preview?.archive_scope === 'selective'
        && !completionPending() && !ports.isProtectedActive() && verifiedArchive()
        && model.job.protected_scope === undefined ? job.id : null;
      const payload = { sha256: job.sha256, ...material.payload };
      if (phase === 'apply') payload.mode = mode;
      if (keyConfirmation) payload.keyConfirmation = keyConfirmation;
      let body = JSON.stringify(payload);
      try {
        return await request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal }, conflictJobId);
      } finally {
        body = '';
        payload.passphrase = '';
        payload.recoveryFile = '';
      }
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
    try {
      if (active()) ports.window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ id: model.job.id, sha256: model.job.sha256,
        ...(validMode(model.job.mode) ? { mode: model.job.mode } : {}), ...(completionPending() ? { completion_pending: true } : {}) }));
      else ports.window.localStorage.removeItem(STORAGE_KEY);
    } catch { /* Storage is optional; server staging remains authoritative. */ }
  }

  function render() {
    const currentEpoch = ctx.state.evidenceEpoch || 0;
    if (materialEpoch !== currentEpoch) {
      materialEpoch = currentEpoch;
      model.generation++;
      requestController?.abort();
      requestController = null;
      if (model.busy) ctx.state.dataProtectionBusy = false;
      model.busy = false;
      model.preview = null;
      ports.cancelRestoreMaterial?.();
      clearMaterialInputs();
    }
    const external = ctx.state.dataProtectionBusy && !model.busy;
    const blocked = !canStart() || model.busy || external || ports.isProtectedActive();
    const stale = active() && model.epoch !== (ctx.state.evidenceEpoch || 0);
    const pending = completionPending();
    const reviewBlocked = cancelConflict() || evidenceUnverified();
    const reviewExisting = active() && !pending && !reviewBlocked && !['applying', 'aborting'].includes(model.job?.status);
    const hasArchive = Boolean(el.file.files?.[0]);
    el.file.closest('.data-protection-row')?.toggleAttribute('data-existing-restore', active() || model.busy);
    if ((pending || model.job?.status === 'interrupted') && validMode(model.job.mode)) el.mode.value = model.job.mode;
    el.preview.disabled = blocked || (active() ? !reviewExisting : !hasArchive);
    el.preview.textContent = reviewExisting ? (model.job?.status === 'interrupted' ? 'Review to prepare resume' : 'Review staged archive') : 'Preview archive';
    el.apply.disabled = blocked || stale || reviewBlocked || (pending
      ? completionStatusUnverified || !validMode(model.job.mode)
      : !model.preview || !['previewed', 'interrupted'].includes(model.job?.status));
    el.apply.textContent = pending ? 'Finish restore' : model.job?.status === 'interrupted' && !reviewBlocked ? 'Resume restore' : 'Apply Restore';
    el.mode.disabled = blocked || pending || model.job?.status === 'interrupted' || model.preview?.archive_scope === 'keeper_continuity';
    el.cancel.hidden = !active() || pending || protectedArchive(model.job);
    el.cancel.disabled = blocked || el.cancel.hidden || !verifiedArchive() || ['applying', 'aborting'].includes(model.job?.status);
    el.refresh.hidden = !active(); el.refresh.disabled = blocked;
    el.file.disabled = blocked || active();
    el.materialFields.disabled = blocked || reviewBlocked;
    const recovery = active() && (reviewBlocked || pending || !model.preview || stale);
    el.recovery.hidden = !recovery;
    if (recovery) el.recovery.textContent = cancelConflict()
      ? (stale || !verifiedArchive() ? 'Use Refresh restore status to verify this staged restore before cancelling.'
        : 'If cancellation does not complete, use Refresh restore status to check the same restore.')
      : evidenceUnverified() ? VERIFY_EVIDENCE_HELP
        : stale ? 'Restore context changed. Refresh status and review the archive again before applying.'
      : pending ? 'Finish this same staged archive to record completion. Already-restored files are not rolled back.'
        : model.job?.status === 'interrupted' ? 'This same staged archive was interrupted. Re-enter one matching material source, review it again, then resume. Earlier files may already be written.'
          : 'A staged archive needs a fresh review. Re-enter material for each preview or apply; the original upload stays on the server.';
    syncMaterialFields();
    ports.syncExport();
  }

  async function request(path, options = {}, conflictJobId = null) {
    const response = await ports.fetch(path, options);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw safeRestoreError(response, data, conflictJobId);
    return data;
  }

  function busy(value) {
    model.busy = value; ctx.state.dataProtectionBusy = value; render();
  }

  function restoreReviewFocus(target, requestGeneration, expectedJob) {
    if (!target || !current(requestGeneration) || model.job !== expectedJob || model.busy) return;
    const active = d.activeElement;
    const ownerConfirmation = d.getElementById('backup-key-confirmation');
    const focusIsOnReviewControl = active === target;
    const focusWasReleased = !active || active === d.body || !active.isConnected || focusIsOnReviewControl
      || (ownerConfirmation?.hidden && ownerConfirmation.contains(active));
    if (!focusWasReleased || (focusIsOnReviewControl && !target.disabled)) return;
    const destination = target.isConnected && !target.disabled ? target : el.output;
    if (destination?.isConnected && !destination.disabled) destination.focus();
  }

  function reset() {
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
    const handoffCurrent = () => current(generation) && sameArchive(model.job, result) && experimentalIdentityKey(ctx) === actorIdentity;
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
    busy(true);
    el.output.textContent = existing
      ? 'Reviewing the same staged ZIP. Re-enter one matching material source; no new archive will be uploaded.'
      : 'Uploading the archive once. Material is sent only for this preview and is cleared afterward…';
    try {
      if (!existing) {
        const form = new FormData(); form.append('archive', file, file.name || 'backup.zip');
        const uploaded = await request('/api/backup/restore/jobs', { method: 'POST', body: form, signal: controller.signal });
        if (!current(generation) || el.file.files?.[0] !== file) return;
        if (!validJob(uploaded)) throw safeLocalError('The staged archive confirmation could not be verified. Choose the archive and preview again.');
        model.job = uploaded; job = uploaded; rememberJob(uploaded); persist();
      }
      if (!validJob(job)) throw safeLocalError('The staged archive confirmation could not be verified. Refresh status before continuing.');
      material = await captureMaterial('preview', job);
      if (!current(generation)) return;
      if (focusTarget && (material.source === 'managed-key' || material.source === 'recovery-file')) {
        restoreFocus = { target: focusTarget, generation, job: model.job };
      }
      const result = await postRestoreAction(url('/preview'), job, 'preview', null, material, controller.signal);
      if (result === null) {
        if (current(generation)) el.output.textContent = 'Owner confirmation was cancelled. The same staged archive remains on the server; nothing was applied.';
        return;
      }
      if (!current(generation)) return;
      if (!validJob(result) || result.id !== job.id || result.sha256 !== job.sha256 || !result.preview) throw safeLocalError('The preview does not match the uploaded archive. Nothing was applied.');
      verifiedPreview(result.preview);
      if (result.preview.archive_scope === 'protected_resident_profile') {
        restoreFocus = null;
        await handoffProtectedResult(result, generation, actorIdentity);
        return;
      }
      model.job = { ...job, ...result, ...(validMode(job.mode) ? { mode: job.mode } : {}) };
      rememberJob(model.job);
      if (restoreFocus) restoreFocus.job = model.job;
      model.preview = result.preview;
      el.output.textContent = stagedRestoreSummary(result.preview);
      if (result.preview.archive_scope === 'keeper_continuity') el.mode.value = 'additive';
      if (result.status === 'interrupted') el.output.textContent += '\nRestore interrupted. Earlier files may already be written; this does not roll them back. Review this same archive again before resuming.';
      persist();
      ports.showToast('Restore preview ready. Review it before applying.', 'success');
    } catch (error) {
      if (current(generation)) el.output.textContent = `Restore preview unavailable. ${error?.safeCopy === true ? error.message : 'The staged archive could not be verified. Refresh status before continuing.'} Nothing was applied.`;
    } finally {
      if (material?.payload) { material.payload.passphrase = ''; material.payload.recoveryFile = ''; }
      material = null;
      clearMaterialInputs();
      if (generation === model.generation) busy(false);
      if (requestController === controller) requestController = null;
      if (restoreFocus) restoreReviewFocus(restoreFocus.target, restoreFocus.generation, restoreFocus.job);
    }
  }

  async function refresh() {
    if (!canStart() || !model.job || model.busy || ctx.state.dataProtectionBusy || ports.isProtectedActive()) return;
    verifiedKeyJob = null;
    model.epoch = ctx.state.evidenceEpoch || 0;
    materialEpoch = model.epoch;
    const generation = ++model.generation;
    const actorIdentity = experimentalIdentityKey(ctx);
    const requestedJob = model.job;
    const statusCurrent = () => current(generation) && canStart() && !ports.isProtectedActive()
      && sameArchive(model.job, requestedJob) && experimentalIdentityKey(ctx) === actorIdentity;
    const controller = beginRequest();
    busy(true);
    try {
      const status = await request(url(''), { signal: controller.signal });
      if (!statusCurrent()) return;
      if (!validJob(status) || !sameArchive(status, requestedJob)) throw safeLocalError('The staged archive no longer matches its confirmation.');
      const previous = model.job;
      const guidance = selectiveRecoveryGuidance(status, previous);
      const completionMismatch = guidance && status.completion_pending !== undefined && status.completion_pending !== false;
      if (completionMismatch && completionPending()) throw safeLocalError('Restore completion status is ambiguous. Refresh status before finishing this archive.');
      const pending = status.status === 'applied'
        && (status.completion_pending === true || Boolean(status.persistence_warning) || completionPending());
      const mode = validMode(status.mode) && !(guidance && validMode(previous.mode)) ? status.mode : previous.mode;
      const keyWarning = status.key_accounting_warning || previous.key_accounting_warning;
      const persistenceWarning = status.persistence_warning || (pending ? previous.persistence_warning : null);
      model.job = { ...status, id: previous.id, sha256: previous.sha256,
        ...(validMode(mode) ? { mode } : {}),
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
      completionStatusUnverified = status.status === 'applied'
        ? !hasCompletionMarker && completionStatusUnverified
        : false;
      if (!completionMismatch && (!guidance || status.protected_scope === undefined)) rememberJob(model.job);
      persist();
      model.preview = null;
      if (protectedArchive(model.job) && status.status === 'interrupted') {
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
      if (['applying', 'aborting'].includes(status.status)) { model.preview = null; el.output.textContent = 'This restore is already in progress. Refresh status to check its outcome; do not start another restore.'; return; }
      if ((pending || (!guidance && status.status === 'interrupted')) && !validMode(mode)) throw safeLocalError('The original restore mode could not be verified. Refresh status before continuing.');
      if (pending) showPendingCompletion({ unverified: completionStatusUnverified });
      else if (guidance === 'cancel_additive_conflict') el.output.textContent = SELECTIVE_CONFLICT_COPY;
      else if (guidance === 'verify_evidence') el.output.textContent = VERIFY_EVIDENCE_COPY;
      else if (status.status === 'interrupted') el.output.textContent = 'Restore interrupted. Earlier files may already be written; this does not roll them back. Re-enter one matching material source and review this same staged archive before resuming; no new ZIP will be uploaded.';
      else el.output.textContent = 'The staged archive is still available. Re-enter any required material and review the exact uploaded bytes before applying.';
      if (validMode(mode)) el.mode.value = mode;
    } catch (error) {
      if (statusCurrent()) {
        model.preview = null;
        if (completionPending()) {
          completionStatusUnverified = true;
          showPendingCompletion({ unverified: true });
        }
        else if (error.code === 'RESTORE_JOB_NOT_FOUND') {
          model.job = null; persist();
          el.output.textContent = 'The staged archive expired or is no longer available. Choose a ZIP and preview it again.';
        } else el.output.textContent = `Restore status unavailable. ${error?.safeCopy === true ? error.message : 'The staged archive status could not be verified.'} Refresh status to retry.`;
      }
    }
    finally {
      clearMaterialInputs();
      if (generation === model.generation) busy(false);
      if (requestController === controller) requestController = null;
    }
  }

  async function apply() {
    const focusTarget = d.activeElement === el.apply ? el.apply : null;
    render();
    if (el.apply.disabled) return;
    const generation = model.generation;
    const job = model.job;
    const pending = completionPending();
    const mode = pending || job.status === 'interrupted' ? job.mode : el.mode.value;
    const zones = (model.preview?.terrariums || []).map(t => t.name || t.id).join(', ');
    const dormantNotice = model.preview?.sensor_authority ? `\n\nCanonical sensor history: ${DORMANT_NOTICE}` : '';
    const confirmed = await ports.showConfirmDialog({ title: pending ? 'Finish this restore?' : job.status === 'interrupted' ? 'Resume this restore?' : 'Apply this staged restore?',
      message: pending ? `Files are already applied. Finish records completion for the same staged archive in its original ${mode} mode. It does not upload, decrypt, or reapply the archive. Care entries resume only after completion is recorded.${dormantNotice}\n\nArchive confirmation: ${job.sha256}`
        : `${mode === 'overwrite' ? 'Explicit overwrite may replace conflicting files in the listed enclosures.' : 'Additive restore refuses existing enclosure or file conflicts.'}${zones ? `\nAffected enclosures / reference zones: ${zones}.` : ''} Unselected data stays untouched. Each file is atomic, not the whole restore.${dormantNotice}\n\nArchive confirmation: ${job.sha256}`,
      confirmLabel: pending ? 'Finish restore' : job.status === 'interrupted' ? 'Resume restore' : 'Apply restore', cancelLabel: 'Cancel', variant: 'danger', icon: '⚠️',
      scrollable: true, reviewLabel: 'Restore confirmation details' });
    const stillConfirmed = () => canStart() && current(generation) && model.job === job && el.mode.value === mode;
    if (!confirmed || !stillConfirmed()) { clearMaterialInputs(); return; }
    if (ports.anySettingsFormDirty() && !await ports.confirmDiscardSettingsChanges({ reason: 'apply this staged restore' })) { clearMaterialInputs(); return; }
    if (!stillConfirmed() || ctx.state.dataProtectionBusy) { clearMaterialInputs(); return; }
    model.job = { ...job, mode }; persist();
    const commitFile = prepareFieldDraftCommit(el.file, { owner: 'backup-restore' });
    const commitMode = prepareFieldDraftCommit(el.mode, { owner: 'backup-restore' });
    const requestGeneration = ++model.generation;
    const controller = beginRequest();
    let material = null;
    let restoreFocus = null;
    busy(true); el.output.textContent = pending ? 'Recording completion for this same staged archive… Keep this page open.' : 'Applying the reviewed staged archive… Keep this page open.';
    try {
      if (!pending) {
        material = await captureMaterial('apply', job);
        if (!current(requestGeneration)) return;
      } else {
        material = { source: 'none', payload: Object.create(null) };
      }
      if (focusTarget && (material.source === 'managed-key' || material.source === 'recovery-file')) {
        restoreFocus = { target: focusTarget, generation: requestGeneration, job: model.job };
      }
      const result = await postRestoreAction(url('/apply'), job, 'apply', mode, material, controller.signal);
      if (result === null) {
        if (current(requestGeneration)) el.output.textContent = 'Owner confirmation was cancelled. The applied files and staged archive remain unchanged.';
        return;
      }
      if (!current(requestGeneration)) return;
      const keyWarning = result.key_accounting_warning || job.key_accounting_warning;
      const hasCompletionMarker = result.completion_pending !== undefined;
      const malformedCompletionMarker = hasCompletionMarker && typeof result.completion_pending !== 'boolean';
      const pendingCompletion = Boolean(result.persistence_warning) || result.completion_pending === true || malformedCompletionMarker;
      const conflictingCompletionStatus = Boolean(result.persistence_warning) && result.completion_pending === false;
      const appliedJob = { ...job, ...result, id: job.id, sha256: job.sha256, mode, status: 'applied',
        ...(keyWarning ? { key_accounting_warning: keyWarning } : {}) };
      showKeyAccountingWarning(keyWarning);
      if (pendingCompletion) {
        model.job = { ...appliedJob, completion_pending: true };
        if (restoreFocus) restoreFocus.job = model.job;
        completionStatusUnverified = malformedCompletionMarker || conflictingCompletionStatus;
        persist();
        showPendingCompletion({ unverified: completionStatusUnverified
          || (result.persistence_warning && result.persistence_warning.code !== 'RESTORE_APPLY_PERSIST_FAILED') });
        if (keyWarning) {
          try { await ports.refreshKeyStatus(); } catch { /* Keep both independent restore and key warnings visible. */ }
        }
        return;
      }
      model.job = { ...appliedJob, completion_pending: false };
      if (restoreFocus) restoreFocus.job = model.job;
      delete model.job.persistence_warning;
      completionStatusUnverified = false;
      model.preview = null; persist();
      commitFile();
      commitMode();
      if (keyWarning) {
        const written = Number.isSafeInteger(result.files_written?.length) ? result.files_written.length : 0;
        el.output.textContent = pending
          ? `Restore completion recorded. ${written} file(s) remain applied.`
          : `Restore applied: ${written} file(s) written. The restored data remains applied.`;
        try { await ports.onApplied(result); } catch { /* The restore remains applied; the warning stays visible. */ }
        try { await ports.refreshKeyStatus(); } catch { /* The key warning remains visible for manual review. */ }
        return;
      }
      el.output.textContent = result.archive_scope === 'keeper_continuity'
        ? `Keeper continuity restored: ${result.additions} additions; ${result.no_ops} already present. Accounts and access stay unchanged.`
        : pending
          ? `Restore completion recorded: ${result.files_written?.length || 0} file(s) written.\n${result.preview ? stagedRestoreSummary(result.preview) : ''}`
          : `Restore applied: ${result.files_written?.length || 0} file(s) written.\n${result.preview ? stagedRestoreSummary(result.preview) : ''}`;
      ports.showToast(pending ? 'The staged restore completion was recorded.' : 'The staged restore was applied.', 'success');
      await ports.onApplied(result);
    } catch (error) {
      if (!current(requestGeneration)) return;
      if (completionPending()) showPendingCompletion();
      else if (error?.restoreConflict === SELECTIVE_CONFLICT_ERROR && canStart() && !ports.isProtectedActive()
        && sameArchive(model.job, job) && verifiedArchive() && model.job.protected_scope === undefined) {
        model.job = { ...model.job, status: 'interrupted', error: SELECTIVE_CONFLICT_ERROR };
        if (restoreFocus) restoreFocus.job = model.job;
        model.preview = null;
        el.output.textContent = SELECTIVE_CONFLICT_COPY;
      } else {
        const message = error?.safeCopy === true ? error.message : 'The restore result could not be verified. Earlier files may already be restored. Refresh status before continuing.';
        el.output.textContent = `Restore did not complete. ${message} Earlier files may already be restored. Refresh status before continuing.`;
        model.preview = null;
      }
    } finally {
      if (material?.payload) { material.payload.passphrase = ''; material.payload.recoveryFile = ''; }
      material = null;
      clearMaterialInputs();
      if (requestGeneration === model.generation) busy(false);
      if (requestController === controller) requestController = null;
      if (restoreFocus) restoreReviewFocus(restoreFocus.target, restoreFocus.generation, restoreFocus.job);
    }
  }

  async function cancel() {
    if (!canStart() || !active() || !verifiedArchive() || protectedArchive(model.job) || completionPending() || model.busy || ctx.state.dataProtectionBusy) return;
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
      const result = await request(url('/abort'), { method: 'POST', signal: controller.signal });
      if (!current(requestGeneration)) return;
      if (result.status !== 'aborted') throw safeLocalError('Cancellation is not complete. Refresh status.');
      model.job = null; model.preview = null; persist();
      commitFile();
      commitMode();
      el.output.textContent = 'Staged restore cancelled. Already-restored files remain in place.';
      clearMaterialInputs();
    } catch (error) { if (current(requestGeneration)) el.output.textContent = `Restore could not be cancelled. ${error?.safeCopy === true ? error.message : 'Refresh status before continuing.'}`; }
    finally {
      clearMaterialInputs();
      if (requestGeneration === model.generation) busy(false);
      if (requestController === controller) requestController = null;
    }
  }

  async function recover() {
    if ((!ports.isExperimentalEnabled() && !recoveryAdmission()) || model.job || ports.isProtectedActive()) return;
    if (!ports.isExperimentalEnabled() && !experimentalRecoveryAuthorityVerified(ctx)) return;
    try {
      const record = JSON.parse(ports.window.localStorage.getItem(STORAGE_KEY) || 'null');
      if (!validJob(record)) return;
      model.job = { id: record.id, sha256: record.sha256, ...(validMode(record.mode) ? { mode: record.mode } : {}),
        ...(record.completion_pending === true ? { status: 'applied', completion_pending: true } : {}) };
      await refresh();
      // Initial registry loading can invalidate the first recovery read. Retry
      // that read once in the new epoch; never retry a mutation or revive a reset.
      if (allowed() && model.job && model.epoch !== (ctx.state.evidenceEpoch || 0)) await refresh();
    } catch { /* Corrupt or disabled storage does not authorize a restore. */ }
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
      // A bfcache snapshot keeps the exact job and completion state, but never
      // material or an in-flight grant. Read status on return; do not replay writes.
      ports.cancelRestoreMaterial?.();
      clearMaterialInputs();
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
