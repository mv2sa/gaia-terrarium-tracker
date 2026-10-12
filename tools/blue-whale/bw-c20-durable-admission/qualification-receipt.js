'use strict';
const { ioSummary, summarizeDriverEnvelope, summarizeNativeWriterMeasurements, collectSharedGroups } = require('./qualification-receipt-evidence');

const FORMAT_RECEIPT = 'bw-c20-writer-boundary-cost-qualification-receipt';
const FORMAT_VERSION = 1;

const VALID_CONDITIONS = Object.freeze(new Set(['fresh-process', 'reused-process']));
const VALID_WORKLOADS = Object.freeze(new Set(['fixed-change', 'idle']));
const VALID_MEASUREMENT_STATUSES = Object.freeze(new Set(['COMPLETE', 'INCOMPLETE']));

const ALLOWED_ROLE_NAMES = Object.freeze([
  'source',
  'witness',
  'sharedAuthorityDb',
  'staging',
  'metadata'
]);

const ALLOWED_ENGINES = Object.freeze(new Set(['restic', 'borg']));

function assertSafeHex(val, name, minLen = 40, maxLen = 64) {
  if (typeof val !== 'string' || !new RegExp(`^[0-9a-f]{${minLen},${maxLen}}$`).test(val)) {
    throw new TypeError(`Invalid ${name}: must be a lowercase hex string between ${minLen} and ${maxLen} characters`);
  }
  return val;
}

function assertSafeTimestamp(val, name) {
  if (typeof val !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(val)) {
    throw new TypeError(`Invalid ${name}: must be an ISO 8601 UTC instant string`);
  }
  const parsed = Date.parse(val);
  if (!Number.isFinite(parsed)) {
    throw new TypeError(`Invalid ${name}: unparseable timestamp`);
  }
  return val;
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

function parseFiniteNonNegative(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'number') {
    if (!Number.isFinite(val) || Number.isNaN(val) || val < 0) {
      throw new RangeError(`Expected finite non-negative number, got ${val}`);
    }
    return val;
  }
  if (typeof val === 'string' && /^\d+(?:\.\d+)?$/.test(val)) {
    const num = Number(val);
    if (!Number.isFinite(num) || num < 0) {
      throw new RangeError(`Expected finite non-negative number, got ${val}`);
    }
    return num;
  }
  throw new TypeError(`Expected finite numeric scalar, got ${typeof val}`);
}

function parseFiniteInteger(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'number' && Number.isNaN(val)) {
    throw new RangeError('NaN is invalid for integer field');
  }
  const num = Number(val);
  if (!Number.isSafeInteger(num) || num < 0) {
    throw new RangeError(`Expected non-negative integer, got ${val}`);
  }
  return num;
}

function extractObservedCalibration(trials) {
  if (!Array.isArray(trials)) return null;
  for (const trial of trials) {
    const output = trial?.result?.workerOutput;
    const candidates = [
      output?.meterSnapshot?.calibration,
      output?.scaleResult?.metrics?.calibrationDetails,
      output?.calibration,
      output?.fixtureDetails?.calibration,
      output?.runnerOptions?.calibration
    ];
    for (const c of candidates) {
      if (c && typeof c === 'object') {
        const reads = c.measuredReads ?? c.measuredBytes;
        if (reads === 42 && (c.status === 'COMPLETE' || c.ok === true)) {
          return {
            measuredBytes: 42,
            status: 'COMPLETE',
            calibrated: true
          };
        }
      }
    }
    if (output?.scaleResult?.metrics?.calibrationBytes === 42) {
      return {
        measuredBytes: 42,
        status: 'COMPLETE',
        calibrated: true
      };
    }
  }
  return null;
}

