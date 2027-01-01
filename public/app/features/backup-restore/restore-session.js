import { describeRestoreError } from './restore-copy.js';

export const SELECTIVE_RESTORE_STORAGE_KEY = 'terrarium_selective_restore_job_v2';
export const isValidRestoreJob = job => typeof job?.id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(job.id) && typeof job.sha256 === 'string' && /^[a-f0-9]{64}$/.test(job.sha256);
export const isValidRestoreMode = mode => ['additive', 'overwrite'].includes(mode);
export const isSameRestoreArchive = (left, right) => isValidRestoreJob(left) && isValidRestoreJob(right) && left.id === right.id && left.sha256 === right.sha256;
export const isProtectedRestoreJob = job => job?.protected_scope === 'protected_resident_profile';
const continuity = job => job?.restore_scope === 'keeper_continuity';

function unboundContinuity(status, interrupted = false) {
  return continuity(status) && status.mode === null && status.files_written_count === 0 &&
    status.recovery_required === interrupted && status.checkpoint_phase === undefined &&
    status.applied_at == null && status.protected_scope === undefined && status.live_writes_performed === undefined &&
    status.files_written === undefined && status.result === undefined && status.recovery_guidance === undefined &&
    status.cancel_required === undefined && status.persistence_warning === undefined && status.cleanup_warning === undefined &&
    (status.completion_pending === undefined || status.completion_pending === false) && (interrupted || !recoveryHistory(status));
}

function cancellableContinuity(status) {
  if (!unboundContinuity(status)) return false;
  const allowed = status.continuity_abort_allowed;
  if (status.status === 'previewed') return status.error == null && (allowed === undefined || allowed === true);
  if (status.status !== 'failed' || typeof status.error?.code !== 'string' || !status.error.code.trim() ||
      status.error.code === 'KEEPER_CONTINUITY_APPLY_INTERRUPTED') return false;
  // Older servers verified only these two scoped preflight outcomes.
  return allowed === true || (allowed === undefined &&
    ['KEEPER_CONTINUITY_CONFLICT', 'KEEPER_CONTINUITY_CAP_EXCEEDED'].includes(status.error.code));
}

export const cancellationBlocked = job => isProtectedRestoreJob(job) ||
  ((continuity(job) || job?.continuity_abort_allowed !== undefined) && (Boolean(job.checkAbort) || !cancellableContinuity(job)));

// A peer can cancel after writing files, even before the next checkpoint.
// The ordinary Abort reply carries only an ID and status; use the status GET.
export function restoreWriteEvidence(job) {
  return job.files_written_count > 0 || ['interrupted', 'applying', 'aborting'].includes(job.status) ||
    (job.status === 'failed' && continuity(job)) ||
    (job.status === 'aborted' && isValidRestoreMode(job.mode));
}

export function confirmedNoWrites(job) {
  return ordinaryStatus(job) && ['failed', 'aborted'].includes(job.status) && job.live_writes_performed === false && job.files_written_count === 0 &&
    !job.recovery_required && !job.completion_pending && !job.persistence_warning && !job.cleanup_warning;
}

// These facts belong to the current page. A stored mode alone cannot
// distinguish a selection from a server binding, or a retry from Resume.
const RECOVERY = Symbol('prior interruption or writes');
const EARLY_LOCK = Symbol('interrupted before mode');
const RETRY = Symbol('server-bound review');
const APPLYING = Symbol('observed Apply');
export const CANCELLED_WORKSPACE = Symbol('verified continuity cancellation');
const observedApply = job => job.status === 'applying' || job[APPLYING];
export const awaitingLockCancellation = job => Boolean(job?.[EARLY_LOCK]);
export const reviewedMode = job => job?.[RETRY] && !job.completion_pending ? boundRestoreMode(job) : null;

function recoveryHistory(job) {
  return job[RECOVERY] || job.status === 'interrupted' || job.files_written_count > 0 || job.files_written?.length ||
    job.live_writes_performed === true || job.recovery_required || job.cancel_required || job.recovery_guidance ||
    job.checkpoint_phase || job.cleanup_warning || job.persistence_warning;
}

