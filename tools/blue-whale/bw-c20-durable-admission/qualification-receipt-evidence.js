'use strict';

function number(value) {
  if (value === undefined || value === null || value === 'NOT_MEASURED') return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TypeError('Invalid measured numeric evidence');
  }
  return value;
}

function integer(value) {
  if (value === undefined || value === null || value === 'NOT_MEASURED') return null;
  const num = Number(value);
  if (!Number.isSafeInteger(num) || num < 0) {
    throw new TypeError('Invalid measured integer evidence');
  }
  return num;
}

function sanitizeSafeString(str) {
  if (typeof str !== 'string') {
    throw new TypeError(`Expected string value, got ${typeof str}`);
  }
  if (str.startsWith('/') || str.startsWith('\\') || str.includes(':\\') || str.includes(':/')) {
    throw new Error(`Path-bearing unsupported label rejected: ${str}`);
  }
  if (str.includes('SECRET') || str.includes('CANARY') || str.includes('GAIA_') || str.includes('.env')) {
    throw new Error('Credential or secret canary label rejected');
  }
  return str;
}

function ioSummary(raw, permitted = true) {
  if (!raw || typeof raw !== 'object') return null;
  const complete = permitted && raw.status === 'COMPLETE';
  const roles = {};
  for (const name of ['source', 'witness', 'sharedAuthorityDb', 'staging', 'metadata']) {
    const role = raw.buckets?.[name] || raw.roles?.[name];
    roles[name] = !role ? null : {
      readBytes: complete ? (role.readBytes !== undefined ? number(role.readBytes) : null) : null,
      writeBytes: complete ? (role.writeBytes !== undefined ? number(role.writeBytes) : null) : null,
      readCalls: role.readCalls !== undefined ? integer(role.readCalls) : (role.readsCount !== undefined ? integer(role.readsCount) : null),
      writeCalls: role.writeCalls !== undefined ? integer(role.writeCalls) : (role.writesCount !== undefined ? integer(role.writesCount) : null),
      metadataCalls: role.metadataCalls !== undefined ? integer(role.metadataCalls) : null
    };
  }
  return {
    status: complete ? 'COMPLETE' : raw.status === 'UNAVAILABLE' ? 'UNAVAILABLE' : 'INCOMPLETE',
    roles,
    otherReadsBytes: complete ? (raw.otherReadsBytes !== undefined ? number(raw.otherReadsBytes) : null) : null,
    otherWritesBytes: complete ? (raw.otherWritesBytes !== undefined ? number(raw.otherWritesBytes) : null) : null,
    lockingCalls: raw.lockingCalls !== undefined ? integer(raw.lockingCalls) : 0,
    syncCalls: raw.syncCalls !== undefined ? integer(raw.syncCalls) : 0,
    directoryCalls: raw.directoryCalls !== undefined ? integer(raw.directoryCalls) : 0,
    mappedCoordinationCount: raw.mappedCoordinationCount !== undefined ? integer(raw.mappedCoordinationCount) : 0,
    mappedCoordinationExtentBytes: raw.mappedCoordinationExtentBytes !== undefined ? number(raw.mappedCoordinationExtentBytes) : 0
  };
}

function summarizeDriverEnvelope(raw) {
  if (!raw) return null;
  return {
    elapsedMs: number(raw.elapsedMs),
    cpuUserMs: number(raw.cpuUserMs),
    cpuSystemMs: number(raw.cpuSystemMs),
    cumulativeMaxRssKb: number(raw.cumulativeMaxRssKb),
    scope: 'Driver/calibration/trace parsing/serialization; non-additive with enclosed worker wall time'
  };
}