function extractNativePublicationsEvidence(trials) {
  if (!Array.isArray(trials)) return [];
  const publications = [];
  for (const trial of trials) {
    const scaleRes = trial?.result?.workerOutput?.scaleResult;
    if (scaleRes) {
      const scale = parseFiniteInteger(scaleRes.scale);
      const cuts = parseFiniteInteger(scaleRes.cuts);
      const publishedCount = parseFiniteInteger(scaleRes.publishedCount);
      const retentions = Array.isArray(scaleRes.multiCutRetentions)
        ? scaleRes.multiCutRetentions.map(item => {
            const rawEngine = item.engine || 'unknown';
            if (!ALLOWED_ENGINES.has(rawEngine)) {
              throw new Error(`Invalid engine name: ${rawEngine}. Expected 'restic' or 'borg'.`);
            }
            return {
              engine: rawEngine,
              verified: Boolean(item.verified || item.oracleVerification?.matched)
            };
          })
        : [];

      const nativePointEvidence = Array.isArray(scaleRes.nativePointEvidence)
        ? scaleRes.nativePointEvidence.map(p => ({
            cutOrdinal: parseFiniteInteger(p.cutOrdinal),
            engines: Array.isArray(p.engines) ? p.engines.filter(e => ALLOWED_ENGINES.has(e)) : [],
            sourceCompared: Boolean(p.sourceCompared)
          }))
        : null;

      let verificationStatus = 'NOT_MEASURED';
      if (retentions.length > 0) {
        const hasRestic = retentions.some(r => r.engine === 'restic' && r.verified);
        const hasBorg = retentions.some(r => r.engine === 'borg' && r.verified);
        const allVerified = retentions.every(r => r.verified);
        if (hasRestic && hasBorg && allVerified) {
          verificationStatus = 'PASS';
        } else {
          verificationStatus = 'FAIL';
        }
      }

      publications.push({
        scale,
        cuts,
        publishedCount,
        verificationStatus,
        retentions,
        ...(nativePointEvidence ? { nativePointEvidence } : {})
      });
    }
  }
  return publications;
}

function summarizeRoleBuckets(buckets, measurementComplete) {
  if (!measurementComplete || !buckets || typeof buckets !== 'object') {
    return null;
  }
  const summary = {};
  for (const role of ALLOWED_ROLE_NAMES) {
    const b = buckets[role];
    if (b && typeof b === 'object') {
      summary[role] = {
        readBytes: b.readBytes !== undefined ? parseFiniteNonNegative(b.readBytes) : null,
        writeBytes: b.writeBytes !== undefined ? parseFiniteNonNegative(b.writeBytes) : null,
        readCalls: b.readCalls !== undefined
          ? parseFiniteInteger(b.readCalls)
          : (b.readsCount !== undefined ? parseFiniteInteger(b.readsCount) : null),
        writeCalls: b.writeCalls !== undefined
          ? parseFiniteInteger(b.writeCalls)
          : (b.writesCount !== undefined ? parseFiniteInteger(b.writesCount) : null),
        metadataCalls: b.metadataCalls !== undefined ? parseFiniteInteger(b.metadataCalls) : null
      };
    } else {
      // Missing role bucket returns null, not 0
      summary[role] = null;
    }
  }
  return summary;
}

