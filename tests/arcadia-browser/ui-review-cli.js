#!/usr/bin/env node
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const {
  parseUiReviewArgs,
  resolveUiReviewTargets
} = require('./ui-review-targets');
const {
  readAndValidateUiReviewReport
} = require('./ui-review-report');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const PLAYWRIGHT_CONFIG = path.join(REPO_ROOT, 'playwright.ui-review.config.js');
const ACTIVE_RUNS_DIR = path.join(REPO_ROOT, 'tests', '.tmp', 'ui-review-active');
const RUNS_ROOT = path.join(REPO_ROOT, 'tests', '.tmp', 'ui-review-runs');
const STABLE_EVIDENCE_ROOT = path.join(REPO_ROOT, 'tests', '.tmp', 'ui-review', 'evidence');

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

function collectChangedFiles(cwd = REPO_ROOT) {
  const files = new Set();
  let mergeBase = 'HEAD';
  try {
    mergeBase = git(cwd, ['merge-base', 'HEAD', 'origin/master']) || 'HEAD';
  } catch (_error) {
    // A local-only repository may not have origin/master; the working diff below still resolves.
  }

  if (mergeBase !== 'HEAD') {
    for (const file of git(cwd, ['diff', '--name-only', '--relative', `${mergeBase}..HEAD`]).split('\n')) {
      if (file) files.add(file);
    }
  }
  for (const file of git(cwd, ['diff', '--name-only', '--relative', 'HEAD']).split('\n')) {
    if (file) files.add(file);
  }
  for (const file of git(cwd, ['ls-files', '--others', '--exclude-standard']).split('\n')) {
    if (file) files.add(file);
  }
  return [...files].sort();
}

function changedFilesForReview(files, cwd = REPO_ROOT) {
  let mergeBase = 'HEAD';
  try {
    mergeBase = git(cwd, ['merge-base', 'HEAD', 'origin/master']) || 'HEAD';
  } catch (_error) {
    // Fall back to the working-tree diff when origin/master is unavailable.
  }
  const sourcesByImpact = new Map();
  const add = (impactFile, sourceFile) => {
    if (!sourcesByImpact.has(impactFile)) sourcesByImpact.set(impactFile, []);
    sourcesByImpact.get(impactFile).push(sourceFile);
  };

  for (const file of files) {
    if (file.startsWith('tests/')) {
      add(file, file);
      continue;
    }
    let diff = '';
    try {
      diff = git(cwd, ['diff', mergeBase, '--', file]);
    } catch (_error) {
      // Keep unknown files unresolved rather than broadening their review scope.
    }
    if (diff.includes('LOCAL_AUTH_PRE_AUTH_ASSET_PATHS') || diff.includes('localAuthPreAuthAssetPaths')) {
      add('lib/services/auth.js', file);
    } else {
      add(file, file);
    }
  }
  return {
    impactFiles: [...sourcesByImpact.keys()].sort(),
    sourcesByImpact: Object.fromEntries(sourcesByImpact)
  };
}

function linuxProcessStartToken(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(') ') + 2).trim().split(/\s+/);
    return fields[19] || '';
  } catch (_error) {
    return '';
  }
}

function processOwnerIsAlive(owner, { pid = process.pid } = {}) {
  if (!owner || !Number.isInteger(owner.pid) || owner.pid <= 0) return false;
  if (owner.pid === pid) return true;
  try {
    process.kill(owner.pid, 0);
  } catch (error) {
    return error && error.code === 'EPERM';
  }
  const recordedStart = String(owner.processStartToken || '');
  const currentStart = linuxProcessStartToken(owner.pid);
  return !recordedStart || !currentStart || recordedStart === currentStart;
}

function markerPath(registryDir, runId) {
  return path.join(registryDir, `${runId}.json`);
}

function readActiveRuns(registryDir, { isProcessAlive = processOwnerIsAlive, fsImpl = fs } = {}) {
  let names = [];
  try {
    names = fsImpl.readdirSync(registryDir).filter(name => name.endsWith('.json'));
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    throw error;
  }
  const active = [];
  for (const name of names) {
    const filePath = path.join(registryDir, name);
    try {
      const owner = JSON.parse(fsImpl.readFileSync(filePath, 'utf8'));
      if (isProcessAlive(owner)) active.push(owner);
      else fsImpl.rmSync(filePath, { force: true });
    } catch (_error) {
      fsImpl.rmSync(filePath, { force: true });
    }
  }
  return active;
}

function compareRunOwners(left, right) {
  return Number(left.startedAtMs) - Number(right.startedAtMs) ||
    String(left.runId).localeCompare(String(right.runId)) ||
    Number(left.pid) - Number(right.pid);
}

function waitForRegistrationSettle(milliseconds) {
  if (milliseconds <= 0) return;
  const buffer = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buffer), 0, 0, milliseconds);
}

