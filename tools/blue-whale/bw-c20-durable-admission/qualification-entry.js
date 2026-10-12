'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const { runNativeQualificationEvidence } = require('./native-qualification-fixture');
const { runQualificationMatrix } = require('./qualification-matrix');
const { buildQualificationReceipt } = require('./qualification-receipt');
const { isBwrapAvailable } = require('./restore-child');
const { verifyBinary, RESTIC_SHA256, BORG_SHA256 } = require('../bw-c20-synthetic-evaluation/engines');
const {
  PROVENANCE_ALGORITHM,
  DEFAULT_BOUNDED_ROOTS,
  captureSourceProvenance,
  computeSourceDigest,
  computeLegacyHarnessDigest,
  computeHarnessDigest,
  writeSourceManifest
} = require('./qualification-source-provenance');

const CANONICAL_REPO_ROOT = path.resolve(__dirname, '../../..');

function computeBaseCommit(cwd) {
  const targetDir = path.resolve(cwd || CANONICAL_REPO_ROOT);
  try {
    const topRes = spawnSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: targetDir,
      encoding: 'utf8',
      timeout: 5000
    });
    if (topRes.status === 0 && topRes.stdout) {
      const topLevel = path.resolve(topRes.stdout.trim());
      const realTarget = fs.realpathSync(targetDir);
      const realTop = fs.realpathSync(topLevel);
      if (realTop !== realTarget) {
        throw new Error(`Git toplevel mismatch: ${realTop} !== ${realTarget}`);
      }
    } else {
      throw new Error('Unable to determine git toplevel');
    }

    const res = spawnSync('git', ['rev-parse', 'HEAD'], {
      cwd: targetDir,
      encoding: 'utf8',
      timeout: 5000
    });
    if (res.status === 0 && res.stdout) {
      const commit = res.stdout.trim().toLowerCase();
      if (/^[0-9a-f]{40,64}$/.test(commit)) {
        return commit;
      }
    }
  } catch (_) {}
  throw new Error('Exact repository base commit is unavailable; qualification provenance cannot be fabricated');
}



function validateQualificationOptions(opts) {
  if (opts.simulated) {
    throw new Error('--qualification cannot be combined with --simulated (implicit simulation is forbidden)');
  }

  if (!Array.isArray(opts.scales) || [...opts.scales].sort((a, b) => a - b).join(',') !== '128,512,2048') {
    throw new Error('--qualification requires full scale scope 128,512,2048; reduced scales rejected');
  }

  if (opts.cuts !== 2) {
    throw new Error('--qualification requires exactly 2 cuts; reduced cuts count rejected');
  }

  if (!Array.isArray(opts.engines) || [...opts.engines].sort().join(',') !== 'borg,restic') {
    throw new Error('--qualification requires both native engines restic,borg; reduced engine scope rejected');
  }
}

