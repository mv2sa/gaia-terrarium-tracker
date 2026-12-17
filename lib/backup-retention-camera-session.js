'use strict';

const defaultFs = require('node:fs');
const defaultPath = require('node:path');
const defaultCrypto = require('node:crypto');
const { spawn: defaultSpawn } = require('node:child_process');
const { retentionError, computeCameraPrunePlanSha256 } = require('./backup-retention-preview');
const { openStrictPrivateDir } = require('./backup-retention-fences');
const { invokeCameraWithVerifiedSource, buildCameraPruneArgs, runCameraCli } = require('./backup-schedule-runner');

const CAMERA_PRUNE_TIMEOUT_MS = 10 * 60 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const RUN_ID_RE = /^[0-9a-f]{32}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const SAFE_CODE_RE = /^[A-Z][A-Z0-9_]{0,79}$/;

function isNonNegInt(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isValidAbsPath(value, pathImpl) {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0') &&
    pathImpl.isAbsolute(value) && pathImpl.resolve(value) === value && pathImpl.normalize(value) === value;
}

function validateDeletedPoint(point, expected) {
  if (!point || typeof point !== 'object' || Array.isArray(point)) return false;
  if (typeof point.run_id !== 'string' || !RUN_ID_RE.test(point.run_id)) return false;
  if (typeof point.manifest_sha256 !== 'string' || !SHA256_RE.test(point.manifest_sha256)) return false;
  if (!isNonNegInt(point.reclaimed_bytes) || !isNonNegInt(point.preserved_shared_links)) return false;
  if (expected && (point.run_id !== expected.point_id || point.manifest_sha256 !== expected.manifest_sha256)) {
    return false;
  }
  return true;
}

function validateFailedPoint(point, candidateById) {
  if (!point || typeof point !== 'object' || Array.isArray(point)) return false;
  if (typeof point.run_id !== 'string' || !RUN_ID_RE.test(point.run_id)) return false;
  if (typeof point.manifest_sha256 !== 'string' || !SHA256_RE.test(point.manifest_sha256)) return false;
  if (point.error_code !== undefined && (typeof point.error_code !== 'string' || !SAFE_CODE_RE.test(point.error_code))) {
    return false;
  }
  if (point.retired !== undefined && typeof point.retired !== 'boolean') return false;
  if (point.files_unlinked !== undefined && !isNonNegInt(point.files_unlinked)) return false;
  if (candidateById) {
    const exp = candidateById.get(point.run_id);
    if (!exp || exp.manifest_sha256 !== point.manifest_sha256) return false;
  }
  return true;
}

function validatePreservedPoint(point, allowedById) {
  if (!point || typeof point !== 'object' || Array.isArray(point)) return false;
  if (typeof point.run_id !== 'string' || !RUN_ID_RE.test(point.run_id)) return false;
  if (typeof point.manifest_sha256 !== 'string' || !SHA256_RE.test(point.manifest_sha256)) return false;
  if (allowedById) {
    const exp = allowedById.get(point.run_id);
    if (!exp || exp.manifest_sha256 !== point.manifest_sha256) return false;
  }
  return true;
}

function validateStructuredCameraResult(parsed, expectedPlanSha256, { candidates = null, protectedPoints = null } = {}) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (!Array.isArray(parsed.deleted_points) || parsed.plan_sha256 !== expectedPlanSha256) return null;
  if (!isNonNegInt(parsed.reclaimed_bytes)) return null;
  if (parsed.preserved_shared_links !== undefined && !isNonNegInt(parsed.preserved_shared_links)) return null;
  if (parsed.surviving_points_verified !== undefined && !isNonNegInt(parsed.surviving_points_verified)) return null;
  const candidateById = Array.isArray(candidates) ? new Map(candidates.map(c => [c.point_id, c])) : null;
  const allowedById = Array.isArray(candidates)
    ? new Map([...candidates, ...(protectedPoints || [])].map(p => [p.point_id, p])) : null;
  const seenDeleted = new Set();
  for (const dp of parsed.deleted_points) {
    const exp = candidateById ? candidateById.get(dp?.run_id) : null;
    if ((candidateById && !exp) || !validateDeletedPoint(dp, exp) || seenDeleted.has(dp.run_id)) return null;
    seenDeleted.add(dp.run_id);
  }
  if (parsed.ok === true && parsed.dry_run === false) {
    return {
      ok: false, partial: true,
      mutated: parsed.deleted_points.length > 0 || parsed.reclaimed_bytes > 0,
      plan_sha256: expectedPlanSha256,
      deleted_points: parsed.deleted_points, failed_points: [], preserved_points: [],
      reclaimed_bytes: parsed.reclaimed_bytes,
      preserved_shared_links: parsed.preserved_shared_links || 0,
      surviving_points_verified: parsed.surviving_points_verified || 0
    };
  }
  if (parsed.ok === false && parsed.partial === true &&
      Array.isArray(parsed.failed_points) && Array.isArray(parsed.preserved_points)) {
    const seenFailed = new Set();
    for (const fp of parsed.failed_points) {
      if (!validateFailedPoint(fp, candidateById) || seenFailed.has(fp.run_id)) return null;
      seenFailed.add(fp.run_id);
    }
    for (const pp of parsed.preserved_points) {
      if (!validatePreservedPoint(pp, allowedById)) return null;
    }
    return {
      ...parsed,
      reclaimed_bytes: parsed.reclaimed_bytes,
      preserved_shared_links: parsed.preserved_shared_links || 0,
      surviving_points_verified: parsed.surviving_points_verified || 0,
      mutated: Boolean(parsed.mutated || parsed.deleted_points.length > 0 || parsed.reclaimed_bytes > 0)
    };
  }
  return null;
}

