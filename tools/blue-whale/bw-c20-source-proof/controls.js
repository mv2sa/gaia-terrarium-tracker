'use strict';

const fs = require('fs');
const path = require('path');
const { measureWorkerTask } = require('./process');
const { prepareDlaCoordinatorLock } = require('../bw-c20-synthetic-evaluation/baselines');

function cloneDatabaseForControl(sourceDbPath, targetDir, label) {
  fs.mkdirSync(targetDir, { mode: 0o700, recursive: true });
  const cloneDbPath = path.join(targetDir, `${label}-dla-clone.sqlite`);

  // Explicit byte-by-byte copy keeping copy_file_range out of metered read
  const sourceBytes = fs.readFileSync(sourceDbPath);
  fs.writeFileSync(cloneDbPath, sourceBytes, { mode: 0o600 });

  // Prepare fake held coordinator lock on the clone ONLY (leaving source DB unchanged)
  prepareDlaCoordinatorLock(cloneDbPath);

  return {
    cloneDbPath,
    prepBytes: sourceBytes.length
  };
}

async function runSameStateBaselineControls({
  scaleScratch,
  dbPath,
  appDir,
  mediaDir,
  phaseName,
  timeoutMs = 60000,
  executor = null,
  traceMode = 'default'
} = {}) {
  const controlsScratch = path.join(scaleScratch, `controls-${phaseName}`);
  fs.mkdirSync(controlsScratch, { mode: 0o700, recursive: true });

  const freshProjDir = path.join(controlsScratch, 'fresh-projection');

  // 1. Regenerate positive projection from common post-commit source in metered child
  const projRes = await measureWorkerTask({
    kind: 'projection-prep',
    privateRoot: scaleScratch,
    config: {
      dbPath,
      sourceAppDir: appDir,
      targetDir: freshProjDir
    },
    sourceBoundaries: [dbPath, appDir],
    stagingBoundaries: [freshProjDir],
    timeoutMs,
    executor,
    traceMode
  });

  // 2. Full regenerated ZIP baseline control on the freshly regenerated projection
  const zipRes = await measureWorkerTask({
    kind: 'zip',
    privateRoot: scaleScratch,
    config: {
      projectionDir: freshProjDir,
      scratchDir: controlsScratch,
      phaseName
    },
    sourceBoundaries: [freshProjDir],
    stagingBoundaries: [controlsScratch],
    timeoutMs,
    executor,
    traceMode
  });

  // 3. Prepare DLA clone with fake coordinator lock on clone only
  const cloneRes = await measureWorkerTask({ kind: 'control-clone', privateRoot: scaleScratch,
    config: { dbPath, targetDir: controlsScratch, label: phaseName },
    sourceBoundaries: [dbPath], stagingBoundaries: [controlsScratch], timeoutMs, executor, traceMode });
  const { cloneDbPath, prepBytes } = cloneRes.result;

  // 4. Run DLA baseline control on prepared clone
  const dlaRes = await measureWorkerTask({
    kind: 'dla',
    privateRoot: scaleScratch,
    config: {
      dbPath: cloneDbPath,
      scratchDir: controlsScratch,
      phaseName,
      sourcePrepared: true
    },
    sourceBoundaries: [cloneDbPath],
    stagingBoundaries: [controlsScratch],
    timeoutMs,
    executor,
    traceMode
  });

  // 5. Run full Class A historical root control (computes all 41 framed roots)
  const classARes = await measureWorkerTask({
    kind: 'class-a',
    privateRoot: scaleScratch,
    config: {
      dbPath
    },
    sourceBoundaries: [dbPath],
    stagingBoundaries: [],
    timeoutMs,
    executor,
    traceMode
  });

  return {
    phase: phaseName,
    measured_phases: { projection: projRes, zip: zipRes, clone_preparation: cloneRes, dla: dlaRes, class_a: classARes },
    projection_regeneration: {
      metrics: projRes.result,
      strace: projRes.straceMetrics,
      resources: projRes.timeMetrics,
      durationMs: projRes.durationMs
    },
    full_regenerated_zip: {
      metrics: zipRes.result,
      strace: zipRes.straceMetrics,
      resources: zipRes.timeMetrics,
      durationMs: zipRes.durationMs
    },
    dla_backup_api: {
      metrics: dlaRes.result,
      prep_copy_bytes: prepBytes,
      strace: dlaRes.straceMetrics,
      resources: dlaRes.timeMetrics,
      durationMs: dlaRes.durationMs
    },
    class_a_root: {
      metrics: classARes.result,
      strace: classARes.straceMetrics,
      resources: classARes.timeMetrics,
      durationMs: classARes.durationMs
    }
  };
}

module.exports = {
  cloneDatabaseForControl,
  runSameStateBaselineControls
};