function summarizePhase(phaseRecord, measurementComplete) {
  if (!phaseRecord || typeof phaseRecord !== 'object') {
    throw new TypeError('Invalid phase record');
  }

  const phaseName = sanitizeSafeString(phaseRecord.phase || phaseRecord.name || 'unnamed');
  const category = sanitizeSafeString(phaseRecord.category || phaseName);
  const occurrenceIndex = parseFiniteInteger(phaseRecord.occurrenceIndex ?? 0);
  const durationMs = parseFiniteNonNegative(phaseRecord.durationMs);

  // Read actual nested cpu fields from CURRENTQualificationMeter, supporting legacy flat aliases
  const cpuUserMs = parseFiniteNonNegative(phaseRecord.cpu?.userMs ?? phaseRecord.cpuUserMs);
  const cpuSystemMs = parseFiniteNonNegative(phaseRecord.cpu?.systemMs ?? phaseRecord.cpuSystemMs);
  const cpu = (cpuUserMs !== null || cpuSystemMs !== null)
    ? { userMs: cpuUserMs, systemMs: cpuSystemMs }
    : null;

  // Read actual nested memory fields
  const cumulativeMaxRssKb = parseFiniteNonNegative(
    phaseRecord.memory?.cumulativeMaxRssKb ?? phaseRecord.cumulativeRss ?? phaseRecord.rusageMaxRss
  );
  const memory = cumulativeMaxRssKb !== null
    ? {
        cumulativeMaxRssKb,
        note: typeof phaseRecord.memory?.note === 'string' ? sanitizeSafeString(phaseRecord.memory.note) : null
      }
    : null;

  // Read actual nested logical bytes (hashInput separated from syscalls)
  const logicalBytes = parseFiniteNonNegative(phaseRecord.logical?.bytes ?? phaseRecord.logicalBytes);
  const hashedBytes = parseFiniteNonNegative(phaseRecord.logical?.hashedBytes);
  const logical = (logicalBytes !== null || hashedBytes !== null)
    ? {
        bytes: logicalBytes,
        hashedBytes,
        attribution: typeof phaseRecord.logical?.attribution === 'string'
          ? sanitizeSafeString(phaseRecord.logical.attribution)
          : null
      }
    : null;

  const rawSys = phaseRecord.syscall || {};
  const syscallStatus = measurementComplete && rawSys.status === 'COMPLETE' ? 'COMPLETE' : 'INCOMPLETE';

  let roles = null;
  let sourceReadsBytes = null;
  let witnessReadsBytes = null;
  let sharedAuthorityDbReadsBytes = null;
  let stagingWritesBytes = null;
  let stagingReadsBytes = null;

  if (syscallStatus === 'COMPLETE') {
    roles = summarizeRoleBuckets(rawSys.roles, true);
    sourceReadsBytes = rawSys.sourceReadsBytes !== undefined
      ? parseFiniteNonNegative(rawSys.sourceReadsBytes)
      : null;
    witnessReadsBytes = rawSys.witnessReadsBytes !== undefined
      ? parseFiniteNonNegative(rawSys.witnessReadsBytes)
      : null;
    sharedAuthorityDbReadsBytes = rawSys.sharedAuthorityDbReadsBytes !== undefined
      ? parseFiniteNonNegative(rawSys.sharedAuthorityDbReadsBytes)
      : null;
    stagingWritesBytes = rawSys.stagingWritesBytes !== undefined
      ? parseFiniteNonNegative(rawSys.stagingWritesBytes)
      : null;
    stagingReadsBytes = rawSys.stagingReadsBytes !== undefined
      ? parseFiniteNonNegative(rawSys.stagingReadsBytes)
      : null;
  }

  const metadataCalls = {
    lockingCalls: parseFiniteInteger(rawSys.lockingCalls ?? 0),
    syncCalls: parseFiniteInteger(rawSys.syncCalls ?? 0),
    directoryCalls: parseFiniteInteger(rawSys.directoryCalls ?? 0),
    mappedCoordinationCount: parseFiniteInteger(rawSys.mappedCoordinationCount ?? 0)
  };

  // Safe metadata
  const rawMeta = phaseRecord.metadata;
  let metadata = null;
  if (rawMeta && typeof rawMeta === 'object') {
    const rawEngine = rawMeta.engine;
    if (rawEngine && !ALLOWED_ENGINES.has(rawEngine)) {
      throw new Error(`Invalid phase engine: ${rawEngine}`);
    }
    metadata = {
      trialId: typeof rawMeta.trialId === 'string' ? sanitizeSafeString(rawMeta.trialId) : null,
      engine: rawEngine || null,
      cutOrdinal: rawMeta.cutOrdinal === 'cut-1-after-cut-2' ? rawMeta.cutOrdinal
        : rawMeta.cutOrdinal !== undefined ? parseFiniteInteger(rawMeta.cutOrdinal) : null,
      isNoChangeCut: typeof rawMeta.isNoChangeCut === 'boolean' ? rawMeta.isNoChangeCut : null
    };
  }

  return {
    phase: phaseName,
    category,
    occurrenceIndex,
    durationMs,
    cpu,
    memory,
    logical,
    syscall: {
      status: syscallStatus,
      roles,
      sourceReadsBytes,
      witnessReadsBytes,
      sharedAuthorityDbReadsBytes,
      stagingWritesBytes,
      stagingReadsBytes,
      metadataCalls
    },
    ...(metadata ? { metadata } : {})
  };
}

