'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { runQualificationProcess } = require('./qualification-instrumented');
const { analyzeTraceFile, caseRoles, unionRoles } = require('./qualification-trace-stream');
const { bindAnalysisToOutput } = require('./qualification-analysis-result');
const {
  QualificationMeter,
  readProcIo,
  calibrateStraceProbe
} = require('./qualification-meter');

function executePhaseAction(phase, context) {
  const action = phase.action || 'noop';
  const params = phase.params || {};
  let bytes = 0;

  switch (action) {
    case 'file-write': {
      const target = params.targetPath;
      if (!target) throw new Error('targetPath required for file-write action');
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      const payload = params.content ? Buffer.from(params.content) : Buffer.alloc(params.size || 64, 0xaa);
      fs.writeFileSync(target, payload, { mode: 0o600 });
      bytes = payload.length;
      break;
    }
    case 'file-read': {
      const source = params.sourcePath;
      if (!source || !fs.existsSync(source)) throw new Error(`sourcePath missing for file-read action: ${source}`);
      const buf = fs.readFileSync(source);
      bytes = buf.length;
      break;
    }
    case 'file-append': {
      const target = params.targetPath;
      if (!target) throw new Error('targetPath required for file-append action');
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      const appendPayload = params.content ? Buffer.from(params.content) : Buffer.alloc(params.size || 32, 0xbb);
      fs.appendFileSync(target, appendPayload, { mode: 0o600 });
      bytes = appendPayload.length;
      break;
    }
    case 'probe-read': {
      const target = params.targetPath;
      if (!target || !fs.existsSync(target)) throw new Error(`targetPath missing for probe-read action: ${target}`);
      const fd = fs.openSync(target, 'r');
      try {
        const readLen = params.readLength || 42;
        const b = Buffer.alloc(readLen);
        const bytesRead = fs.readSync(fd, b, 0, readLen, 0);
        bytes = bytesRead;
      } finally {
        fs.closeSync(fd);
      }
      break;
    }
    case 'hash': {
      const input = params.input ? Buffer.from(params.input) : Buffer.alloc(params.size || 128, 0xcc);
      const h = crypto.createHash('sha256').update(input).digest('hex');
      context.lastHash = h;
      bytes = input.length;
      break;
    }
    case 'nested-trace-probe': {
      const source = params.sourcePath;
      const trace = path.join(context.scratchRoot, 'nested-probe.trace');
      execFileSync('/usr/bin/strace', ['-yy', '-s0', '-e', 'trace=read,pread64', '-o', trace,
        process.execPath, '-e', 'const fs=require("node:fs");const fd=fs.openSync(process.argv[1],"r");fs.readSync(fd,Buffer.alloc(13),0,13,0);fs.closeSync(fd);', source],
      { env: { PATH: '/usr/bin:/bin' }, stdio: 'pipe', timeout: 10000 });
      bytes = 13;
      break;
    }
    case 'custom': {
      if (typeof phase.fn === 'function') {
        const res = phase.fn(context, params);
        bytes = typeof res === 'number' ? res : (res?.bytes || 0);
      }
      break;
    }
    case 'noop':
    default:
      bytes = 0;
      break;
  }

  return bytes;
}

