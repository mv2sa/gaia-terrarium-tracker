import { experimentalLocalOwner, experimentalRecoveryAuthorityVerified, hasProtectedRecoveryPointer } from '../../core/experimental-access.js';
import { captureRecordActor } from '../evidence/record-actor.js';
import { deferredDiscard } from '../settings/state.js';
import { awaitingLockCancellation, boundRestoreMode, CANCELLED_WORKSPACE, confirmedCancellation, isSameRestoreArchive, isValidRestoreMode, readRestorePointer, restoreStorage, SELECTIVE_RESTORE_STORAGE_KEY } from './restore-session.js';

export const UNKNOWN_RESULT = 'Workspace reloaded. Editing can resume. The original restore outcome is still unknown. Check your records before making changes.';

// A first registry read can settle after the restore status GET. Only an
// implicit selection may adopt that verified default, never a missing ID.
export function awaitingInitialTerrarium(state, win) {
  return state.activeTerrarium === null && state.registryRequestSequence === 1 && !state.registryReadinessKnown &&
    !state.defaultTerrarium && !state.terrariumsRegistry.length && !new URLSearchParams(win.location.search).has('terrarium');
}

export function captureRecoveryScope(state, win) {
  const { activeTerrarium, registryRequestSequence } = state;
  const initial = awaitingInitialTerrarium(state, win);
  return () => {
    if (registryRequestSequence !== state.registryRequestSequence) return false;
    const scope = state.activeTerrarium;
    if (scope && !state.terrariumsRegistry?.some(item => item.id === scope)) return false;
    if (!initial) return scope === activeTerrarium;
    return Boolean(scope && scope === state.defaultTerrarium && state.registryReadinessKnown &&
      state.registryReadinessScope === 'real' && state.registryNeedsSetup === false);
  };
}

function reference(win, job) {
  try {
    const raw = win.localStorage.getItem(SELECTIVE_RESTORE_STORAGE_KEY);
    if (raw === null) return null;
    const pointer = JSON.parse(raw);
    if (isSameRestoreArchive(pointer, job) && pointer.mode === (job.mode ?? undefined) &&
        Object.keys(pointer).every(key => ['id', 'sha256', 'mode'].includes(key))) return raw;
  } catch { /* A conflicting or unreadable reference cannot be cleared. */ }
  return undefined;
}

// Hydration itself can advance the evidence epoch and rebuild the registry.
// The Owner and enclosure must still match the verified cancellation.
export function cancellationScope(ctx) {
  const { state } = ctx;
  const { activeTerrarium, experimentalFeatures } = state;
  const generation = experimentalFeatures?.identityGeneration;
  const sameActor = captureRecordActor(ctx);
  return current => current.state === state && sameActor() && !state.demoRecoveryRequired && !state.demoModeActive &&
    state.experimentalFeatures === experimentalFeatures && !experimentalFeatures?.suspended &&
    state.activeTerrarium === activeTerrarium && state.experimentalFeatures?.identityGeneration === generation;
}

// Called only after the matching terminal GET passed settlement checks. Keep
// scalar evidence, never the mutable job, transport response or draft consent.
export function rememberCancellation(job, status, current) {
  const { id, sha256, mode, restore_scope, files_written_count, recovery_required } = status;
  const receipt = Object.freeze({ id, sha256, mode, restore_scope, files_written_count, recovery_required, status: 'aborted' });
  job[CANCELLED_WORKSPACE] = Object.freeze({ receipt, current });
}

export function pendingCancellation(ctx, win, job) {
  if (!job.workspacePending || job.status !== 'aborted') return null;
  if (job.restore_scope !== 'keeper_continuity') return job;
  const saved = job[CANCELLED_WORKSPACE];
  if (!saved || !saved.current(ctx) || job.mode != null || job.completion_pending || !confirmedCancellation(job, saved.receipt) ||
      !isSameRestoreArchive(saved.receipt, job) || !reference(win, saved.receipt)) return null;
  return saved.receipt;
}

// Rendering and activation must agree on which saved bytes can be checked.
// In particular, a normalized pointer alone can hide an unexpected field.
export function replacementReview(win, job) {
  const next = readRestorePointer(restoreStorage(win));
  if (job?.completion_pending) {
    return { message: 'The earlier restore still needs completion. Check its original tab. Reload the page in a separate tab to check the new archive.' };
  }
  if (next?.completion_pending) {
    return { message: 'The new restore still needs completion. Reload the page in its tab to check for Finish restore. Do not reapply.' };
  }
  if (awaitingLockCancellation(job)) {
    return { message: 'The earlier restore was interrupted. Check its status in the original tab before cancelling it. Editing stays paused.' };
  }
  const raw = next && reference(win, next);
  if (!raw || isSameRestoreArchive(next, job)) {
    return { message: 'The saved archive changed or is unavailable. Keep this page open and check the original restore in its tab.' };
  }
  return { next, raw };
}

