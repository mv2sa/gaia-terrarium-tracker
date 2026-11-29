'use strict';

// Scratch-directory and environment-injection helpers for the local-CI orchestrator (A2-03).
//
// This repository's session/home directory is real and shared (this exact machine's session home
// is /home/keeper, which is also sensors/sensor_daemon.py's hardcoded TERRARIUM_SENSORS_DIR
// fallback — see docs/backend-architecture.md and docs/projects/project-amora-2.md). Every command the
// orchestrator spawns therefore gets a repository-local writable scratch dir injected for
// TMPDIR/TERRARIUM_SENSORS_DIR/PYTHONPATH instead of ever touching a shared /tmp or a real
// developer home directory.

const fs = require('fs');
const path = require('path');

const SCRATCH_DIR_NAME = '.local-ci-tmp';
const RM_RETRY_OPTIONS = Object.freeze({
  recursive: true,
  force: true,
  maxRetries: 5,
  retryDelay: 100
});

function repoRoot() {
  return path.join(__dirname, '..', '..');
}

function scratchRoot({ root = repoRoot() } = {}) {
  return path.join(root, SCRATCH_DIR_NAME);
}

function sensorsScratchDir(opts = {}) {
  return path.join(scratchRoot(opts), 'terrarium-sensors');
}

function tmpScratchDir(opts = {}) {
  return path.join(scratchRoot(opts), 'tmp');
}

function lastRunPath(opts = {}) {
  return path.join(scratchRoot(opts), 'last-run.json');
}

// A run that fails before any stage executes (bad args, an unresolved stage name, or a
// preflight/bootstrap problem) is persisted separately from last-run.json: last-run.json's
// per-stage "last known status" is what computeDisclosure() (scripts/local-ci/cli.js) relies on
// for resume disclosure, so an early-exit failure must never overwrite it with a stage-less
// record and erase a previous successful run's disclosure history.
function lastFailurePath(opts = {}) {
  return path.join(scratchRoot(opts), 'last-failure.json');
}

// Refuses to operate outside the scratch root so a wrong/attacker-controlled path can never widen
// a `recursive: true` removal beyond .local-ci-tmp/ itself ("clean stale scratch safely").
function assertWithinScratchRoot(targetPath, opts = {}) {
  const root = path.resolve(scratchRoot(opts));
  const resolved = path.resolve(targetPath);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error(`Refusing to clean path outside the local-CI scratch root: ${resolved}`);
  }
  return resolved;
}

// assertWithinScratchRoot() above only checks the *lexical* (string) form of the path, which a
// symlink can defeat entirely: POSIX path resolution always follows symlinks for intermediate
// segments, so if .local-ci-tmp itself became a symlink (e.g. `ln -s ~/.ssh .local-ci-tmp`),
// `rmSync('<root>/.local-ci-tmp/terrarium-sensors', {recursive: true})` would silently operate on
// `~/.ssh/terrarium-sensors` instead — a lexical check alone cannot see that. This runs two
// symlink-aware layers before any removal is allowed to proceed:
//   1. lstat the scratch root itself and reject outright if it is a symlink — the specific case
//      named by the correction ("reject a symlinked .local-ci-tmp root").
//   2. realpath-resolve both the scratch root and the target, then re-verify containment against
//      the *resolved* paths — this additionally catches a symlink at a deeper segment beneath an
//      otherwise-real root (e.g. terrarium-sensors/ itself replaced by a symlink).
// A missing path (ENOENT) at any step is treated as safe: there is nothing on disk yet to
// redirect, and the caller's mkdirImpl will create a fresh, real directory in its place.
function assertScratchRootSafe(targetPath, opts = {}, { lstatImpl = fs.lstatSync, realpathImpl = fs.realpathSync } = {}) {
  const root = scratchRoot(opts);
  const resolvedTarget = path.resolve(targetPath);

  let rootLstat;
  try {
    rootLstat = lstatImpl(root);
  } catch (err) {
    if (err && err.code === 'ENOENT') return resolvedTarget;
    throw err;
  }
  if (rootLstat.isSymbolicLink()) {
    throw new Error(`Refusing to clean: local-CI scratch root is a symlink, not a real directory: ${root}`);
  }

  // Reject the final target itself when it is a symlink, including a dangling link whose
  // destination does not exist (realpath would report ENOENT and cannot prove containment).
  try {
    if (lstatImpl(resolvedTarget).isSymbolicLink()) {
      throw new Error(`Refusing to access: local-CI scratch target is a symlink: ${resolvedTarget}`);
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }

  let realRoot;
  try {
    realRoot = realpathImpl(root);
  } catch (err) {
    if (err && err.code === 'ENOENT') return resolvedTarget;
    throw err;
  }

  let realTarget;
  try {
    realTarget = realpathImpl(resolvedTarget);
  } catch (err) {
    if (err && err.code === 'ENOENT') return resolvedTarget;
    throw err;
  }

  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
    throw new Error(`Refusing to clean: resolved path escapes the local-CI scratch root: ${resolvedTarget} -> ${realTarget}`);
  }
  return resolvedTarget;
}

