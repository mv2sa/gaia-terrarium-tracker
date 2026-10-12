'use strict';

const path = require('path');
const fs = require('fs');
const { observationLockDir, withObservationLock } = require('../../../lib/observation-lock');
const { privateDirectory, readPrivateFile } = require('./pilot-file-security');

const ACTIVE_CADENCES = new WeakMap();
const HELD_LOCKS = new Map();

function pinLock(directory) {
  privateDirectory(directory);
  const stat = fs.lstatSync(directory, { bigint: true });
  const owner = readPrivateFile(path.join(directory, 'owner.json'));
  return Object.freeze({ directory, dev: stat.dev, ino: stat.ino, owner: owner.toString('hex') });
}

function assertHeldLock(proof) {
  const actual = pinLock(proof.directory);
  if (actual.dev !== proof.dev || actual.ino !== proof.ino || actual.owner !== proof.owner) {
    throw new Error('Native observation lock allocation or owner changed');
  }
}

async function runCadence({ roots, terrariumId, observationRelPaths, lockOptions = {}, fn, beforeAcquire = null }, recover = false) {
  if (!roots?.N || !/^[a-zA-Z0-9_-]+$/.test(terrariumId || '')) throw new TypeError('Canonical observation source scope is required');
  const sourceRoots = Object.freeze(Object.fromEntries(Object.entries(roots).map(([key, value]) => [key, path.resolve(value)])));
  const files = Object.freeze([...new Set(observationRelPaths || [])].sort());
  for (const file of files) {
    if (!new RegExp(`^${terrariumId}/observations/\\d{4}-\\d{2}-\\d{2}-observations\\.jsonl$`).test(file)) {
      throw new Error('Observation cadence inventory is outside its source scope');
    }
  }
  const options = { timeoutMs: 3500, retryBaseMs: 10, retryMaxMs: 25 };
  for (const [key, value] of Object.entries(lockOptions)) {
    if (!(key in options) || !Number.isFinite(value) || value < 0) throw new Error('Unsupported native observation lock override');
    options[key] = value;
  }
  // The native lock retries internally. Keep the private consumer's transaction
  // precondition immediately before every real mkdir acquisition, not just before
  // entering its asynchronous retry loop. Legacy callers retain the native fs.
  if (beforeAcquire) {
    if (typeof beforeAcquire !== 'function') throw new TypeError('Lock acquisition assertion must be a function');
    const guardedFs = Object.create(fs);
    guardedFs.mkdirSync = (...args) => { beforeAcquire(); return fs.mkdirSync(...args); };
    options.fsImpl = guardedFs;
  }
  const acquired = [];
  async function acquire(index) {
    if (index === files.length) {
      const cadence = Object.freeze({ kind: 'pilot-observation-cadence', roots: sourceRoots, terrariumId, files });
      ACTIVE_CADENCES.set(cadence, Object.freeze({ roots: sourceRoots, terrariumId, files, locks: Object.freeze([...acquired]) }));
      try { return await fn(cadence); } finally { ACTIVE_CADENCES.delete(cadence); }
    }
    const file = path.join(sourceRoots.N, files[index]);
    if (beforeAcquire) beforeAcquire();
    const directory = path.dirname(file), name = path.basename(file);
    privateDirectory(directory);
    const work = async () => {
      const proof = pinLock(observationLockDir(directory, name));
      HELD_LOCKS.set(proof.directory, proof);
      acquired.push(proof);
      try { return await acquire(index + 1); }
      finally { acquired.pop(); HELD_LOCKS.delete(proof.directory); }
    };
    if (!recover) return withObservationLock(directory, name, work, options);
    const lockPath = observationLockDir(directory, name);
    const { currentProcessIdentity, isKnownDeadOwner } = require('./pilot-component-authority-process');
    const owner = currentProcessIdentity();
    const isOwnerAlive = prior => !isKnownDeadOwner({ pid: prior.pid, owner_start_ticks: prior.start_ticks, owner_boot_id: prior.boot_id });
    try {
      const prior = require('./core-artifacts').parseStrict(readPrivateFile(path.join(lockPath, 'owner.json')));
      if (isOwnerAlive(prior)) throw new Error('Live or unverifiable observation lock blocks recovery');
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    return require('../../../lib/fs-mutation-lock').withFileMutationLock(lockPath, work, { startupRecovery: true,
      ownerPayload: { pid: owner.pid, start_ticks: owner.startTicks, boot_id: owner.bootId }, isOwnerAlive });
  }
  return acquire(0);
}

function assertObservationCadence(cadence, binding, expectedPaths) {
  const record = cadence && ACTIVE_CADENCES.get(cadence);
  if (!record || record.roots.N !== path.resolve(binding.roots.N) || record.terrariumId !== binding.terrariumId ||
      JSON.stringify(record.files) !== JSON.stringify([...new Set(expectedPaths)].sort()) || record.locks.length !== record.files.length) {
    throw new Error('Exact genuine observation-lock cadence is required before source capture');
  }
  for (const proof of record.locks) assertHeldLock(proof);
}

function assertProvenActiveObservationLocks(roots, terrariumId, locksDir) {
  const expected = path.join(path.resolve(roots.N), terrariumId, 'observations', '.locks');
  if (path.resolve(locksDir) !== expected) throw new Error('Unexpected observation .locks inventory');
  privateDirectory(expected);
  for (const entry of fs.readdirSync(expected, { withFileTypes: true })) {
    const proof = HELD_LOCKS.get(path.join(expected, entry.name));
    if (!entry.isDirectory() || !entry.name.endsWith('.lock') || !proof) throw new Error('Unknown observation lock debris in .locks');
    assertHeldLock(proof);
  }
  return true;
}

function isObservationCadenceActive(cadence) { return Boolean(cadence && ACTIVE_CADENCES.has(cadence)); }
function withObservationLocksCadence(options) { return runCadence(options); }
function createRecoveryObservationController() { return options => runCadence(options, true); }

module.exports = { withObservationLocksCadence, assertObservationCadence, assertProvenActiveObservationLocks, isObservationCadenceActive, createRecoveryObservationController };
