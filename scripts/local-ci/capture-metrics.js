'use strict';

const CANDIDATE_PHASES = Object.freeze(['sourceBefore', 'toolset', 'sourceAfter']);
const TOOLSET_PHASES = Object.freeze(['discovery', 'preliminaryFingerprint', 'nativeClosure',
  'combinedFingerprint', 'driftVerification']);
const ADMISSION_PHASES = Object.freeze({
  admission: Object.freeze(['initialCandidate', 'publicationCandidate', 'evidenceFenceCandidate']),
  verification: Object.freeze(['freshCandidate', 'outgoingFenceCandidate'])
});
const SOURCE_PHASES = Object.freeze(['sourceBefore', 'sourceAfter']);
const INSPECTION_PHASES = Object.freeze(['discovery', 'preliminaryFingerprint', 'nativeClosure',
  'combinedFingerprint', 'driftVerification']);
const DEFAULT_CLOCK = () => process.hrtime.bigint();
const PHASE_STATUSES = new Set(['not-started', 'running', 'completed', 'failed', 'unknown']);
const TIMING_STATUSES = new Set(['not-started', 'available', 'unknown']);
const MEASUREMENT_STATUSES = new Set(['not-started', 'available', 'partial', 'unknown', 'unobserved']);

function safeValue(value, key) {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
  } catch (_) { return undefined; }
}

function safeClock(clock) {
  try {
    const value = clock();
    return typeof value === 'bigint' && value >= 0n ? value : null;
  } catch (_) { return null; }
}

function phaseRecord() {
  return { status: 'not-started', timingStatus: 'not-started', durationMs: null };
}

function makePhases(names) {
  return Object.fromEntries(names.map(name => [name, phaseRecord()]));
}

function finishTiming(phase, startedAt, clock) {
  const endedAt = safeClock(clock);
  if (startedAt === null || endedAt === null || endedAt < startedAt) {
    phase.timingStatus = 'unknown';
    phase.durationMs = null;
    return;
  }
  const durationMs = Number(endedAt - startedAt) / 1000000;
  phase.timingStatus = Number.isFinite(durationMs) && durationMs >= 0 ? 'available' : 'unknown';
  phase.durationMs = phase.timingStatus === 'available' ? durationMs : null;
}

function measureSync(phases, name, clock, action) {
  const phase = phases[name];
  if (!phase) return action();
  phase.status = 'running';
  const startedAt = safeClock(clock);
  try {
    const result = action();
    phase.status = 'completed';
    return result;
  } catch (error) {
    phase.status = 'failed';
    throw error;
  } finally { finishTiming(phase, startedAt, clock); }
}

async function measureAsync(phases, name, clock, action) {
  const phase = phases[name];
  if (!phase) return action();
  phase.status = 'running';
  const startedAt = safeClock(clock);
  try {
    const result = await action();
    phase.status = 'completed';
    return result;
  } catch (error) {
    phase.status = 'failed';
    throw error;
  } finally { finishTiming(phase, startedAt, clock); }
}

function copyPhases(source, names) {
  return Object.fromEntries(names.map(name => {
    const input = safeValue(source, name);
    const status = PHASE_STATUSES.has(safeValue(input, 'status')) ? safeValue(input, 'status') : 'unknown';
    const timingStatus = TIMING_STATUSES.has(safeValue(input, 'timingStatus'))
      ? safeValue(input, 'timingStatus') : 'unknown';
    const duration = safeValue(input, 'durationMs');
    const durationMs = Number.isFinite(duration) && duration >= 0 ? duration : null;
    return [name, { status, timingStatus: durationMs === null ? 'unknown' : timingStatus,
      durationMs: durationMs !== null && timingStatus === 'available' ? durationMs : null }];
  }));
}

function inspection(status = 'not-started', files = null, bytes = null) {
  return { status, files, bytes };
}

function copiedInspection(value) {
  const statusValue = safeValue(value, 'status');
  const status = MEASUREMENT_STATUSES.has(statusValue) ? statusValue : 'unknown';
  const files = safeValue(value, 'files'), bytes = safeValue(value, 'bytes');
  if (Number.isSafeInteger(files) && files >= 0 && Number.isSafeInteger(bytes) && bytes >= 0) {
    return inspection(status, files, bytes);
  }
  return inspection(status === 'not-started' ? status : 'unknown');
}

