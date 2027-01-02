// A protected resident archive can only be previewed/applied through the durable upload-once job
// endpoints (`docs/backup-restore-semantics.md`) -- the synchronous `/api/backup/restore/dry-run`
// and `/api/backup/restore/apply` endpoints reject it with `PROTECTED_RESTORE_JOB_REQUIRED`. This
// module owns that job-based flow end to end (upload, preview, apply, resume, abort) so the
// existing v1 dry-run/apply buttons and their wiring in index.js stay completely unchanged for an
// ordinary v1 archive.
import {
  formatProtectedRestorePreviewSummary,
  protectedRestoreCheckpointPhaseLabel
} from '../data-protection.js';
import { prepareFieldDraftCommit } from '../../core/field-drafts.js';
import { exposedLiveRegion, showScopedToast, showStatusToast } from '../../core/ui-primitives.js';
import { experimentalIdentityEligible, experimentalIdentityKey, experimentalRecoveryAuthorityVerified } from '../../core/experimental-access.js';

let activeCtx = null;
let lifecycleGeneration = 0;
let rehydrationGeneration = 0;
let rehydrationInFlight = null;
let pendingPreviewRecovery = null;
let retirePreview;

export function init(ctx) {
  if (activeCtx !== ctx) {
    retirePreview?.();
    lifecycleGeneration += 1;
    rehydrationGeneration += 1;
    rehydrationInFlight = null;
    pendingPreviewRecovery = null;
  }
  activeCtx = ctx;
  return ctx;
}

function captureScope() {
  const ctx = activeCtx;
  return {
    ctx,
    identity: experimentalIdentityKey(ctx),
    identityGeneration: ctx?.state?.experimentalFeatures?.identityGeneration,
    enclosure: ctx?.state?.activeTerrarium,
    epoch: ctx?.state?.evidenceEpoch,
    lifecycle: lifecycleGeneration,
    rehydration: rehydrationGeneration,
    jobId: state.jobId,
    sha256: state.sha256,
    status: state.status
  };
}

function scopeVerified(snapshot, { exactJob = true } = {}) {
  if (ctxState().retentionWriteBusy) return false;
  return Boolean(snapshot && activeCtx === snapshot.ctx
    && experimentalIdentityKey(snapshot.ctx) === snapshot.identity
    && experimentalRecoveryAuthorityVerified(snapshot.ctx)
    && lifecycleGeneration === snapshot.lifecycle
    && rehydrationGeneration === snapshot.rehydration
    && (!exactJob || (state.jobId === snapshot.jobId && state.sha256 === snapshot.sha256
      && state.status === snapshot.status)));
}

function sameScopeIdentity(snapshot) {
  return Boolean(snapshot && activeCtx === snapshot.ctx
    && experimentalIdentityEligible(snapshot.ctx)
    && experimentalIdentityKey(snapshot.ctx) === snapshot.identity);
}

function dep(name) {
  return activeCtx?.deps?.[name];
}

function action(name) {
  return activeCtx?.actions?.[name];
}

function call(name, ...args) {
  const fn = dep(name) || action(name);
  return typeof fn === 'function' ? fn(...args) : undefined;
}

function doc() { return dep('document') || (typeof document !== 'undefined' ? document : null); }
function win() { return dep('window') || (typeof window !== 'undefined' ? window : null); }
function showToast(...args) { return call('showToast', ...args); }
function showConfirmDialog(...args) { return call('showConfirmDialog', ...args); }
function readJsonResponse(...args) { return call('readJsonResponse', ...args); }
function fetchTerrariums(...args) { return call('fetchTerrariums', ...args); }
function applyTerrariumSettings(...args) { return call('applyTerrariumSettings', ...args); }
function fetchConfig(...args) { return call('fetchConfig', ...args); }
function refreshSettingsFormsForTerrarium(...args) { return call('refreshSettingsFormsForTerrarium', ...args); }
function anySettingsFormDirty(...args) { return call('anySettingsFormDirty', ...args); }
function confirmDiscardSettingsChanges(...args) { return call('confirmDiscardSettingsChanges', ...args); }