function ordinaryStatus(status) {
  return status.continuity_abort_allowed === undefined && status.protected_scope === undefined &&
    (status.restore_scope === undefined || status.restore_scope === 'selective');
}

function earlyLock(job, status) {
  return status.status === 'interrupted' && status.mode === null && status.files_written_count === 0 &&
    ordinaryStatus(status) && ordinaryStatus(job) && !boundRestoreMode(job) && !job.completion_pending && !job.workspacePending &&
    (!recoveryHistory(job) || awaitingLockCancellation(job)) && !status.checkpoint_phase && !status.files_written?.length &&
    !status.live_writes_performed && !status.cleanup_warning && !status.persistence_warning &&
    !status.error && !Object.hasOwn(status, 'recovery_guidance') &&
    (status.completion_pending === undefined || status.completion_pending === false) &&
    (status.cancel_required === undefined || status.cancel_required === true);
}

// A peer can complete a fresh preview before the observer sees the failure.
// Returning to review never settles a possible write or transfers consent.
function preflightStatus(job, status) {
  if (!isSameRestoreArchive(job, status) || job.workspacePending || job.completion_pending ||
      recoveryHistory(job) || recoveryHistory(status) || job.protected_scope !== undefined ||
      status.protected_scope !== undefined || status.checkpoint_phase !== undefined ||
      (status.completion_pending !== undefined && status.completion_pending !== false)) return false;
  if (continuity(status)) {
    // Continuity binds additive only at the durable boundary. Its failure
    // carries no ordinary no-write proof, even when Abort is available.
    return status.status === 'failed' && !boundRestoreMode(job) && cancellableContinuity(status) &&
      (continuity(job) || (job.restore_scope === undefined && !observedApply(job) && (!job.status || job.status === 'uploaded')));
  }
  if (!ordinaryStatus(job) || !ordinaryStatus(status)) return false;
  if (status.status === 'failed') return confirmedNoWrites(status) && (status.mode == null || isValidRestoreMode(status.mode));
  if (hasRecoveryEvidence(status)) return false;
  if (reviewedMode(job)) return true;
  return Boolean(observedApply(job) && boundRestoreMode(job) && job.restore_scope === status.restore_scope &&
    status.files_written_count === 0 && status.live_writes_performed === undefined);
}

// Both controllers save a selection before material consent. Only a server
// result or an outstanding Finish binds it, including after a same-page rebind.
export function boundRestoreMode(job) {
  if (isValidRestoreMode(job.resumeMode)) return job.resumeMode;
  const established = job.completion_pending || job.persistence_warning || job.workspacePending ||
    ['interrupted', 'applied', 'applying', 'aborting'].includes(job.status);
  return established && isValidRestoreMode(job.mode) ? job.mode : null;
}

// Older repeat previews can omit the already verified interruption mode.
// An omitted mode on a status GET never verifies an existing obligation.
export function reviewedRestoreStatus(job, result, statusRead = false) {
  // A confirmed review can settle a clean release. Keep the page's prior
  // interruption and explicit Resume requirement even after the lock clears.
  if (job && unboundContinuityResume(job) && !job.checkAbort && isSameRestoreArchive(job, result) &&
      (result.status === 'previewed' || (statusRead && result.status === 'failed')) &&
      result.continuity_abort_allowed === true && cancellableContinuity(result) &&
      (statusRead ? result.preview === undefined : result.preview?.archive_scope === 'keeper_continuity')) {
    return { ...result, status: 'interrupted', recovery_required: true, continuity_abort_allowed: false };
  }
  const mode = !statusRead && job && boundRestoreMode(job);
  return result.status === 'interrupted' && result.mode === undefined && mode
    ? { ...result, mode } : result;
}

// A crash between the lock and the first checkpoint can leave an explicit
// null mode. A fresh continuity review still offers only additive Resume.
export function unboundContinuityResume(status, previous = status) {
  return status.status === 'interrupted' && unboundContinuity(status, true) && status.continuity_abort_allowed === false &&
    isSameRestoreArchive(previous, status) && !boundRestoreMode(previous) && !previous.workspacePending &&
    !previous.completion_pending && !previous.persistence_warning && !previous.cleanup_warning &&
    previous.checkpoint_phase === undefined && previous.protected_scope === undefined &&
    !previous.files_written_count && !previous.files_written?.length && !previous.live_writes_performed &&
    !previous.cancel_required && !previous.recovery_guidance && !awaitingLockCancellation(previous) &&
    (continuity(previous) || (previous.restore_scope === undefined && !recoveryHistory(previous))) &&
    (!previous.checkAbort || previous.checkAbort === 'sent');
}

