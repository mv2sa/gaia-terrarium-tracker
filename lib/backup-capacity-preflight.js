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

const FUTURE_ALLOCATION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

function safeCapacityTimestamp(clock) {
  try {
    const value = typeof clock === 'function' ? clock() : defaultClockIso();
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isFinite(date.getTime())) return date.toISOString();
  } catch (_) {}
  return defaultClockIso();
}

function futureByteString(value) {
  try {
    if (typeof value === 'bigint') return value >= 0n ? value.toString(10) : null;
    if (typeof value === 'number') {
      return Number.isSafeInteger(value) && value >= 0 ? BigInt(value).toString(10) : null;
    }
    if (typeof value === 'string' && /^\d+$/.test(value)) return BigInt(value).toString(10);
  } catch (_) {}
  return null;
}

function normalizeFuturePhaseDemand(demand) {
  if (!demand || typeof demand !== 'object' || Array.isArray(demand)) {
    return { kind: 'unknown', minimum: null, estimate: null, valid: false, complete: false };
  }
  if (demand.kind === 'exact') {
    const bytes = futureByteString(demand.bytes);
    return bytes === null
      ? { kind: 'unknown', minimum: null, estimate: null, valid: false, complete: false }
      : { kind: 'exact', minimum: bytes, estimate: bytes, valid: true, complete: true };
  }
  if (demand.kind === 'lower_bound') {
    const minimum = futureByteString(demand.bytes);
    let hasEstimate = false;
    let estimate = null;
    try {
      const estimateValue = demand.estimate_bytes;
      hasEstimate = estimateValue !== undefined && estimateValue !== null;
      estimate = hasEstimate ? futureByteString(estimateValue) : null;
    } catch (_) {
      hasEstimate = true;
    }
    if (minimum === null) {
      return estimate === null
        ? { kind: 'unknown', minimum: null, estimate: null, valid: false, complete: false }
        : { kind: 'estimate', minimum: null, estimate, valid: false, complete: false };
    }
    return {
      kind: 'lower_bound', minimum, estimate,
      valid: true,
      complete: false
    };
  }
  if (demand.kind === 'estimate') {
    const estimate = futureByteString(demand.bytes);
    return estimate === null
      ? { kind: 'unknown', minimum: null, estimate: null, valid: false, complete: false }
      : { kind: 'estimate', minimum: null, estimate, valid: true, complete: false };
  }
  return { kind: 'unknown', minimum: null, estimate: null, valid: false, complete: false };
}

function normalizeFuturePhases(phases) {
  if (!phases || typeof phases !== 'object' || Array.isArray(phases)) {
    return { phases: [], valid: false, complete: false, hasKnownDemand: false };
  }
  let names;
  try { names = Object.keys(phases).sort(); }
  catch (_) { return { phases: [], valid: false, complete: false, hasKnownDemand: false }; }
  const normalized = [];
  let valid = names.length > 0;
  let complete = names.length > 0;
  let hasKnownDemand = false;
  for (const name of names) {
    const validName = FUTURE_ALLOCATION_ID.test(name);
    let demand;
    try { demand = normalizeFuturePhaseDemand(phases[name]); }
    catch (_) { demand = { kind: 'unknown', minimum: null, estimate: null, valid: false, complete: false }; }
    if (!validName || !demand.valid) valid = false;
    if (!validName || !demand.complete) complete = false;
    if (demand.minimum !== null || demand.estimate !== null) hasKnownDemand = true;
    normalized.push({
      phase: validName ? name : null,
      kind: demand.kind,
      minimum: demand.minimum === null ? null : BigInt(demand.minimum),
      estimate: demand.estimate === null ? null : BigInt(demand.estimate),
      complete: demand.complete,
      valid: validName && demand.valid
    });
  }
  return { phases: normalized, valid, complete, hasKnownDemand };
}

function readFutureDirectoryIdentity(candidate, io) {
  try {
    const statSync = io?.statSync;
    if (typeof statSync !== 'function') return { valid: false, targetState: TARGET_STATE.UNSUPPORTED };
    const stat = statSync.call(io, candidate, { bigint: true });
    const isDirectory = stat?.isDirectory;
    if (typeof isDirectory !== 'function') return { valid: false, targetState: TARGET_STATE.UNSUPPORTED };
    if (!isDirectory.call(stat)) return { valid: false, targetState: TARGET_STATE.NOT_A_DIRECTORY };
    const dev = futureByteString(stat.dev);
    const ino = futureByteString(stat.ino);
    if (dev === null || ino === null) return { valid: false, targetState: TARGET_STATE.UNSUPPORTED };
    return { valid: true, dev, key: `${dev}:${ino}` };
  } catch (error) {
    try {
      return { valid: false, targetState: inspectionFault(Object(error), 'target').target_state };
    } catch (_) {
      return { valid: false, targetState: TARGET_STATE.UNSUPPORTED };
    }
  }
}

