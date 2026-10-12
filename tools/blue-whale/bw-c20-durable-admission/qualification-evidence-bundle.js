'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { planQualificationMatrix } = require('./qualification-matrix');
const { bindAnalysisToOutput, splitReusedResult } = require('./qualification-analysis-result');
const { buildQualificationReceipt } = require('./qualification-receipt');
const { computeHarnessDigest } = require('./qualification-entry');
const { getSupportedModelMatrix } = require('./native-source-support');
const { recoverWorkerEvidence } = require('./qualification-evidence-recovery');
const {
  assertPublicReceiptPrivacy,
  validateAndAllocateOutputRoot,
  validateTrialConditionsUnique,
  determineEvidenceQualification
} = require('./qualification-bundle-validation');

function summarizeScaleResults(rawResult, scale) {
  const modelMatrix = getSupportedModelMatrix();
  const rawRefusal = rawResult.workflows?.negativeCuts?.actualCoordinatorRefusal;
  let actualCoordinatorRefusal = null;

  if (rawRefusal && typeof rawRefusal === 'object') {
    actualCoordinatorRefusal = {
      status: rawRefusal.status ? String(rawRefusal.status) : 'UNKNOWN',
      refused: Array.isArray(rawRefusal.refused) ? rawRefusal.refused.map(String) : [],
      downstreamCalls: Number.isInteger(rawRefusal.downstreamCalls) ? rawRefusal.downstreamCalls : null,
      sealCreated: typeof rawRefusal.sealCreated === 'boolean' ? rawRefusal.sealCreated : null,
      publicationCreated: typeof rawRefusal.publicationCreated === 'boolean' ? rawRefusal.publicationCreated : null,
      positiveNativeAdmission: rawRefusal.positiveNativeAdmission ? String(rawRefusal.positiveNativeAdmission) : null
    };
  }

  return {
    scale,
    success: Boolean(rawResult.success),
    workflows: {
      ingest: {
        status: String(rawResult.workflows?.ingest?.status || 'UNKNOWN'),
        checkpointsCount: Number(rawResult.workflows?.ingest?.executed?.length || 0)
      },
      assignment: {
        status: String(rawResult.workflows?.assignment?.status || 'UNKNOWN'),
        checkpointsCount: Number(rawResult.workflows?.assignment?.executed?.length || 0)
      },
      concurrency: {
        status: String(rawResult.workflows?.concurrency?.status || 'UNKNOWN'),
        processesSpawned: Number(rawResult.workflows?.concurrency?.processesSpawned || 0)
      },
      sigkill: {
        status: String(rawResult.workflows?.sigkill?.status || 'UNKNOWN'),
        signal: rawResult.workflows?.sigkill?.signal ? String(rawResult.workflows.sigkill.signal) : null
      },
      incompatibility: {
        incompatibilityProven: Boolean(rawResult.workflows?.incompatibility?.incompatibilityProven)
      },
      negativeCuts: {
        status: String(rawResult.workflows?.negativeCuts?.status || 'UNKNOWN'),
        checksCount: Number(rawResult.workflows?.negativeCuts?.executed?.length || 0),
        actualCoordinatorRefusal
      },
      fileCohorts: {
        functionalSuccess: Boolean(rawResult.workflows?.fileCohorts?.functionalSuccess),
        admissionDispositions: {
          N: String(rawResult.workflows?.fileCohorts?.admissionDispositions?.N || 'UNKNOWN'),
          T: String(rawResult.workflows?.fileCohorts?.admissionDispositions?.T || 'UNKNOWN'),
          R: String(rawResult.workflows?.fileCohorts?.admissionDispositions?.R || 'UNKNOWN')
        },
        missingContractsCount: Number(rawResult.workflows?.fileCohorts?.missingContractsBlocked?.length || 0)
      }
    },
    disposition: {
      rootA: String(rawResult.disposition?.rootA || 'UNKNOWN'),
      reason: String(rawResult.disposition?.reason || 'UNKNOWN'),
      positiveAdmittedCut: String(rawResult.disposition?.positiveAdmittedCut || 'UNKNOWN'),
      negativeBlockedCut: String(rawResult.disposition?.negativeBlockedCut || 'UNKNOWN')
    },
    supportedModelMatrix: {
      total: Number(modelMatrix.total),
      active: Number(modelMatrix.active),
      blocked: Number(modelMatrix.blocked),
      dropped: Number(modelMatrix.dropped)
    }
  };
}