function sumInspections(values) {
  const known = values.filter(value => ['available', 'partial'].includes(value.status));
  if (!known.length) {
    const status = values.some(value => value.status === 'not-started') ? 'not-started' : 'unknown';
    return inspection(status);
  }
  let files = 0, bytes = 0;
  for (const value of known) {
    files += value.files;
    bytes += value.bytes;
    if (!Number.isSafeInteger(files) || !Number.isSafeInteger(bytes)) return inspection('unknown');
  }
  const complete = known.length === values.length && values.every(value => value.status === 'available');
  return inspection(complete ? 'available' : 'partial', files, bytes);
}

function unknownToolsetMetrics(captureCount = 1) {
  const phases = Object.fromEntries(TOOLSET_PHASES.map(name => [name,
    { status: 'unknown', timingStatus: 'unknown', durationMs: null }]));
  const inspections = Object.fromEntries(INSPECTION_PHASES.map(name => [name, inspection('unknown')]));
  return { schemaVersion: 1, durationUnit: 'ms', captureCount, fingerprintPassCount: null, phases,
    inspections, fingerprintInspections: inspection('unknown'), authoritative: inspection('unknown') };
}

function sanitizeToolsetMetrics(value) {
  if (!value || typeof value !== 'object' || safeValue(value, 'schemaVersion') !== 1) return unknownToolsetMetrics();
  const phases = copyPhases(safeValue(value, 'phases'), TOOLSET_PHASES);
  const sourceInspections = safeValue(value, 'inspections');
  const inspections = Object.fromEntries(INSPECTION_PHASES.map(name => [name,
    copiedInspection(safeValue(sourceInspections, name))]));
  const fingerprintInspections = copiedInspection(safeValue(value, 'fingerprintInspections'));
  const authoritative = copiedInspection(safeValue(value, 'authoritative'));
  const captureCount = safeValue(value, 'captureCount');
  const fingerprintPassCount = safeValue(value, 'fingerprintPassCount');
  return { schemaVersion: 1, durationUnit: 'ms',
    captureCount: Number.isSafeInteger(captureCount) && captureCount >= 0 ? captureCount : 1,
    fingerprintPassCount: Number.isSafeInteger(fingerprintPassCount) && fingerprintPassCount >= 0
      ? fingerprintPassCount : null,
    phases, inspections, fingerprintInspections, authoritative };
}

