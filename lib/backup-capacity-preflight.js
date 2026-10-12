'use strict';

const fs = require('fs');
const path = require('path');
const { BackupExportDiskFullError } = require('./backup-export-jobs');

const CAPACITY_STATUS = Object.freeze({
  SUFFICIENT: 'sufficient',
  INSUFFICIENT: 'insufficient',
  UNKNOWN: 'unknown',
  ADVISORY: 'advisory'
});

const TARGET_STATE = Object.freeze({
  READY: 'ready',
  MISSING_TARGET: 'missing_target',
  PERMISSION_DENIED: 'permission_denied',
  NOT_A_DIRECTORY: 'not_a_directory',
  SYMLINK_FAULT: 'symlink_fault',
  MALFORMED_STATS: 'malformed_stats',
  UNSUPPORTED: 'unsupported'
});

const PROCESS_IDENTITY = Object.freeze({
  NON_ROOT: 'non_root',
  ROOT: 'root',
  UNVERIFIED: 'unverified'
});

function defaultClockIso() {
  return new Date().toISOString();
}

function defaultEffectiveUid() {
  return typeof process.geteuid === 'function' ? process.geteuid() : undefined;
}

function resolveProcessIdentity(effectiveUid = defaultEffectiveUid) {
  try {
    const fn = typeof effectiveUid === 'function' ? effectiveUid : defaultEffectiveUid;
    const uid = fn();
    if (typeof uid === 'number' && Number.isInteger(uid) && uid >= 0) {
      return uid === 0 ? PROCESS_IDENTITY.ROOT : PROCESS_IDENTITY.NON_ROOT;
    }
    return PROCESS_IDENTITY.UNVERIFIED;
  } catch (_) {
    return PROCESS_IDENTITY.UNVERIFIED;
  }
}

function normalizeBigIntStat(val) {
  if (typeof val === 'bigint') return val;
  if (typeof val === 'number' && Number.isSafeInteger(val)) return BigInt(val);
  if (typeof val === 'string' && /^-?\d+$/.test(val.trim())) return BigInt(val.trim());
  return null;
}

function unknownCapacity(context, fault) {
  return {
    status: CAPACITY_STATUS.UNKNOWN,
    available_bytes: null,
    identity: context.identity,
    ...fault,
    provisional: false,
    destination_ready: false,
    checked_at: context.checkedAt
  };
}

function inspectionFault(error, location) {
  if (error.code === 'EACCES' || error.code === 'EPERM') {
    return {
      target_state: TARGET_STATE.PERMISSION_DENIED,
      reason: location === 'target' ? 'Permission denied on target path' : 'Permission denied on ancestor directory'
    };
  }
  if (error.code === 'ENOTDIR') {
    return {
      target_state: TARGET_STATE.NOT_A_DIRECTORY,
      reason: location === 'target' ? 'A component of the path is not a directory' : 'A component of the ancestor path is not a directory'
    };
  }
  if (error.code === 'ELOOP') {
    return {
      target_state: TARGET_STATE.SYMLINK_FAULT,
      reason: location === 'target' ? 'Symlink loop detected on target path' : 'Symlink loop detected on ancestor path'
    };
  }
  return {
    target_state: TARGET_STATE.UNSUPPORTED,
    reason: location === 'target' ? 'Failed to inspect target path' : 'Ancestor inspection failed'
  };
}

function inspectCapacityDirectory(candidate, io, location) {
  let stat;
  try {
    stat = io.lstatSync(candidate);
  } catch (error) {
    if (error.code === 'ENOENT') return { missing: true };
    return { fault: inspectionFault(error, location) };
  }
  if (stat.isSymbolicLink()) {
    try {
      stat = io.statSync(candidate);
    } catch (error) {
      const loopReasons = { target: 'Symlink loop detected on target', ancestor: 'Symlink loop detected on ancestor path' };
      const brokenReasons = { target: 'Target is a broken symbolic link', ancestor: 'Ancestor is a broken symbolic link' };
      return {
        fault: {
          target_state: TARGET_STATE.SYMLINK_FAULT,
          reason: error.code === 'ELOOP' ? loopReasons[location] : brokenReasons[location]
        }
      };
    }
  }
  if (typeof stat.isDirectory === 'function' && !stat.isDirectory()) {
    return {
      fault: {
        target_state: TARGET_STATE.NOT_A_DIRECTORY,
        reason: location === 'target' ? 'Target path is not a directory' : 'Target ancestor is not a directory'
      }
    };
  }
  return { missing: false };
}