function summarizeTrial(trial) {
  if (!trial || typeof trial !== 'object') {
    throw new TypeError('Trial must be an object');
  }

  const scale = parseFiniteInteger(trial.scale);
  if (!scale || scale <= 0) {
    throw new RangeError(`Trial scale must be a positive integer, got ${trial.scale}`);
  }

  const condition = trial.condition;
  if (!VALID_CONDITIONS.has(condition)) {
    throw new TypeError(`Invalid trial condition: ${condition}`);
  }

  const repeat = parseFiniteInteger(trial.repeat ?? 0);

  const workload = trial.workload;
  if (!VALID_WORKLOADS.has(workload)) {
    throw new TypeError(`Invalid trial workload: ${workload}`);
  }

  const res = trial.result || {};
  const workflowSuccess = Boolean(res.workflowSuccess);
  const measurementStatus = VALID_MEASUREMENT_STATUSES.has(res.measurementStatus)
    ? res.measurementStatus
    : 'INCOMPLETE';

  const isComplete = workflowSuccess && measurementStatus === 'COMPLETE';

  const isReused = trial.condition === 'reused-process' || Boolean(res.groupId || trial.groupId);
  let groupId = null;
  let ioScope = null;
  let groupEvidenceRef = null;

  if (isReused) {
    const rawGroup = res.sharedGroupEvidence;
    const trialGroupId = trial.groupId || res.groupId;

    if (!trialGroupId && !rawGroup?.groupId) {
      throw new Error('Reused-process trial requires non-empty canonical groupId and sharedGroupEvidence');
    }
    if (!rawGroup || typeof rawGroup !== 'object') {
      throw new Error('Reused-process trial requires non-empty canonical groupId and sharedGroupEvidence');
    }

    if (rawGroup.groupId && trialGroupId && rawGroup.groupId !== trialGroupId) {
      throw new Error(`Conflict rejected: sharedGroupEvidence.groupId (${rawGroup.groupId}) does not match trial groupId (${trialGroupId})`);
    }
    if (res.groupId && trial.groupId && res.groupId !== trial.groupId) {
      throw new Error(`Conflict rejected: res.groupId (${res.groupId}) does not match trial.groupId (${trial.groupId})`);
    }

    groupId = sanitizeSafeString(rawGroup.groupId || trialGroupId);
    if (!groupId) {
      throw new Error('Reused-process trial requires non-empty canonical groupId');
    }

    ioScope = sanitizeSafeString(res.ioScope || rawGroup.scope || 'Trial marker windows only; shared startup/unassigned belongs to the group envelope');
    groupEvidenceRef = groupId;
  } else {
    ioScope = res.ioScope ? sanitizeSafeString(res.ioScope) : 'Standalone fresh process';
  }

  // Read actual GNU time fields from oldsource meter: { elapsed_s, user_cpu_s, sys_cpu_s, max_rss_kb }
  let childGnuTime = null;
  const rawGnu = res.childGnuTime;
  if (rawGnu && typeof rawGnu === 'object') {
    childGnuTime = {
      envelopeScope: isReused ? 'shared-group-referenced-non-additive' : 'standalone-process',
      ...(isReused ? { groupId } : {}),
      elapsed_s: parseFiniteNonNegative(rawGnu.elapsed_s ?? rawGnu.elapsedSeconds),
      user_cpu_s: parseFiniteNonNegative(rawGnu.user_cpu_s ?? rawGnu.userSeconds),
      sys_cpu_s: parseFiniteNonNegative(rawGnu.sys_cpu_s ?? rawGnu.systemSeconds),
      max_rss_kb: parseFiniteInteger(rawGnu.max_rss_kb ?? rawGnu.maxRssKb)
    };
  }

  // Phases
  const rawPhases = Array.isArray(res.phases)
    ? res.phases
    : (Array.isArray(res.workerOutput?.phases) ? res.workerOutput.phases : []);

  const phases = rawPhases.map(ph => summarizePhase(ph, isComplete));

  // Actual EngineTraceMeasurements shape
  const rawEngineTrace = res.workerOutput?.scaleResult?.metrics?.engineTraceMeasurements;
  const engineTrace = Array.isArray(rawEngineTrace)
    ? rawEngineTrace.map(item => {
        const rawEngine = item.engine || 'unknown';
        if (!ALLOWED_ENGINES.has(rawEngine)) {
          throw new Error(`Invalid engine in trace: ${rawEngine}`);
        }
        const op = item.operation;
        if (op && !['backup', 'readback'].includes(op)) {
          throw new Error(`Invalid engine trace operation: ${op}`);
        }
        return {
          engine: rawEngine,
          modality: sanitizeSafeString(item.modality || 'native'),
          snapshotTag: sanitizeSafeString(item.snapshotTag || ''),
          operation: op || 'backup',
          time: item.time && typeof item.time === 'object'
            ? {
                elapsed_s: parseFiniteNonNegative(item.time.elapsed_s ?? item.time.elapsedSeconds),
                user_cpu_s: parseFiniteNonNegative(item.time.user_cpu_s ?? item.time.userSeconds),
                sys_cpu_s: parseFiniteNonNegative(item.time.sys_cpu_s ?? item.time.systemSeconds),
                max_rss_kb: parseFiniteInteger(item.time.max_rss_kb ?? item.time.maxRssKb)
              }
            : (item.timeMs !== undefined ? { timeMs: parseFiniteNonNegative(item.timeMs) } : null),
          syscall: item.syscall && typeof item.syscall === 'object'
            ? {
                status: ['COMPLETE', 'INCOMPLETE', 'UNAVAILABLE', 'NOT_MEASURED'].includes(item.syscall.status) ? item.syscall.status : 'NOT_MEASURED',
                source_reads_bytes: parseFiniteNonNegative(item.syscall.source_reads_bytes ?? item.syscall.sourceReadsBytes),
                staging_reads_bytes: parseFiniteNonNegative(item.syscall.staging_reads_bytes ?? item.syscall.stagingReadsBytes),
                staging_writes_bytes: parseFiniteNonNegative(item.syscall.staging_writes_bytes ?? item.syscall.stagingWritesBytes)
              }
            : null
        };
      })
    : [];

  return {
    scale,
    condition,
    repeat,
    workload,
    workflowSuccess,
    measurementStatus,
    groupId,
    ioScope,
    groupEvidenceRef,
    childGnuTime,
    rootTotals: ioSummary(res.rootNodeOverall, isComplete),
    unassignedIo: isReused ? null : ioSummary(res.phaseAttributions?.unassigned, isComplete),
    phases,
    engineTrace
  };
}