function registerUiReviewRun({
  registryDir = ACTIVE_RUNS_DIR,
  runId = crypto.randomUUID(),
  pid = process.pid,
  startedAtMs = Date.now(),
  isProcessAlive = processOwnerIsAlive,
  settleMs = 50,
  fsImpl = fs
} = {}) {
  fsImpl.mkdirSync(registryDir, { recursive: true, mode: 0o700 });
  readActiveRuns(registryDir, { isProcessAlive, fsImpl });
  const owner = {
    schemaVersion: 1,
    runId,
    pid,
    processStartToken: linuxProcessStartToken(pid),
    startedAtMs
  };
  const ownPath = markerPath(registryDir, runId);
  const temporaryPath = `${ownPath}.${pid}.tmp`;
  fsImpl.writeFileSync(temporaryPath, `${JSON.stringify(owner)}\n`, { encoding: 'utf8', mode: 0o600 });
  fsImpl.renameSync(temporaryPath, ownPath);
  waitForRegistrationSettle(settleMs);

  const contenders = readActiveRuns(registryDir, { isProcessAlive, fsImpl })
    .filter(candidate => candidate.runId !== runId);
  if (!contenders.length) return { acquired: true, owner, markerPath: ownPath, registryDir };

  const winner = [owner, ...contenders].sort(compareRunOwners)[0];
  if (winner.runId !== runId) {
    fsImpl.rmSync(ownPath, { force: true });
    return {
      acquired: false,
      owner: winner,
      markerPath: ownPath,
      registryDir,
      message: `Targeted UI review is already running (PID ${winner.pid}, run ${winner.runId}). Wait for it to finish; dead-process markers are pruned automatically.`
    };
  }
  return { acquired: true, owner, markerPath: ownPath, registryDir };
}

function releaseUiReviewRun(registration, { fsImpl = fs } = {}) {
  if (!registration || !registration.acquired || !registration.markerPath) return false;
  fsImpl.rmSync(registration.markerPath, { force: true });
  return true;
}

function reportErrors(errors) {
  console.error('Targeted UI review could not start:');
  for (const error of errors) console.error(`- ${error}`);
  console.error('No screenshots or protected-route captures were requested.');
}

function availablePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : null;
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

function publishStableEvidence(runEvidenceRoot, stableEvidenceRoot = STABLE_EVIDENCE_ROOT, { fsImpl = fs } = {}) {
  if (!fsImpl.existsSync(runEvidenceRoot)) return false;
  fsImpl.mkdirSync(path.dirname(stableEvidenceRoot), { recursive: true, mode: 0o700 });
  const stagedRoot = `${stableEvidenceRoot}.next-${process.pid}`;
  const previousRoot = `${stableEvidenceRoot}.previous-${process.pid}`;
  fsImpl.rmSync(stagedRoot, { recursive: true, force: true });
  fsImpl.rmSync(previousRoot, { recursive: true, force: true });
  if (fsImpl.existsSync(stableEvidenceRoot)) fsImpl.renameSync(stableEvidenceRoot, previousRoot);
  try {
    fsImpl.renameSync(runEvidenceRoot, stableEvidenceRoot);
  } catch (error) {
    if (fsImpl.existsSync(previousRoot) && !fsImpl.existsSync(stableEvidenceRoot)) fsImpl.renameSync(previousRoot, stableEvidenceRoot);
    throw error;
  }
  fsImpl.rmSync(previousRoot, { recursive: true, force: true });
  return true;
}

