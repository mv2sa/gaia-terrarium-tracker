import { describeRestoreError } from './restore-copy.js';

export const SELECTIVE_RESTORE_STORAGE_KEY = 'terrarium_selective_restore_job_v2';
export const isValidRestoreJob = job => typeof job?.id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(job.id) && typeof job.sha256 === 'string' && /^[a-f0-9]{64}$/.test(job.sha256);
export const isValidRestoreMode = mode => ['additive', 'overwrite'].includes(mode);
export const isSameRestoreArchive = (left, right) => isValidRestoreJob(left) && isValidRestoreJob(right) && left.id === right.id && left.sha256 === right.sha256;
export const isProtectedRestoreJob = job => job?.protected_scope === 'protected_resident_profile';

// A peer can cancel after writing files, even before the next checkpoint.
// The ordinary Abort reply carries only an ID and status; use the status GET.
export function restoreWriteEvidence(job) {
  return job.files_written_count > 0 || ['interrupted', 'applying', 'aborting'].includes(job.status) ||
    (job.status === 'aborted' && isValidRestoreMode(job.mode));
}

export function confirmedNoWrites(job) {
  return ['failed', 'aborted'].includes(job.status) && job.live_writes_performed === false && job.files_written_count === 0 &&
    !job.recovery_required && !job.completion_pending && !job.persistence_warning;
}

export function confirmedCancellation(job, status) {
  return isSameRestoreArchive(job, status) && status.status === 'aborted' &&
    !status.protected_scope && !status.cleanup_warning && !status.recovery_required &&
    !status.persistence_warning && (status.completion_pending === undefined || status.completion_pending === false);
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

export function sharedReview(reference, job) {
  return job?.sharedPreview || (job?.status === 'previewed' && reference.shared(job));
}

export function rememberWorkspace(reference, job, mayHaveWritten, unverified) {
  const sharedPreview = sharedReview(reference, job);
  const hold = mayHaveWritten || job.workspacePending || job.completion_pending;
  if (!hold && !sharedPreview) return null;
  return {
    ...restorePointer(job),
    ...(sharedPreview ? { sharedPreview: true, reviewOnly: !hold } : {}),
    ...(job.checkAbort ? { checkAbort: true } : {}),
    ...(reference.lost(job) ? { lostReference: true } : {}),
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
    lost(job) { return isSameRestoreArchive(lostArchive, job); },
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