function hasRecoveryEvidence(job) {
  return job.completion_pending || job.persistence_warning || job.recovery_required ||
    job.recovery_guidance || job.cancel_required || job.files_written_count || job.live_writes_performed ||
    job.cleanup_warning || job.resumeMode || job.error;
}

// A remount can still see the applying checkpoint. Only the verified
// publication warning together with the pending marker offers Finish there.
export function pendingSelectiveFinish(status) {
  return status.status === 'interrupted' && ordinaryStatus(status) && status.restore_scope === 'selective' &&
    status.completion_pending === true && status.persistence_warning?.code === 'RESTORE_APPLY_PERSIST_FAILED' &&
    status.recovery_required === true && isValidRestoreMode(status.mode) && status.applied_at === null &&
    Number.isSafeInteger(status.files_written_count) && status.files_written_count >= 0 &&
    !status.cleanup_warning && !status.cancel_required && !status.error && !status.requires_passphrase &&
    status.checkpoint_phase === undefined && status.live_writes_performed === undefined && status.recovery_guidance === undefined;
}

export function acceptsRestoreMode(job, status, initialPreview = false) {
  if (!continuity(status) && status.continuity_abort_allowed !== undefined) return false;
  // POST /jobs establishes identity only. A clean first preview of those
  // bytes establishes review; only a subsequent review can inherit a mode.
  if (initialPreview && job.status === 'interrupted' && status.status === 'previewed') {
    return !hasRecoveryEvidence(job) && !hasRecoveryEvidence(status) && status.mode == null;
  }
  const bound = boundRestoreMode(job);
  if (bound && job.completion_pending && job.mode && job.mode !== bound) return false;
  if (bound && status.mode !== bound) return false;
  if (continuity(job) && (!continuity(status) || (job.checkpoint_phase && !status.checkpoint_phase))) return false;
  if (continuity(job) && job.checkpoint_phase === 'publication' && status.checkpoint_phase !== 'publication') return false;
  if (continuity(status) && status.status === 'interrupted' && status.mode !== 'additive') {
    return unboundContinuityResume(status, job);
  }
  if (continuity(status) && status.status === 'applied' && status.mode !== 'additive') return false;
  if (continuity(status) && status.status === 'previewed' &&
      (!cancellableContinuity(status) || recoveryHistory(job))) return false;
  if (status.status === 'failed' || (status.status === 'previewed' && bound)) {
    return preflightStatus(job, status);
  }
  if ((bound || awaitingLockCancellation(job)) && !['interrupted', 'applied', 'aborted', 'applying', 'aborting'].includes(status.status)) return false;
  if (status.status === 'interrupted') {
    if (pendingSelectiveFinish(status)) return ordinaryStatus(job) && !job.workspacePending && isSameRestoreArchive(job, status);
    if (earlyLock(job, status)) return true;
    if (status.persistence_warning || status.completion_pending === true) return false;
    if (status.recovery_guidance === 'review_to_resume' && (status.error?.code === 'RESTORE_CONFLICT' ||
        (status.restore_scope !== undefined && status.restore_scope !== 'selective') ||
        (status.recovery_required !== undefined && (status.recovery_required !== true || !status.restore_scope)))) return false;
    if (status.recovery_guidance === 'cancel_additive_conflict' && status.mode && status.mode !== 'additive') return false;
    return isValidRestoreMode(status.mode) || (!job.mode && status.mode == null &&
      (status.cancel_required || status.protected_scope ||
        ['verify_evidence', 'cancel_additive_conflict'].includes(status.recovery_guidance)));
  }
  if (status.status !== 'applied') return true;
  if (status.recovery_required || status.cleanup_warning) return false;
  if (isValidRestoreMode(status.mode)) return true;
  // Retain an unbound Finish without substituting the selected mode. A
  // legacy clean terminal without a mode remains readable for an ID-only job.
  return !job.completion_pending && (status.completion_pending === true || Boolean(status.persistence_warning) ||
    (!job.mode && status.mode === undefined));
}