function validateCameraRecoveryPayload(payload, { expectedRetiringId = null, expectedRetiringSha = null,
  expectDryRun = false, expectSuccess = true } = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  if (payload.recover_retiring !== true || payload.dry_run !== Boolean(expectDryRun)) return null;
  if (!isNonNegInt(payload.reclaimed_bytes) || !isNonNegInt(payload.preserved_shared_links)) return null;
  if (payload.surviving_points_verified !== undefined && !isNonNegInt(payload.surviving_points_verified)) return null;
  if (!Array.isArray(payload.retiring_points) || payload.retiring_points.length > 1 ||
      !Array.isArray(payload.recovered_points) || payload.recovered_points.length > 1) return null;
  for (const rid of payload.retiring_points) {
    if (typeof rid !== 'string' || !RUN_ID_RE.test(rid)) return null;
  }
  if (expectDryRun) {
    if (payload.ok !== true || payload.recovered_points.length !== 0) return null;
    if (payload.retiring_points.length === 1 &&
        (typeof payload.retiring_manifest_sha256 !== 'string' || !SHA256_RE.test(payload.retiring_manifest_sha256))) {
      return null;
    }
    return payload;
  }
  if (expectSuccess) {
    if (payload.ok !== true) return null;
    if (expectedRetiringId) {
      if (payload.recovered_points.length !== 1) return null;
      const rec = payload.recovered_points[0];
      if (!rec || typeof rec !== 'object' || Array.isArray(rec) || rec.run_id !== expectedRetiringId ||
          !isNonNegInt(rec.reclaimed_bytes) || !isNonNegInt(rec.preserved_shared_links)) return null;
      if (rec.manifest_sha256 !== undefined && rec.manifest_sha256 !== expectedRetiringSha) return null;
    } else if (payload.recovered_points.length !== 0) {
      return null;
    }
    return payload;
  }
  if (payload.ok !== false || payload.partial !== true || !Array.isArray(payload.failed_points) ||
      payload.failed_points.length > 1) return null;
  if (payload.failed_points.length === 1) {
    const fp = payload.failed_points[0];
    if (!fp || typeof fp !== 'object' || Array.isArray(fp) || !isNonNegInt(fp.files_unlinked) ||
        typeof fp.retired !== 'boolean') return null;
    if (expectedRetiringId && fp.run_id !== expectedRetiringId) return null;
    if (expectedRetiringSha && fp.manifest_sha256 !== expectedRetiringSha) return null;
  }
  return payload;
}