function flushPrivateRecord(file, directory) {
  const fd = fs.openSync(file, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  const parent = fs.openSync(directory, 'r');
  try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
}

async function runQualificationEntry(opts, dependencies = {}) {
  validateQualificationOptions(opts);

  if (!opts.execute) {
    const plan = {
      mode: 'dry-run',
      qualification: true,
      status: 'QUALIFICATION_PLAN_VERIFIED',
      configuration: {
        scratchRoot: opts.scratchRoot || '<unspecified>',
        toolsDir: opts.toolsDir || '<unspecified>',
        engines: opts.engines,
        scales: opts.scales,
        cuts: opts.cuts,
        traceMode: opts.traceMode,
        repeats: 2,
        simulated: false
      },
      message: 'Qualification dry-run verified. Pass --execute with fresh --scratch-root to run.'
    };
    const log = dependencies.logger || console.log;
    log(JSON.stringify(plan, null, 2));
    return plan;
  }

  if (!opts.scratchRoot) {
    throw new Error('Error: --scratch-root <fresh-owned-private-root> is required when --execute is passed');
  }

  const validator = dependencies.validateScratchRootPath || require('./run').validateScratchRootPath;
  const scratchRoot = validator(opts.scratchRoot);

  if (!opts.toolsDir) {
    throw new Error('Error: --tools-dir <path> is required for native qualification. Implicit simulation is forbidden.');
  }
  const toolsDir = path.resolve(opts.toolsDir);
  if (!fs.existsSync(toolsDir)) {
    throw new Error(`Error: --tools-dir does not exist: ${toolsDir}`);
  }

  const verifier = dependencies.verifyBinary || verifyBinary;
  verifier(path.join(toolsDir, 'restic'), RESTIC_SHA256);
  verifier(path.join(toolsDir, 'borg'), BORG_SHA256);

  const bwrapCheck = dependencies.isBwrapAvailable || isBwrapAvailable;
  if (!bwrapCheck()) {
    throw new Error('Error: bubblewrap (bwrap) is required for native qualification isolation.');
  }

  // Allocate exclusive root mode 0700
  fs.mkdirSync(scratchRoot, { mode: 0o700 });

  const startedAt = new Date().toISOString();
  const effectiveRepoRoot = dependencies.repoRoot ? path.resolve(dependencies.repoRoot) : CANONICAL_REPO_ROOT;
  const baseCommit = (dependencies.computeBaseCommit || computeBaseCommit)(effectiveRepoRoot);

  const captureFn = dependencies.captureSourceProvenance;
  let sourceProv;
  if (captureFn) {
    sourceProv = captureFn({ repoRoot: effectiveRepoRoot });
  } else if (dependencies.computeHarnessDigest) {
    const fakeDigest = dependencies.computeHarnessDigest();
    sourceProv = {
      algorithm: PROVENANCE_ALGORITHM,
      scope: DEFAULT_BOUNDED_ROOTS,
      sourceDigest: fakeDigest,
      fileCount: 0,
      manifest: {
        format: 'bw-c20-source-manifest',
        version: 1,
        injected: true,
        algorithm: PROVENANCE_ALGORITHM,
        scope: DEFAULT_BOUNDED_ROOTS,
        sourceDigest: fakeDigest,
        fileCount: 0,
        files: []
      }
    };
  } else {
    sourceProv = captureSourceProvenance({ repoRoot: effectiveRepoRoot });
  }

  const sourceDigest = sourceProv.sourceDigest;
  const harnessDigest = dependencies.computeHarnessDigest
    ? dependencies.computeHarnessDigest()
    : sourceDigest;

  // Persist source provenance BEFORE any native/baseline work:
  // 1. source-manifest.json (mode 0600, exclusive write wx)
  const sourceManifestPath = path.join(scratchRoot, 'source-manifest.json');
  const writeManifestFn = dependencies.writeSourceManifest || writeSourceManifest;
  writeManifestFn(sourceManifestPath, sourceProv.manifest);
  flushPrivateRecord(sourceManifestPath, scratchRoot);

  // 2. run-context.json (mode 0600, exclusive write wx)
  const runContext = {
    startedAt,
    baseCommit,
    harnessDigest,
    sourceDigest,
    sourceProvenance: {
      algorithm: sourceProv.algorithm,
      scope: sourceProv.scope,
      sourceDigest: sourceProv.sourceDigest,
      fileCount: sourceProv.fileCount
    },
    configuration: {
      scales: opts.scales,
      engines: opts.engines,
      cuts: opts.cuts,
      traceMode: opts.traceMode,
      repeats: 2,
      simulated: false
    },
    status: 'STARTED'
  };
  const runContextPath = path.join(scratchRoot, 'run-context.json');
  fs.writeFileSync(runContextPath, JSON.stringify(runContext, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  flushPrivateRecord(runContextPath, scratchRoot);

  let completedAt = null;

  try {
    // 1. Native qualification evidence
    const nativeFn = dependencies.runNativeQualificationEvidence || runNativeQualificationEvidence;
    const nativeScratch = path.join(scratchRoot, 'native');
    const nativeResult = await nativeFn({
      scratchRoot: nativeScratch,
      scales: opts.scales
    });

    // 2. Matrix execution
    const matrixFn = dependencies.runQualificationMatrix || runQualificationMatrix;
    const matrixScratch = path.join(scratchRoot, 'matrix');
    const matrixResult = await matrixFn({
      scratchRoot: matrixScratch,
      toolsDir,
      scales: opts.scales,
      engines: opts.engines,
      repeats: 2,
      simulated: false,
      traceMode: opts.traceMode
    });

    completedAt = new Date().toISOString();

    // 3. Provenance verification: verify unchanged after execution before curation
    const postExecutionCommit = (dependencies.computeBaseCommit || computeBaseCommit)(effectiveRepoRoot);
    let postExecutionSource;
    if (captureFn) {
      postExecutionSource = captureFn({ repoRoot: effectiveRepoRoot });
    } else if (dependencies.computeHarnessDigest) {
      postExecutionSource = { sourceDigest: dependencies.computeHarnessDigest() };
    } else {
      postExecutionSource = captureSourceProvenance({ repoRoot: effectiveRepoRoot });
    }
    const postExecutionHarness = (dependencies.computeHarnessDigest || computeHarnessDigest)();

    if (postExecutionCommit !== baseCommit ||
        postExecutionSource.sourceDigest !== sourceDigest ||
        postExecutionHarness !== harnessDigest) {
      throw new Error('Qualification source changed during evidence capture; no qualifying receipt');
    }

    // 4. Raw result storage
    const rawResult = {
      nature: 'bw-c20-durable-qualification-raw-result',
      startedAt,
      completedAt,
      baseCommit,
      harnessDigest,
      sourceDigest,
      sourceProvenance: {
        algorithm: sourceProv.algorithm,
        scope: sourceProv.scope,
        sourceDigest: sourceProv.sourceDigest,
        fileCount: sourceProv.fileCount
      },
      configuration: {
        scales: opts.scales,
        engines: opts.engines,
        cuts: opts.cuts,
        traceMode: opts.traceMode,
        repeats: 2,
        simulated: false
      },
      nativeEvidence: nativeResult,
      matrixEvidence: matrixResult
    };

    const rawResultPath = path.join(scratchRoot, 'raw-result.json');
    const rawResultJson = JSON.stringify(rawResult, null, 2) + '\n';
    fs.writeFileSync(rawResultPath, rawResultJson, { mode: 0o600, flag: 'wx' });
    flushPrivateRecord(rawResultPath, scratchRoot);
    const rawResultDigest = crypto.createHash('sha256').update(rawResultJson).digest('hex');

    // 5. Curated receipt
    const receiptFn = dependencies.buildQualificationReceipt || buildQualificationReceipt;
    const receipt = receiptFn({
      baseCommit,
      harnessDigest,
      capturedAt: completedAt,
      nativeSummary: nativeResult.publicSummary,
      trials: matrixResult.trials,
      nativeWriterMeasurements: matrixResult.nativeWriterMeasurements,
      parentEnvelope: matrixResult.parentEnvelope
    });

    receipt.metadata.rawResultDigest = rawResultDigest;
    receipt.metadata.startedAt = startedAt;
    receipt.metadata.completedAt = completedAt;
    receipt.metadata.sourceDigest = sourceDigest;
    receipt.metadata.sourceProvenance = {
      algorithm: sourceProv.algorithm,
      scope: sourceProv.scope,
      sourceDigest: sourceProv.sourceDigest,
      fileCount: sourceProv.fileCount
    };

    const curatedReceiptPath = path.join(scratchRoot, 'curated-receipt.json');
    fs.writeFileSync(curatedReceiptPath, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    flushPrivateRecord(curatedReceiptPath, scratchRoot);

    // 6. Complete status record separate from run-context.json
    const completeRecord = {
      nature: 'bw-c20-durable-qualification-complete',
      completedAt,
      baseCommit,
      harnessDigest,
      sourceDigest,
      sourceProvenance: {
        algorithm: sourceProv.algorithm,
        scope: sourceProv.scope,
        sourceDigest: sourceProv.sourceDigest,
        fileCount: sourceProv.fileCount
      },
      rawResultDigest,
      status: 'COMPLETED'
    };
    const completePath = path.join(scratchRoot, 'run-complete.json');
    fs.writeFileSync(completePath, JSON.stringify(completeRecord, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    flushPrivateRecord(completePath, scratchRoot);

    const log = dependencies.logger || console.log;
    log(JSON.stringify(receipt, null, 2));

    return {
      success: true,
      receipt,
      sourceManifestPath,
      rawResultPath,
      curatedReceiptPath,
      runContextPath,
      completePath
    };
  } catch (err) {
    // On error preserve context + partials; write separate run-failure.json with allowlisted fields
    try {
      const failureRecord = {
        nature: 'bw-c20-durable-qualification-failure',
        failedAt: new Date().toISOString(),
        baseCommit: baseCommit || null,
        harnessDigest: harnessDigest || null,
        sourceDigest: sourceDigest || null,
        error: {
          code: err.code || 'QUALIFICATION_EXECUTION_FAILED',
          message: err.message || String(err)
        },
        status: 'FAILED'
      };
      const failurePath = path.join(scratchRoot, 'run-failure.json');
      fs.writeFileSync(failurePath, JSON.stringify(failureRecord, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      flushPrivateRecord(failurePath, scratchRoot);
    } catch (_) {}
    throw err;
  }
}

module.exports = {
  PROVENANCE_ALGORITHM,
  DEFAULT_BOUNDED_ROOTS,
  captureSourceProvenance,
  computeSourceDigest,
  computeLegacyHarnessDigest,
  computeHarnessDigest,
  computeBaseCommit,
  validateQualificationOptions,
  runQualificationEntry
};