async function loadOrRecoverWorkerAnalysis(workerDir, measurementHarnessDigest, analysisHarnessDigest, baseCommit, recoverWorkerFn) {
  const fn = recoverWorkerFn || recoverWorkerEvidence;
  const rec = await fn({
    workerDir,
    measurementHarnessDigest,
    analysisHarnessDigest,
    baseCommit
  });

  if (!rec || rec.status !== 'RECOVERED' || !rec.analysisRecord) {
    throw new Error(`Failed to recover worker evidence in ${workerDir}: ${rec?.error || 'incomplete'}`);
  }

  const analysis = rec.analysisRecord;
  if (analysis.measurementHarnessDigest !== measurementHarnessDigest ||
      analysis.analysisHarnessDigest !== analysisHarnessDigest ||
      analysis.baseCommit !== baseCommit) {
    throw new Error(`Recovered analysis record provenance mismatch in ${workerDir}`);
  }

  if (analysis.artifactIdentity && path.resolve(analysis.artifactIdentity.workerDir) !== path.resolve(workerDir)) {
    throw new Error(`Recovered analysis worker identity mismatch: expected ${workerDir}, got ${analysis.artifactIdentity.workerDir}`);
  }

  const workerOutput = rec.workerOutput || JSON.parse(fs.readFileSync(path.join(workerDir, 'worker-output.json'), 'utf8'));
  const streamedThisRun = rec.reused !== true;

  return { workerOutput, analysis, streamedThisRun };
}

async function buildNativeSummaryFromWriters(matrixDir, measurementHarnessDigest, analysisHarnessDigest, baseCommit, recoverWorkerFn) {
  const scaleEvidence = [];
  let actualCoordinatorRefusal = null;
  let streamed = false;

  for (const scale of [128, 512, 2048]) {
    const dir = path.join(matrixDir, `native-writers-${scale}`);
    const { workerOutput, streamedThisRun } = await loadOrRecoverWorkerAnalysis(
      dir, measurementHarnessDigest, analysisHarnessDigest, baseCommit, recoverWorkerFn
    );
    streamed ||= streamedThisRun;

    if (!workerOutput.nativeResult) {
      throw new Error(`nativeResult missing in ${dir}`);
    }
    scaleEvidence.push(summarizeScaleResults(workerOutput.nativeResult, scale));

    if (!actualCoordinatorRefusal && workerOutput.nativeResult.workflows?.negativeCuts?.actualCoordinatorRefusal) {
      const rawRefusal = workerOutput.nativeResult.workflows.negativeCuts.actualCoordinatorRefusal;
      actualCoordinatorRefusal = {
        status: rawRefusal.status ? String(rawRefusal.status) : 'UNKNOWN',
        refused: Array.isArray(rawRefusal.refused) ? rawRefusal.refused.map(String) : [],
        downstreamCalls: Number.isInteger(rawRefusal.downstreamCalls) ? rawRefusal.downstreamCalls : null,
        sealCreated: typeof rawRefusal.sealCreated === 'boolean' ? rawRefusal.sealCreated : null,
        publicationCreated: typeof rawRefusal.publicationCreated === 'boolean' ? rawRefusal.publicationCreated : null,
        positiveNativeAdmission: rawRefusal.positiveNativeAdmission ? String(rawRefusal.positiveNativeAdmission) : null
      };
    }
  }

  return {
    nativeSummary: {
      nature: 'bounded-native-qualification-evidence',
      scalesEvaluated: [128, 512, 2048],
      scaleEvidence,
      disposition: {
        rootA: 'BLOCKED',
        positiveAdmittedCut: 'UNMET/HELD',
        negativeBlockedCut: 'ENFORCED'
      },
      supportedModelMatrix: getSupportedModelMatrix(),
      ...(actualCoordinatorRefusal ? { actualCoordinatorRefusal } : {})
    },
    streamed
  };
}