async function runWorkerSession(config, scratchRoot) {
  if (!config || typeof config !== 'object') {
    throw new TypeError('config object is required');
  }
  const resolvedScratch = path.resolve(scratchRoot || config.scratchDir || process.cwd());
  const markerDir = config.markerDir || path.join(resolvedScratch, 'markers');
  fs.mkdirSync(markerDir, { recursive: true, mode: 0o700 });

  const meter = new QualificationMeter({
    markerDir,
    sourceBoundaries: config.sourceBoundaries || [],
    witnessBoundaries: config.witnessBoundaries || [],
    stagingBoundaries: config.stagingBoundaries || [],
    sharedAuthorityDbBoundaries: config.sharedAuthorityDbBoundaries || [],
    traceMode: config.traceMode || 'classic',
    calibration: config.calibration || null
  });

  const startHrtime = process.hrtime.bigint();
  let workerPayload = null;

  // Real pipeline runner execution in child worker
  if (config.kind === 'native-workflows') {
    const { createNativeQualificationFileFixture } = require('./native-qualification-fixture');
    const { runNativeQualification } = require('./native-qualification');
    const files = createNativeQualificationFileFixture({ root: path.join(resolvedScratch, 'native-files'), scale: config.scale });
    const nativeResult = await runNativeQualification({ scratchRoot: path.join(resolvedScratch, 'native-authority'),
      scale: config.scale, roots: files.roots, meter });
    workerPayload = { nativeResult,
      fixtureDetails: { dbPath: nativeResult.dbFixture.dbPath, roots: files.roots,
        journalRoot: files.fileFixture.journalRoot, stagingRoot: path.join(resolvedScratch, 'native-staging'),
        sealRoot: path.join(resolvedScratch, 'native-seals'), publicationRoot: path.join(resolvedScratch, 'native-publication') } };
  } else if (config.kind === 'execute-scale-cuts-batch' && Array.isArray(config.runnerCases)) {
    const { executeScaleCuts } = require('./runner');
    const cases = [];
    for (const spec of config.runnerCases) {
      meter.caseContext = { trialId: spec.trialId, scale: spec.runnerOptions.scale, workload: spec.workload, repeat: spec.repeat };
      const result = await executeScaleCuts({ ...spec.runnerOptions,
        scratchRoot: path.join(resolvedScratch, spec.trialId), meter });
      cases.push({ trialId: spec.trialId, workload: spec.workload, repeat: spec.repeat, fixtureDetails: result.fixtureDetails,
        scaleResult: { scale: result.scale, cuts: result.cuts, publishedCount: result.publishedRecords.length,
          noChangeResult: result.noChangeResult, metrics: result.metrics, generatedHistory: result.generatedHistory,
          fixedMutationCohort: result.fixedMutationCohort,
          nativePointEvidence: result.nativePointEvidence,
          multiCutRetentions: result.multiCutRetentions.map(item => ({ engine: item.engine, verified: item.oracleVerification?.matched === true })) } });
    }
    workerPayload = { cases };
  } else if (config.kind === 'execute-scale-cuts' && config.runnerOptions) {
    const { executeScaleCuts } = require('./runner');
    const scaleRes = await executeScaleCuts({
      ...config.runnerOptions,
      scratchRoot: resolvedScratch,
      meter
    });
    workerPayload = {
      scaleResult: {
        scale: scaleRes.scale,
        cuts: scaleRes.cuts,
        publishedCount: scaleRes.publishedRecords?.length || 0,
        noChangeResult: scaleRes.noChangeResult,
        metrics: scaleRes.metrics,
        generatedHistory: scaleRes.generatedHistory,
        fixedMutationCohort: scaleRes.fixedMutationCohort,
        nativePointEvidence: scaleRes.nativePointEvidence,
        multiCutRetentions: scaleRes.multiCutRetentions.map(item => ({ engine: item.engine,
          verified: item.oracleVerification?.matched === true }))
      },
      fixtureDetails: scaleRes.fixtureDetails
    };
  } else {
    // Discrete unit test phases execution
    const phases = Array.isArray(config.phases) ? config.phases : [];
    const context = {
      scratchRoot: resolvedScratch,
      markerDir,
      customState: {}
    };

    const executedPhases = [];
    for (const phaseSpec of phases) {
      const phaseName = phaseSpec.name;
      const category = phaseSpec.category || phaseName;
      meter.startPhase(phaseName, { category, metadata: phaseSpec.metadata });

      let logicalBytes = 0;
      let phaseError = null;
      try {
        logicalBytes = executePhaseAction(phaseSpec, context);
      } catch (err) {
        phaseError = err.message;
      }

      const phaseRecord = meter.endPhase(phaseName, {
        logicalBytes: phaseSpec.logicalBytes !== undefined ? phaseSpec.logicalBytes : logicalBytes,
        metadata: phaseError ? { error: phaseError } : {}
      });

      executedPhases.push(phaseRecord);
      if (phaseError) {
        throw new Error(`Worker phase "${phaseName}" failed: ${phaseError}`);
      }
    }
    workerPayload = { phases: executedPhases };
  }

  const durationMs = Number(process.hrtime.bigint() - startHrtime) / 1e6;
  const snapshot = meter.getSnapshot();

  const workerResult = {
    kind: config.kind || 'qualification-worker-task',
    status: 'COMPLETE',
    durationMs,
    pid: process.pid,
    procIo: readProcIo('self'),
    cpuUsage: process.cpuUsage(),
    resourceUsage: process.resourceUsage ? process.resourceUsage() : null,
    meterSnapshot: snapshot,
    phases: snapshot.phases,
    ...workerPayload,
    timestamp: new Date().toISOString()
  };

  const outputPath = config.outputPath || path.join(resolvedScratch, 'worker-output.json');
  fs.mkdirSync(path.dirname(outputPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(outputPath, JSON.stringify(workerResult, null, 2) + '\n', { mode: 0o600 });

  return workerResult;
}

async function runChildWorkerInstrumented({
  config,
  scratchRoot,
  sourceBoundaries = [],
  witnessBoundaries = [],
  stagingBoundaries = [],
  sharedAuthorityDbBoundaries = [],
  traceMode = 'classic',
  timeoutMs = 60000
} = {}) {
  const resolvedScratch = path.resolve(scratchRoot);
  fs.mkdirSync(resolvedScratch, { recursive: true, mode: 0o700 });

  const markerDir = path.join(resolvedScratch, 'markers');
  fs.mkdirSync(markerDir, { recursive: true, mode: 0o700 });

  const outputPath = path.join(resolvedScratch, 'worker-output.json');
  const configPath = path.join(resolvedScratch, 'worker-config.json');

  let runnerOptions = config.runnerOptions ? { ...config.runnerOptions } : null;
  let nativeCalibration = config.calibration || null;
  if (config.kind === 'native-workflows') {
    const probeRoot = path.join(resolvedScratch, 'native-calibration');
    fs.mkdirSync(probeRoot, { mode: 0o700 });
    nativeCalibration = await calibrateStraceProbe(probeRoot, { traceMode });
    if (!nativeCalibration.ok || nativeCalibration.status !== 'COMPLETE' || nativeCalibration.measuredReads !== 42) {
      throw new Error('Native writer costs require a fresh observed complete calibration');
    }
  }
  if (runnerOptions && !runnerOptions.calibration) {
    const preCalibDir = path.join(resolvedScratch, 'probe-calibration');
    fs.mkdirSync(preCalibDir, { recursive: true, mode: 0o700 });
    const calib = await calibrateStraceProbe(preCalibDir, { traceMode });
    runnerOptions.calibration = calib;
  }
  const runnerCases = config.runnerCases ? config.runnerCases.map(spec => ({ ...spec, runnerOptions: { ...spec.runnerOptions } })) : null;
  if (runnerCases) {
    for (const spec of runnerCases) {
      const probeRoot = path.join(resolvedScratch, `probe-${spec.trialId}`);
      fs.mkdirSync(probeRoot, { mode: 0o700 });
      spec.runnerOptions.calibration = await calibrateStraceProbe(probeRoot, { traceMode });
    }
  }

  const fullConfig = {
    ...config,
    runnerOptions,
    calibration: nativeCalibration || config.calibration,
    runnerCases,
    scratchDir: resolvedScratch,
    markerDir,
    outputPath,
    sourceBoundaries,
    witnessBoundaries,
    stagingBoundaries,
    sharedAuthorityDbBoundaries,
    traceMode
  };

  fs.writeFileSync(configPath, JSON.stringify(fullConfig, null, 2), { mode: 0o600 });

  const workerScript = path.resolve(__filename);
  const command = process.execPath;
  const args = [workerScript, configPath, resolvedScratch];

  const execRes = await runQualificationProcess({
    command,
    args,
    cwd: resolvedScratch,
    scratchDir: resolvedScratch,
    timeoutMs,
    traceMode
  });

  if (execRes.execResult?.code !== 0) {
    throw new Error(`Child worker failed with exit code ${execRes.execResult?.code}: ${execRes.execResult?.stderr || ''}`);
  }

  let workerOutput = null;
  if (fs.existsSync(outputPath)) workerOutput = JSON.parse(fs.readFileSync(outputPath, 'utf8'));
  const details = workerOutput?.cases?.map(item => item.fixtureDetails) || (workerOutput?.fixtureDetails ? [workerOutput.fixtureDetails] : []);
  if (details.length) {
    sourceBoundaries = details.flatMap(item => Object.values(item.roots));
    witnessBoundaries = details.map(item => item.journalRoot);
    stagingBoundaries = details.map(item => item.stagingRoot);
    sharedAuthorityDbBoundaries = details.flatMap(item => [item.dbPath, `${item.dbPath}-wal`]);
  }
  const roleOptions = { sourceBoundaries, witnessBoundaries, stagingBoundaries, sharedAuthorityDbBoundaries,
    metadataBoundaries: details.flatMap(item => [item.sealRoot, item.publicationRoot]),
    coordinationShm: details.map(item => `${item.dbPath}-shm`) };
  const caseRolesMap = workerOutput?.cases ? Object.fromEntries(workerOutput.cases.map(item => [item.trialId, caseRoles(item.fixtureDetails)])) : null;
  const analysis = await analyzeTraceFile({ traceFile: execRes.traceFile,
    roles: caseRolesMap ? unionRoles(Object.values(caseRolesMap)) : roleOptions,
    caseRolesMap, phases: workerOutput?.phases || [], groupId: path.basename(resolvedScratch) });
  if (execRes.execResult.truncated || execRes.execResult.signal !== null) analysis.measurementStatus = 'INCOMPLETE';
  const bound = bindAnalysisToOutput(workerOutput, analysis);

  return {
    ...bound,
    execResult: execRes.execResult,
    childGnuTime: execRes.timeMetrics,
    tracePartition: { status: analysis.partitionStatus },
    traceFile: execRes.traceFile,
    timeFile: execRes.timeFile,
    traceMode,
    representativeness: traceMode === 'classic'
      ? 'CONTROLLED_CLASSIC_IO: not default Node/runtime performance'
      : 'DEFAULT_RUNTIME_IO',
    defaultRuntime: 'NOT_MEASURED'
  };
}

async function main(configPath, scratchRoot) {
  if (!configPath || !fs.existsSync(configPath)) {
    console.error('Usage: node qualification-worker.js <configPath> <scratchRoot>');
    process.exit(1);
  }
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  try {
    await runWorkerSession(config, scratchRoot);
    process.exit(0);
  } catch (err) {
    console.error('Worker session failed:', err);
    process.exit(1);
  }
}

if (require.main === module) {
  main(process.argv[2], process.argv[3]);
}

module.exports = {
  executePhaseAction,
  runWorkerSession,
  runChildWorkerInstrumented,
  main
};
