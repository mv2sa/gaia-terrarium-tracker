'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { analyzeTraceFile, caseRoles, unionRoles } = require('./qualification-trace-stream');
const { computeHarnessDigest } = require('./qualification-entry');
const { parseGnuTimeOutput } = require('./qualification-meter');
const {
  BASE_COMMIT_REGEX,
  computeArtifactIdentity,
  matchCachedAnalysis
} = require('./qualification-evidence-identity');

async function recoverWorkerEvidence({
  workerDir,
  measurementHarnessDigest,
  analysisHarnessDigest,
  baseCommit,
  dependencies = {}
}) {
  if (!/^[a-f0-9]{64}$/.test(measurementHarnessDigest || '') ||
      !/^[a-f0-9]{64}$/.test(analysisHarnessDigest || '') ||
      !BASE_COMMIT_REGEX.test(baseCommit || '')) {
    throw new Error('Explicit valid measurement and analyzer provenance required');
  }

  let artifactId;
  try {
    artifactId = await computeArtifactIdentity(workerDir);
  } catch (err) {
    return {
      status: 'PARTIAL',
      workerDir,
      error: err.message
    };
  }

  const entries = fs.readdirSync(artifactId.workerDir);
  const analysisFiles = entries.filter(e => /^analysis-[0-9a-f-]+\.json$/.test(e));

  // Check ALL analysis files for exact artifact and provenance match
  for (const aFile of analysisFiles) {
    const aPath = path.join(artifactId.workerDir, aFile);
    try {
      const aData = JSON.parse(fs.readFileSync(aPath, 'utf8'));
      if (matchCachedAnalysis(aData, {
        measurementHarnessDigest,
        analysisHarnessDigest,
        baseCommit,
        artifactIdentity: artifactId
      })) {
        return {
          status: 'RECOVERED',
          workerDir: artifactId.workerDir,
          analysisRecord: aData,
          analysisPath: aPath,
          reused: true,
          workerOutput: artifactId.parsedOutput
        };
      }
    } catch (_) {}
  }

  // Parse GNU time metrics from artifact
  let timeMetrics = null;
  try {
    timeMetrics = parseGnuTimeOutput(artifactId.timeContent);
  } catch (_) {
    timeMetrics = null;
  }

  const elapsed = timeMetrics?.elapsed_s ?? timeMetrics?.elapsedSeconds;
  const maxRss = timeMetrics?.max_rss_kb ?? timeMetrics?.maxRssKb;
  if (!timeMetrics || typeof elapsed !== 'number' || elapsed < 0 || typeof maxRss !== 'number' || maxRss <= 0) {
    return {
      status: 'PARTIAL',
      workerDir: artifactId.workerDir,
      error: 'Positive GNU time measurement file is invalid or unparseable'
    };
  }

  let roles = {};
  let phases = [];
  let caseRolesMap = null;
  const groupId = path.basename(artifactId.workerDir);

  if (artifactId.parsedOutput.cases && Array.isArray(artifactId.parsedOutput.cases)) {
    caseRolesMap = Object.fromEntries(
      artifactId.parsedOutput.cases.map(c => [c.trialId, caseRoles(c.fixtureDetails)])
    );
    roles = unionRoles(Object.values(caseRolesMap));
    phases = artifactId.parsedOutput.phases || [];
  } else if (artifactId.parsedOutput.fixtureDetails) {
    roles = caseRoles(artifactId.parsedOutput.fixtureDetails);
    phases = artifactId.parsedOutput.phases || [];
  }

  const traceFilePath = path.join(artifactId.workerDir, artifactId.traceFileName);
  const traceAnalysis = await (dependencies.analyzeTraceFile || analyzeTraceFile)({
    traceFile: traceFilePath,
    roles,
    phases,
    caseRolesMap,
    groupId
  });

  const postAnalysisIdentity = await computeArtifactIdentity(artifactId.workerDir);
  const identityFields = ['workerName', 'workerDir', 'outputFileName', 'traceFileName', 'timeFileName',
    'workerOutput', 'timeLog', 'traceLog'];
  if (identityFields.some(field => JSON.stringify(artifactId[field]) !== JSON.stringify(postAnalysisIdentity[field]))) {
    return { status: 'PARTIAL', workerDir: artifactId.workerDir,
      error: 'Retained artifacts changed between fingerprinting and analysis; no bound analysis published' };
  }

  const analysisRecord = {
    nature: 'bw-c20-durable-qualification-recovered-analysis',
    reconstructedFromRetainedEvidence: true,
    baseCommit,
    measurementHarnessDigest,
    analysisHarnessDigest,
    analyzedAt: new Date().toISOString(),
    workerDir: artifactId.workerDir,
    artifactIdentity: {
      workerName: artifactId.workerName,
      workerDir: artifactId.workerDir,
      traceFileName: artifactId.traceFileName,
      timeFileName: artifactId.timeFileName,
      outputFileName: artifactId.outputFileName,
      workerOutput: artifactId.workerOutput,
      timeLog: artifactId.timeLog,
      traceLog: artifactId.traceLog
    },
    traceFile: artifactId.traceFileName,
    timeFile: artifactId.timeFileName,
    timeMetrics,
    traceAnalysis,
    workerOutputSummary: {
      kind: artifactId.parsedOutput.kind,
      scale: artifactId.parsedOutput.scale,
      trialCount: artifactId.parsedOutput.cases ? artifactId.parsedOutput.cases.length : 1,
      publishedRecordCount: Number.isInteger(artifactId.parsedOutput.scaleResult?.publishedCount) ? artifactId.parsedOutput.scaleResult.publishedCount :
        Array.isArray(artifactId.parsedOutput.cases) && artifactId.parsedOutput.cases.every(item => Number.isInteger(item.scaleResult?.publishedCount))
          ? artifactId.parsedOutput.cases.reduce((sum, item) => sum + item.scaleResult.publishedCount, 0) : null
    }
  };

  const analysisPath = path.join(artifactId.workerDir, `analysis-${crypto.randomUUID()}.json`);
  fs.writeFileSync(analysisPath, JSON.stringify(analysisRecord, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  try {
    const fd = fs.openSync(analysisPath, 'r');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    const dirFd = fs.openSync(artifactId.workerDir, 'r');
    fs.fsyncSync(dirFd);
    fs.closeSync(dirFd);
  } catch (_) {}

  return {
    status: 'RECOVERED',
    workerDir: artifactId.workerDir,
    analysisRecord,
    analysisPath,
    reused: false,
    workerOutput: artifactId.parsedOutput
  };
}

async function recoverEvidence({
  evidenceRoot,
  expectedMeasurementDigest,
  analysisHarnessDigest
}) {
  if (!evidenceRoot || typeof evidenceRoot !== 'string') {
    throw new TypeError('evidenceRoot path string is required');
  }
  const resolvedRoot = path.resolve(evidenceRoot);
  if (!fs.existsSync(resolvedRoot)) {
    throw new Error(`evidenceRoot does not exist: ${resolvedRoot}`);
  }

  const contextPath = path.join(resolvedRoot, 'run-context.json');
  if (!fs.existsSync(contextPath)) {
    throw new Error(`run-context.json missing in evidence root: ${resolvedRoot}`);
  }

  const runContext = JSON.parse(fs.readFileSync(contextPath, 'utf8'));
  const baseCommit = runContext.baseCommit;
  const measurementHarnessDigest = runContext.harnessDigest;

  if (!BASE_COMMIT_REGEX.test(baseCommit || '')) {
    throw new Error(`Invalid base commit format in ${contextPath}: ${baseCommit}`);
  }

  if (expectedMeasurementDigest && expectedMeasurementDigest !== measurementHarnessDigest) {
    throw new Error(
      `Measurement harness digest mismatch: expected ${expectedMeasurementDigest}, found ${measurementHarnessDigest}`
    );
  }

  const effectiveAnalysisDigest = analysisHarnessDigest || computeHarnessDigest();

  const matrixDir = path.join(resolvedRoot, 'matrix');
  if (!fs.existsSync(matrixDir)) {
    throw new Error(`matrix directory missing in evidence root: ${resolvedRoot}`);
  }

  const entries = fs.readdirSync(matrixDir, { withFileTypes: true });
  const workerDirs = entries
    .filter(e => e.isDirectory() && (
      e.name.startsWith('fresh-trial-') ||
      e.name.startsWith('native-writers-') ||
      e.name.startsWith('reused-')
    ))
    .map(e => path.join(matrixDir, e.name))
    .sort();

  const recoveredWorkers = [];
  const partialWorkers = [];

  for (const wDir of workerDirs) {
    const res = await recoverWorkerEvidence({
      workerDir: wDir,
      measurementHarnessDigest,
      analysisHarnessDigest: effectiveAnalysisDigest,
      baseCommit
    });

    if (res.status === 'RECOVERED') {
      recoveredWorkers.push(res);
    } else {
      partialWorkers.push(res);
    }
  }

  const indexRecord = {
    nature: 'bw-c20-durable-qualification-recovered-evidence-index',
    reconstructedFromRetainedEvidence: true,
    baseCommit,
    measurementHarnessDigest,
    analysisHarnessDigest: effectiveAnalysisDigest,
    recoveredAt: new Date().toISOString(),
    evidenceRoot: resolvedRoot,
    totalWorkersFound: workerDirs.length,
    recoveredWorkersCount: recoveredWorkers.length,
    partialWorkersCount: partialWorkers.length,
    recoveredWorkers: recoveredWorkers.map(w => ({
      dirName: path.basename(w.workerDir),
      measurementStatus: w.analysisRecord?.traceAnalysis?.measurementStatus
    })),
    partialWorkers
  };

  const indexPath = path.join(resolvedRoot, 'recovered-evidence-index.json');
  try {
    fs.writeFileSync(indexPath, JSON.stringify(indexRecord, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  } catch (err) {
    if (err.code === 'EEXIST') {
      const uniquePath = path.join(resolvedRoot, `recovered-evidence-index-${crypto.randomUUID()}.json`);
      fs.writeFileSync(uniquePath, JSON.stringify(indexRecord, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    } else {
      throw err;
    }
  }

  return indexRecord;
}

module.exports = {
  recoverWorkerEvidence,
  recoverEvidence
};
