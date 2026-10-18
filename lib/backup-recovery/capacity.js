'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  CAPACITY_STATUS,
  PROCESS_IDENTITY,
  probePathCapacity,
  evaluateCapacityStatus
} = require('../backup-capacity-preflight');
const {
  RestoreDiskFullError,
  RestoreLockedError,
  isRestoreDiskFullError,
  acquireRestoreLock: defaultAcquireRestoreLock,
  releaseRestoreLock: defaultReleaseRestoreLock,
  readRestoreLock: defaultReadRestoreLock
} = require('../restore-jobs');
const { existsSyncNoFollow } = require('./materialize-files');
const { getAuthorityManifestInventory } = require('../backup-manifest-v2-validation');

const inFlightLocks = new Set();
const retainedLocks = new Map();

function buildLockKey(lockPath, jobId) {
  return `${path.resolve(lockPath)}::${jobId}`;
}

function resolveDeviceIdentity(targetPath, { fsImpl = fs, pathImpl = path } = {}) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return null;
  let current = targetPath;
  while (true) {
    try {
      const stat = fsImpl.statSync(current, { bigint: true });
      if (stat && ((typeof stat.dev === 'bigint' && stat.dev >= 0n) ||
          (Number.isSafeInteger(stat.dev) && stat.dev >= 0))) {
        return String(stat.dev);
      }
      return null;
    } catch (err) {
      if (err.code !== 'ENOENT') return null;
    }
    const parent = pathImpl.dirname(current);
    if (!parent || parent === current) break;
    current = parent;
  }
  return null;
}

function isRestoreDiskFull(err) {
  if (!err) return false;
  if (typeof err === 'string') {
    return err === 'RESTORE_DISK_FULL' || err === 'ENOSPC' || err === 'SQLITE_FULL';
  }
  if (err.code === 'RESTORE_DISK_FULL' || err.code === 'ENOSPC' || err.code === 'SQLITE_FULL') return true;
  if (err.errno === 'ENOSPC' || err.errno === 'SQLITE_FULL') return true;
  if (typeof err.errcode === 'number' && (err.errcode === 13 || (err.errcode & 0xff) === 13)) return true;
  if (err.cause && isRestoreDiskFull(err.cause)) return true;
  if (typeof isRestoreDiskFullError === 'function' && isRestoreDiskFullError(err)) return true;
  return false;
}

function formatCapacityAssessment(probe, demand = {}, phase = 'scratch') {
  const status = evaluateCapacityStatus(probe, demand);
  const assessment = {
    status,
    phase,
    available_bytes: probe?.available_bytes ?? null,
    identity: probe?.identity ?? PROCESS_IDENTITY.UNVERIFIED,
    provisional: probe?.provisional ?? false,
    destination_ready: probe?.destination_ready ?? false,
    checked_at: probe?.checked_at,
    demand: {
      kind: demand?.kind || 'unknown',
      estimate_bytes: demand?.estimate_bytes ?? null,
      proven_minimum_bytes: demand?.proven_minimum_bytes ?? null
    },
    ...(probe?.reason ? { reason: probe.reason } : {})
  };
  return assessment;
}

function createRestoreDiskFullError(message, { phase, assessment, availableBytes, requiredBytes }) {
  const err = new RestoreDiskFullError(message || `Insufficient disk space for restore (${phase} phase).`);
  err.code = 'RESTORE_DISK_FULL';
  err.phase = phase;
  err.preflight = assessment;
  err.available_bytes = availableBytes ?? assessment?.available_bytes ?? null;
  err.required_bytes = requiredBytes !== undefined && requiredBytes !== null ? String(requiredBytes) : null;
  return err;
}

function assertScratchCapacity({
  scratchDir,
  requiredBytes,
  fsImpl = fs,
  pathImpl = path,
  clock,
  effectiveUid
}) {
  const probe = probePathCapacity(scratchDir, { fs: fsImpl, path: pathImpl, clock, effectiveUid });
  const provenMin = BigInt(requiredBytes || 0n);
  const demand = {
    kind: provenMin > 0n ? 'payload_phase' : 'unknown',
    proven_minimum_bytes: provenMin > 0n ? provenMin.toString(10) : '0',
    estimate_bytes: provenMin.toString(10)
  };
  const status = evaluateCapacityStatus(probe, demand);
  const assessment = formatCapacityAssessment(probe, demand, 'scratch');

  if (status === CAPACITY_STATUS.INSUFFICIENT) {
    throw createRestoreDiskFullError(
      'Insufficient disk space in scratch directory for restore extraction.',
      {
        phase: 'scratch',
        assessment,
        availableBytes: probe.available_bytes,
        requiredBytes: provenMin.toString(10)
      }
    );
  }
  return assessment;
}