function summarizeCoordinatorRefusal(rawRefusal) {
  if (!rawRefusal || typeof rawRefusal !== 'object') {
    return null;
  }
  const keys = Object.keys(rawRefusal);
  if (keys.length === 0) {
    return {
      status: 'UNKNOWN',
      refused: [],
      downstreamCalls: null,
      sealCreated: null,
      publicationCreated: null,
      positiveNativeAdmission: 'UNMET/HELD'
    };
  }

  const rawStatus = typeof rawRefusal.status === 'string' ? rawRefusal.status.trim() : 'UNKNOWN';
  const refused = Array.isArray(rawRefusal.refused)
    ? rawRefusal.refused.map(r => (typeof r === 'string' ? sanitizeSafeString(r) : '')).filter(Boolean)
    : [];
  const downstreamCalls = (rawRefusal.downstreamCalls !== undefined && rawRefusal.downstreamCalls !== null)
    ? parseFiniteInteger(rawRefusal.downstreamCalls)
    : null;
  const sealCreated = typeof rawRefusal.sealCreated === 'boolean' ? rawRefusal.sealCreated : null;
  const publicationCreated = typeof rawRefusal.publicationCreated === 'boolean' ? rawRefusal.publicationCreated : null;

  // Only explicit PASS + positive refusal (non-empty refused) + zero downstream (downstreamCalls === 0, sealCreated === false, publicationCreated === false) can PASS
  const canPass = rawStatus === 'PASS' &&
    refused.length > 0 &&
    downstreamCalls === 0 &&
    sealCreated === false &&
    publicationCreated === false;

  const status = canPass
    ? 'PASS'
    : (rawStatus === 'PASS' ? 'UNKNOWN' : (['FAIL', 'NOT_MEASURED', 'UNKNOWN'].includes(rawStatus) ? rawStatus : 'UNKNOWN'));

  return {
    status,
    refused,
    downstreamCalls,
    sealCreated,
    publicationCreated,
    positiveNativeAdmission: rawRefusal.positiveNativeAdmission === 'UNMET/HELD'
      ? 'UNMET/HELD'
      : (typeof rawRefusal.positiveNativeAdmission === 'string' ? sanitizeSafeString(rawRefusal.positiveNativeAdmission) : 'UNMET/HELD')
  };
}

