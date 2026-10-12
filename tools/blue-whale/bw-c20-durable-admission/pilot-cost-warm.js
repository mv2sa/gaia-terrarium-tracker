'use strict';

// Warm-up comparison helper for the BW-C20 pilot cost lane.
//
// The comparative measured delta (deltaStep 2) must follow a genuine step1 warm-up so
// that a fresh run (standalone warm-up process, then a reopened measured process) is
// comparable to a reused run (one process doing warm-up, measured delta and idle). This
// module only builds the worker configs and compares already-recorded evidence; it never
// spawns, mutates sources, or mints qualification.

const WARMUP_WINDOW = 'warmup';
const REUSED_WINDOW = 'both';

function buildWarmConfig({
  variant,
  scale,
  condition,
  window,
  warmup,
  outDir,
  fixtureRoot,
  terrariumId = 'forest-1',
  deltaStep,
  warmupStep = 1
}) {
  if (!['bare', 'coupled'].includes(variant)) throw new TypeError(`Invalid variant '${variant}'`);
  if (!['fresh', 'reused'].includes(condition)) throw new TypeError(`Invalid condition '${condition}'`);
  return {
    kind: 'pilot-component-cost',
    variant,
    scale,
    condition,
    processCondition: condition,
    window,
    warmup,
    warmupStep,
    deltaStep: deltaStep || (window === WARMUP_WINDOW ? 1 : 2),
    scratchDir: outDir,
    fixtureRoot,
    terrariumId
  };
}

function extractWarmEvidence(workerResult) {
  const se = (workerResult && workerResult.stateEvidence) || {};
  const records = (workerResult && workerResult.records) || {};
  return {
    pid: workerResult?.pid ?? null,
    condition: workerResult?.condition ?? null,
    window: workerResult?.window ?? null,
    originalSeed: se.originalSeed ?? null,
    beforeWarmup: se.beforeWarmup ?? null,
    postWarmup: se.postWarmup ?? null,
    writeInputDigest: se.writeInputDigest ?? null,
    poststate: se.poststate ?? se.after ?? null,
    workloadDigest: se.workloadDigest ?? null,
    idleBefore: se.idleBefore ?? null,
    idleAfter: se.idleAfter ?? null,
    idleUnchanged: se.idleUnchanged ?? null,
    warmupApplied: records.warmupApplied ?? null,
    warmupOperations: records.warmupOperations ?? null,
    deltaOperations: records.deltaOperations ?? null,
    warmupCounts: records.warmup ?? null,
    measuredCounts: records.measured ?? null,
    phases: ((workerResult && workerResult.phases) || []).map(phase => phase.phase)
  };
}

function phaseNames(workerResult) {
  return ((workerResult && workerResult.phases) || []).map(phase => phase.phase);
}

function witnessPhase(workerResult, name) {
  const list = (workerResult && workerResult.phases) || [];
  return list.find(phase => phase.phase === name) || null;
}

function expectedMeasuredCounts(counts) {
  return Boolean(counts) && counts.dbEventsAdded === 32 && counts.purposeUpdated === 1 &&
    counts.fileAppended === 1 && counts.profilePut === 1;
}

function compareWarmStreams({ freshWarmup, freshDelta, freshIdle, reused }) {
  const fw = extractWarmEvidence(freshWarmup);
  const fd = extractWarmEvidence(freshDelta);
  const fi = extractWarmEvidence(freshIdle);
  const ru = extractWarmEvidence(reused);
  const mismatches = [];
  const check = (name, actual, expected) => {
    if (actual !== expected) mismatches.push({ name, actual, expected });
  };

  // Fresh lifecycle: warm-up, measured delta and idle are genuinely separate processes.
  check('freshDistinctPids', new Set([fw.pid, fd.pid, fi.pid]).size === 3, true);
  check('freshWarmupPidDiffersFromReused', fw.pid !== ru.pid, true);

  // The reused worker warms from the same original seed as the fresh warm-up process.
  check('freshWarmupOriginalSeed', fw.originalSeed, fw.beforeWarmup);
  check('reusedWarmupOriginalSeed', ru.originalSeed, fw.originalSeed);
  check('warmupStateMatches', fw.postWarmup, ru.postWarmup);
  check('freshDeltaOpensWarmupState', fd.originalSeed, fw.postWarmup);
  check('freshDeltaBeforeWarmupIsSeed', fd.beforeWarmup, fw.postWarmup);

  // Measured delta state, input and native operation counts agree across conditions.
  check('poststateMatches', fd.poststate, ru.poststate);
  check('writeInputDigestMatches', fd.writeInputDigest, ru.writeInputDigest);
  check('workloadDigestMatches', fd.workloadDigest, ru.workloadDigest);
  check('freshMeasuredCounts', expectedMeasuredCounts(fd.measuredCounts), true);
  check('reusedMeasuredCounts', expectedMeasuredCounts(ru.measuredCounts), true);
  check('freshDeltaHasNoWarmup', fd.warmupApplied, false);
  check('reusedHasWarmup', ru.warmupApplied, true);
  check('reusedWarmupCounts', expectedMeasuredCounts(ru.warmupCounts), true);

  // Warm-up is metered in its own phase and excluded from the measured delta metrics.
  check('freshWarmupPhase', phaseNames(freshWarmup).includes('warmup-native-write'), true);
  check('reusedWarmupPhase', phaseNames(reused).includes('warmup-native-write'), true);
  check('reusedMeasuredPhase', phaseNames(reused).includes(`${reused.variant}_native_write`), true);
  // Real idle continuity: compare the measured idle boundary, not an alias of the
  // initial seed against the final state.
  check('freshIdleBoundaryIsPostDelta', fi.idleBefore, fd.poststate);
  check('freshIdleUnchanged', fi.idleAfter, fi.idleBefore);
  check('reusedIdleBoundaryIsPostWrite', ru.idleBefore, ru.poststate);
  check('reusedIdleUnchanged', ru.idleAfter, ru.idleBefore);
  check('reusedIdleAfterDiffersFromSeed', ru.idleAfter !== ru.originalSeed, true);
  check('reusedIdleBeforeDiffersFromSeed', ru.idleBefore !== ru.originalSeed, true);
  check('reusedIdleUnchangedFlag', ru.idleUnchanged, true);
  check('freshIdleUnchangedFlag', fi.idleUnchanged, true);

  return { ok: mismatches.length === 0, mismatches, evidence: { freshWarmup: fw, freshDelta: fd, freshIdle: fi, reused: ru } };
}

function assertWarmStreamsMatch(streams) {
  const comparison = compareWarmStreams(streams);
  if (!comparison.ok) {
    const err = new Error(`WARM_STREAM_MISMATCH: ${comparison.mismatches.map(m => `${m.name}(${m.actual}!=${m.expected})`).join(', ')}`);
    err.code = 'WARM_STREAM_MISMATCH';
    err.details = comparison;
    throw err;
  }
  return comparison;
}

module.exports = {
  WARMUP_WINDOW,
  REUSED_WINDOW,
  buildWarmConfig,
  extractWarmEvidence,
  phaseNames,
  witnessPhase,
  compareWarmStreams,
  assertWarmStreamsMatch
};