async function buildRecoveredQualificationBundle({
  evidenceRoot,
  completionRoot,
  outputRoot,
  writeDocsReceipt = false,
  deps = {}
}) {
  const t0 = Date.now();
  const cpu0 = process.cpuUsage();

  if (!evidenceRoot || !completionRoot || !outputRoot) {
    throw new TypeError('evidenceRoot, completionRoot, and outputRoot are all required');
  }

  const resEvidence = path.resolve(evidenceRoot);
  const resCompletion = path.resolve(completionRoot);

  if (!fs.existsSync(resEvidence) || !fs.existsSync(resCompletion)) {
    throw new Error('Evidence and completion roots must exist');
  }

  // 1. Read context A and context C
  const contextPathA = path.join(resEvidence, 'run-context.json');
  const contextPathC = path.join(resCompletion, 'run-context.json');
  if (!fs.existsSync(contextPathA) || !fs.existsSync(contextPathC)) {
    throw new Error('run-context.json missing in evidence or completion root');
  }

  const { readEvidenceContext } = require('./qualification-bundle-validation');
  const contextA = readEvidenceContext(resEvidence);
  const contextC = readEvidenceContext(resCompletion);
  const evidenceQualification = determineEvidenceQualification(contextA, contextC);

  if (contextA.status !== 'STARTED' || contextC.status !== 'STARTED') {
    throw new Error('Evidence and completion contexts must be in status STARTED');
  }

  const digestA = contextA.harnessDigest;
  const baseCommitA = contextA.baseCommit;
  const digestC = contextC.harnessDigest;
  const baseCommitC = contextC.baseCommit;

  if (!/^[0-9a-f]{40,64}$/.test(baseCommitA || '') || !/^[0-9a-f]{64}$/.test(digestA || '') ||
      !/^[0-9a-f]{40,64}$/.test(baseCommitC || '') || !/^[0-9a-f]{64}$/.test(digestC || '')) {
    throw new Error('Invalid hexadecimal digests in context metadata');
  }

  if (baseCommitA !== baseCommitC) {
    throw new Error(`Base commit mismatch between evidence (${baseCommitA}) and completion (${baseCommitC})`);
  }
  const baseCommit = baseCommitA;

  const computeDigestFn = deps.computeHarnessDigest || computeHarnessDigest;
  const digestD = computeDigestFn();
  if (!/^[0-9a-f]{64}$/.test(digestD || '')) {
    throw new Error('Invalid analyzer harness digest D');
  }

  // 2. Allocate output root exclusively (mode 0700, no existing adoption)
  const allocateFn = deps.validateAndAllocateOutputRoot || validateAndAllocateOutputRoot;
  const resOutput = allocateFn(outputRoot);

  const matrixDirA = path.join(resEvidence, 'matrix');
  const compWorkerDir = path.join(resCompletion, 'reused-2048-idle');

  let anyWorkerStreamed = false;
  const recoverWorkerFn = deps.recoverWorkerEvidence || recoverWorkerEvidence;

  // 3. Build nativeSummary and nativeWriterMeasurements
  const { nativeSummary, streamed: nativeStreamed } = await buildNativeSummaryFromWriters(
    matrixDirA, digestA, digestD, baseCommit, recoverWorkerFn
  );
  anyWorkerStreamed ||= nativeStreamed;

  const nativeWriterMeasurements = [];
  for (const scale of [128, 512, 2048]) {
    const dir = path.join(matrixDirA, `native-writers-${scale}`);
    const { workerOutput, analysis, streamedThisRun } = await loadOrRecoverWorkerAnalysis(
      dir, digestA, digestD, baseCommit, recoverWorkerFn
    );
    anyWorkerStreamed ||= streamedThisRun;

    const traceAnalysis = analysis.traceAnalysis || analysis;
    const bound = bindAnalysisToOutput(workerOutput, traceAnalysis);
    nativeWriterMeasurements.push({
      scale,
      result: bound
    });
  }

  // 4. Assemble the 24 trials
  const plan = planQualificationMatrix({
    scales: [128, 512, 2048],
    engines: ['restic', 'borg'],
    repeats: 2
  });

  const trials = [];

  // 4a. 12 fresh trials
  for (const spec of plan.specs) {
    const freshDir = path.join(matrixDirA, `fresh-${spec.trialId}`);
    const { workerOutput, analysis, streamedThisRun } = await loadOrRecoverWorkerAnalysis(
      freshDir, digestA, digestD, baseCommit, recoverWorkerFn
    );
    anyWorkerStreamed ||= streamedThisRun;

    const traceAnalysis = analysis.traceAnalysis || analysis;
    const bound = bindAnalysisToOutput(workerOutput, traceAnalysis);
    trials.push({
      trialId: spec.trialId,
      scale: spec.runnerOptions.scale,
      condition: 'fresh-process',
      workload: spec.workload,
      repeat: spec.repeat,
      result: {
        ...bound,
        childGnuTime: analysis.timeMetrics || null,
        tracePartition: { status: traceAnalysis.partitionStatus || 'INCOMPLETE' },
        defaultRuntime: 'NOT_MEASURED'
      }
    });
  }

  // 4b. 5 reused groups from evidenceRoot
  const reusedGroupNames = [
    { name: 'reused-128-fixed-change', groupId: 'group-128-fixed-change' },
    { name: 'reused-128-idle', groupId: 'group-128-idle' },
    { name: 'reused-512-fixed-change', groupId: 'group-512-fixed-change' },
    { name: 'reused-512-idle', groupId: 'group-512-idle' },
    { name: 'reused-2048-fixed-change', groupId: 'group-2048-fixed-change' }
  ];

  for (const rg of reusedGroupNames) {
    const rDir = path.join(matrixDirA, rg.name);
    const { workerOutput, analysis, streamedThisRun } = await loadOrRecoverWorkerAnalysis(
      rDir, digestA, digestD, baseCommit, recoverWorkerFn
    );
    anyWorkerStreamed ||= streamedThisRun;

    const traceAnalysis = analysis.traceAnalysis || analysis;
    const boundBatch = bindAnalysisToOutput(workerOutput, traceAnalysis);
    boundBatch.childGnuTime = analysis.timeMetrics || null;
    const split = splitReusedResult(boundBatch, rg.groupId);
    trials.push(...split);
  }

  // 4c. 6th reused group from completionRoot
  const { workerOutput: compOutput, analysis: compAnalysis, streamedThisRun: compStreamed } = await loadOrRecoverWorkerAnalysis(
    compWorkerDir, digestC, digestD, baseCommit, recoverWorkerFn
  );
  anyWorkerStreamed ||= compStreamed;

  const compTraceAnalysis = compAnalysis.traceAnalysis || compAnalysis;
  const compBoundBatch = bindAnalysisToOutput(compOutput, compTraceAnalysis);
  compBoundBatch.childGnuTime = compAnalysis.timeMetrics || null;
  const compSplit = splitReusedResult(compBoundBatch, 'group-2048-idle');
  trials.push(...compSplit);

  // Validate exact 24 unique trial conditions
  validateTrialConditionsUnique(trials);

  // 5. Measure postprocessing envelope
  const cpuDiff = process.cpuUsage(cpu0);
  const elapsedMs = Number((Date.now() - t0).toFixed(2));
  const postprocessingEnvelope = {
    elapsedMs,
    cpuUserMs: Number((cpuDiff.user / 1000).toFixed(2)),
    cpuSystemMs: Number((cpuDiff.system / 1000).toFixed(2)),
    cumulativeMaxRssKb: process.resourceUsage().maxRSS,
    scope: anyWorkerStreamed
      ? 'Evidence assembly and streaming postprocessing; distinct from worker/native execution'
      : 'Assembly/cached analysis read only; prior stream analysis cost NOT_MEASURED'
  };

  // 6. Build qualification receipt
  const receipt = buildQualificationReceipt({
    baseCommit,
    harnessDigest: digestD, // Analyzer D
    capturedAt: new Date().toISOString(),
    nativeSummary,
    trials,
    nativeWriterMeasurements,
    parentEnvelope: null
  });

  receipt.metadata.evidenceQualification = evidenceQualification;
  receipt.metadata.measurementSources = [
    {
      scope: 'verified-evidence (fresh 12, native-writers 3, reused 128/512 4 groups, reused 2048-fixed)',
      trialCount: 22,
      measurementHarnessDigest: digestA,
      sourceProvenanceStatus: contextA.sourceProvenance ? 'RECORDED' : 'NOT_RECORDED'
    },
    {
      scope: 'completion-evidence (reused 2048-idle)',
      trialCount: 2,
      measurementHarnessDigest: digestC,
      sourceProvenanceStatus: contextC.sourceProvenance ? 'RECORDED' : 'NOT_RECORDED'
    }
  ];
  receipt.metadata.analysisHarnessDigest = digestD;
  receipt.metadata.reconstructedFromRetainedEvidence = true;
  receipt.metadata.postprocessingEnvelope = postprocessingEnvelope;

  // 7. Persist private raw & curated bundle in outputRoot
  const bundleRaw = {
    nature: 'bw-c20-durable-qualification-bundle-raw',
    baseCommit,
    evidenceQualification,
    measurementSources: receipt.metadata.measurementSources,
    analysisHarnessDigest: digestD,
    trials,
    nativeSummary,
    nativeWriterMeasurements,
    postprocessingEnvelope
  };

  const bundleRawPath = path.join(resOutput, 'bundle-raw.json');
  fs.writeFileSync(bundleRawPath, JSON.stringify(bundleRaw, null, 2) + '\n', { mode: 0o600, flag: 'wx' });

  const curatedBundlePath = path.join(resOutput, 'curated-bundle.json');
  fs.writeFileSync(curatedBundlePath, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600, flag: 'wx' });

  // 8. Privacy sanitization check on public receipt
  const receiptJsonString = JSON.stringify(receipt, null, 2);
  assertPublicReceiptPrivacy(receiptJsonString);

  // 9. Write to docs/features/blue-whale-bw-c20-qualification-receipt.json only if explicitly requested
  const docsReceiptPath = path.resolve(__dirname, '../../../docs/features/blue-whale-bw-c20-qualification-receipt.json');
  if (writeDocsReceipt) {
    fs.writeFileSync(docsReceiptPath, receiptJsonString + '\n', { mode: 0o644 });
  }

  return {
    receipt,
    trials,
    nativeSummary,
    outputRoot: resOutput,
    docsReceiptPath,
    bundleRawPath,
    curatedBundlePath,
    postprocessingEnvelope
  };
}

module.exports = {
  buildRecoveredQualificationBundle,
  buildNativeSummaryFromWriters,
  assertPublicReceiptPrivacy,
  validateAndAllocateOutputRoot,
  summarizeScaleResults,
  loadOrRecoverWorkerAnalysis
};