function summarizeNativeSummary(nativeSummary) {
  if (!nativeSummary || typeof nativeSummary !== 'object') {
    throw new TypeError('nativeSummary object is required');
  }

  // Model matrix must NOT be invented if absent
  const matrix = nativeSummary.supportedModelMatrix;
  if (!matrix || typeof matrix !== 'object') {
    throw new TypeError('nativeSummary.supportedModelMatrix is required and cannot be omitted or invented');
  }
  const supportedModelMatrix = {
    total: parseFiniteInteger(matrix.total),
    active: parseFiniteInteger(matrix.active),
    blocked: parseFiniteInteger(matrix.blocked),
    dropped: parseFiniteInteger(matrix.dropped)
  };

  const scalesEvaluated = Array.isArray(nativeSummary.scalesEvaluated)
    ? nativeSummary.scalesEvaluated.map(parseFiniteInteger)
    : [];

  const rawEvidence = Array.isArray(nativeSummary.scaleEvidence)
    ? nativeSummary.scaleEvidence
    : [];

  // Parse top-level refusal evidence if present
  const topRefusal = summarizeCoordinatorRefusal(nativeSummary.actualCoordinatorRefusal);

  const scaleEvidence = rawEvidence.map(item => {
    const scaleRefusal = summarizeCoordinatorRefusal(
      item.workflows?.negativeCuts?.actualCoordinatorRefusal
    );

    const rawNegativeBlockedCut = item.disposition?.negativeBlockedCut;
    const refusalPassed = scaleRefusal &&
      scaleRefusal.status === 'PASS' &&
      scaleRefusal.refused.length > 0 &&
      scaleRefusal.downstreamCalls === 0 &&
      scaleRefusal.sealCreated === false &&
      scaleRefusal.publicationCreated === false;

    // per-scale negativeBlockedCut ENFORCED only explicit raw ENFORCED PLUS actual observed refusal status PASS, nonempty refused[], downstreamCalls ===0, sealCreated ===false/publicationCreated===false; otherwise UNKNOWN/NOT_MEASURED
    const negativeBlockedCut = (rawNegativeBlockedCut === 'ENFORCED' && refusalPassed)
      ? 'ENFORCED'
      : (rawNegativeBlockedCut === 'NOT_MEASURED' ? 'NOT_MEASURED' : 'UNKNOWN');

    return {
      scale: parseFiniteInteger(item.scale),
      success: Boolean(item.success),
      workflows: {
        ingest: {
          status: sanitizeSafeString(item.workflows?.ingest?.status || 'UNKNOWN'),
          checkpointsCount: parseFiniteInteger(item.workflows?.ingest?.checkpointsCount ?? 0)
        },
        assignment: {
          status: sanitizeSafeString(item.workflows?.assignment?.status || 'UNKNOWN'),
          checkpointsCount: parseFiniteInteger(item.workflows?.assignment?.checkpointsCount ?? 0)
        },
        concurrency: {
          status: sanitizeSafeString(item.workflows?.concurrency?.status || 'UNKNOWN'),
          processesSpawned: parseFiniteInteger(item.workflows?.concurrency?.processesSpawned ?? 0)
        },
        sigkill: {
          status: sanitizeSafeString(item.workflows?.sigkill?.status || 'UNKNOWN'),
          signal: item.workflows?.sigkill?.signal ? sanitizeSafeString(item.workflows.sigkill.signal) : null
        },
        incompatibility: {
          incompatibilityProven: Boolean(item.workflows?.incompatibility?.incompatibilityProven)
        },
        negativeCuts: {
          status: sanitizeSafeString(item.workflows?.negativeCuts?.status || 'UNKNOWN'),
          checksCount: parseFiniteInteger(item.workflows?.negativeCuts?.checksCount ?? 0)
        },
        fileCohorts: {
          functionalSuccess: Boolean(item.workflows?.fileCohorts?.functionalSuccess),
          admissionDispositions: {
            N: sanitizeSafeString(item.workflows?.fileCohorts?.admissionDispositions?.N || 'BLOCKED'),
            T: sanitizeSafeString(item.workflows?.fileCohorts?.admissionDispositions?.T || 'BLOCKED'),
            R: sanitizeSafeString(item.workflows?.fileCohorts?.admissionDispositions?.R || 'BLOCKED')
          },
          missingContractsCount: parseFiniteInteger(item.workflows?.fileCohorts?.missingContractsCount ?? 0)
        }
      },
      disposition: {
        rootA: sanitizeSafeString(item.disposition?.rootA || 'BLOCKED'),
        reason: sanitizeSafeString(item.disposition?.reason || 'PRISTINE_NATIVE_SCHEMA_FINGERPRINT_IMMUTABLE'),
        positiveAdmittedCut: item.disposition?.positiveAdmittedCut === 'UNMET/HELD'
          ? 'UNMET/HELD'
          : sanitizeSafeString(item.disposition?.positiveAdmittedCut || 'UNMET/HELD'),
        negativeBlockedCut
      }
    };
  });

  // Top disposition derives ALL scale evidence, never hardcoded
  const hasScales = scaleEvidence.length > 0;
  const allRootABlocked = hasScales && scaleEvidence.every(s => s.disposition.rootA === 'BLOCKED');
  const allPositiveUnmet = hasScales && scaleEvidence.every(s => s.disposition.positiveAdmittedCut === 'UNMET/HELD');
  const allNegativeEnforced = hasScales && scaleEvidence.every(s => s.disposition.negativeBlockedCut === 'ENFORCED');

  const topDisposition = {
    rootA: allRootABlocked ? 'BLOCKED' : 'UNKNOWN',
    positiveAdmittedCut: allPositiveUnmet ? 'UNMET/HELD' : 'UNKNOWN',
    negativeBlockedCut: allNegativeEnforced ? 'ENFORCED' : 'UNKNOWN'
  };

  const actualCoordinatorRefusal = topRefusal || (scaleEvidence[0] ? summarizeCoordinatorRefusal(
    rawEvidence[0]?.workflows?.negativeCuts?.actualCoordinatorRefusal
  ) : null);

  return {
    nature: sanitizeSafeString(nativeSummary.nature || 'bounded-native-qualification-evidence'),
    scalesEvaluated,
    scaleEvidence,
    disposition: topDisposition,
    supportedModelMatrix,
    ...(actualCoordinatorRefusal ? { actualCoordinatorRefusal } : {})
  };
}