function calculateFutureUploadBytes(state) {
  if (existsSyncNoFollow(state.uploadPath, state.fsImpl)) {
    return 0n;
  }
  const manifest = state.manifestResult?.manifest;
  if (!manifest) return 0n;
  const manifestBytesLen = BigInt(state.manifestBytes?.length || 0);
  let filesBytes = 0n;
  for (const f of manifest.files || []) {
    filesBytes += BigInt(f.size || 0);
  }
  let authBytes = 0n;
  try {
    const inv = getAuthorityManifestInventory(manifest.sensor_authority);
    authBytes = BigInt(inv?.bytes || 0);
  } catch (_) {}
  const total = manifestBytesLen + filesBytes + authBytes;
  return total > 0n ? total : 1n;
}

function calculateFutureDestinationDemand(state) {
  let provenMinBytes = 0n;
  let estimateBytes = 0n;
  let lateMinimum = 0n;
  let lateEstimate = 0n;
  let hasTransformedEstimates = false;

  const job = state.job || {};
  const checkpoints = job.categoryFileCheckpoints || {};
  const catCheckpoints = job.categoryCheckpoints || {};
  const filesWritten = new Set(Array.isArray(job.filesWritten) ? job.filesWritten : []);

  const evidenceDir = path.join(
    state.paths?.installationStateDir || path.join(state.destination.path, 'evergreen-installation-state'),
    'recovery-evidence'
  );
  for (const [name, source] of [
    ['backup-manifest.json', 'backup-manifest.json'],
    ['sensor-authority-manifest.json', 'sensor-authority/manifest.json'],
    ['keeper-continuity-events.json', 'keeper-continuity/events.json']
  ]) {
    if (existsSyncNoFollow(path.join(evidenceDir, name), state.fsImpl)) continue;
    let size = name === 'backup-manifest.json' ? BigInt(state.manifestBytes?.length || 0) : 0n;
    if (name !== 'backup-manifest.json') {
      try { size = BigInt(state.fsImpl.statSync(path.join(state.extractedAppDir, source)).size); }
      catch (_) { hasTransformedEstimates = true; }
    }
    provenMinBytes += size;
    estimateBytes += size;
  }

  const markerPath = path.join(
    state.paths?.installationStateDir || path.join(state.destination.path, 'evergreen-installation-state'),
    'app-data-format.json'
  );
  if (!existsSyncNoFollow(markerPath, state.fsImpl)) {
    provenMinBytes += 1n;
    estimateBytes += 1n;
    lateMinimum += 1n;
    lateEstimate += 1n;
  }

  if (catCheckpoints.resident_profiles?.phase !== 'complete') {
    for (const node of state.closure?.profileNodes || []) {
      const parts = node.relativePath.split('/');
      const key = `profile:${parts.slice(1).join('/')}`;
      if (!checkpoints[key]) {
        const size = BigInt(node.size || 0);
        // An interrupted copy may be reused or removed by the existing identity-safe
        // checkpoint machinery. Its full allocation is not new demand on retry.
        if (job.categoryCopyInProgress?.key === key) hasTransformedEstimates = true;
        else { provenMinBytes += size; lateMinimum += size; }
        estimateBytes += size;
        lateEstimate += size;
      }
    }
  }

  if (catCheckpoints.timelapse?.phase !== 'complete') {
    for (const node of state.closure?.mediaFiles || []) {
      const key = `timelapse:${node.relativePath.slice('timelapse/'.length)}`;
      if (!checkpoints[key]) {
        const size = BigInt(node.size || 0);
        if (job.categoryCopyInProgress?.key === key) hasTransformedEstimates = true;
        else { provenMinBytes += size; lateMinimum += size; }
        estimateBytes += size;
        lateEstimate += size;
      }
    }
  }

  if (catCheckpoints.notes?.phase !== 'complete') {
    const manifest = state.manifestResult?.manifest;
    for (const file of manifest?.files || []) {
        if (file.path && file.path.startsWith('notes/')) {
          const relInNotes = file.path.slice('notes/'.length);
          if (!filesWritten.has(relInNotes) && !filesWritten.has(file.path)) {
            const srcSize = BigInt(file.size || 0);
            if (srcSize > 0n) {
              provenMinBytes += 1n;
              estimateBytes += srcSize;
              hasTransformedEstimates = true;
            }
          }
        }
    }
  }

  return {
    provenMinBytes,
    estimateBytes,
    continuityMinimum: provenMinBytes - lateMinimum,
    continuityEstimate: estimateBytes - lateEstimate,
    kind: hasTransformedEstimates ? 'plan_metadata' : (provenMinBytes > 0n ? 'payload_phase' : 'unknown')
  };
}