function mapCameraPruneError(code) {
  if (code === 'SURVIVING_POINT_CORRUPT') return retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
  if (code === 'PLAN_MISMATCH') return retentionError('BACKUP_RETENTION_PREVIEW_STALE', 409);
  if (code === 'ACTIVE_RESTORE_LOCK') return retentionError('BACKUP_RETENTION_ACTIVE_CONTENTION', 409);
  if (code === 'DESTINATION_BUSY') return retentionError('BACKUP_RETENTION_LOCK_HELD', 409);
  if (['RETIRING_CLEANUP_REQUIRED', 'INTEGRITY', 'INCOMPLETE_PUBLICATION',
    'PINS_UNREADABLE', 'PROTECTED_POINT_REFUSED', 'SCRATCH_INSPECTION_REQUIRED',
    'MOUNT_WITNESS_REQUIRED', 'MOUNT_WITNESS_MISMATCH', 'MOUNT_WITNESS_UNAVAILABLE'].includes(code)) {
    return retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
  }
  if (code === 'DISK_FULL' || code === 'INSUFFICIENT_SPACE') return retentionError('BACKUP_RETENTION_DISK_FULL', 507);
  return retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
}

function parsePartialCameraResult(rawStdout, expectedPlanSha256, scopeOpts = {}) {
  if (typeof rawStdout !== 'string' || !rawStdout.trim()) return null;
  const lines = rawStdout.trim().split('\n').reverse();
  for (const line of lines) {
    try {
      const outer = JSON.parse(line);
      const parsed = outer?.event === 'final' && outer.result ? outer.result : outer;
      const validated = validateStructuredCameraResult(parsed, expectedPlanSha256, scopeOpts);
      if (validated) return validated;
    } catch (_) { /* inspect earlier line */ }
  }
  return null;
}

function reconcileCameraDestAfterIncompleteChild({
  destRoot, candidates = [], alreadyDeletedIds = new Set(), survivingPointsVerified = 0,
  errorCode = 'BACKUP_RETENTION_APPLY_UNAVAILABLE', fs = defaultFs, path = defaultPath, effectiveUid
}) {
  const uid = typeof effectiveUid === 'function' ? effectiveUid() : process.getuid();
  let names = null;
  let dir = null;
  try {
    dir = openStrictPrivateDir({ root: destRoot, fs, path, uid });
    names = new Set(fs.readdirSync(`/proc/self/fd/${dir.fd}`));
  } catch (_) {
    names = null;
  } finally {
    if (dir) { try { dir.close(); } catch (_) { /* best effort */ } }
  }
  const deletedPoints = [];
  const failedPoints = [];
  for (const cand of candidates) {
    if (alreadyDeletedIds.has(cand.point_id)) continue;
    const id = cand.point_id;
    const hasPoint = names ? names.has(`point-${id}`) : null;
    const hasReceipt = names ? names.has(`receipt-${id}.json`) : null;
    const hasRetPoint = names ? names.has(`retiring-point-${id}`) : false;
    const hasRetReceipt = names ? names.has(`retiring-receipt-${id}.json`) : false;
    const retired = Boolean(hasRetPoint || hasRetReceipt || (hasPoint === false && hasReceipt === false));
    failedPoints.push({
      run_id: id,
      manifest_sha256: cand.manifest_sha256 || null,
      error_code: errorCode,
      retired,
      files_unlinked: 0,
      mutation_uncertain: true
    });
  }
  return {
    ok: false,
    partial: true,
    mutated: true,
    mutation_uncertain: true,
    deleted_points: deletedPoints,
    failed_points: failedPoints,
    preserved_points: [],
    reclaimed_bytes: 0,
    preserved_shared_links: 0,
    surviving_points_verified: survivingPointsVerified
  };
}

function createEventQueue() {
  const items = [];
  let waiter = null;
  let closed = false;
  let closeError = null;
  const wake = () => {
    if (!waiter) return;
    const w = waiter;
    waiter = null;
    if (items.length > 0) w.resolve(items.shift());
    else if (closed) w.resolve({ __closed: true, error: closeError });
  };
  return {
    push(event) { items.push(event); wake(); },
    close(error = null) { closed = true; closeError = error; wake(); },
    next() {
      if (items.length > 0) return Promise.resolve(items.shift());
      if (closed) return Promise.resolve({ __closed: true, error: closeError });
      return new Promise(resolve => { waiter = { resolve }; });
    }
  };
}