function resolveCapacityProbePath(targetPath, io, paths) {
  const target = inspectCapacityDirectory(targetPath, io, 'target');
  if (target.fault) return target;
  if (!target.missing) return { probePath: targetPath, provisional: false };
  let current = targetPath;
  while (true) {
    const parent = paths.dirname(current);
    if (!parent || parent === current) break;
    current = parent;
    const ancestor = inspectCapacityDirectory(current, io, 'ancestor');
    if (ancestor.fault) return ancestor;
    if (!ancestor.missing) return { probePath: current, provisional: true };
  }
  return {
    fault: {
      target_state: TARGET_STATE.MISSING_TARGET,
      reason: 'Target path and all ancestors do not exist'
    }
  };
}

function readCapacityMetrics(probePath, io) {
  let stats;
  try {
    stats = io.statfsSync(probePath, { bigint: true });
  } catch (error) {
    if (error.code === 'EACCES' || error.code === 'EPERM') {
      return { fault: { target_state: TARGET_STATE.PERMISSION_DENIED, reason: 'Permission denied while executing statfs' } };
    }
    if (error.code === 'ENOTDIR') {
      return { fault: { target_state: TARGET_STATE.NOT_A_DIRECTORY, reason: 'statfs path component is not a directory' } };
    }
    return { fault: { target_state: TARGET_STATE.UNSUPPORTED, reason: 'statfs execution failed' } };
  }
  const bsize = normalizeBigIntStat(stats?.bsize);
  const bavail = normalizeBigIntStat(stats?.bavail);
  const blocks = normalizeBigIntStat(stats?.blocks);
  if (bsize === null || bavail === null || blocks === null) {
    return {
      fault: {
        target_state: TARGET_STATE.MALFORMED_STATS,
        reason: 'statfs returned non-integer block size, block count, or availability'
      }
    };
  }
  if (bsize <= 0n || bavail < 0n || blocks <= 0n) {
    return { fault: { target_state: TARGET_STATE.MALFORMED_STATS, reason: 'statfs returned negative or zero block metrics' } };
  }
  return { availableBytes: (bsize * bavail).toString(10) };
}

function probePathCapacity(targetPath, {
  fs: customFs = fs,
  path: customPath = path,
  clock = defaultClockIso,
  effectiveUid = defaultEffectiveUid
} = {}) {
  const context = {
    checkedAt: typeof clock === 'function' ? clock() : defaultClockIso(),
    identity: resolveProcessIdentity(effectiveUid)
  };
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    return unknownCapacity(context, {
      target_state: TARGET_STATE.UNSUPPORTED,
      reason: 'Target path is invalid or empty'
    });
  }
  if (!customFs || typeof customFs.statfsSync !== 'function') {
    return unknownCapacity(context, {
      target_state: TARGET_STATE.UNSUPPORTED,
      reason: 'statfs is not supported on this platform or filesystem'
    });
  }
  const resolved = resolveCapacityProbePath(targetPath, customFs, customPath);
  if (resolved.fault) return unknownCapacity(context, resolved.fault);
  const metrics = readCapacityMetrics(resolved.probePath, customFs);
  if (metrics.fault) return unknownCapacity(context, metrics.fault);
  const result = {
    status: CAPACITY_STATUS.UNKNOWN,
    available_bytes: metrics.availableBytes,
    identity: context.identity,
    target_state: resolved.provisional ? TARGET_STATE.MISSING_TARGET : TARGET_STATE.READY,
    provisional: resolved.provisional,
    destination_ready: !resolved.provisional,
    checked_at: context.checkedAt
  };
  if (resolved.provisional) {
    result.reason = 'Target path does not exist; provisional capacity derived from ancestor';
  }
  return result;
}