function futureReasonForState(state) {
  if (state === TARGET_STATE.MISSING_TARGET) return 'target_missing';
  if (state === TARGET_STATE.PERMISSION_DENIED) return 'permission_denied';
  if (state === TARGET_STATE.NOT_A_DIRECTORY) return 'not_a_directory';
  if (state === TARGET_STATE.SYMLINK_FAULT) return 'symlink_fault';
  if (state === TARGET_STATE.MALFORMED_STATS) return 'malformed_metrics';
  return 'capacity_unavailable';
}

function sampleFutureAllocation(targetPath, io, paths) {
  const observation = {
    targetPath,
    resolvedPath: null,
    targetState: TARGET_STATE.UNSUPPORTED,
    provisional: false,
    destinationReady: false,
    availableBytes: null,
    dev: null,
    identityKey: null,
    identityValid: false,
    shouldReverify: false,
    stable: false,
    changed: false,
    reasonCode: 'invalid_target_path'
  };
  if (typeof targetPath !== 'string' || !targetPath.trim()) return observation;
  let resolved;
  try { resolved = resolveCapacityProbePath(targetPath, io, paths); }
  catch (_) { return observation; }
  if (resolved.fault) {
    observation.targetState = resolved.fault.target_state;
    observation.reasonCode = futureReasonForState(resolved.fault.target_state);
    return observation;
  }
  observation.resolvedPath = resolved.probePath;
  observation.provisional = resolved.provisional;
  observation.destinationReady = !resolved.provisional;
  observation.shouldReverify = true;
  const identity = readFutureDirectoryIdentity(resolved.probePath, io);
  if (identity.valid) {
    observation.dev = identity.dev;
    observation.identityKey = identity.key;
    observation.identityValid = true;
  }
  let metrics;
  try { metrics = readCapacityMetrics(resolved.probePath, io); }
  catch (_) { metrics = { fault: { target_state: TARGET_STATE.UNSUPPORTED } }; }
  if (metrics.fault) {
    observation.targetState = metrics.fault.target_state;
    observation.reasonCode = futureReasonForState(metrics.fault.target_state);
  } else {
    observation.availableBytes = metrics.availableBytes;
    observation.targetState = identity.valid
      ? (resolved.provisional ? TARGET_STATE.MISSING_TARGET : TARGET_STATE.READY)
      : identity.targetState;
    observation.reasonCode = identity.valid
      ? (resolved.provisional ? 'provisional_target' : null)
      : 'directory_identity_unverified';
  }
  return observation;
}

function verifyFutureAllocation(observation, io, paths) {
  if (!observation.shouldReverify) return;
  let resolved;
  try { resolved = resolveCapacityProbePath(observation.targetPath, io, paths); }
  catch (_) { resolved = null; }
  let changed = !resolved || Boolean(resolved.fault) ||
    resolved.probePath !== observation.resolvedPath || resolved.provisional !== observation.provisional;
  let identity = null;
  if (!changed) {
    identity = readFutureDirectoryIdentity(resolved.probePath, io);
    if (observation.identityValid && (!identity.valid || identity.key !== observation.identityKey)) changed = true;
    if (!observation.identityValid && !identity.valid) changed = false;
  }
  if (changed) {
    observation.changed = true;
    observation.stable = false;
    observation.availableBytes = null;
    observation.reasonCode = 'observation_changed';
    if (resolved && resolved.fault) observation.targetState = resolved.fault.target_state;
    return;
  }
  observation.stable = observation.identityValid && Boolean(identity && identity.valid);
}

function peakMemberMinimum(phases) {
  const totals = new Map();
  for (const item of phases) {
    if (item.phase === null || item.minimum === null || !item.valid) continue;
    totals.set(item.phase, (totals.get(item.phase) || 0n) + item.minimum);
  }
  let peak = 0n;
  for (const total of totals.values()) if (total > peak) peak = total;
  return peak;
}

