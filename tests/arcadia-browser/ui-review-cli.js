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

function publishStableEvidence(runEvidenceRoot, stableEvidenceRoot = STABLE_EVIDENCE_ROOT) {
  if (!fs.existsSync(runEvidenceRoot)) return false;
  fs.mkdirSync(path.dirname(stableEvidenceRoot), { recursive: true, mode: 0o700 });
  const stagedRoot = `${stableEvidenceRoot}.next-${process.pid}`;
  const previousRoot = `${stableEvidenceRoot}.previous-${process.pid}`;
  fs.rmSync(stagedRoot, { recursive: true, force: true });
  fs.rmSync(previousRoot, { recursive: true, force: true });
  if (fs.existsSync(stableEvidenceRoot)) fs.renameSync(stableEvidenceRoot, previousRoot);
  try {
    fs.renameSync(runEvidenceRoot, stableEvidenceRoot);
  } catch (error) {
    if (fs.existsSync(previousRoot) && !fs.existsSync(stableEvidenceRoot)) fs.renameSync(previousRoot, stableEvidenceRoot);
    throw error;
  }
  fs.rmSync(previousRoot, { recursive: true, force: true });
  return true;
}

async function run(argv = process.argv.slice(2)) {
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

  const runId = crypto.randomUUID();
  let registration;
  try {
    registration = registerUiReviewRun({ runId });
  } catch (error) {
    reportErrors([`Unable to register the UI-review run: ${error.message}`]);
    return 1;
  }
  if (!registration.acquired) {
    reportErrors([registration.message]);
    return 1;
  }

  try {
    const port = await availablePort();
    const runRoot = path.join(RUNS_ROOT, runId);
    const options = {
      targetIds: resolution.targets.map(target => target.id),
      viewports: resolution.viewports,
      mode: resolution.mode,
      note: resolution.note || null,
      changedFiles: resolution.changedFiles,
      mappings: resolution.mappings
    };
    const child = spawnSync(process.execPath, [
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
      console.error(`Unable to start Playwright: ${child.error.message}`);
      return 1;
    }
    const status = child.status === null ? 1 : child.status;
    let published;
    try {
      published = publishStableEvidence(path.join(runRoot, 'evidence'));
    } catch (error) {
      console.error(`Unable to publish UI-review evidence: ${error.message}`);
      return 1;
    }
    if (published) {
      console.log(`UI_REVIEW_STABLE_EVIDENCE ${path.relative(REPO_ROOT, STABLE_EVIDENCE_ROOT)}`);
    } else {
      console.log('UI_REVIEW_STABLE_EVIDENCE_NOT_UPDATED previous evidence retained');
    }
    if (status === 0 && published) {
      try {
        fs.rmSync(runRoot, { recursive: true, force: true });
      } catch (error) {
        console.error(`Unable to remove successful UI-review workspace: ${error.message}`);
        return 1;
      }
    }
    return status;
  } finally {
    releaseUiReviewRun(registration);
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
  processOwnerIsAlive,
  publishStableEvidence,
  registerUiReviewRun,
  releaseUiReviewRun,
  run
};