function estimateSelectionDemand(plan = null) {
  if (!plan || !Array.isArray(plan.files)) {
    return {
      kind: 'unknown',
      source: 'none',
      estimate_bytes: null,
      proven_minimum_bytes: null,
      status: CAPACITY_STATUS.UNKNOWN
    };
  }

  let totalBigInt = 0n;
  for (const f of plan.files) {
    if (!f || f.size === undefined || f.size === null) {
      return {
        kind: 'unknown',
        source: 'selection_plan',
        estimate_bytes: null,
        proven_minimum_bytes: null,
        status: CAPACITY_STATUS.UNKNOWN,
        reason: 'Invalid or missing file size in plan'
      };
    }
    const normalized = normalizeBigIntStat(f.size);
    if (normalized === null || normalized < 0n) {
      return {
        kind: 'unknown',
        source: 'selection_plan',
        estimate_bytes: null,
        proven_minimum_bytes: null,
        status: CAPACITY_STATUS.UNKNOWN,
        reason: 'Invalid or negative file size in plan'
      };
    }
    totalBigInt += normalized;
  }

  let authorityEstimated = false;
  if (plan.sensorAuthority) {
    const authTotal = normalizeBigIntStat(plan.sensorAuthority.totalBytes);
    if (authTotal === null || authTotal < 0n) {
      return {
        kind: 'unknown',
        source: 'selection_plan',
        estimate_bytes: null,
        proven_minimum_bytes: null,
        status: CAPACITY_STATUS.UNKNOWN,
        reason: 'Invalid or incomplete sensor authority size'
      };
    }
    totalBigInt += authTotal;
    authorityEstimated = true;
  }

  const hasOutput = plan.files.length > 0 || authorityEstimated;
  const provenMinimumBytes = hasOutput ? 1 : 0;

  return {
    kind: 'plan_metadata',
    source: 'selection_plan',
    estimate_bytes: totalBigInt.toString(10),
    proven_minimum_bytes: provenMinimumBytes,
    status: CAPACITY_STATUS.ADVISORY
  };
}

function evaluateCapacityStatus(probe, demand = {}) {
  if (!probe || probe.available_bytes === null) {
    return CAPACITY_STATUS.UNKNOWN;
  }

  if (probe.target_state === TARGET_STATE.MALFORMED_STATS || probe.target_state === TARGET_STATE.UNSUPPORTED) {
    return CAPACITY_STATUS.UNKNOWN;
  }

  // root/unverified/provisional => advisory BEFORE insufficiency comparison, no reserve/threshold/bypass
  if (probe.identity !== PROCESS_IDENTITY.NON_ROOT || probe.provisional === true || probe.destination_ready !== true) {
    return CAPACITY_STATUS.ADVISORY;
  }

  const provenMin = demand?.proven_minimum_bytes;
  if (provenMin === null || provenMin === undefined) {
    return CAPACITY_STATUS.UNKNOWN;
  }

  const availableBigInt = BigInt(probe.available_bytes);
  const provenBigInt = BigInt(provenMin);
  if (availableBigInt < provenBigInt) {
    return CAPACITY_STATUS.INSUFFICIENT;
  }

  // evaluateCapacityStatus MUST NOT return sufficient for raw plan metadata or provisional ancestor
  if (demand?.kind === 'plan_metadata' || demand?.kind === 'unknown') {
    return CAPACITY_STATUS.ADVISORY;
  }

  // Explicit known-exact demand alone on established destination can establish instantaneous sufficiency
  if (demand?.kind === 'known_exact' && demand?.exact_bytes !== null && demand?.exact_bytes !== undefined) {
    const exactBigInt = BigInt(demand.exact_bytes);
    if (availableBigInt >= exactBigInt) {
      return CAPACITY_STATUS.SUFFICIENT;
    }
  }

  return CAPACITY_STATUS.ADVISORY;
}

function checkPhaseCapacity({
  phase,
  targetPath,
  provenMinimumBytes,
  estimateBytes,
  fs: customFs = fs,
  path: customPath = path,
  clock = defaultClockIso,
  effectiveUid = defaultEffectiveUid
}) {
  const probe = probePathCapacity(targetPath, { fs: customFs, path: customPath, clock, effectiveUid });
  const demand = {
    kind: estimateBytes !== undefined && estimateBytes !== null ? 'plan_metadata' : 'unknown',
    source: 'selection_plan',
    estimate_bytes: estimateBytes ?? null,
    proven_minimum_bytes: provenMinimumBytes ?? null
  };

  const status = evaluateCapacityStatus(probe, demand);
  const assessment = {
    status,
    phase,
    available_bytes: probe.available_bytes,
    identity: probe.identity,
    provisional: probe.provisional,
    destination_ready: probe.destination_ready,
    checked_at: probe.checked_at,
    demand,
    ...(probe.reason ? { reason: probe.reason } : {})
  };

  if (status === CAPACITY_STATUS.INSUFFICIENT) {
    const err = new BackupExportDiskFullError(`Insufficient disk space for backup export staging (${phase} phase).`);
    err.phase = phase;
    err.preflight = assessment;
    err.available_bytes = probe.available_bytes;
    err.required_bytes = provenMinimumBytes;
    throw err;
  }

  return assessment;
}

module.exports = {
  CAPACITY_STATUS,
  TARGET_STATE,
  PROCESS_IDENTITY,
  defaultEffectiveUid,
  resolveProcessIdentity,
  probePathCapacity,
  estimateSelectionDemand,
  evaluateCapacityStatus,
  checkPhaseCapacity
};