function futureMemberStatus(member, processIdentity) {
  const observation = member.observation;
  if (observation.changed || observation.availableBytes === null) return CAPACITY_STATUS.UNKNOWN;
  if (!observation.identityValid || !observation.stable || !member.idValid) return CAPACITY_STATUS.UNKNOWN;
  if (processIdentity !== PROCESS_IDENTITY.NON_ROOT || observation.provisional || !observation.destinationReady) {
    return CAPACITY_STATUS.ADVISORY;
  }
  if (member.peakMinimum > BigInt(observation.availableBytes)) return CAPACITY_STATUS.INSUFFICIENT;
  if (member.demandComplete && member.demandValid) return CAPACITY_STATUS.SUFFICIENT;
  return member.hasKnownDemand ? CAPACITY_STATUS.ADVISORY : CAPACITY_STATUS.UNKNOWN;
}

function futurePhaseTotals(members) {
  const phaseNames = [...new Set(members.flatMap(member => member.phases
    .filter(item => item.phase !== null && item.valid).map(item => item.phase)))].sort();
  const totals = [];
  for (const phase of phaseNames) {
    let minimum = 0n;
    let estimate = 0n;
    let estimateComplete = true;
    for (const member of members) {
      const demand = member.phases.find(item => item.phase === phase);
      if (!demand) continue;
      if (demand.minimum !== null && demand.valid) minimum += demand.minimum;
      if (demand.estimate === null || !demand.valid) estimateComplete = false;
      else estimate += demand.estimate;
    }
    totals.push({ phase, minimum, estimate: estimateComplete ? estimate : null });
  }
  return totals;
}

function buildFuturePools(members, processIdentity) {
  const grouped = new Map();
  const uncertainDevices = new Set();
  for (const member of members) {
    const observation = member.observation;
    const canPool = member.idValid && observation.stable && observation.identityValid &&
      !observation.provisional && observation.destinationReady && observation.availableBytes !== null &&
      processIdentity === PROCESS_IDENTITY.NON_ROOT;
    if (canPool) {
      const group = grouped.get(observation.dev) || [];
      group.push(member);
      grouped.set(observation.dev, group);
    } else if (observation.dev !== null) {
      uncertainDevices.add(observation.dev);
    }
  }
  const groups = [...grouped.values()].map(group => group.sort((a, b) => a.id.localeCompare(b.id)));
  groups.sort((a, b) => a.map(item => item.id).join('\u0000').localeCompare(b.map(item => item.id).join('\u0000')));
  const pools = [];
  for (const [index, group] of groups.entries()) {
    const readings = [...new Set(group.map(member => member.observation.availableBytes))];
    const readingsConsistent = readings.length === 1;
    const availableBytes = readingsConsistent ? readings[0] : null;
    const phaseTotals = futurePhaseTotals(group);
    const peakMinimum = phaseTotals.reduce((peak, item) => item.minimum > peak ? item.minimum : peak, 0n);
    const estimateComplete = phaseTotals.every(item => item.estimate !== null);
    const peakEstimate = estimateComplete
      ? phaseTotals.reduce((peak, item) => item.estimate > peak ? item.estimate : peak, 0n)
      : null;
    const incompleteTopology = uncertainDevices.has(group[0].observation.dev);
    const demandComplete = group.every(member => member.demandComplete && member.demandValid);
    let status = CAPACITY_STATUS.ADVISORY;
    if (readingsConsistent && availableBytes !== null) {
      if (peakMinimum > BigInt(availableBytes)) status = CAPACITY_STATUS.INSUFFICIENT;
      else if (demandComplete && !incompleteTopology) status = CAPACITY_STATUS.SUFFICIENT;
    }
    const id = `pool-${index + 1}`;
    for (const member of group) member.poolId = id;
    pools.push({
      id,
      status,
      members: group.map(member => member.id),
      filesystem_identity: 'verified_common_device',
      process_identity: processIdentity,
      capacity_readings: readingsConsistent ? 'consistent' : 'divergent',
      available_bytes: availableBytes,
      provisional_members_excluded: incompleteTopology,
      demand_complete: demandComplete && !incompleteTopology,
      phase_minimum_bytes: Object.fromEntries(phaseTotals.map(item => [item.phase, item.minimum.toString(10)])),
      phase_estimate_bytes: Object.fromEntries(phaseTotals.map(item => [item.phase,
        item.estimate === null ? null : item.estimate.toString(10)])),
      peak_minimum_bytes: peakMinimum.toString(10),
      peak_estimate_bytes: peakEstimate === null ? null : peakEstimate.toString(10)
    });
  }
  return pools;
}