function finalizeUiReviewRun({
  childStatus,
  runRoot,
  targetIds,
  viewports,
  stableEvidenceRoot = STABLE_EVIDENCE_ROOT,
  fsImpl = fs,
  logger = console
}) {
  const runEvidenceRoot = path.join(runRoot, 'evidence');
  const inspection = readAndValidateUiReviewReport(runEvidenceRoot, {
    targetIds,
    viewports,
    runId: path.basename(runRoot),
    fsImpl
  });

  let finalStatus = childStatus === 0 ? 0 : (childStatus || 1);
  if (!inspection.validation.ok) {
    finalStatus = 1;
    logger.error('Targeted UI review evidence failed completeness validation:');
    for (const error of inspection.validation.errors) logger.error(`- ${error}`);
  } else if (inspection.report.outcome !== 'passed') {
    finalStatus = 1;
  }

  if (inspection.report && Array.isArray(inspection.report.results)) {
    const { passedCount, failedCount, totalCount } = inspection.validation;
    logger.log(`UI_REVIEW_SUMMARY passed=${passedCount} failed=${failedCount} total=${totalCount}`);
    if (failedCount === 0 && inspection.report.outcome === 'failed') {
      logger.error('The capture pairs passed, but the overall UI review failed. Check report.json for run-level failures.');
    }
    if (failedCount > 0) {
      logger.error('Targeted UI review recorded failures (other requested target × viewport results were preserved):');
      for (const entry of inspection.report.results) {
        if (entry && entry.status !== 'passed') {
          const detail = Array.isArray(entry.failures) && entry.failures.length
            ? entry.failures.join(' | ')
            : 'unknown failure';
          logger.error(`- ${entry.target} (${entry.viewport}): ${detail}`);
        }
      }
    }
  }

  let published;
  if (!inspection.validation.ok) {
    logger.log('UI_REVIEW_STABLE_EVIDENCE_NOT_UPDATED previous evidence retained');
    return 1;
  }
  try {
    published = publishStableEvidence(runEvidenceRoot, stableEvidenceRoot, { fsImpl });
  } catch (error) {
    logger.error(`Unable to publish UI-review evidence: ${error.message}`);
    return 1;
  }
  if (published) {
    logger.log(`UI_REVIEW_STABLE_EVIDENCE ${path.relative(REPO_ROOT, stableEvidenceRoot)}`);
  } else {
    logger.log('UI_REVIEW_STABLE_EVIDENCE_NOT_UPDATED previous evidence retained');
  }
  if (finalStatus === 0 && published) {
    try {
      fsImpl.rmSync(runRoot, { recursive: true, force: true });
    } catch (error) {
      logger.error(`Unable to remove successful UI-review workspace: ${error.message}`);
      return 1;
    }
  }
  return finalStatus;
}

async function run(argv = process.argv.slice(2), deps = {}) {
  const {
    spawnImpl = spawnSync,
    portImpl = availablePort,
    runId = crypto.randomUUID(),
    registryDir = ACTIVE_RUNS_DIR,
    runsRoot = RUNS_ROOT,
    stableEvidenceRoot = STABLE_EVIDENCE_ROOT,
    fsImpl = fs,
    logger = console,
    settleMs = 50
  } = deps;
  const parsed = parseUiReviewArgs(argv);
  let resolution;
  try {
    const changedFiles = parsed.changed ? collectChangedFiles() : [];
    const impactSelection = parsed.changed
      ? changedFilesForReview(changedFiles)
      : { impactFiles: [], sourcesByImpact: {} };
    resolution = resolveUiReviewTargets({ ...parsed, changedFiles: impactSelection.impactFiles });
    resolution.changedFiles = changedFiles;
    resolution.mappings = resolution.mappings.map(mapping => ({
      ...mapping,
      sourceFiles: impactSelection.sourcesByImpact[mapping.file] || [mapping.file]
    }));
  } catch (error) {
    reportErrors([`Changed-file discovery failed: ${error.message}`]);
    return 1;
  }

  if (resolution.errors.length) {
    reportErrors(resolution.errors);
    return 1;
  }

  let registration;
  try {
    registration = registerUiReviewRun({ registryDir, runId, settleMs, fsImpl });
  } catch (error) {
    reportErrors([`Unable to register the UI-review run: ${error.message}`]);
    return 1;
  }
  if (!registration.acquired) {
    reportErrors([registration.message]);
    return 1;
  }

  try {
    const port = await portImpl();
    const runRoot = path.join(runsRoot, runId);
    const targetIds = resolution.targets.map(target => target.id);
    const options = {
      targetIds,
      viewports: resolution.viewports,
      mode: resolution.mode,
      note: resolution.note || null,
      changedFiles: resolution.changedFiles,
      mappings: resolution.mappings
    };
    const child = spawnImpl(process.execPath, [
      require.resolve('@playwright/test/cli'),
      'test',
      `--config=${PLAYWRIGHT_CONFIG}`
    ], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      env: {
        ...process.env,
        UI_REVIEW_OPTIONS: JSON.stringify(options),
        UI_REVIEW_RUN_ID: runId,
        UI_REVIEW_RUN_ROOT: runRoot,
        UI_REVIEW_TEST_PORT: String(port)
      }
    });

    if (child.error) {
      logger.error(`Unable to start Playwright: ${child.error.message}`);
      return 1;
    }
    const status = child.status === null ? 1 : child.status;
    return finalizeUiReviewRun({
      childStatus: status,
      runRoot,
      targetIds,
      viewports: resolution.viewports,
      stableEvidenceRoot,
      fsImpl,
      logger
    });
  } finally {
    releaseUiReviewRun(registration, { fsImpl });
  }
}

if (require.main === module) {
  run().then(code => {
    process.exitCode = code;
  }).catch(error => {
    console.error(`Targeted UI review failed unexpectedly: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  ACTIVE_RUNS_DIR,
  RUNS_ROOT,
  STABLE_EVIDENCE_ROOT,
  changedFilesForReview,
  collectChangedFiles,
  finalizeUiReviewRun,
  processOwnerIsAlive,
  publishStableEvidence,
  registerUiReviewRun,
  releaseUiReviewRun,
  run
};