// Same shared `ctx.state` object the rest of Backup & Restore reads/writes (backup-restore/index.js
// sets `activeCtx = ctx` too, and both modules are always `init()`-ed with the identical `ctx`
// reference) -- so toggling this here is enough for that file's own global `beforeunload` "you are
// mid-operation, are you sure you want to leave" guard to cover protected apply/resume/abort too,
// with no separate listener needed. Named `ctxState()` (not `state()`) because this module's own
// `state` object below (job id/sha256/preview/status) already owns that name.
function ctxState() { return activeCtx?.state || {}; }
function setDataProtectionBusy(busy) { ctxState().dataProtectionBusy = busy === true; }

const state = {
  jobId: null,
  sha256: null,
  preview: null,
  status: 'idle' // idle|previewed|applying|interrupted|aborting|applied|aborted
};

// Reload recovery record: the in-memory state above is lost on a browser reload, but an
// interrupted protected restore job durably exists server-side and stays resumable/abortable
// through the existing GET-by-id status endpoint -- so a keeper who reloads mid-recovery (or
// whose tab crashes) is not stranded with a job they can no longer see. Only the two immutable,
// non-sensitive identifiers a keeper already sees on screen are ever persisted: the job id and
// the archive's own confirmation hash. Never the preview, never any profile/media content or
// path, and never anything not already visible in the UI.
const PROTECTED_RESTORE_STORAGE_KEY = 'terrarium_protected_restore_job_v1';

function storage() {
  try {
    return win()?.localStorage || null;
  } catch (_err) {
    // Some environments (private-browsing quirks, disabled storage) throw merely on access.
    return null;
  }
}

function persistProtectedRestoreJob() {
  const store = storage();
  if (!store) return;
  try {
    if (state.jobId && state.sha256) {
      persistProtectedRestorePointer(state.jobId, state.sha256, store);
    } else {
      store.removeItem(PROTECTED_RESTORE_STORAGE_KEY);
    }
  } catch (_err) {
    // Best-effort only -- losing the reload-recovery record never blocks the in-memory flow.
  }
}

function persistProtectedRestorePointer(jobId, sha256, store = storage()) {
  if (!store || !jobId || !sha256) return;
  try {
    store.setItem(PROTECTED_RESTORE_STORAGE_KEY, JSON.stringify({ jobId, sha256 }));
  } catch (_err) {
    // Best-effort only -- losing the reload-recovery record never blocks the in-memory flow.
  }
}