function futureMemberOutput(member, processIdentity) {
  const observation = member.observation;
  const estimatesComplete = member.phases.length > 0 && member.phases.every(item => item.valid && item.estimate !== null);
  const peakEstimate = estimatesComplete
    ? member.phases.reduce((peak, item) => item.estimate > peak ? item.estimate : peak, 0n)
    : null;
  return {
    id: member.idValid ? member.id : null,
    status: member.status,
    process_identity: processIdentity,
    filesystem_identity: observation.identityValid && observation.stable ? 'verified_directory' : 'unverified',
    filesystem_grouping: member.poolId ? 'pooled' : 'unpooled',
    pool_id: member.poolId || null,
    target_state: observation.targetState,
    provisional: observation.provisional,
    destination_ready: observation.destinationReady,
    measurement_state: observation.changed ? 'changed' : (observation.stable ? 'verified' :
      (observation.shouldReverify ? 'unverified' : 'unavailable')),
    reason_code: observation.reasonCode || undefined,
    available_bytes: observation.availableBytes,
    minimum_bytes: member.peakMinimum.toString(10),
    estimate_bytes: peakEstimate === null ? null : peakEstimate.toString(10),
    demand_complete: member.demandComplete && member.demandValid,
    phase_demands: member.phases.map(item => ({
      phase: item.phase,
      kind: item.kind,
      minimum_bytes: item.minimum === null ? null : item.minimum.toString(10),
      estimate_bytes: item.estimate === null ? null : item.estimate.toString(10),
      demand_complete: item.complete
    }))
  };
}

function assessFutureAllocations(allocations, options = {}) {
  let customFs = fs;
  let customPath = path;
  let clock;
  let effectiveUid;
  try {
    if (options && Object.prototype.hasOwnProperty.call(options, 'fs')) customFs = options.fs;
    if (options && Object.prototype.hasOwnProperty.call(options, 'path')) customPath = options.path;
    clock = options?.clock;
    effectiveUid = options?.effectiveUid;
  } catch (_) {}
  const checkedAt = safeCapacityTimestamp(clock);
  const processIdentity = resolveProcessIdentity(effectiveUid);
  const empty = { status: CAPACITY_STATUS.UNKNOWN, checked_at: checkedAt, process_identity: processIdentity, members: [], pools: [] };
  if (!Array.isArray(allocations)) return empty;

  try {
    const ids = allocations.map(item => {
      try { return item && typeof item.id === 'string' && FUTURE_ALLOCATION_ID.test(item.id) ? item.id : null; }
      catch (_) { return null; }
    });
    const idCounts = new Map();
    for (const id of ids) if (id !== null) idCounts.set(id, (idCounts.get(id) || 0) + 1);
    const members = allocations.map((item, index) => {
      let targetPath;
      let phases;
      try {
        targetPath = item && item.targetPath;
        phases = normalizeFuturePhases(item && item.phases);
      } catch (_) {
        phases = { phases: [], valid: false, complete: false, hasKnownDemand: false };
      }
      const id = ids[index];
      const idValid = id !== null && idCounts.get(id) === 1;
      const observation = sampleFutureAllocation(targetPath, customFs, customPath);
      const member = {
        id,
        idValid,
        phases: phases.phases,
        demandValid: phases.valid,
        demandComplete: phases.complete,
        hasKnownDemand: phases.hasKnownDemand,
        observation,
        poolId: null
      };
      member.peakMinimum = peakMemberMinimum(member.phases);
      return member;
    });
    for (const member of members) verifyFutureAllocation(member.observation, customFs, customPath);
    for (const member of members) member.status = futureMemberStatus(member, processIdentity);
    const pools = buildFuturePools(members, processIdentity);
    const memberOutputs = members.map(member => futureMemberOutput(member, processIdentity));
    memberOutputs.sort((a, b) => (a.id || '').localeCompare(b.id || '') ||
      JSON.stringify(a).localeCompare(JSON.stringify(b)));
    const insufficient = members.some(member => member.status === CAPACITY_STATUS.INSUFFICIENT) ||
      pools.some(pool => pool.status === CAPACITY_STATUS.INSUFFICIENT);
    const sufficient = members.length > 0 && members.every(member => member.status === CAPACITY_STATUS.SUFFICIENT) &&
      pools.every(pool => pool.status === CAPACITY_STATUS.SUFFICIENT);
    const hasEvidence = members.some(member => member.observation.availableBytes !== null);
    return {
      status: insufficient ? CAPACITY_STATUS.INSUFFICIENT :
        (sufficient ? CAPACITY_STATUS.SUFFICIENT : (hasEvidence ? CAPACITY_STATUS.ADVISORY : CAPACITY_STATUS.UNKNOWN)),
      checked_at: checkedAt,
      process_identity: processIdentity,
      members: memberOutputs,
      pools
    };
  } catch (_) {
    return empty;
  }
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
  checkPhaseCapacity,
  assessFutureAllocations
};