// A cache miss, a response to another read or a status from an older
// server carries no evidence. The challenge and stamp never enter storage.
async function proof(ports, job, owner, scope, signal, replaced) {
  const bytes = ports.window.crypto.getRandomValues(new Uint8Array(16));
  const challenge = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  const header = 'X-Restore-Reload';
  const mode = replaced ? boundRestoreMode(job) : job.mode;
  const value = encodeURIComponent(JSON.stringify([challenge, owner, scope, job.sha256, mode ?? 'unknown']));
  const timeout = AbortSignal.timeout(15000);
  const response = await ports.fetch(`/api/backup/restore/jobs/${encodeURIComponent(job.id)}`, {
    cache: 'no-store', redirect: 'error', signal: AbortSignal.any([signal, timeout]), headers: { [header]: value }
  });
  if (response.redirected || response.headers.get('Cache-Control') !== 'private, no-store') return null;
  const body = await response.json();
  const stamp = response.headers.get(header);
  const missing = response.status === 404 && body?.code === 'RESTORE_JOB_NOT_FOUND' &&
    body.error === 'Restore job not found.' && Object.keys(body).length === 2;
  const cancelled = replaced && response.status === 200 && confirmedCancellation(job, body);
  if (timeout.aborted || (!missing && !cancelled) ||
      !stamp?.startsWith(`${challenge}.`) || !/^[a-f0-9]{32}\.[a-f0-9]{64}$/.test(stamp)) return null;
  return `${response.status}.${stamp.slice(33)}`;
}

export function captureReload(ctx, ports, job, allowUnknown, replacement) {
  const { state } = ctx;
  const { activeTerrarium: scope, registryRequestSequence: sequence, settingsFormGeneration: forms,
    evidenceEpoch: epoch, registryReadinessGeneration: readiness, experimentalFeatures: authority } = state;
  const sameActor = captureRecordActor(ctx);
  const generation = authority?.identityGeneration;
  const expected = replacement?.next || job;
  const saved = replacement?.raw ?? reference(ports.window, expected);
  const current = () => {
    const explicit = new URLSearchParams(ports.window.location.search).getAll('terrarium');
    return saved !== undefined && reference(ports.window, expected) === saved && sameActor() && state.experimentalFeatures === authority &&
      experimentalLocalOwner(ctx) && experimentalRecoveryAuthorityVerified(ctx) && !authority.recordCheckRequired && !authority.recordProbe &&
      authority.identityGeneration === generation && !authority.needsRefresh &&
      !state.demoRecoveryRequired && !hasProtectedRecoveryPointer(ctx) && ports.document.visibilityState !== 'hidden' &&
      scope && state.activeTerrarium === scope && (!explicit.length || (explicit.length === 1 && explicit[0] === scope));
  };
  const ready = () => state.registryReadinessKnown === true && state.registryReadinessScope === 'real' &&
    state.registryNeedsSetup === false && state.terrariumsRegistry?.some(item => item.id === scope && item.role !== 'reference');

  return async function verify({ signal, owns, release }) {
    const valid = () => !signal.aborted && owns() && current();
    const before = () => valid() && state.registryRequestSequence === sequence && state.settingsFormGeneration === forms &&
      state.evidenceEpoch === epoch && state.registryReadinessGeneration === readiness && (!state.registryReadinessKnown || ready());
    const modeBound = isValidRestoreMode(job.mode) || (allowUnknown && job.mode == null);
    // A peer can cancel the interrupted job before staging its replacement.
    // Only the replacement path checks fresh terminal evidence on both reads.
    const interrupted = job.status === 'interrupted';
    const checkInterruption = replacement && interrupted && job.restore_scope !== 'keeper_continuity';
    if (!modeBound || awaitingLockCancellation(job) || job.protected_scope !== undefined || ((interrupted || job.recovery_required) && !checkInterruption) ||
        job.completion_pending || job.persistence_warning || job.cleanup_warning ||
        job.status === 'aborting' || !before()) return;
    const read = () => proof(ports, job, state.auth.userId, scope, signal, Boolean(replacement));
    try {
      const first = await read();
      if (!first || !before()) return;
      const unchanged = deferredDiscard(state);
      let discard = () => !ports.anySettingsFormDirty();
      if (ports.anySettingsFormDirty()) {
        const accepted = await ports.confirmDiscardSettingsChanges({
          signal, reason: 'reload the workspace with the restore outcome still unknown',
          deferReset: check => { discard = check; }
        });
        if (!accepted || !before()) return;
      }
      // Use the existing revision-backed hydration. Validate the exact draft
      // approved above immediately before replacing it, after registry I/O.
      const registered = () => valid() && ready() && state.registryRequestSequence === sequence + 1 &&
        state.registryReadinessGeneration === readiness + 1 && state.evidenceEpoch === epoch + 1;
      let checked = false;
      const replace = () => {
        checked = registered() && state.settingsFormGeneration === forms && unchanged() && discard() === true;
        return checked;
      };
      const hydrated = await ports.onApplied({}, valid, replace);
      const settled = () => checked && registered() && state.settingsFormGeneration === forms + 1;
      if (hydrated !== true || !settled()) return;
      if (await read() === first && settled()) release();
    } catch { /* A failed check keeps the same hold and retry action. */ }
  };
}