export function restoreStatusFields(job, status) {
  const review = status.status === 'previewed' || status.status === 'failed';
  const retry = review && isValidRestoreMode(status.mode) && ordinaryStatus(status);
  const tentative = ['uploaded', 'previewed'].includes(status.status) && job.status !== 'interrupted';
  const mode = isValidRestoreMode(status.mode) || (continuity(status) && status.mode === null)
    ? status.mode : tentative ? job.mode : undefined;
  const lock = earlyLock(job, status);
  return {
    mode, resumeMode: retry ? mode : undefined, [RETRY]: retry,
    [RECOVERY]: Boolean(job[RECOVERY] || (!review && recoveryHistory(job)) || recoveryHistory(status)),
    [EARLY_LOCK]: lock || (awaitingLockCancellation(job) && ['applying', 'aborting'].includes(status.status)),
    ...(lock ? { cancel_required: true } : {})
  };
}

export const SELECTIVE_CONFLICT_ERROR = Object.freeze({ code: 'RESTORE_CONFLICT' });
export const RECOVERY_GUIDANCE = Symbol('verified restore guidance');

export function reconciledRestoreJob(previous, status, pending, guidance) {
  const keyWarning = status.key_accounting_warning || previous.key_accounting_warning;
  const persistenceWarning = status.persistence_warning || (pending ? previous.persistence_warning : null);
  const job = { ...status, id: previous.id, sha256: previous.sha256,
    ...(previous.workspacePending ? { workspacePending: true } : {}),
    ...restoreStatusFields(previous, status),
    ...(guidance ? { [RECOVERY_GUIDANCE]: guidance } : {}),
    ...(keyWarning ? { key_accounting_warning: keyWarning } : {}),
    ...(persistenceWarning ? { persistence_warning: persistenceWarning } : {}),
    ...(pending ? { completion_pending: true } : {}) };
  if (status.status !== 'applied' && !pending) {
    if (previous.completion_pending) job.completion_pending = true;
    else delete job.completion_pending;
  }
  return job;
}

export function selectiveRecoveryGuidance(status, previous) {
  if (status.status !== 'interrupted' || isProtectedRestoreJob(status) || pendingSelectiveFinish(status)) return null;
  const selective = status.restore_scope === 'selective';
  const described = Object.hasOwn(status, 'recovery_guidance');
  const known = previous[RECOVERY_GUIDANCE] || previous.error === SELECTIVE_CONFLICT_ERROR;
  const legacyBlock = selective && status.recovery_required === true
    && ['RESTORE_JOB_RECOVERY_PROOF_REQUIRED', 'RESTORE_REGISTRY_PROOF_REQUIRED'].includes(status.error?.code);
  if (!described && !known && !legacyBlock) return null;
  if (!described || !selective || status.recovery_required !== true || !isValidRestoreMode(status.mode)
    || status.protected_scope !== undefined || (status.completion_pending !== undefined && status.completion_pending !== false)) return 'verify_evidence';
  if (status.recovery_guidance === 'review_to_resume') return 'review_to_resume';
  if (status.recovery_guidance === 'cancel_additive_conflict' && status.mode === 'additive') return 'cancel_additive_conflict';
  return 'verify_evidence';
}

// Only after request and identity checks. Preserve contrary evidence even
// when its mode prevents adoption. A selection cannot fill in a missing mode.
export function observeRestoreEvidence(job, status) {
  if (!isSameRestoreArchive(job, status) || !ordinaryStatus(status)) return null;
  if (acceptsAbortStatus(job, status) && acceptsRestoreMode(job, status)) return null;
  if (recoveryHistory(status)) job[RECOVERY] = true;
  if (status.status !== 'applied' || (status.completion_pending !== true && !status.persistence_warning)) return null;
  const mode = boundRestoreMode(job) ?? undefined;
  return { ...job, status: 'applied', completion_pending: true, mode, resumeMode: mode,
    persistence_warning: status.persistence_warning || job.persistence_warning,
    key_accounting_warning: status.key_accounting_warning || job.key_accounting_warning };
}