function createCandidateCaptureMetrics({ clock = DEFAULT_CLOCK } = {}) {
  const phases = makePhases(CANDIDATE_PHASES);
  const sourceInspections = Object.fromEntries(SOURCE_PHASES.map(name => [name, inspection()]));
  const sourceDigests = Object.create(null);
  let uniqueContent = inspection('unknown');

  function measure(name, action) {
    if (SOURCE_PHASES.includes(name)) sourceInspections[name] = inspection('available', 0, 0);
    return measureSync(phases, name, clock, action);
  }

  function observeSourceFile(name, byteCount) {
    try {
      const current = sourceInspections[name];
      if (!current || current.status !== 'available') return;
      if (!Number.isSafeInteger(byteCount) || byteCount < 0) {
        sourceInspections[name] = inspection('unknown');
        return;
      }
      current.files++;
      current.bytes += byteCount;
      if (!Number.isSafeInteger(current.files) || !Number.isSafeInteger(current.bytes)) {
        sourceInspections[name] = inspection('unknown');
      }
    } catch (_) { sourceInspections[name] = inspection('unknown'); }
  }

  function sourceReader(name) {
    return byteCount => observeSourceFile(name, byteCount);
  }

  function recordSourceSnapshot(name, sourceDigest) {
    try { if (SOURCE_PHASES.includes(name) && /^[a-f0-9]{64}$/.test(sourceDigest || '')) sourceDigests[name] = sourceDigest; }
    catch (_) { sourceDigests[name] = null; }
  }

  function snapshot(toolset) {
    const sourcePasses = SOURCE_PHASES.filter(name => phases[name].status !== 'not-started');
    const sourceReadings = SOURCE_PHASES.map(name => sourceInspections[name]);
    const sourceTotal = sumInspections(sourceReadings);
    const sourceComplete = sourcePasses.length === SOURCE_PHASES.length && sourcePasses.every(name => phases[name].status === 'completed') &&
      sourceReadings.every(value => value.status === 'available');
    const before = sourceInspections.sourceBefore;
    const afterStatus = phases.sourceAfter.status;
    if (before.status === 'available' && sourceDigests.sourceBefore &&
        (afterStatus === 'not-started' || (afterStatus === 'completed' &&
          sourceDigests.sourceAfter === sourceDigests.sourceBefore &&
          sourceInspections.sourceAfter.files === before.files && sourceInspections.sourceAfter.bytes === before.bytes))) {
      uniqueContent = inspection(sourceComplete ? 'available' : 'partial', before.files, before.bytes);
    }
    const source = {
      inspectionPassCount: sourcePasses.length,
      inspections: sourceComplete ? sourceTotal : sourceTotal.status === 'available'
        ? inspection('partial', sourceTotal.files, sourceTotal.bytes) : sourceTotal,
      uniqueContent
    };
    const toolsetMetrics = sanitizeToolsetMetrics(safeValue(toolset, 'captureMetrics'));
    if (phases.toolset.status === 'not-started') {
      toolsetMetrics.captureCount = 0;
      toolsetMetrics.fingerprintPassCount = 0;
      toolsetMetrics.phases = Object.fromEntries(TOOLSET_PHASES.map(name => [name, phaseRecord()]));
      toolsetMetrics.inspections = Object.fromEntries(INSPECTION_PHASES.map(name => [name, inspection('not-started')]));
      toolsetMetrics.fingerprintInspections = inspection('not-started');
      toolsetMetrics.authoritative = inspection('not-started');
    } else if (safeValue(safeValue(toolset, 'captureMetrics'), 'schemaVersion') !== 1) {
      const unknown = unknownToolsetMetrics(1);
      Object.assign(toolsetMetrics, unknown);
    }
    return { schemaVersion: 1, durationUnit: 'ms', captureCount: 1,
      phases: copyPhases(phases, CANDIDATE_PHASES), source, toolset: toolsetMetrics };
  }

  return { measure, sourceReader, recordSourceSnapshot, snapshot };
}

function createToolsetCaptureMetrics({ clock = DEFAULT_CLOCK } = {}) {
  const phases = makePhases(TOOLSET_PHASES);
  const inspections = Object.fromEntries(INSPECTION_PHASES.map(name => [name, inspection()]));

  function measure(name, action) {
    if (name === 'preliminaryFingerprint' || name === 'combinedFingerprint') inspections[name] = inspection('unknown');
    return measureSync(phases, name, clock, action);
  }

  function recordFingerprint(name, result) {
    const files = safeValue(result, 'files'), bytes = safeValue(result, 'bytes');
    inspections[name] = Number.isSafeInteger(files) && files >= 0 && Number.isSafeInteger(bytes) && bytes >= 0
      ? inspection('available', files, bytes) : inspection('unknown');
  }

  function snapshot() {
    for (const name of ['discovery', 'nativeClosure']) {
      if (inspections[name].status === 'not-started' && phases[name].status !== 'not-started') {
        inspections[name] = inspection(phases[name].status === 'completed' ? 'unobserved' : 'unknown');
      }
    }
    if (inspections.driftVerification.status === 'not-started' && phases.driftVerification.status !== 'not-started') {
      inspections.driftVerification = inspection('available', 0, 0);
    }
    const fingerprintInspections = sumInspections([
      inspections.preliminaryFingerprint, inspections.combinedFingerprint
    ]);
    const fingerprintPassCount = ['preliminaryFingerprint', 'combinedFingerprint']
      .filter(name => phases[name].status !== 'not-started').length;
    return { schemaVersion: 1, durationUnit: 'ms', captureCount: 1, fingerprintPassCount,
      phases: copyPhases(phases, TOOLSET_PHASES), inspections: Object.fromEntries(INSPECTION_PHASES.map(name =>
        [name, inspections[name]])), fingerprintInspections,
      authoritative: inspections.combinedFingerprint };
  }

  return { measure, recordFingerprint, snapshot };
}