function readPersistedProtectedRestoreJob() {
  const store = storage();
  if (!store) return null;
  try {
    const raw = store.getItem(PROTECTED_RESTORE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (typeof parsed?.jobId === 'string' && parsed.jobId && typeof parsed?.sha256 === 'string' && parsed.sha256) {
      return { jobId: parsed.jobId, sha256: parsed.sha256 };
    }
  } catch (_err) {
    // Corrupt/unavailable record -- treated exactly like "nothing to recover".
  }
  return null;
}

function clearPersistedProtectedRestoreJob() {
  try {
    storage()?.removeItem(PROTECTED_RESTORE_STORAGE_KEY);
  } catch (_err) {
    // Best-effort only.
  }
}

export function hasActiveProtectedRestoreJob() {
  return Boolean(state.jobId) && state.status !== 'applied' && state.status !== 'aborted';
}

export function resetProtectedRestoreState() {
  retirePreview?.();
  lifecycleGeneration += 1;
  rehydrationGeneration += 1;
  pendingPreviewRecovery = null;
  state.jobId = null;
  state.sha256 = null;
  state.preview = null;
  state.status = 'idle';
  setDataProtectionBusy(false);
  persistProtectedRestoreJob();
  renderProtectedRestorePanel();
}

function panel() { return doc()?.getElementById('protected-restore-panel') || null; }
function summaryEl() { return doc()?.getElementById('protected-restore-summary') || null; }
function recoveryEl() { return doc()?.getElementById('protected-restore-recovery') || null; }
function applyBtn() { return doc()?.getElementById('btn-protected-restore-apply') || null; }
function resumeBtn() { return doc()?.getElementById('btn-protected-restore-resume') || null; }
function abortBtn() { return doc()?.getElementById('btn-protected-restore-abort') || null; }
function v1ApplyBtn() { return doc()?.getElementById('btn-restore-apply') || null; }

// `applying`/`aborting` are transient, in-progress server statuses a keeper can only ever observe
// (never resume/abort/re-apply into) -- most commonly right after a reload that lands mid-apply or
// mid-rollback (`rehydrateProtectedRestoreJob()` below), but also a defensive-in-depth guard for
// `refreshInterruptionState()`, which re-reads the job's live GET status and could in principle
// observe either transient status too. Neither one is ever safe to render as an actionable button:
// Apply would start a second concurrent apply of a job already applying, and Resume/Abort would be
// a duplicate of the abort already running. Only `interrupted` is ever actionable (Resume/Abort).
function protectedRestoreJobIsBusy(status) {
  return status === 'applying' || status === 'aborting';
}

function protectedRestoreBusyRecoveryText(status, checkpointPhase) {
  const step = protectedRestoreCheckpointPhaseLabel(checkpointPhase);
  return status === 'aborting'
    ? `Rolling back this restore. Current step: ${step} This does not need a resume or abort -- it is already in progress.`
    : `Restore is being applied. Current step: ${step} This does not need a resume or abort -- it is already in progress.`;
}

function renderProtectedRestorePanel() {
  const el = panel();
  if (!el) return;
  if (!state.jobId) {
    el.hidden = true;
    const v1Btn = v1ApplyBtn();
    if (v1Btn) v1Btn.hidden = false;
    return;
  }
  el.hidden = false;
  const v1Btn = v1ApplyBtn();
  if (v1Btn) v1Btn.hidden = true;

  const summary = summaryEl();
  if (summary) {
    const text = formatProtectedRestorePreviewSummary(state.preview);
    if (summary.textContent !== text) summary.textContent = text;
  }

  const interrupted = state.status === 'interrupted';
  const busy = protectedRestoreJobIsBusy(state.status);
  if (applyBtn()) applyBtn().hidden = interrupted || busy || state.status === 'applied';
  if (resumeBtn()) resumeBtn().hidden = !interrupted;
  if (abortBtn()) abortBtn().hidden = !interrupted;

  const recovery = recoveryEl();
  if (recovery) {
    recovery.hidden = !interrupted && !busy;
    if (interrupted) {
      recovery.textContent = `Restore interrupted. Current step: ${protectedRestoreCheckpointPhaseLabel(state.checkpointPhase)} Resume to continue, or abort to roll back what was already applied.`;
    } else if (busy) {
      recovery.textContent = protectedRestoreBusyRecoveryText(state.status, state.checkpointPhase);
    }
  }
}

function publishProtectedPreview() {
  retirePreview?.();
  if (state.status !== 'previewed') return renderProtectedRestorePanel();
  // A polite region revealed in the same turn as its text can be missed.
  const summary = summaryEl();
  retirePreview = showStatusToast(dep('showToast') || action('showToast'), exposedLiveRegion(summary) ? summary : null,
    'Protected archive detected. Review the protected restore preview below.', 'info', renderProtectedRestorePanel);
}

async function uploadArchiveOnce(file) {
  const formData = new FormData();
  formData.append('archive', file, file.name || 'terrarium-tracker-protected-resident-profile.zip');
  const resp = await fetch('/api/backup/restore/jobs', { method: 'POST', body: formData });
  const data = await readJsonResponse(resp);
  if (!resp.ok) throw new Error(data.error || 'Failed to upload the archive.');
  return data;
}

async function previewJob(jobId) {
  const resp = await fetch(`/api/backup/restore/jobs/${encodeURIComponent(jobId)}/preview`, { method: 'POST' });
  const data = await readJsonResponse(resp);
  if (!resp.ok) throw new Error(data.error || 'Failed to preview the protected restore.');
  return data;
}

export async function handleProtectedRestoreDetected(file) {
  const scope = captureScope();
  if (!scopeVerified(scope)) return;
  try {
    if (!scopeVerified(scope)) return;
    const uploaded = await uploadArchiveOnce(file);
    if (sameSnapshotJob(scope)) persistProtectedRestorePointer(uploaded.id, uploaded.sha256);
    if (!scopeVerified(scope)) return;
    const previewed = await previewJob(uploaded.id);
    if (!scopeVerified(scope)) return;
    lifecycleGeneration += 1;
    state.jobId = previewed.id;
    state.sha256 = previewed.sha256;
    state.preview = previewed.preview;
    state.status = 'previewed';
    persistProtectedRestoreJob();
    publishProtectedPreview();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// The selective UI already uploaded and verified these bytes through the same job endpoints.
// Adopting that exact id/hash preserves the protected flow without a second upload.
export function adoptStagedProtectedRestoreJob(job, { current = () => true } = {}) {
  const interruptedProtected = job?.protected_scope === 'protected_resident_profile' && job.status === 'interrupted';
  if (!current() || !experimentalIdentityEligible(activeCtx) || typeof job?.id !== 'string' || !job.id
      || !/^[a-f0-9]{64}$/.test(job.sha256 || '')
      || (!interruptedProtected && job.preview?.archive_scope !== 'protected_resident_profile')) return false;
  lifecycleGeneration += 1;
  state.jobId = job.id;
  state.sha256 = job.sha256;
  state.preview = job.preview || null;
  state.status = job.status;
  state.checkpointPhase = job.checkpoint_phase || null;
  persistProtectedRestoreJob();
  publishProtectedPreview();
  const stored = readPersistedProtectedRestoreJob();
  return { accepted: true, pointerStored: stored?.jobId === job.id && stored.sha256 === job.sha256 };
}

async function fetchJobStatus(jobId) {
  const resp = await fetch(`/api/backup/restore/jobs/${encodeURIComponent(jobId)}`);
  return readJsonResponse(resp);
}

// Called once, on Backup & Restore initialization (see `setupDataProtectionControls()` in
// `index.js`) -- never from `init()` itself, since that is re-invoked every time a protected
// archive is (re-)detected and must never clobber an already-active in-memory job with a stale
// reload-recovery record. Confirms the persisted job id through the *existing* GET-by-id status
// endpoint (never a new list/discovery API) before touching any UI state, and never trusts the
// persisted record blindly. A genuinely gone job (404) or one that already reached a terminal
// status clears the record; a transient network failure leaves it in place for the next reload to
// retry, rendering nothing this time.
//
// `serializeRestoreJob()` (the real GET-by-id response shape, `lib/restore-job-routes.js`) never
// includes `preview` -- that field only ever comes back from the dedicated
// `POST .../:id/preview` endpoint. So the persisted id+sha256 is re-verified against the GET
// response first (a mismatch clears the pointer and renders no recovery at all, the same as a
// genuinely gone job), and a `previewed` job's frozen keeper-safe preview is replayed through that
// same POST endpoint -- binding/checking id+sha256 again on its response -- before Apply is ever
// re-enabled. An interrupted/aborting/applying job never needs that replay: only its recovery/busy
// actions/status (Resume/Abort, checkpoint phase, or the non-actionable busy state) are restored
// from the GET response alone.
function commitRehydratedJob(persisted, { status, preview = null, checkpointPhase = null }) {
  retirePreview?.();
  lifecycleGeneration += 1;
  state.jobId = persisted.jobId;
  state.sha256 = persisted.sha256;
  state.preview = preview;
  state.status = status === 'interrupted' ? 'interrupted' : status;
  state.checkpointPhase = checkpointPhase;
  setDataProtectionBusy(protectedRestoreJobIsBusy(state.status));
  renderProtectedRestorePanel();
}

export async function rehydrateProtectedRestoreJob(options = {}) {
  const persisted = readPersistedProtectedRestoreJob();
  const { signal, current = () => true } = options;
  if (!persisted || state.jobId || !current() || !experimentalRecoveryAuthorityVerified(activeCtx)) return;
  if (rehydrationInFlight) return rehydrationInFlight.promise;
  const context = activeCtx;
  const identity = experimentalIdentityKey(context);
  const lifecycle = lifecycleGeneration;
  const generation = ++rehydrationGeneration;
  const recoveryScopeStillCurrent = () => {
    const latest = readPersistedProtectedRestoreJob();
    return generation === rehydrationGeneration && context === activeCtx && experimentalIdentityEligible(context)
      && identity === experimentalIdentityKey(context) && lifecycle === lifecycleGeneration
      && !state.jobId && current() && latest?.jobId === persisted.jobId
      && latest.sha256 === persisted.sha256;
  };
  const pending = pendingPreviewRecovery;
  const reusePendingPreview = pending && pending.ctx === context && pending.identity === identity
    && pending.lifecycle === lifecycle && pending.jobId === persisted.jobId
    && pending.sha256 === persisted.sha256;
  if (reusePendingPreview) pendingPreviewRecovery = null;
  const promise = (async () => {
  let resp;
  let data;
  if (reusePendingPreview) {
    resp = { ok: true };
    data = pending.data;
  } else {
    try {
      const url = `/api/backup/restore/jobs/${encodeURIComponent(persisted.jobId)}`;
      resp = signal ? await fetch(url, { signal }) : await fetch(url);
      data = await readJsonResponse(resp);
    } catch (_err) {
      return;
    }
  }
  if (!recoveryScopeStillCurrent()) return;
  if (!resp.ok) {
    if (data?.code === 'RESTORE_JOB_NOT_FOUND') clearPersistedProtectedRestoreJob();
    return;
  }
  if (data.id !== persisted.jobId || data.sha256 !== persisted.sha256) {
    clearPersistedProtectedRestoreJob();
    return;
  }
  if (data.status === 'applied' || data.status === 'aborted') {
    clearPersistedProtectedRestoreJob();
    return;
  }
  // `interrupted`/`aborting`/`applying` are all restored straight from this GET alone -- none of
  // them ever need (or safely can) replay a preview: an interrupted/aborting job's own recovery
  // actions/status come only from here, and an `applying` job is already mid-write on the server,
  // so re-POSTing preview would be a pointless no-op at best (see the `job.protectedPublicPreview`
  // shortcut in `lib/restore-job-routes.js`) and must never make Apply appear available again.
  if (data.status === 'interrupted' || data.status === 'aborting' || data.status === 'applying') {
    commitRehydratedJob(persisted, { status: data.status, checkpointPhase: data.checkpoint_phase || null });
    return;
  }
  if (data.status !== 'previewed' && data.status !== 'uploaded') return;
  if (!experimentalRecoveryAuthorityVerified(context)) {
    pendingPreviewRecovery = { ctx: context, identity, lifecycle, jobId: persisted.jobId, sha256: persisted.sha256, data };
    return;
  }
  let previewResp;
  let previewData;
  try {
    previewResp = await fetch(`/api/backup/restore/jobs/${encodeURIComponent(persisted.jobId)}/preview`, { method: 'POST', ...(signal ? { signal } : {}) });
    previewData = await readJsonResponse(previewResp);
  } catch (_err) {
    return;
  }
  if (!recoveryScopeStillCurrent()) return;
  if (!previewResp.ok) {
    // A confirmed hash mismatch means the staged upload this pointer refers to no longer matches
    // what was recorded -- the exact same "never trust it" outcome as the id/sha256 checks above,
    // so it clears the pointer and renders no authoritative job. Any other non-OK response (a
    // transient server/network condition, an expired-but-not-yet-swept job, etc.) is not a
    // confirmed mismatch, so the pointer is preserved for the next reload to retry -- it is never
    // cleared just because a single preview replay attempt happened to fail.
    if (previewData?.code === 'RESTORE_JOB_HASH_MISMATCH') clearPersistedProtectedRestoreJob();
    return;
  }
  if (previewData.id !== persisted.jobId || previewData.sha256 !== persisted.sha256) {
    clearPersistedProtectedRestoreJob();
    return;
  }
  commitRehydratedJob(persisted, { status: previewData.status, preview: previewData.preview || null, checkpointPhase: previewData.checkpoint_phase || null });
  })();
  const attempt = { promise, context, identity, lifecycle, jobId: persisted.jobId, sha256: persisted.sha256 };
  rehydrationInFlight = attempt;
  try {
    return await promise;
  } finally {
    if (rehydrationInFlight === attempt) rehydrationInFlight = null;
  }
}

async function refreshInterruptionState(snapshot) {
  if (!recoveryFollowupAllowed(snapshot)) return;
  try {
    const job = await fetchJobStatus(snapshot.jobId);
    if (!sameSnapshotJob(snapshot)) return;
    state.status = job.status === 'interrupted' ? 'interrupted' : job.status;
    state.checkpointPhase = job.checkpoint_phase || null;
  } catch (_err) {
    // Keep the last known state; the keeper can retry Resume/Abort, each of which re-checks.
  }
  renderProtectedRestorePanel();
}

function sameSnapshotJob(snapshot) {
  return sameScopeIdentity(snapshot) && lifecycleGeneration === snapshot.lifecycle
    && state.jobId === snapshot.jobId && state.sha256 === snapshot.sha256;
}

function recoveryFollowupAllowed(snapshot) {
  return sameSnapshotJob(snapshot) && experimentalRecoveryAuthorityVerified(snapshot.ctx);
}

function currentResult(snapshot) {
  const view = ctxState();
  return recoveryFollowupAllowed(snapshot) && snapshot.identityGeneration === view.experimentalFeatures?.identityGeneration
    && snapshot.enclosure === view.activeTerrarium && (!snapshot.enclosure || snapshot.epoch === view.evidenceEpoch);
}

function showResult(snapshot, message, type) {
  showScopedToast(dep('showToast') || action('showToast'), message, type, () => currentResult(snapshot));
}

async function refreshEnclosureAfterProtectedChange(snapshot) {
  if (!currentResult(snapshot)) return;
  // The registry invalidates evidence synchronously. Bind the receipt to that
  // one transition before either the registry response or the first toast frame.
  const registry = fetchTerrariums();
  if (ctxState().evidenceEpoch === (snapshot.epoch || 0) + 1) snapshot.epoch = ctxState().evidenceEpoch;
  if ((await registry)?.stale || !currentResult(snapshot)) return;
  applyTerrariumSettings();
  await fetchConfig();
  if (!currentResult(snapshot)) return;
  await refreshSettingsFormsForTerrarium(state.preview?.subject?.terrarium_id, { confirmDirty: false });
}

async function applyProtectedRestore() {
  const snapshot = captureScope();
  if (!snapshot.jobId || !['previewed', 'interrupted'].includes(snapshot.status)
      || !scopeVerified(snapshot)) return;
  const confirmed = await showConfirmDialog({
    title: 'Apply protected restore?',
    message: `This adds the archived resident's legacy profile/media to your terrarium. Confirm the exact archive code before continuing:\n\n${snapshot.sha256}`,
    icon: '⚠️',
    confirmLabel: 'Apply protected restore',
    cancelLabel: 'Cancel',
    variant: 'danger'
  });
  if (!confirmed || !scopeVerified(snapshot)) return;
  // Same Settings dirty-confirmation contract v1's own Apply Restore uses: a destructive,
  // Settings-refreshing operation must never silently discard a keeper's unsaved Settings edits.
  if (anySettingsFormDirty()) {
    const discard = await confirmDiscardSettingsChanges({ reason: 'apply this protected restore' });
    if (!discard || !scopeVerified(snapshot)) return;
  }
  await performProtectedApply(snapshot);
}

async function resumeProtectedRestore() {
  const snapshot = captureScope();
  if (!snapshot.jobId || snapshot.status !== 'interrupted' || !scopeVerified(snapshot)) return;
  const confirmed = await showConfirmDialog({
    title: 'Resume the interrupted restore?',
    message: 'This continues the same protected restore job from where it stopped.',
    icon: '📜',
    confirmLabel: 'Resume',
    cancelLabel: 'Cancel'
  });
  if (!confirmed || !scopeVerified(snapshot)) return;
  if (anySettingsFormDirty()) {
    const discard = await confirmDiscardSettingsChanges({ reason: 'resume this protected restore' });
    if (!discard || !scopeVerified(snapshot)) return;
  }
  await performProtectedApply(snapshot);
}

function prepareProtectedDraftCommit() {
  const context = activeCtx;
  const epoch = ctxState().evidenceEpoch;
  const jobId = state.jobId;
  const sha256 = state.sha256;
  const commitFile = prepareFieldDraftCommit(doc()?.getElementById('restore-archive-file'), { owner: 'backup-restore' });
  const commitMode = prepareFieldDraftCommit(doc()?.getElementById('restore-mode'), { owner: 'backup-restore' });
  return () => {
    if (activeCtx !== context || ctxState().evidenceEpoch !== epoch || state.jobId !== jobId || state.sha256 !== sha256) return;
    commitFile();
    commitMode();
  };
}

async function performProtectedApply(snapshot) {
  if (!scopeVerified(snapshot)) return;
  retirePreview?.();
  const btn = snapshot.status === 'interrupted' ? resumeBtn() : applyBtn();
  const commitDraft = prepareProtectedDraftCommit();
  const originalText = btn?.textContent;
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Applying…';
  }
  state.status = 'applying';
  setDataProtectionBusy(true);
  try {
    const resp = await fetch(`/api/backup/restore/jobs/${encodeURIComponent(snapshot.jobId)}/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sha256: snapshot.sha256, mode: 'additive' })
    });
    const data = await readJsonResponse(resp);
    if (!resp.ok) {
      if (sameSnapshotJob(snapshot)) {
        await refreshInterruptionState(snapshot);
        showResult(snapshot, data.error || 'Protected restore could not be applied.', 'error');
      }
      return;
    }
    if (!sameSnapshotJob(snapshot)) return;
    state.status = 'applied';
    commitDraft();
    // Applied is terminal -- clear the reload-recovery record now, same as an aborted job.
    clearPersistedProtectedRestoreJob();
    const restored = data.restored || {};
    renderProtectedRestorePanel();
    const refresh = refreshEnclosureAfterProtectedChange(snapshot);
    showResult(snapshot, `Protected restore applied: legacy profile ${restored.profile ? 'added' : 'unchanged'}, ${restored.media || 0} media file(s) added.`, 'success');
    await refresh;
  } catch (err) {
    showResult(snapshot, err.message, 'error');
  } finally {
    if (sameSnapshotJob(snapshot)) setDataProtectionBusy(false);
    if (btn && sameSnapshotJob(snapshot)) {
      btn.disabled = false;
      btn.textContent = originalText || 'Apply protected restore';
    }
  }
}

async function abortProtectedRestore() {
  const snapshot = captureScope();
  if (!snapshot.jobId || !['previewed', 'interrupted'].includes(snapshot.status) || !scopeVerified(snapshot)) return;
  const confirmed = await showConfirmDialog({
    title: 'Abort and roll back?',
    message: 'This rolls back whatever this protected restore already published (media, legacy profile, or enclosure baseline) and stops the job. This cannot be resumed afterward.',
    icon: '⚠️',
    confirmLabel: 'Abort & roll back',
    cancelLabel: 'Keep interrupted job',
    variant: 'danger'
  });
  if (!confirmed || !scopeVerified(snapshot)) return;
  if (anySettingsFormDirty()) {
    const discard = await confirmDiscardSettingsChanges({ reason: 'abort this protected restore' });
    if (!discard || !scopeVerified(snapshot)) return;
  }
  const btn = abortBtn();
  const commitDraft = prepareProtectedDraftCommit();
  const originalText = btn?.textContent;
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Rolling back…';
  }
  setDataProtectionBusy(true);
  try {
    if (!scopeVerified(snapshot)) return;
    const resp = await fetch(`/api/backup/restore/jobs/${encodeURIComponent(snapshot.jobId)}/abort`, { method: 'POST' });
    const data = await readJsonResponse(resp);
    if (!resp.ok || data.status !== 'aborted') {
      if (sameSnapshotJob(snapshot)) {
        await refreshInterruptionState(snapshot);
        showResult(snapshot, data.error || 'Roll back could not complete and still requires recovery.', 'error');
      }
      return;
    }
    if (!sameSnapshotJob(snapshot)) return;
    const report = currentResult(snapshot);
    commitDraft();
    resetProtectedRestoreState();
    if (report) showResult(captureScope(), 'Protected restore rolled back.', 'info');
  } catch (err) {
    showResult(snapshot, err.message, 'error');
  } finally {
    if (sameSnapshotJob(snapshot)) setDataProtectionBusy(false);
    if (btn && sameSnapshotJob(snapshot)) {
      btn.disabled = false;
      btn.textContent = originalText || 'Abort & roll back';
    }
  }
}

export function setupProtectedRestoreControls({ signal } = {}) {
  const root = panel();
  if (!root || root.dataset.protectedBound === 'true') return;
  root.dataset.protectedBound = 'true';
  signal?.addEventListener('abort', () => { delete root.dataset.protectedBound; }, { once: true });
  const options = signal ? { signal } : undefined;
  applyBtn()?.addEventListener('click', applyProtectedRestore, options);
  resumeBtn()?.addEventListener('click', resumeProtectedRestore, options);
  abortBtn()?.addEventListener('click', abortProtectedRestore, options);
}