export function matchingRestoreFinish(pointer, job, status) {
  return isSameRestoreArchive(pointer, job) && pointer.completion_pending && !job.workspacePending &&
    status?.status === 'applied' && isValidRestoreMode(pointer.mode) && status.mode === pointer.mode &&
    isSameRestoreArchive(status, job) && acceptsRestoreMode(job, status);
}

// A mode-only pointer may predate a failed write of a new obligation.
// Never pair a pending marker from one source with a selection from another.
export function reconnectRestoreMode(previous, saved) {
  if (saved?.completion_pending) return saved.mode;
  if (previous?.completion_pending) return previous.mode;
  // A peer stores its selection before consent. It revokes our review but
  // cannot establish (or replace) a server-confirmed interruption mode.
  if (continuity(previous) && (previous.status === 'interrupted' || previous[RECOVERY])) {
    return boundRestoreMode(previous) ?? null;
  }
  return saved?.mode ?? previous?.mode;
}

export const CANCELLATION_UNCONFIRMED = 'Cancellation could not be confirmed.';

// Only the Abort response can establish a refusal. A later status request
// can fail independently, even after the server has removed the upload.
export function cancellationRefusal(error) {
  if (error?.safeCopy !== true) return null;
  if (error.status === 401 || error.status === 403) return describeRestoreError(error, {}).message;
  if (error.status !== 409 || ![
    'RESTORE_JOB_ALREADY_APPLIED', 'RESTORE_JOB_ABORT_CONFLICT', 'RESTORE_JOB_APPLY_IN_PROGRESS',
    'RESTORE_REGISTRY_PROOF_REQUIRED', 'RESTORE_JOB_RECOVERY_PROOF_REQUIRED',
    'RESTORE_DATASET_CLEANUP_FAILED', 'RESTORE_LOCKED'
  ].includes(error.code)) return null;
  return describeRestoreError(error, { code: error.code }).message;
}

export function unavailableRestoreStatus(job, error, editingPaused = false) {
  const pause = editingPaused ? ' Editing stays paused.' : '';
  if (job.checkAbort) {
    const outcome = job.checkAbort === 'applied' ? 'Restore status could not be verified.' : CANCELLATION_UNCONFIRMED;
    return outcome + pause;
  }
  const message = error?.safeCopy === true ? error.message : 'The staged archive status could not be verified.';
  return `Restore status unavailable. ${message}${pause} Refresh status to retry.`;
}

export function confirmedCancellation(job, status) {
  const boundMode = boundRestoreMode(job);
  if (continuity(job) || continuity(status) || status.continuity_abort_allowed !== undefined) {
    if (!unboundContinuity(status) || status.error != null || recoveryHistory(job) ||
        (job.restore_scope !== undefined && !continuity(job)) || job.protected_scope !== undefined ||
        (status.continuity_abort_allowed !== undefined && status.continuity_abort_allowed !== false)) return false;
  }
  return isSameRestoreArchive(job, status) && status.status === 'aborted' &&
    (status.mode == null || isValidRestoreMode(status.mode)) &&
    (!isValidRestoreMode(boundMode) || status.mode === boundMode) &&
    !status.protected_scope && !status.cleanup_warning && !status.recovery_required &&
    !status.persistence_warning && (status.completion_pending === undefined || status.completion_pending === false);
}

// A lost Abort can race a peer Apply. Only a positive acknowledgement
// requires cancellation; a conflict can instead lead to Finish or Resume.
// These expectations stay in memory and cannot authorize a new POST.
export function acceptsAbortStatus(job, status) {
  if (status.status === 'aborted') return job.checkAbort !== 'applied' && confirmedCancellation(job, status);
  if (!job.checkAbort || job.completion_pending) return true;
  if (job.checkAbort === 'aborted' || status.protected_scope !== undefined || status.cleanup_warning) return false;
  if (status.status === 'applied') return isValidRestoreMode(status.mode) && !status.recovery_required;
  if (pendingSelectiveFinish(status)) return true;
  if (status.completion_pending || status.persistence_warning) return false;
  if (status.status === 'interrupted' && continuity(status) && job.checkAbort === 'applied') return false;
  if (status.status === 'interrupted') return isValidRestoreMode(status.mode) ||
    (job.checkAbort === 'sent' && (earlyLock(job, status) || unboundContinuityResume(status, job)));
  return job.checkAbort !== 'applied' && !status.recovery_required &&
    (['uploaded', 'previewed'].includes(status.status) || confirmedNoWrites(status) ||
      (status.status === 'failed' && continuity(status) && preflightStatus(job, status)));
}