function validHash(value) { return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value); }

function copyCandidateMetrics(value) {
  if (!value || typeof value !== 'object' || safeValue(value, 'schemaVersion') !== 1) return null;
  const source = safeValue(value, 'source'), toolset = safeValue(value, 'toolset');
  const sourceInspections = copiedInspection(safeValue(source, 'inspections'));
  const sourceUnique = copiedInspection(safeValue(source, 'uniqueContent'));
  const toolsetInspections = copiedInspection(safeValue(toolset, 'fingerprintInspections'));
  const toolsetUnique = copiedInspection(safeValue(toolset, 'authoritative'));
  const sourcePasses = safeValue(source, 'inspectionPassCount');
  const toolsetCaptures = safeValue(toolset, 'captureCount');
  const toolsetPasses = safeValue(toolset, 'fingerprintPassCount');
  return {
    source: { inspectionPassCount: Number.isSafeInteger(sourcePasses) && sourcePasses >= 0 ? sourcePasses : null,
      inspections: sourceInspections, uniqueContent: sourceUnique },
    toolset: { captureCount: Number.isSafeInteger(toolsetCaptures) && toolsetCaptures >= 0 ? toolsetCaptures : null,
      fingerprintPassCount: Number.isSafeInteger(toolsetPasses) && toolsetPasses >= 0 ? toolsetPasses : null,
      fingerprintInspections: toolsetInspections, authoritative: toolsetUnique }
  };
}

function aggregateMeasurements(records, kind, unique = false) {
  let files = 0, bytes = 0, observed = 0, complete = true;
  const uniqueValues = new Map();
  for (const record of records) {
    if (record.status === 'not-started') continue;
    if (record.status !== 'completed') { complete = false; continue; }
    const metrics = record.metrics;
    const measurement = kind === 'source'
      ? (unique ? metrics?.source.uniqueContent : metrics?.source.inspections)
      : (unique ? metrics?.toolset.authoritative : metrics?.toolset.fingerprintInspections);
    const key = kind === 'source' ? record.sourceKey : record.toolsetKey;
    if (!measurement || measurement.status !== 'available' || (unique && !key)) {
      complete = false;
      continue;
    }
    observed++;
    if (unique) {
      const previous = uniqueValues.get(key);
      if (previous) {
        if (previous.files !== measurement.files || previous.bytes !== measurement.bytes) complete = false;
        continue;
      }
      uniqueValues.set(key, { files: measurement.files, bytes: measurement.bytes });
    }
    files += measurement.files;
    bytes += measurement.bytes;
    if (!Number.isSafeInteger(files) || !Number.isSafeInteger(bytes)) return inspection('unknown');
  }
  if (!observed) return inspection(records.some(record => record.status !== 'not-started') ? 'unknown' : 'not-started');
  return inspection(complete ? 'available' : 'partial', files, bytes);
}