function calculateFutureScratchDemand(state) {
  if (state.job?.categoryCheckpoints?.keeper_continuity?.phase === 'complete') {
    return 0n;
  }
  const contBytes = state.continuityBytes?.length;
  if (contBytes) return BigInt(contBytes);
  try {
    const contPath = path.join(state.extractedAppDir, 'keeper-continuity/events.json');
    return BigInt(state.fsImpl.statSync(contPath).size || 1);
  } catch (_) {
    return 1n;
  }
}

function assertAdmissionGating(state, { checkUpload = true, clock, effectiveUid } = {}) {
  const fsImpl = state.fsImpl || fs;
  const pathImpl = path;
  const stagingDir = state.stagingDir;
  const destinationPath = state.destination.path;
  const scratchDir = state.operationContext?.dir;

  const futureUploadBytes = checkUpload ? calculateFutureUploadBytes(state) : 0n;
  const destDemand = calculateFutureDestinationDemand(state);
  const futureScratchBytes = scratchDir ? calculateFutureScratchDemand(state) : 0n;

  const pools = new Map();
  for (const allocation of [
    { targetPath: destinationPath, phase: 'destination', final: destDemand.provenMinBytes, finalEstimate: destDemand.estimateBytes,
      continuity: destDemand.continuityMinimum, continuityEstimate: destDemand.continuityEstimate },
    { targetPath: stagingDir, phase: 'upload', final: futureUploadBytes, finalEstimate: futureUploadBytes,
      continuity: futureUploadBytes, continuityEstimate: futureUploadBytes },
    { targetPath: scratchDir, phase: 'scratch', final: 0n, finalEstimate: 0n,
      continuity: futureScratchBytes, continuityEstimate: futureScratchBytes }
  ]) {
    if (allocation.final === 0n && allocation.continuity === 0n) continue;
    const device = resolveDeviceIdentity(allocation.targetPath, { fsImpl, pathImpl });
    const key = device === null ? allocation.targetPath : `device:${device}`;
    const pool = pools.get(key);
    if (pool) {
      for (const field of ['final', 'finalEstimate', 'continuity', 'continuityEstimate']) pool[field] += allocation[field];
    }
    else pools.set(key, { ...allocation });
  }
  for (const pool of pools.values()) {
    const probe = probePathCapacity(pool.targetPath, { fs: fsImpl, path: pathImpl, clock, effectiveUid });
    // The continuity ZIP is removed before profile/media copies and bootstrap.
    // Upload bytes persist through both phases, but those late outputs do not.
    const minimum = pool.final > pool.continuity ? pool.final : pool.continuity;
    const estimate = pool.finalEstimate > pool.continuityEstimate ? pool.finalEstimate : pool.continuityEstimate;
    const demand = { kind: 'plan_metadata', proven_minimum_bytes: String(minimum), estimate_bytes: String(estimate) };
    const assessment = formatCapacityAssessment(probe, demand, pool.phase);
    if (assessment.status === CAPACITY_STATUS.INSUFFICIENT) {
      throw createRestoreDiskFullError(`Insufficient disk space for restore (${pool.phase} phase).`, {
        phase: pool.phase, assessment, availableBytes: probe.available_bytes, requiredBytes: minimum
      });
    }
  }
}

function assertPreUploadCapacity(state, options = {}) {
  assertAdmissionGating(state, { checkUpload: true, clock: options.clock, effectiveUid: options.effectiveUid });
}

function assertPostUploadCapacity(state, options = {}) {
  assertAdmissionGating(state, { checkUpload: false, clock: options.clock, effectiveUid: options.effectiveUid });
}