export function validateRestoreApplyReceipt(result, job, mode, { allowContinuity = true } = {}) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return { valid: false };
  if ((result.success !== undefined && result.success !== true) ||
      (result.status !== undefined && result.status !== 'applied') ||
      (result.sha256 !== undefined && result.sha256 !== job.sha256) ||
      result.recovery_required || result.cleanup_warning) return { valid: false };
  if (result.completion_pending !== undefined && typeof result.completion_pending !== 'boolean') return { valid: false };
  if (result.persistence_warning && result.completion_pending === false) return { valid: false };
  if ((result.job_id !== job.id && result.id !== job.id)
    || (result.job_id !== undefined && result.id !== undefined && result.job_id !== result.id)) return { valid: false };
  if (result.success !== true && result.status !== 'applied') return { valid: false };
  const pending = Boolean(result.persistence_warning) || result.completion_pending === true;
  if (allowContinuity && result.archive_scope === 'keeper_continuity') {
    if (result.mode !== undefined && result.mode !== 'additive') return { valid: false };
    if (!Number.isSafeInteger(result.additions) || result.additions < 0 || !Number.isSafeInteger(result.no_ops) || result.no_ops < 0) return { valid: false };
  } else if (result.mode !== mode || !Array.isArray(result.files_written)) return { valid: false };
  return { valid: true, pending };
}

export function restorePointer(job) {
  if (!isValidRestoreJob(job)) return null;
  return { id: job.id, sha256: job.sha256, ...(isValidRestoreMode(job.mode) ? { mode: job.mode } : {}),
    ...(job.completion_pending === true ? { completion_pending: true } : {}) };
}
export function restoreStorage(win) {
  try { return win.localStorage; } catch { return null; }
}
function readReference(storage) {
  try { return restorePointer(JSON.parse(storage.getItem(SELECTIVE_RESTORE_STORAGE_KEY) || 'null')); } catch { return undefined; }
}
export function readRestorePointer(storage) {
  return readReference(storage) ?? null;
}

export function canReconnectRestore(saved, pause) {
  return isSameRestoreArchive(saved, pause) ||
    (!pause.workspaceStatus && (!saved || (!pause.completion_pending && !saved.completion_pending)));
}

// Preserve restrictions on a same-page rebind without adding any fields
// to the stored pointer or transferring the user's approval.
export function recoveryChecks(job, saved) {
  // A clean receipt awaiting workspace hydration has no outstanding Finish.
  // A newly observed marker retires that release and needs its own fresh GET.
  const newFinish = saved?.completion_pending && !job.completion_pending && (job.status ?? job.workspaceStatus) === 'applied';
  const mode = newFinish ? null : boundRestoreMode(job);
  return {
    // Retain only the explicit interruption, never the review or consent.
    ...(!job.checkAbort && unboundContinuityResume(job) &&
      (!saved || (isSameRestoreArchive(job, saved) && !saved.completion_pending))
      ? { status: 'interrupted', mode: null, files_written_count: 0, recovery_required: true, continuity_abort_allowed: false } : {}),
    ...(job[CANCELLED_WORKSPACE] && !saved?.completion_pending && !saved?.mode
      ? { [CANCELLED_WORKSPACE]: job[CANCELLED_WORKSPACE] } : {}),
    ...(job.checkAbort ? { checkAbort: job.checkAbort } : {}),
    ...(observedApply(job) ? { [APPLYING]: true } : {}),
    ...(job.restore_scope !== undefined ? { restore_scope: job.restore_scope } : {}),
    ...(continuity(job) && job.checkpoint_phase ? { checkpoint_phase: job.checkpoint_phase } : {}),
    ...(job.protected_scope !== undefined ? { protected_scope: job.protected_scope } : {}),
    ...(recoveryHistory(job) ? { [RECOVERY]: true } : {}),
    ...(job[EARLY_LOCK] ? { [EARLY_LOCK]: true } : {}),
    ...(job[RETRY] ? { [RETRY]: true } : {}),
    ...(isValidRestoreMode(mode) ? { resumeMode: mode } : {})
  };
}