function summarizeNativeWriterMeasurements(items = []) {
  if (!Array.isArray(items)) return [];
  return items.map(item => {
    const result = item.result;
    const complete = result?.workflowSuccess === true && result?.measurementStatus === 'COMPLETE';
    return {
      scale: number(item.scale),
      workflowSuccess: result?.workflowSuccess === true,
      measurementStatus: complete ? 'COMPLETE' : 'INCOMPLETE',
      rootTotals: ioSummary(result?.rootNodeOverall, complete),
      unassignedIo: ioSummary(result?.phaseAttributions?.unassigned, complete),
      phases: (result?.workerOutput?.phases || []).map(phase => ({
        phase: /^[a-z0-9-]+$/.test(phase.phase) ? phase.phase : (() => { throw new Error('Invalid native phase label'); })(),
        durationMs: number(phase.durationMs),
        cpuUserMs: number(phase.cpu?.userMs),
        cpuSystemMs: number(phase.cpu?.systemMs),
        cumulativeMaxRssKb: number(phase.memory?.cumulativeMaxRssKb),
        logicalHashInputBytes: number(phase.logical?.hashedBytes),
        io: ioSummary(phase.syscall, complete)
      })),
      nativeExecChildren: 'NOT_MEASURED: detached independent native publisher processes',
      auxiliaryFixtures: 'Low-watermark/incompatibility fixture I/O included in other, not principal authority bucket'
    };
  });
}

function summarizeSharedGroupEvidence(raw, permitted = true) {
  if (!raw || typeof raw !== 'object') return null;
  const groupId = sanitizeSafeString(raw.groupId);
  const scope = sanitizeSafeString(raw.scope || 'Whole reused-process group; non-additive with referenced trial marker windows');
  const complete = permitted && raw.rootNodeOverall?.status === 'COMPLETE' && raw.unassignedIo?.status === 'COMPLETE';

  let childGnuTime = null;
  const rawGnu = raw.childGnuTime;
  if (rawGnu && typeof rawGnu === 'object') {
    childGnuTime = {
      envelopeScope: 'group-non-additive',
      elapsed_s: number(rawGnu.elapsed_s ?? rawGnu.elapsedSeconds),
      user_cpu_s: number(rawGnu.user_cpu_s ?? rawGnu.userSeconds),
      sys_cpu_s: number(rawGnu.sys_cpu_s ?? rawGnu.systemSeconds),
      max_rss_kb: integer(rawGnu.max_rss_kb ?? rawGnu.maxRssKb)
    };
  }

  return {
    groupId,
    scope,
    rootNodeOverall: ioSummary(raw.rootNodeOverall, complete),
    unassignedIo: ioSummary(raw.unassignedIo, complete),
    childGnuTime
  };
}

function collectSharedGroups(trials) {
  if (!Array.isArray(trials)) return [];
  const groupsMap = new Map();
  const canonicalFingerprints = new Map();

  for (const trial of trials) {
    const res = trial?.result;
    const rawGroup = res?.sharedGroupEvidence;
    if (!rawGroup) continue;

    const trialGroupId = trial.groupId || res.groupId;
    if (rawGroup.groupId && trialGroupId && rawGroup.groupId !== trialGroupId) {
      throw new Error(`Conflict rejected: sharedGroupEvidence.groupId (${rawGroup.groupId}) does not match trial groupId (${trialGroupId})`);
    }
    if (res.groupId && trial.groupId && res.groupId !== trial.groupId) {
      throw new Error(`Conflict rejected: res.groupId (${res.groupId}) does not match trial.groupId (${trial.groupId})`);
    }

    const groupId = sanitizeSafeString(rawGroup.groupId || trialGroupId);
    const complete = res.workflowSuccess === true && res.measurementStatus === 'COMPLETE';
    const summarized = summarizeSharedGroupEvidence(rawGroup, complete);

    // Compute canonical fingerprint of numeric + scope fields to detect contradictory payloads
    const fingerprint = JSON.stringify({
      groupId: summarized.groupId,
      scope: summarized.scope,
      rootNodeOverall: summarized.rootNodeOverall,
      unassignedIo: summarized.unassignedIo,
      childGnuTime: summarized.childGnuTime
    });

    if (canonicalFingerprints.has(groupId)) {
      if (canonicalFingerprints.get(groupId) !== fingerprint) {
        throw new Error(`Contradictory different sharedGroupEvidence payload detected for groupId: ${groupId}`);
      }
    } else {
      canonicalFingerprints.set(groupId, fingerprint);
      groupsMap.set(groupId, summarized);
    }
  }

  return Array.from(groupsMap.values());
}

module.exports = {
  number,
  integer,
  sanitizeSafeString,
  ioSummary,
  summarizeDriverEnvelope,
  summarizeNativeWriterMeasurements,
  summarizeSharedGroupEvidence,
  collectSharedGroups
};