function createAdmissionCaptureMetrics(kind, { clock = DEFAULT_CLOCK } = {}) {
  const names = ADMISSION_PHASES[kind];
  if (!names) return { measureSync: (_name, action) => action(), measureAsync: (_name, action) => action(), snapshot: () => null };
  const phases = makePhases(names);
  const records = Object.fromEntries(names.map(name => [name,
    { name, status: 'not-started', timingStatus: 'not-started', durationMs: null,
      measurementStatus: 'not-started', metrics: null, sourceKey: null, toolsetKey: null }]));

  function remember(name, candidate) {
    try {
      const record = records[name];
      const metrics = copyCandidateMetrics(safeValue(candidate, 'captureMetrics'));
      record.measurementStatus = metrics ? 'available' : 'unknown';
      record.metrics = metrics;
      const sourceKey = safeValue(candidate, 'sourceDigest');
      const toolchainKey = safeValue(candidate, 'toolchainDigest');
      const dependencyKey = safeValue(candidate, 'dependencyDigest');
      record.sourceKey = validHash(sourceKey) ? sourceKey : null;
      record.toolsetKey = validHash(toolchainKey) && validHash(dependencyKey)
        ? `${toolchainKey}\0${dependencyKey}` : null;
    } catch (_) { records[name].measurementStatus = 'unknown'; }
  }

  function captureSync(name, action) {
    if (!records[name]) return action();
    const result = measureSyncPhase(name, action);
    remember(name, result);
    return result;
  }

  function measureSyncPhase(name, action) {
    try {
      return measureSync(phases, name, clock, () => {
        try {
          const result = action();
          records[name].status = 'completed';
          return result;
        } catch (error) {
          records[name].status = 'failed';
          throw error;
        }
      });
    } finally {
      records[name].status = phases[name].status;
      records[name].timingStatus = phases[name].timingStatus;
      records[name].durationMs = phases[name].durationMs;
    }
  }

  async function measureAsyncCapture(name, action) {
    if (!records[name]) return action();
    const record = records[name];
    try {
      const result = await measureAsync(phases, name, clock, async () => {
        try {
          const value = await action();
          records[name].status = 'completed';
          return value;
        } catch (error) {
          records[name].status = 'failed';
          throw error;
        }
      });
      remember(name, result);
      return result;
    } catch (error) {
      record.status = 'failed';
      throw error;
    } finally {
      record.status = phases[name].status;
      record.timingStatus = phases[name].timingStatus;
      record.durationMs = phases[name].durationMs;
    }
  }

  function snapshot() {
    const attempts = names.map(name => records[name]).filter(record => record.status !== 'not-started');
    const completed = attempts.filter(record => record.status === 'completed');
    const timingKnown = attempts.length > 0 && attempts.every(record => record.timingStatus === 'available' && record.durationMs !== null);
    const duration = attempts.reduce((total, record) => total + (record.durationMs || 0), 0);
    const durationAvailable = timingKnown && Number.isFinite(duration);
    const metricsAvailable = completed.filter(record => record.measurementStatus === 'available').length;
    return { schemaVersion: 1, durationUnit: 'ms', captureCount: attempts.length,
      completedCaptureCount: completed.length, metricCaptureCount: metricsAvailable,
      captures: names.map(name => ({ phase: name, status: records[name].status,
        timingStatus: records[name].timingStatus, durationMs: records[name].durationMs,
        measurementStatus: records[name].measurementStatus })),
      totals: {
        captureDurationMs: durationAvailable ? duration : null,
        captureDurationStatus: attempts.length === 0 ? 'not-started' : durationAvailable ? 'available' : 'unknown',
        sourceInspectionPassCount: aggregateCount(attempts, 'source', 'inspectionPassCount'),
        toolsetCaptureCount: aggregateCount(attempts, 'toolset', 'captureCount'),
        toolsetFingerprintPassCount: aggregateCount(attempts, 'toolset', 'fingerprintPassCount'),
        sourceInspections: aggregateMeasurements(recordsInOrder(), 'source'),
        sourceUniqueContent: aggregateMeasurements(recordsInOrder(), 'source', true),
        toolsetFingerprintInspections: aggregateMeasurements(recordsInOrder(), 'toolset'),
        toolsetUniqueContent: aggregateMeasurements(recordsInOrder(), 'toolset', true)
      }
    };
  }

  function recordsInOrder() { return names.map(name => records[name]); }

  function aggregateCount(values, domain, key) {
    let total = 0, observed = 0, complete = true;
    for (const record of values) {
      if (record.status !== 'completed' || !record.metrics) { complete = false; continue; }
      const value = record.metrics[domain]?.[key];
      if (!Number.isSafeInteger(value) || value < 0) { complete = false; continue; }
      total += value;
      if (!Number.isSafeInteger(total)) return { status: 'unknown', count: null };
      observed++;
    }
    return { status: observed === 0 ? 'unknown' : complete ? 'available' : 'partial',
      count: observed === 0 ? null : total };
  }

  return { measureSync: captureSync, measureAsync: measureAsyncCapture, snapshot };
}

module.exports = { createCandidateCaptureMetrics, createToolsetCaptureMetrics, createAdmissionCaptureMetrics };