function deriveRootTraceComplete(trials) {
  if (!Array.isArray(trials) || trials.length === 0) {
    return false;
  }
  for (const trial of trials) {
    const res = trial?.result;
    if (!res) return false;
    if (res.workflowSuccess !== true) return false;
    if (res.measurementStatus !== 'COMPLETE') return false;
    if (!res.rootNodeOverall || res.rootNodeOverall.status !== 'COMPLETE') return false;

    // For reused-process trial, require non-empty matching groupId and complete sharedGroupEvidence
    if (trial.condition === 'reused-process' || res.groupId || trial.groupId) {
      const trialGroupId = trial.groupId || res.groupId;
      const rawGroup = res.sharedGroupEvidence;
      if (!trialGroupId || !rawGroup || !rawGroup.groupId) {
        return false;
      }
      if (rawGroup.groupId !== trialGroupId) {
        return false;
      }
      if (!rawGroup.rootNodeOverall || rawGroup.rootNodeOverall.status !== 'COMPLETE') {
        return false;
      }
      if (!rawGroup.unassignedIo || rawGroup.unassignedIo.status !== 'COMPLETE') {
        return false;
      }
    }

    const phases = Array.isArray(res.phases)
      ? res.phases
      : (Array.isArray(res.workerOutput?.phases) ? res.workerOutput.phases : []);
    if (phases.length === 0) return false;

    for (const ph of phases) {
      if (!ph || typeof ph !== 'object') return false;
      if (!ph.syscall || ph.syscall.status !== 'COMPLETE') return false;
    }
  }
  return true;
}