async function openCameraPruneSession({
  targetConfig, cameraScope, pins = [], activeAnchors = [], cameraScratchDirs = [],
  applyId = null, auditDir = null, runLockFd = null,
  scheduleStateDir = null, scheduleFenceFd = null,
  signal = null, repoRoot, excludedRoots = [],
  timeoutMs = CAMERA_PRUNE_TIMEOUT_MS, fs = defaultFs, path = defaultPath,
  crypto = defaultCrypto, effectiveUid, spawn = defaultSpawn,
  invokeCameraFn = invokeCameraWithVerifiedSource, runCameraCliFn = runCameraCli
}) {
  if (!targetConfig || typeof targetConfig.dest !== 'string' || !targetConfig.dest) {
    throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
  }
  const witness = targetConfig.mountWitnessFile;
  if (!isValidAbsPath(witness, path)) {
    throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
  }
  if (!UUID_RE.test(String(applyId || '')) || !isValidAbsPath(auditDir, path) ||
      !Number.isInteger(runLockFd) || runLockFd < 0 ||
      !isValidAbsPath(scheduleStateDir, path) || !Number.isInteger(scheduleFenceFd) || scheduleFenceFd < 0) {
    throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
  }
  const planSha256 = computeCameraPrunePlanSha256(cameraScope, crypto);
  const scopeValidationOpts = {
    candidates: cameraScope.candidates || [],
    protectedPoints: cameraScope.protected_points || []
  };
  const wallSeconds = timeoutMs >= 10000 ? Math.floor(timeoutMs / 1000) - 5 : Math.max(1, Math.floor(timeoutMs / 1000));
  const schedule = {
    ...targetConfig,
    camera: { dest: targetConfig.dest, sourceMode: 'local', mountWitnessFile: witness },
    prune: {
      pointIds: cameraScope.candidates.map(p => p.point_id),
      pins, activeAnchors, cameraScratchDirs,
      applyId, auditDir, scheduleStateDir,
      verifyOnly: false, apply: true, authorizeEachPoint: true,
      confirmPlan: planSha256, wallSeconds
    }
  };

  const queue = createEventQueue();
  let childHandle = null;
  let stopFn = null;
  let sessionClosed = false;
  let exitError = null;
  let lastFinalResult = null;
  const deletedIds = new Set();

  const childPromise = invokeCameraFn({
    schedule, repoRoot, excludedRoots, buildArgsFn: buildCameraPruneArgs,
    timeoutMs, signal, includeStdoutOnError: true, streamEvents: true,
    auditRunLockFd: runLockFd, scheduleFenceFd,
    onSpawn({ child, triggerStop }) {
      childHandle = child;
      stopFn = triggerStop;
      child?.stdin?.on('error', () => {});
    },
    onStdoutLine(line) {
      try {
        const parsed = JSON.parse(line);
        if (parsed?.event === 'final' && parsed.result) lastFinalResult = parsed.result;
        queue.push(parsed);
      } catch (_) { queue.push({ __malformed: true }); }
    },
    fs, path, crypto, effectiveUid, spawn, runCameraCliFn
  }).then(
    val => { sessionClosed = true; queue.close(null); return val; },
    err => { sessionClosed = true; exitError = err; queue.close(err); throw err; }
  );
  childPromise.catch(() => {});

  const writeCommand = payload => {
    if (!childHandle?.stdin || childHandle.stdin.destroyed) return false;
    try { childHandle.stdin.write(`${JSON.stringify(payload)}\n`); return true; }
    catch (_) { return false; }
  };

  const settleChild = () => childPromise.then(() => null, err => err);

  const first = await queue.next();
  if (first?.event !== 'preflight_ready' || first.plan_sha256 !== planSha256 ||
      !Number.isSafeInteger(first.surviving_points_verified)) {
    if (!first?.__closed && stopFn && !sessionClosed) stopFn();
    const err = first?.__closed ? first.error : await settleChild();
    throw mapCameraPruneError(err?.code);
  }

  const survivingPointsVerified = first.surviving_points_verified;
  const bufferedReady = [];

  async function awaitReadyForPoint(expectedRunId) {
    const ev = bufferedReady.length > 0 ? bufferedReady.shift() : await queue.next();
    if (ev?.event === 'ready_for_point' && ev.run_id === expectedRunId) return ev;
    if (!ev?.__closed && stopFn && !sessionClosed) stopFn();
    const err = ev?.__closed ? ev.error : await settleChild();
    throw mapCameraPruneError(err?.code);
  }

  async function revalidateSurvivors() {
    if (!writeCommand({ command: 'revalidate_survivors' })) {
      if (stopFn && !sessionClosed) stopFn();
      const err = await settleChild();
      throw mapCameraPruneError(err?.code);
    }
    while (true) {
      const ev = await queue.next();
      if (ev?.event === 'ready_for_point') {
        bufferedReady.push(ev);
        continue;
      }
      if (ev?.event === 'survivors_revalidated') return true;
      if (!ev?.__closed && ev?.event !== 'final' && stopFn && !sessionClosed) stopFn();
      const err = ev?.__closed ? ev.error : await settleChild();
      throw mapCameraPruneError(err?.code);
    }
  }

  async function authorizeRetire(candidate) {
    if (!writeCommand({
      command: 'retire',
      apply_id: applyId,
      plan_sha256: planSha256,
      run_id: candidate.point_id,
      manifest_sha256: candidate.manifest_sha256
    })) {
      if (stopFn && !sessionClosed) stopFn();
      const err = await settleChild();
      throw mapCameraPruneError(err?.code);
    }
    const ev = await queue.next();
    if (ev?.event === 'point_deleted' && validateDeletedPoint(ev.point, candidate)) {
      deletedIds.add(candidate.point_id);
      return ev.point;
    }
    if (!ev?.__closed && ev?.event !== 'final' && stopFn && !sessionClosed) stopFn();
    const err = ev?.__closed ? ev.error : await settleChild();
    const mapped = mapCameraPruneError(err?.code);
    const structured = validateStructuredCameraResult(lastFinalResult, planSha256, scopeValidationOpts) ||
      parsePartialCameraResult(err?.rawStdout, planSha256, scopeValidationOpts);
    if (structured && structured.partial === true) {
      mapped.partialCameraResult = structured;
    } else {
      mapped.partialCameraResult = reconcileCameraDestAfterIncompleteChild({
        destRoot: targetConfig.dest,
        candidates: [candidate],
        alreadyDeletedIds: deletedIds,
        survivingPointsVerified,
        errorCode: mapped.code,
        fs, path, effectiveUid
      });
    }
    throw mapped;
  }

  function isAlive() {
    return !sessionClosed;
  }

  function assertAlive() {
    if (sessionClosed) {
      throw mapCameraPruneError(exitError?.code);
    }
  }

  async function finish() {
    if (!sessionClosed) {
      if (deletedIds.size < cameraScope.candidates.length) {
        writeCommand({ command: 'finish' });
      }
      try { childHandle?.stdin?.end(); } catch (_) { /* best effort */ }
    }
    const err = await settleChild();
    const validatedFinal = (!err && lastFinalResult?.ok === true && lastFinalResult?.dry_run === false)
      ? validateStructuredCameraResult(lastFinalResult, planSha256, scopeValidationOpts) : null;
    const deletedMatches = Boolean(validatedFinal &&
      validatedFinal.deleted_points.length === deletedIds.size &&
      validatedFinal.deleted_points.every(dp => deletedIds.has(dp.run_id)));
    if (!deletedMatches) {
      throw mapCameraPruneError(err?.code || exitError?.code);
    }
    return lastFinalResult;
  }

  async function abort() {
    if (sessionClosed) return exitError;
    writeCommand({ command: 'abort' });
    try { childHandle?.stdin?.end(); } catch (_) { /* best effort */ }
    const err = await Promise.race([
      settleChild(),
      new Promise(resolve => {
        const t = setTimeout(() => { if (stopFn && !sessionClosed) stopFn(); resolve(null); }, 2000);
        if (typeof t.unref === 'function') t.unref();
      })
    ]);
    if (!sessionClosed && stopFn) stopFn();
    await settleChild();
    return err;
  }

  return Object.freeze({
    planSha256,
    survivingPointsVerified,
    isAlive,
    assertAlive,
    awaitReadyForPoint,
    revalidateSurvivors,
    authorizeRetire,
    finish,
    abort
  });
}

module.exports = Object.freeze({
  CAMERA_PRUNE_TIMEOUT_MS,
  mapCameraPruneError,
  parsePartialCameraResult,
  validateCameraRecoveryPayload,
  reconcileCameraDestAfterIncompleteChild,
  openCameraPruneSession
});