function cleanDir(targetPath, { rmImpl = fs.rmSync, mkdirImpl = fs.mkdirSync, lstatImpl = fs.lstatSync, realpathImpl = fs.realpathSync, opts = {} } = {}) {
  const safePath = assertWithinScratchRoot(targetPath, opts);
  assertScratchRootSafe(safePath, opts, { lstatImpl, realpathImpl });
  rmImpl(safePath, RM_RETRY_OPTIONS);
  mkdirImpl(safePath, { recursive: true, mode: 0o700 });
}

// Cleans (not just creates) the sensors + tmp scratch dirs BEFORE a run starts, so a prior
// interrupted invocation can never leak stale fixture data into a fresh run. Deliberately does
// NOT touch last-run.json — callers must read the previous run's summary (for resume disclosure)
// before calling this.
function prepareScratch({
  rmImpl = fs.rmSync,
  mkdirImpl = fs.mkdirSync,
  lstatImpl = fs.lstatSync,
  realpathImpl = fs.realpathSync,
  opts = {}
} = {}) {
  cleanDir(sensorsScratchDir(opts), { rmImpl, mkdirImpl, lstatImpl, realpathImpl, opts });
  cleanDir(tmpScratchDir(opts), { rmImpl, mkdirImpl, lstatImpl, realpathImpl, opts });
}

// Deterministic clean of vision's own --basetemp dir, mirroring test:vision's existing
// `rm -rf .local-ci-tmp/vision-pytest` pre/post pattern (package.json) rather than inventing a new path.
// The target lives inside the scratch root (.local-ci-tmp/vision-pytest) so it is already covered
// by .gitignore's .local-ci-tmp/ exclusion and does not need separate tracking.
function cleanVisionBasetemp({ rmImpl = fs.rmSync, root = repoRoot() } = {}) {
  rmImpl(path.join(root, '.local-ci-tmp', 'vision-pytest'), RM_RETRY_OPTIONS);
}

// Every command the orchestrator spawns gets TMPDIR pointed at the repo-local scratch dir so
// nothing falls through to a shared /tmp. Sensor-importing commands additionally get
// TERRARIUM_SENSORS_DIR (never the sensors/sensor_daemon.py hardcoded home-directory fallback) and
// PYTHONPATH=. (python.instructions.md's stated sensor-test convention, applied uniformly to every
// python-stage command for defensive consistency).
function buildCommandEnv(command, { baseEnv = process.env, opts = {} } = {}) {
  const env = { ...baseEnv, TMPDIR: tmpScratchDir(opts) };
  if (command.id === 'test-coverage-python') {
    env.COVERAGE_FILE = path.resolve(env.TMPDIR, '.coverage.sensors');
  } else if (command.id === 'test-vision-pytest') {
    env.COVERAGE_FILE = path.resolve(env.TMPDIR, '.coverage.vision');
  }
  if (command.needsSensorsEnv) {
    env.TERRARIUM_SENSORS_DIR = sensorsScratchDir(opts);
    env.PYTHONPATH = '.';
  } else if (command.needsPythonPath) {
    env.PYTHONPATH = '.';
  }
  return env;
}

module.exports = {
  SCRATCH_DIR_NAME,
  RM_RETRY_OPTIONS,
  repoRoot,
  scratchRoot,
  sensorsScratchDir,
  tmpScratchDir,
  lastRunPath,
  lastFailurePath,
  assertWithinScratchRoot,
  assertScratchRootSafe,
  cleanDir,
  prepareScratch,
  cleanVisionBasetemp,
  buildCommandEnv
};