function buildQualificationReceipt({
  baseCommit,
  harnessDigest,
  capturedAt,
  nativeSummary,
  trials,
  nativeWriterMeasurements = [],
  parentEnvelope = null
}) {
  const safeBaseCommit = assertSafeHex(baseCommit, 'baseCommit', 40, 64);
  const safeHarnessDigest = assertSafeHex(harnessDigest, 'harnessDigest', 64, 64);
  const safeCapturedAt = assertSafeTimestamp(capturedAt, 'capturedAt');

  if (!Array.isArray(trials)) {
    throw new TypeError('trials must be an array');
  }

  const safeNativeSummary = summarizeNativeSummary(nativeSummary);
  const observedCalibration = extractObservedCalibration(trials);
  const nativePublications = extractNativePublicationsEvidence(trials);
  const summarizedTrials = trials.map(summarizeTrial);
  const sharedGroups = collectSharedGroups(trials);
  const groupIds = new Set(sharedGroups.map(g => g.groupId));

  // Ensure receipt builder explicitly checks trial.refs array matches dedupgroups before success
  for (const t of summarizedTrials) {
    if (t.condition === 'reused-process' || t.groupEvidenceRef) {
      if (!t.groupEvidenceRef || !groupIds.has(t.groupEvidenceRef)) {
        throw new Error(`Missing or unresolved groupEvidenceRef "${t.groupEvidenceRef}" in sharedGroups`);
      }
    }
  }

  // Derive rootTraceComplete dynamically from non-empty, genuinely complete evidence
  const rootTraceComplete = deriveRootTraceComplete(trials);

  const topClaim = {
    rootTraceComplete,
    wholeWorkflowStatus: 'INCOMPLETE',
    policyStatus: 'HELD'
  };

  const disclosures = {
    defaultRuntime: 'NOT_MEASURED',
    physicalSource: 'NOT_MEASURED',
    namespaceChildCpuRss: 'NOT_MEASURED',
    witnessOverhead: 'NOT_SEPARATELY_MEASURED',
    wholeWorkflowCompleteness: 'INCOMPLETE',
    scalingInvariants: 'NOT_CLAIMED',
    datasetContext: 'TINY_GENERATED_DATAFRAMES',
    ownerFRecommendation: 'HELD',
    passFailDerivation: 'OBSERVED_CHECKS_ONLY'
  };

  return {
    format: FORMAT_RECEIPT,
    version: FORMAT_VERSION,
    metadata: {
      baseCommit: safeBaseCommit,
      harnessDigest: safeHarnessDigest,
      capturedAt: safeCapturedAt,
      topClaim
    },
    nativeSummary: safeNativeSummary,
    observedCalibration,
    nativePublications,
    trials: summarizedTrials,
    sharedGroups,
    nativeWriterMeasurements: summarizeNativeWriterMeasurements(nativeWriterMeasurements),
    parentEnvelope: summarizeDriverEnvelope(parentEnvelope),
    disclosures
  };
}

module.exports = {
  FORMAT_RECEIPT,
  FORMAT_VERSION,
  buildQualificationReceipt,
  summarizeTrial,
  summarizePhase,
  extractObservedCalibration,
  extractNativePublicationsEvidence,
  deriveRootTraceComplete
};