export function rememberWorkspace(reference, job, mayHaveWritten, unverified) {
  const shared = reference.shared(job);
  const hold = mayHaveWritten || job.workspacePending || job.completion_pending;
  if (!hold && !shared) return null;
  return {
    ...restorePointer(job),
    ...(shared ? { shared: true, reviewOnly: !hold } : {}),
    ...recoveryChecks(job),
    ...(job.workspacePending && !job.completion_pending ? { workspaceStatus: job.status } : {}),
    ...(unverified || job.status === 'interrupted' ? { unverified: true } : {})
  };
}

// An observed Finish can revoke an earlier review, never authorize an action.
// Compare the obligation the caller actually reviewed, including its bound mode.
export function newerRestoreFinish(saved, reviewed) {
  return isSameRestoreArchive(saved, reviewed) && saved.completion_pending === true &&
    (reviewed.completion_pending !== true || (saved.mode && saved.mode !== reviewed.mode));
}

// Compare against the last observation, including this tab's own dispatch.
// A caller may still hold its pre-dispatch review when the reply arrives.
export function watchRestoreReference() {
  let observed;
  let lostArchive;
  let readable = false;
  return {
    recover(storage, unresolved) {
      observed = readRestorePointer(storage);
      lostArchive = unresolved;
      return observed;
    },
    // The saved ID and digest are enough for a peer to preview and apply.
    // Neither the observer's local status nor a mode write is required.
    shared(job) { return isSameRestoreArchive(observed, job) || isSameRestoreArchive(lostArchive, job); },
    read(storage) {
      const saved = readReference(storage);
      // Losing a previously observed reference revokes the review once.
      // Never overwrite an unreadable peer's pointer, even if setItem works.
      readable = saved !== undefined;
      return saved ?? null;
    },
    changed(saved, job) {
      const previous = isSameRestoreArchive(observed, job) ? observed : null;
      const lost = !saved && previous !== null;
      // Revoke a stale decision once, but remember the gap across status reads.
      if (lost) lostArchive = previous;
      const dispatch = isSameRestoreArchive(saved, job) && !saved.completion_pending && !job.completion_pending &&
        saved.mode && saved.mode !== (previous ? previous.mode : job.mode);
      observed = saved;
      return lost || dispatch || newerRestoreFinish(saved, job);
    },
    written(storage, job) {
      if (!job) lostArchive = null;
      if (!storage || !readable) return;
      // A read-back could already be a different tab's dispatch.
      const value = writeRestorePointer(storage, job);
      if (value !== undefined) observed = value;
    }
  };
}
export function writeRestorePointer(storage, job) {
  try {
    const value = restorePointer(job);
    if (value) storage.setItem(SELECTIVE_RESTORE_STORAGE_KEY, JSON.stringify(value));
    else storage.removeItem(SELECTIVE_RESTORE_STORAGE_KEY);
    return value;
  } catch { /* Storage is optional; the server remains authoritative. */ }
}