function assessPreviewCapacity({
  destinationPath,
  scratchDir,
  closure,
  manifest,
  manifestBytes,
  fsImpl = fs,
  clock,
  effectiveUid
} = {}) {
  const destProbe = probePathCapacity(destinationPath, { fs: fsImpl, clock, effectiveUid });
  let estimateBytes = BigInt(manifestBytes?.length || 0);
  for (const f of closure?.app?.files || []) {
    estimateBytes += BigInt(f.size || 0);
  }
  for (const f of closure?.media?.files || []) {
    estimateBytes += BigInt(f.size || 0);
  }
  const provenMin = (closure?.payloadFiles || 0) > 0 ? 1n : 0n;
  const destDemand = {
    kind: 'plan_metadata',
    estimate_bytes: estimateBytes.toString(10),
    proven_minimum_bytes: provenMin.toString(10)
  };
  const destAssessment = formatCapacityAssessment(destProbe, destDemand, 'destination');

  let scratchAssessment = null;
  if (scratchDir) {
    const scratchProbe = probePathCapacity(scratchDir, { fs: fsImpl, clock, effectiveUid });
    const scratchBytes = BigInt(closure?.app?.totalBytes || 0) + BigInt(closure?.media?.totalBytes || 0);
    const scratchDemand = {
      kind: 'plan_metadata',
      estimate_bytes: '0',
      proven_minimum_bytes: '0'
    };
    scratchAssessment = formatCapacityAssessment(scratchProbe, scratchDemand, 'scratch');
    scratchAssessment.extracted_payload_bytes = scratchBytes.toString(10);
  }

  return {
    status: destAssessment.status,
    available_bytes: destAssessment.available_bytes,
    identity: destAssessment.identity,
    target_state: destAssessment.target_state,
    provisional: destAssessment.provisional,
    destination_ready: destAssessment.destination_ready,
    checked_at: destAssessment.checked_at,
    demand: destAssessment.demand,
    ...(scratchAssessment ? { scratch: scratchAssessment } : {})
  };
}

function acquireManagedLock({
  lockPath,
  jobId,
  readRestoreLock = defaultReadRestoreLock,
  acquireRestoreLock = defaultAcquireRestoreLock
}) {
  const lockKey = buildLockKey(lockPath, jobId);
  const retained = retainedLocks.get(lockKey);
  const existingLock = readRestoreLock(lockPath);

  const canReuse = Boolean(
    retained &&
    !inFlightLocks.has(lockKey) &&
    existingLock &&
    existingLock.jobId === jobId &&
    existingLock.token === retained.token &&
    existingLock.operationToken === retained.operationToken
  );

  if (inFlightLocks.has(lockKey)) throw new RestoreLockedError(jobId);
  const operationToken = canReuse ? retained.operationToken : crypto.randomUUID();
  const lock = acquireRestoreLock(lockPath, jobId, operationToken);
  inFlightLocks.add(lockKey);
  return lock;
}

function releaseManagedLock({
  lockPath,
  jobId,
  token,
  operationToken,
  hasPrimaryError,
  primaryError,
  readRestoreLock = defaultReadRestoreLock,
  releaseRestoreLock = defaultReleaseRestoreLock,
  materializeError = (msg, code) => Object.assign(new Error(msg), { code })
}) {
  const lockKey = buildLockKey(lockPath, jobId);
  inFlightLocks.delete(lockKey);
  const isCapacityFailure = Boolean(hasPrimaryError && isRestoreDiskFull(primaryError));

  if (isCapacityFailure) {
    const current = readRestoreLock(lockPath);
    if (!current || current.token !== token || current.operationToken !== operationToken) {
      throw materializeError('Owned restore operation lock changed before retention', 'RESTORE_LOCKED');
    }
    retainedLocks.set(lockKey, { token, operationToken });
    return true;
  }

  retainedLocks.delete(lockKey);
  const released = releaseRestoreLock(lockPath, jobId, token);
  if (!released) {
    throw materializeError('Owned restore operation lock was not present during release', 'RESTORE_LOCK_RELEASE_FAILED');
  }
  return true;
}

function assessDestinationCapacity({
  destinationRoot,
  destinationBytes = 0n,
  fsImpl = fs,
  pathImpl = path,
  clock,
  effectiveUid
} = {}) {
  const probe = probePathCapacity(destinationRoot, { fs: fsImpl, path: pathImpl, clock, effectiveUid });
  const provenMin = BigInt(destinationBytes || 0n);
  const demand = {
    kind: provenMin > 0n ? 'payload_phase' : 'unknown',
    proven_minimum_bytes: provenMin > 0n ? provenMin.toString(10) : '0',
    estimate_bytes: provenMin.toString(10)
  };
  return formatCapacityAssessment(probe, demand, 'destination');
}

module.exports = {
  resolveDeviceIdentity,
  isRestoreDiskFull,
  formatCapacityAssessment,
  createRestoreDiskFullError,
  assertScratchCapacity,
  calculateFutureUploadBytes,
  calculateFutureDestinationDemand,
  calculateFutureDestinationBytes: (state) => calculateFutureDestinationDemand(state).provenMinBytes,
  calculateFutureScratchDemand,
  assertAdmissionGating,
  assertPreUploadCapacity,
  assertPostUploadCapacity,
  assertMaterializeCapacity: assertPreUploadCapacity,
  assessDestinationCapacity,
  assessPreviewCapacity,
  acquireManagedLock,
  releaseManagedLock,
  inFlightLocks,
  retainedLocks,
  buildLockKey
};