export function summarizeRestoreConflicts(preview = {}, errorDetails = {}) {
  const files = Array.isArray(preview.files) ? preview.files : [];
  const zones = Array.isArray(preview.terrariums) ? preview.terrariums : [];
  const terrariumConflicts = [...new Set([...zones.filter(t => t?.action === 'conflict').map(t => t.id),
    ...(Array.isArray(errorDetails.terrarium_conflicts) ? errorDetails.terrarium_conflicts : [])].filter(v => typeof v === 'string'))];
  const fileConflictCount = Math.max(files.filter(f => f?.action === 'replace_conflict').length,
    Number.isSafeInteger(errorDetails.file_conflict_count) ? errorDetails.file_conflict_count : (Array.isArray(errorDetails.file_conflicts) ? errorDetails.file_conflicts.length : 0));
  const roomReferenceConflicts = zones.filter(t => t?.action === 'conflict' && ['reference', 'ambient'].includes(t.role)).map(t => t.id);
  const roleConflicts = zones.filter(t => t?.role_conflict === true).map(t => t.id);
  if (errorDetails.role_conflict_terrarium) roleConflicts.push(errorDetails.role_conflict_terrarium);
  const hasRoleConflict = errorDetails.role_conflict === true || roleConflicts.length > 0 || zones.some(t => t?.role_conflict === true);
  const conflictingIds = Array.isArray(preview.conflicting_ids) ? preview.conflicting_ids : errorDetails.conflicting_ids || [];
  return { hasConflicts: Boolean(terrariumConflicts.length || fileConflictCount || hasRoleConflict || conflictingIds.length),
    terrariumConflicts, fileConflictCount, roomReferenceConflicts, roleConflicts, hasRoleConflict,
    archiveScope: preview.archive_scope || null, totalFiles: files.length,
    writeCount: files.filter(f => f?.action === 'write').length,
    replaceCount: files.filter(f => f?.action === 'replace_conflict').length,
    hasDormantAuthority: Boolean(preview.sensor_authority), latestDataDate: preview.latest_data_date || null };
}

export function createRestoreJobClient({ fetch }) {
  const base = '/api/backup/restore/jobs';
  const url = (id, suffix = '') => `${base}/${encodeURIComponent(id)}${suffix}`;
  async function request(path, options, conflictJobId) {
    let response;
    try { response = await fetch(path, options); }
    catch {
      const copy = describeRestoreError({}, {});
      throw Object.assign(new Error(copy.message), copy, { safeCopy: true, status: 0, restoreConflict: false });
    }
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      const copy = describeRestoreError(response, data);
      const restoreConflict = Boolean(conflictJobId && response.status === 409 && copy.code === 'RESTORE_CONFLICT'
        && data.recovery_required === true && data.job_id === conflictJobId);
      throw Object.assign(new Error(copy.message), copy, { safeCopy: true, status: response.status, restoreConflict });
    }
    let data;
    try { data = await response.json(); }
    catch {
      const copy = describeRestoreError({ status: 500 }, { code: 'RESTORE_APPLY_FAILED' });
      throw Object.assign(new Error('The restore response could not be read. Refresh status before continuing.'), { ...copy, safeCopy: true, status: response.status, unreadableSuccess: true });
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      const copy = describeRestoreError({ status: 500 }, { code: 'RESTORE_APPLY_FAILED' });
      throw Object.assign(new Error('The restore response could not be verified. Refresh status before continuing.'), { ...copy, safeCopy: true, status: response.status, unreadableSuccess: true });
    }
    return data;
  }
  async function postJobAction(job, suffix, mode, materialPayload, { keyConfirmation, signal, conflictJobId, completionOnly = false } = {}) {
    const payload = { ...materialPayload, sha256: job.sha256, ...(mode ? { mode } : {}), ...(keyConfirmation ? { keyConfirmation } : {}), ...(completionOnly ? { completion_only: true } : {}) };
    let body = '';
    try {
      body = JSON.stringify(payload);
      const headers = { 'Content-Type': 'application/json' };
      if (suffix === '/apply' && !completionOnly && job.review_id) headers['X-Restore-Review'] = job.review_id;
      return await request(url(job.id, suffix), { method: 'POST', headers, body, signal }, conflictJobId);
    } finally {
      body = '';
      payload.passphrase = ''; payload.recoveryFile = '';
      if (materialPayload) { materialPayload.passphrase = ''; materialPayload.recoveryFile = ''; }
    }
  }
  return Object.freeze({
    upload(file, { signal } = {}) {
      const body = new FormData(); body.append('archive', file, file.name || 'backup.zip');
      return request(base, { method: 'POST', body, signal });
    },
    preview: (job, materialPayload, options) => postJobAction(job, '/preview', null, materialPayload, options),
    apply: (job, mode, materialPayload, options) => postJobAction(job, '/apply', mode, materialPayload, options),
    status: (jobId, { signal } = {}) => request(url(jobId), { signal, cache: 'no-store', redirect: 'error' }),
    abort: (jobId, { signal } = {}) => request(url(jobId, '/abort'), { method: 'POST', signal })
  });
}
