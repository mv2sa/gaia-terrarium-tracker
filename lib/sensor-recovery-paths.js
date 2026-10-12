'use strict';

const path = require('path');
const fs = require('fs');
const { AsyncLocalStorage } = require('async_hooks');
const {
  LEDGER_CONTRACT_VERSION,
  TARGET_DB_FILENAME,
  TARGET_PARTIAL_FILENAME,
  TARGET_LEDGER_FILENAME,
  TARGET_ALLOCATION_FILENAME,
  TARGET_ALLOCATION_ANCHOR_FILENAME,
  HEX32,
  HEX64,
  UUID4,
  DIR_MODE,
  FILE_MODE,
  recoveryError,
  matchesPrivateFile,
  readBoundedFileSync,
  fsyncDirectory,
  fsyncFile,
  writeAllSync,
  sanitizeErrorCause,
  normalizeRecoveryProtectedRoots,
  validateRecoveryRoot,
  validateExactLedger
} = require('./sensor-recovery-paths-guards');

const {
  loadAllocationSidecar,
  removeAllocationSidecar,
  assertOwnedAllocationSidecar,
  allocateRecoveryPartialCore,
  cleanTransientPartialCore
} = require('./sensor-recovery-paths-allocation');
const {
  pinPrivateFile,
  assertPinnedPath,
  closePins,
  captureFileSeal,
  matchesFileSeal,
  captureDataFingerprint,
  assertDataFingerprint
} = require('./sensor-recovery-paths-pin');

const TARGET_RECORDS = new WeakMap();
const ACTIVE_MUTATIONS = new Map();
const MUTATION_CONTEXT = new AsyncLocalStorage();
const VALIDATION_LEASES = new WeakMap();

function beginTargetMutation(record) {
  const key = record.targetDir;
  if (ACTIVE_MUTATIONS.has(key)) {
    throw recoveryError('SENSOR_RECOVERY_TARGET_DIVERGENT', 'Recovery target mutation is already active.', 409);
  }
  const owner = { targetDir: key, active: true };
  ACTIVE_MUTATIONS.set(key, owner);
  return {
    owner,
    finish() {
      owner.active = false;
      ACTIVE_MUTATIONS.delete(key);
    }
  };
}

function runRecoveryExternal(callback, ...args) {
  if (typeof callback !== 'function') throw new TypeError('Recovery callback must be a function.');
  return MUTATION_CONTEXT.run(null, () => callback(...args));
}

function runTargetMutation(record, operation) {
  const inherited = MUTATION_CONTEXT.getStore();
  if (inherited && inherited.active && inherited.targetDir === record.targetDir && ACTIVE_MUTATIONS.get(record.targetDir) === inherited) {
    return operation();
  }
  const lease = beginTargetMutation(record);
  try { return MUTATION_CONTEXT.run(lease.owner, operation); }
  finally { lease.finish(); }
}

async function runTargetMutationAsync(record, operation) {
  const inherited = MUTATION_CONTEXT.getStore();
  if (inherited && inherited.active && inherited.targetDir === record.targetDir && ACTIVE_MUTATIONS.get(record.targetDir) === inherited) return operation();
  const lease = beginTargetMutation(record);
  try { return await MUTATION_CONTEXT.run(lease.owner, operation); }
  finally { lease.finish(); }
}

async function withRecoveryTargetMutation({ target, operation }) {
  if (typeof operation !== 'function') throw recoveryError('SENSOR_RECOVERY_TARGET_INVALID', 'Mutation operation is required.', 400);
  const record = getVerifiedTargetRecord(target);
  const inherited = MUTATION_CONTEXT.getStore();
  if (inherited && inherited.active && inherited.targetDir === record.targetDir && ACTIVE_MUTATIONS.get(record.targetDir) === inherited) return operation();
  const lease = beginTargetMutation(record);
  try { return await MUTATION_CONTEXT.run(lease.owner, operation); }
  finally { lease.finish(); }
}

function getVerifiedTargetRecord(target) {
  if (!target || typeof target !== 'object') {
    throw recoveryError('SENSOR_RECOVERY_TARGET_INVALID', 'Target handle is invalid or forged.', 400);
  }
  const record = TARGET_RECORDS.get(target);
  if (!record) {
    throw recoveryError('SENSOR_RECOVERY_TARGET_INVALID', 'Target handle is invalid or forged.', 400);
  }
  return record;
}

function recheckTargetIdentities(record, fsImpl) {
  let rStat;
  try {
    rStat = fsImpl.lstatSync(record.rootPath);
  } catch (_) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Recovery root is inaccessible during identity recheck.', 500);
  }
  if (rStat.isSymbolicLink() || !rStat.isDirectory() || (rStat.mode & 0o777) !== DIR_MODE || rStat.uid !== process.getuid() || rStat.dev !== record.rootDev || rStat.ino !== record.rootIno) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Recovery root identity changed or is unsafe.', 500);
  }

  let dStat;
  try {
    dStat = fsImpl.lstatSync(record.targetDir);
  } catch (_) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Target directory is inaccessible during identity recheck.', 500);
  }
  if (dStat.isSymbolicLink() || !dStat.isDirectory() || (dStat.mode & 0o777) !== DIR_MODE || dStat.uid !== process.getuid() || dStat.dev !== record.targetDirDev || dStat.ino !== record.targetDirIno) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Target directory identity changed or is unsafe.', 500);
  }
  if (fsImpl.realpathSync(record.targetDir) !== record.targetDir) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Target directory path contains symbolic links.', 500);
  }

  let lStat;
  try {
    lStat = fsImpl.lstatSync(record.ledgerPath);
  } catch (_) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Ledger file is inaccessible during identity recheck.', 500);
  }
  if (!matchesPrivateFile(lStat, record.targetDirDev, record.ledgerIno, 1)) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Ledger file identity changed or is unsafe.', 500);
  }

  let ledger;
  try {
    const raw = readBoundedFileSync(record.ledgerPath, fsImpl, 4096);
    ledger = JSON.parse(raw);
  } catch (_) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Ledger file is corrupt during identity recheck.', 500);
  }
  validateExactLedger(ledger, record.recoveryId, record.jobId, record.archiveSha256, record.ledgerBoundAtUtc);
}

function createFreshRecoveryTargetDir({ rootIdentity, recoveryId, jobId, archiveSha256, targetDir, ledgerPath, fsImpl }) {
  const dirStat = fsImpl.lstatSync(targetDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory() || (dirStat.mode & 0o777) !== DIR_MODE || dirStat.uid !== process.getuid() || dirStat.dev !== rootIdentity.dev) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Created recovery target directory identity is unsafe.');
  }

  const ledgerBoundAtUtc = new Date().toISOString();
  const ledgerPayload = JSON.stringify({
    contract_version: LEDGER_CONTRACT_VERSION,
    recovery_id: recoveryId,
    job_id: jobId,
    archive_sha256: archiveSha256,
    bound_at_utc: ledgerBoundAtUtc
  });

  const flags = fsImpl.constants.O_CREAT | fsImpl.constants.O_EXCL | fsImpl.constants.O_WRONLY | fsImpl.constants.O_NOFOLLOW;
  const ledgerFd = fsImpl.openSync(ledgerPath, flags, FILE_MODE);
  try {
    writeAllSync(fsImpl, ledgerFd, Buffer.from(ledgerPayload, 'utf8'));
    fsImpl.fsyncSync(ledgerFd);
  } finally {
    fsImpl.closeSync(ledgerFd);
  }

  const ledgerStat = fsImpl.lstatSync(ledgerPath);
  fsyncDirectory(targetDir, fsImpl);
  fsyncDirectory(rootIdentity.rootPath, fsImpl);

  return { dirStat, ledgerStat, ledgerBoundAtUtc };
}

function verifyExistingRecoveryTargetDir({ rootIdentity, recoveryId, jobId, archiveSha256, targetDir, ledgerPath, fsImpl }) {
  const dirStat = fsImpl.lstatSync(targetDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Recovery target directory path is unsafe.');
  }
  if ((dirStat.mode & 0o777) !== DIR_MODE) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Recovery target directory permissions are not exact 0700.');
  }
  if (dirStat.uid !== process.getuid()) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Recovery target directory ownership is untrusted.');
  }
  if (dirStat.dev !== rootIdentity.dev) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Recovery target directory allocation device is unsafe.');
  }
  if (fsImpl.realpathSync(targetDir) !== targetDir) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Recovery target directory contains symbolic links.');
  }

  let ledgerStat;
  try {
    ledgerStat = fsImpl.lstatSync(ledgerPath);
  } catch (lErr) {
    if (lErr && lErr.code === 'ENOENT') {
      throw recoveryError('SENSOR_RECOVERY_TARGET_DIVERGENT', 'Preexisting recovery target directory missing durable binding ledger.', 409);
    }
    throw lErr;
  }

  if (!matchesPrivateFile(ledgerStat, rootIdentity.dev, ledgerStat.ino, 1)) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Recovery target binding ledger file is unsafe.', 500);
  }

  let ledger;
  try {
    const raw = readBoundedFileSync(ledgerPath, fsImpl, 4096);
    ledger = JSON.parse(raw);
  } catch (_) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Recovery target binding ledger is corrupt.', 500);
  }

  validateExactLedger(ledger, recoveryId, jobId, archiveSha256);
  return { dirStat, ledgerStat, ledgerBoundAtUtc: ledger.bound_at_utc };
}

function resolveRecoveryTarget({ recoveryRoot, recoveryId, archiveSha256, jobId, protectedRoots, fs: fsImpl = fs }) {
  const rootIdentity = validateRecoveryRoot({ recoveryRoot, protectedRoots, fs: fsImpl });

  if (typeof recoveryId !== 'string' || !HEX32.test(recoveryId)) {
    throw recoveryError('SENSOR_RECOVERY_TARGET_INVALID', 'Invalid recoveryId: must be 32 lowercase hexadecimal characters.', 400);
  }
  if (typeof archiveSha256 !== 'string' || !HEX64.test(archiveSha256)) {
    throw recoveryError('SENSOR_RECOVERY_TARGET_INVALID', 'Invalid archiveSha256: must be 64 lowercase hexadecimal characters.', 400);
  }
  if (typeof jobId !== 'string' || !UUID4.test(jobId)) {
    throw recoveryError('SENSOR_RECOVERY_TARGET_INVALID', 'Invalid jobId: must be lowercase UUID v4.', 400);
  }

  const targetDir = path.join(rootIdentity.rootPath, recoveryId);
  const dbPath = path.join(targetDir, TARGET_DB_FILENAME);
  const partialPath = path.join(targetDir, TARGET_PARTIAL_FILENAME);
  const ledgerPath = path.join(targetDir, TARGET_LEDGER_FILENAME);
  const allocationPath = path.join(targetDir, TARGET_ALLOCATION_FILENAME);
  const anchorPath = path.join(targetDir, TARGET_ALLOCATION_ANCHOR_FILENAME);

  let dirExists = false;
  try {
    fsImpl.mkdirSync(targetDir, { mode: DIR_MODE });
  } catch (mkdirErr) {
    if (mkdirErr && mkdirErr.code === 'EEXIST') {
      dirExists = true;
    } else {
      throw mkdirErr;
    }
  }

  const { dirStat, ledgerStat, ledgerBoundAtUtc } = dirExists
    ? verifyExistingRecoveryTargetDir({ rootIdentity, recoveryId, jobId, archiveSha256, targetDir, ledgerPath, fsImpl })
    : createFreshRecoveryTargetDir({ rootIdentity, recoveryId, jobId, archiveSha256, targetDir, ledgerPath, fsImpl });

  const record = {
    recoveryId,
    jobId,
    archiveSha256,
    rootPath: rootIdentity.rootPath,
    rootDev: rootIdentity.dev,
    rootIno: rootIdentity.ino,
    targetDir,
    targetDirDev: dirStat.dev,
    targetDirIno: dirStat.ino,
    ledgerPath,
    ledgerDev: ledgerStat.dev,
    ledgerIno: ledgerStat.ino,
    ledgerBoundAtUtc,
    dbPath,
    partialPath,
    allocationPath,
    anchorPath,
    sidecarDev: null,
    sidecarIno: null,
    sidecarSeal: null,
    verifiedDbDev: null,
    verifiedDbIno: null,
    verifiedDbSeal: null,
    allocation: null
  };

  record.allocation = loadAllocationSidecar(record, fsImpl);

  const target = Object.freeze({
    recoveryId,
    jobId,
    archiveSha256,
    targetDir,
    dbPath,
    partialPath,
    ledgerPath,
    publicSummary: () => Object.freeze({
      recoveryId,
      status: record.verifiedDbDev !== null ? 'published' : 'resolved'
    })
  });

  TARGET_RECORDS.set(target, record);
  return target;
}

function allocateRecoveryPartial({
  target,
  allocationToken = null,
  content = null,
  fs: fsImpl = fs
}) {
  const record = getVerifiedTargetRecord(target);
  return runTargetMutation(record, () => {
    recheckTargetIdentities(record, fsImpl);
    assertMutationTopology(record, fsImpl, ['empty', 'partial_present', 'reconcile_required']);
    return allocateRecoveryPartialCore(record, { allocationToken, content, fsImpl });
  });
}

function cleanTransientPartial({
  target,
  allocationToken = null,
  fs: fsImpl = fs
}) {
  const record = getVerifiedTargetRecord(target);
  return runTargetMutation(record, () => {
    recheckTargetIdentities(record, fsImpl);
    assertMutationTopology(record, fsImpl, ['empty', 'sidecar_only', 'partial_present', 'reconcile_required']);
    return cleanTransientPartialCore(record, { allocationToken, fsImpl });
  });
}

function verifyDlaProof(proof, record, phase = 'partial') {
  const isExisting = phase === 'existing';
  const errCode = isExisting ? 'SENSOR_RECOVERY_TARGET_DIVERGENT' : 'SENSOR_RECOVERY_PARTIAL_INVALID';
  const errStatus = isExisting ? 409 : 400;

  if (typeof proof !== 'object' || proof === null || Array.isArray(proof)) {
    throw recoveryError(errCode, `${isExisting ? 'Existing' : 'Partial'} recovery validation returned unbound or non-object proof.`, errStatus);
  }

  if (proof.valid !== true) {
    throw recoveryError(errCode, `${isExisting ? 'Existing' : 'Partial'} recovery validation proof marked invalid.`, errStatus);
  }

  if (proof.recoveryId !== record.recoveryId ||
      proof.jobId !== record.jobId ||
      proof.archiveSha256 !== record.archiveSha256) {
    throw recoveryError(errCode, `${isExisting ? 'Existing' : 'Partial'} recovery validation proof failed expected target binding.`, errStatus);
  }
}

function pinDirectoryIdentity(fsImpl, directoryPath, expectedDev, expectedIno, label) {
  const flags = fsImpl.constants.O_RDONLY | (fsImpl.constants.O_DIRECTORY || 0) | (fsImpl.constants.O_NOFOLLOW || 0);
  const fd = fsImpl.openSync(directoryPath, flags);
  try {
    const stat = fsImpl.fstatSync(fd);
    const named = fsImpl.lstatSync(directoryPath);
    if (!stat.isDirectory() || !named.isDirectory() || named.isSymbolicLink() ||
        stat.dev !== expectedDev || stat.ino !== expectedIno || named.dev !== expectedDev || named.ino !== expectedIno) {
      throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', `${label} identity changed during validation.`, 409);
    }
    return { fd, path: directoryPath, dev: expectedDev, ino: expectedIno, label };
  } catch (err) {
    fsImpl.closeSync(fd);
    throw err;
  }
}

function assertPinnedDirectory(fsImpl, pin) {
  const descriptor = fsImpl.fstatSync(pin.fd);
  const named = fsImpl.lstatSync(pin.path);
  if (!descriptor.isDirectory() || !named.isDirectory() || named.isSymbolicLink() ||
      descriptor.dev !== pin.dev || descriptor.ino !== pin.ino || named.dev !== pin.dev || named.ino !== pin.ino) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', `${pin.label} identity changed during validation.`, 409);
  }
}

function issueValidationLease({ record, filePath, binding, fsImpl, pin, links, owner, controlPins }) {
  const sealedControls = controlPins.map(control => control.kind === 'directory' || control.mutableData ? control : ({
    ...control,
    seal: captureFileSeal(fsImpl, control.path, control.pin.stat.dev, control.pin.stat.ino, control.links)
  }));
  if (sealedControls.some(control => control.kind !== 'directory' && !control.mutableData && !control.seal)) {
    throw manualAllocationError('Validation control-plane identity could not be sealed.');
  }
  const lease = Object.freeze({});
  VALIDATION_LEASES.set(lease, {
    record, filePath, binding: { ...binding }, fsImpl, pin, links, owner,
    controlPins: sealedControls, active: true
  });
  return lease;
}

function assertRecoveryValidationLease(lease, filePath, binding, fsImpl) {
  const state = VALIDATION_LEASES.get(lease);
  const fields = ['recoveryId', 'jobId', 'archiveSha256', 'allocationToken'];
  if (!state || !state.active || state.filePath !== filePath || state.fsImpl !== fsImpl ||
      !state.owner.active || ACTIVE_MUTATIONS.get(state.record.targetDir) !== state.owner ||
      !binding || fields.some(key => binding[key] !== state.binding[key]) ||
      Object.keys(binding).length !== fields.length) {
    throw recoveryError('SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED', 'DLA validation lease is invalid or expired.', 409);
  }
  recheckTargetIdentities(state.record, fsImpl);
  assertPinnedPath(fsImpl, filePath, state.pin, state.links);
  for (const control of state.controlPins) {
    if (control.kind === 'directory') assertPinnedDirectory(fsImpl, control.pin);
    else {
      assertPinnedPath(fsImpl, control.path, control.pin, control.links);
      if (!control.mutableData && !matchesFileSeal(fsImpl, control.path, control.seal)) {
        throw manualAllocationError('Validation control-plane file changed during DLA open.');
      }
    }
  }
  const topology = allocationTopology(state.record, fsImpl);
  if (!['partial_present', 'reconcile_required'].includes(topology.status)) {
    throw recoveryError('SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED', 'Recovery allocation topology changed during validation.', 409);
  }
  return true;
}

function isRecoverableDlaInvalidity(error) {
  return Boolean(error && (
    error.code === 'DLA_SCHEMA_INVALID' ||
    error.code === 'DLA_VALIDATION_FAILED' ||
    error.code === 'SQLITE_CORRUPT' || error.code === 'SQLITE_NOTADB'
  ));
}

async function validateUnderLease({ callback, filePath, record, fsImpl, pin, links, allocation, controlPins }) {
  const binding = { recoveryId: record.recoveryId, jobId: record.jobId, archiveSha256: record.archiveSha256 };
  binding.allocationToken = allocation.token;
  const owner = MUTATION_CONTEXT.getStore();
  const directoryPins = [];
  let ledgerPin;
  let lease;
  try {
    directoryPins.push(pinDirectoryIdentity(fsImpl, record.rootPath, record.rootDev, record.rootIno, 'Recovery root'));
    directoryPins.push(pinDirectoryIdentity(fsImpl, record.targetDir, record.targetDirDev, record.targetDirIno, 'Target directory'));
    ledgerPin = pinPrivateFile(fsImpl, record.ledgerPath, record.ledgerDev, record.ledgerIno, 1, 'Ledger');
    lease = issueValidationLease({
      record, filePath, binding, fsImpl, pin, links, owner,
      controlPins: [
        ...directoryPins.map(pin => ({ kind: 'directory', pin })),
        { kind: 'file', path: record.ledgerPath, pin: ledgerPin, links: 1 },
        ...controlPins.map(item => ({ kind: 'file', ...item }))
      ]
    });
    try {
      const result = await runRecoveryExternal(callback, filePath, binding, lease);
      assertRecoveryValidationLease(lease, filePath, binding, fsImpl);
      return result;
    }
    catch (err) {
      assertRecoveryValidationLease(lease, filePath, binding, fsImpl);
      throw err;
    }
  } finally {
    const state = lease && VALIDATION_LEASES.get(lease);
    if (state) state.active = false;
    closePins(fsImpl, [ledgerPin, ...directoryPins.map(pin => ({ fd: pin.fd }))]);
  }
}

async function validateRetainedRecoveryPartial({ target, validator, fs: fsImpl = fs }) {
  const record = getVerifiedTargetRecord(target);
  return runTargetMutationAsync(record, async () => {
    let partialPin;
    let anchorPin;
    let sidecarPin;
    try {
    recheckTargetIdentities(record, fsImpl);
    const topology = assertMutationTopology(record, fsImpl, ['empty', 'partial_present', 'reconcile_required']);
    if (topology.status === 'empty') return { valid: false, allocationToken: null };
    const allocation = loadAllocationSidecar(record, fsImpl);
    if (!allocation) throw manualAllocationError('Retained partial allocation is not positively owned.');
    record.allocation = allocation;
    let partialExists = true;
    try { fsImpl.lstatSync(record.partialPath); }
    catch (err) { if (err && err.code === 'ENOENT') partialExists = false; else throw err; }
    if (!partialExists) {
      let finalExists = true;
      try { fsImpl.lstatSync(record.dbPath); }
      catch (err) { if (err && err.code === 'ENOENT') finalExists = false; else throw err; }
      const anchorStat = fsImpl.lstatSync(record.anchorPath);
      if (finalExists || anchorStat.nlink !== 1 || anchorStat.dev !== allocation.dev || anchorStat.ino !== allocation.ino) {
        throw manualAllocationError('Anchor-only allocation cannot be safely repaired.');
      }
      fsImpl.linkSync(record.anchorPath, record.partialPath);
      fsyncDirectory(record.targetDir, fsImpl);
      assertMutationTopology(record, fsImpl, ['partial_present']);
    }
    partialPin = pinPrivateFile(fsImpl, record.partialPath, allocation.dev, allocation.ino, 2, 'Partial');
    anchorPin = pinPrivateFile(fsImpl, record.anchorPath, allocation.dev, allocation.ino, 2, 'Anchor');
    sidecarPin = pinPrivateFile(fsImpl, record.allocationPath, record.sidecarDev, record.sidecarIno, 1, 'Allocation sidecar');
    let proof;
    try { proof = await validateUnderLease({ callback: validator, filePath: record.partialPath, record, fsImpl, pin: partialPin, links: 2, allocation,
      controlPins: [{ path: record.anchorPath, pin: anchorPin, links: 2, mutableData: true }, { path: record.allocationPath, pin: sidecarPin, links: 1 }] }); }
    catch (err) {
      if (isRecoverableDlaInvalidity(err)) return { valid: false, allocationToken: allocation.token };
      throw err;
    }
    try { verifyDlaProof(proof, record); }
    catch (err) {
      if (err.code === 'SENSOR_RECOVERY_PARTIAL_INVALID') return { valid: false, allocationToken: allocation.token };
      throw err;
    }
    recheckTargetIdentities(record, fsImpl);
    assertPinnedPath(fsImpl, record.partialPath, partialPin, 2);
    assertPinnedPath(fsImpl, record.anchorPath, anchorPin, 2);
    assertPinnedPath(fsImpl, record.allocationPath, sidecarPin, 1);
    return { valid: true, allocationToken: allocation.token };
    }
    finally { closePins(fsImpl, [sidecarPin, anchorPin, partialPin]); }
  });
}

function fsyncRecoveryData(fsImpl, fd, message) {
  try { fsImpl.fsyncSync(fd); }
  catch (err) {
    const failure = recoveryError('SENSOR_RECOVERY_FSYNC_UNCERTAIN', message, 500);
    failure.cause = sanitizeErrorCause(err);
    throw failure;
  }
}

function fsyncRecoveryDirectory(record, fsImpl, message) {
  try { fsyncDirectory(record.targetDir, fsImpl); }
  catch (err) {
    const failure = recoveryError('SENSOR_RECOVERY_FSYNC_UNCERTAIN', message, 500);
    failure.cause = sanitizeErrorCause(err);
    throw failure;
  }
}

function assertAllocationFileForMutation(record, filePath, links, fsImpl) {
  recheckTargetIdentities(record, fsImpl);
  assertOwnedAllocationSidecar(record, fsImpl);
  const current = fsImpl.lstatSync(filePath);
  if (!matchesPrivateFile(current, record.allocation.dev, record.allocation.ino, links)) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Allocation file changed before mutation.', 409);
  }
}

async function reconcileLinkpairTarget({ record, target, dbStat, partialStat, dbDev, dbIno, allocationToken, validateExisting, fsImpl, step }) {
  const allocation = loadAllocationSidecar(record, fsImpl, allocationToken);
  if (!allocation || allocation.dev !== dbDev || allocation.ino !== dbIno || partialStat.dev !== dbDev || partialStat.ino !== dbIno) {
    throw recoveryError('SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED', 'Published partial ownership is unverified; all names are retained.', 409);
  }
  if (dbStat.nlink !== 3 || partialStat.nlink !== 3) {
    throw recoveryError('SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED', 'Published allocation topology is inconsistent.', 409);
  }
  record.allocation = allocation;
  return finalizePublishedAllocation({ record, target, allocation, validateExisting, fsImpl, step, includePartial: true });
}

async function finalizePublishedAllocation({ record, target, allocation, validateExisting, fsImpl, step, includePartial }) {
  if (typeof validateExisting !== 'function') {
    throw recoveryError('SENSOR_RECOVERY_TARGET_DIVERGENT', 'Positive expected-DLA validation callback is required for existing target verification.', 409);
  }
  const dbStat = fsImpl.lstatSync(record.dbPath);
  let links = 1;
  if (includePartial) links = 3;
  else {
    try { links = fsImpl.lstatSync(record.anchorPath).nlink; }
    catch (err) { if (!err || err.code !== 'ENOENT') throw err; }
  }
  if (![1, 2, 3].includes(links) || dbStat.nlink !== links) {
    throw recoveryError('SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED', 'Published target link topology is inconsistent.', 409);
  }
  if (dbStat.dev !== allocation.dev || dbStat.ino !== allocation.ino) {
    throw recoveryError('SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED', 'Published target does not match allocation anchor identity.', 409);
  }
  const dbPin = pinPrivateFile(fsImpl, record.dbPath, dbStat.dev, dbStat.ino, links, 'Database');
  let partialPin;
  let anchorPin;
  let sidecarPin;
  try {
    if (includePartial) partialPin = pinPrivateFile(fsImpl, record.partialPath, dbStat.dev, dbStat.ino, links, 'Partial');
    if (links > 1) anchorPin = pinPrivateFile(fsImpl, record.anchorPath, dbStat.dev, dbStat.ino, links, 'Anchor');
    sidecarPin = pinPrivateFile(fsImpl, record.allocationPath, record.sidecarDev, record.sidecarIno, 1, 'Allocation sidecar');
    recheckTargetIdentities(record, fsImpl);
    assertMutationTopology(record, fsImpl, ['reconcile_required']);
    assertPinnedPath(fsImpl, record.dbPath, dbPin, links);
    let proof;
    try { proof = await validateUnderLease({ callback: validateExisting, filePath: record.dbPath, record, fsImpl, pin: dbPin, links, allocation,
      controlPins: [
        ...(anchorPin ? [{ path: record.anchorPath, pin: anchorPin, links, mutableData: true }] : []),
        { path: record.allocationPath, pin: sidecarPin, links: 1 }
      ] }); }
    catch (err) {
      const failure = recoveryError('SENSOR_RECOVERY_TARGET_DIVERGENT', 'Existing recovery target validation failed.', 409);
      failure.cause = sanitizeErrorCause(err);
      throw failure;
    }
    verifyDlaProof(proof, record, 'existing');
    assertOwnedAllocationSidecar(record, fsImpl);
    assertMutationTopology(record, fsImpl, ['reconcile_required']);
    const validatedContent = captureDataFingerprint(fsImpl, dbPin.fd);
    recheckTargetIdentities(record, fsImpl);
    assertPinnedPath(fsImpl, record.dbPath, dbPin, links);
    if (partialPin) assertPinnedPath(fsImpl, record.partialPath, partialPin, links);
    if (anchorPin) assertPinnedPath(fsImpl, record.anchorPath, anchorPin, links);
    assertPinnedPath(fsImpl, record.allocationPath, sidecarPin, 1);
    assertOwnedAllocationSidecar(record, fsImpl);
    fsyncRecoveryData(fsImpl, dbPin.fd, 'Validated data fsync failed during publication recovery.');
    fsyncRecoveryDirectory(record, fsImpl, 'Directory fsync failed before publication recovery cleanup.');
    if (includePartial) {
      step('reconcile-linkpair-before-unlink', { target });
      assertMutationTopology(record, fsImpl, ['reconcile_required']);
      assertPinnedPath(fsImpl, record.dbPath, dbPin, links);
      assertPinnedPath(fsImpl, record.partialPath, partialPin, links);
      assertPinnedPath(fsImpl, record.anchorPath, anchorPin, links);
      assertPinnedPath(fsImpl, record.allocationPath, sidecarPin, 1);
      fsImpl.unlinkSync(record.partialPath);
      fsyncRecoveryDirectory(record, fsImpl, 'Directory fsync failed after partial unlink.');
      step('after-partial-unlink', { target });
      assertMutationTopology(record, fsImpl, ['reconcile_required']);
      assertPinnedPath(fsImpl, record.dbPath, dbPin, 2);
      assertPinnedPath(fsImpl, record.anchorPath, anchorPin, 2);
      assertPinnedPath(fsImpl, record.allocationPath, sidecarPin, 1);
    }
    if (anchorPin) {
      assertMutationTopology(record, fsImpl, ['reconcile_required']);
      assertPinnedPath(fsImpl, record.dbPath, dbPin, 2);
      assertPinnedPath(fsImpl, record.anchorPath, anchorPin, 2);
      assertPinnedPath(fsImpl, record.allocationPath, sidecarPin, 1);
      fsImpl.unlinkSync(record.anchorPath);
      fsyncRecoveryDirectory(record, fsImpl, 'Directory fsync failed after anchor unlink.');
      step('after-anchor-unlink', { target });
      assertMutationTopology(record, fsImpl, ['reconcile_required']);
      assertPinnedPath(fsImpl, record.dbPath, dbPin, 1);
      assertPinnedPath(fsImpl, record.allocationPath, sidecarPin, 1);
    }
    assertMutationTopology(record, fsImpl, ['reconcile_required']);
    assertPinnedPath(fsImpl, record.dbPath, dbPin, 1);
    assertPinnedPath(fsImpl, record.allocationPath, sidecarPin, 1);
    removeAllocationSidecar(record, fsImpl, sidecarPin);
    fsyncRecoveryDirectory(record, fsImpl, 'Directory fsync failed after allocation metadata unlink.');
    record.sidecarDev = null;
    record.sidecarIno = null;
    record.sidecarSeal = null;
    assertDataFingerprint(fsImpl, dbPin, validatedContent);
    fsyncFile(record.ledgerPath, fsImpl);
    fsyncDirectory(record.rootPath, fsImpl);
    const finalStat = assertPinnedPath(fsImpl, record.dbPath, dbPin, 1);
    record.verifiedDbSeal = captureFileSeal(fsImpl, record.dbPath, finalStat.dev, finalStat.ino, 1);
    record.verifiedDbDev = finalStat.dev;
    record.verifiedDbIno = finalStat.ino;
    record.allocation = null;
    return finalStat;
  } finally { closePins(fsImpl, [sidecarPin, anchorPin, partialPin, dbPin]); }
}

async function reconcileExistingTarget({ record, target, dbStat, allocationToken, validateExisting, fsImpl, step }) {
  if (!matchesPrivateFile(dbStat, record.targetDirDev, dbStat.ino, dbStat.nlink)) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Recovery database target has unsafe private-file attributes.');
  }

  const dbDev = dbStat.dev;
  const dbIno = dbStat.ino;

  const currentTopology = assertMutationTopology(record, fsImpl, ['reconcile_required', 'final_only']);
  let finalDbStat;
  if (currentTopology.partial) {
    const partialStat = currentTopology.partial;
    finalDbStat = await reconcileLinkpairTarget({ record, target, dbStat, partialStat, dbDev, dbIno, allocationToken, validateExisting, fsImpl, step });
  } else if (currentTopology.status === 'reconcile_required') {
    const allocation = loadAllocationSidecar(record, fsImpl, allocationToken);
    if (!allocation) {
      throw recoveryError('SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED', 'Published allocation sidecar identity is unavailable.', 409);
    }
    record.allocation = allocation;
    finalDbStat = await finalizePublishedAllocation({ record, target, allocation, validateExisting, fsImpl, step, includePartial: false });
  } else {
    if (dbStat.nlink !== 1) {
      throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Recovery database target has unsafe hardlinks.', 409);
    }
    if (typeof validateExisting !== 'function') {
      throw recoveryError('SENSOR_RECOVERY_TARGET_DIVERGENT', 'Positive expected-DLA validation callback is required for existing target verification.', 409);
    }

    const dbPin = pinPrivateFile(fsImpl, record.dbPath, dbDev, dbIno, 1, 'Database');
    try {
      recheckTargetIdentities(record, fsImpl);
      assertMutationTopology(record, fsImpl, ['final_only']);
      assertPinnedPath(fsImpl, record.dbPath, dbPin, 1);

      let proof;
      try {
        proof = await runRecoveryExternal(validateExisting, record.dbPath, {
          recoveryId: record.recoveryId,
          jobId: record.jobId,
          archiveSha256: record.archiveSha256
        });
      } catch (valErr) {
        const failure = recoveryError('SENSOR_RECOVERY_TARGET_DIVERGENT', 'Existing recovery target validation failed.', 409);
        failure.cause = sanitizeErrorCause(valErr);
        throw failure;
      }
      verifyDlaProof(proof, record, 'existing');
      assertMutationTopology(record, fsImpl, ['final_only']);
      recheckTargetIdentities(record, fsImpl);
      assertPinnedPath(fsImpl, record.dbPath, dbPin, 1);
      const validatedContent = captureDataFingerprint(fsImpl, dbPin.fd);

      try {
        fsyncDirectory(record.targetDir, fsImpl);
        fsImpl.fsyncSync(dbPin.fd);
        fsyncFile(record.ledgerPath, fsImpl);
        fsyncDirectory(record.rootPath, fsImpl);
      } catch (fsyncErr) {
        const failure = recoveryError('SENSOR_RECOVERY_FSYNC_UNCERTAIN', 'Directory fsync failed during target verification; retry required.', 500);
        failure.cause = sanitizeErrorCause(fsyncErr);
        throw failure;
      }

      assertDataFingerprint(fsImpl, dbPin, validatedContent);
      assertMutationTopology(record, fsImpl, ['final_only']);
      finalDbStat = assertPinnedPath(fsImpl, record.dbPath, dbPin, 1);
      const finalSeal = captureFileSeal(fsImpl, record.dbPath, dbDev, dbIno, 1);
      if (!finalSeal || !matchesFileSeal(fsImpl, record.dbPath, finalSeal)) {
        throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Final-only target changed during its durability check.', 409);
      }
      record.verifiedDbSeal = finalSeal;
    } finally {
      closePins(fsImpl, [dbPin]);
    }
  }

  assertMutationTopology(record, fsImpl, ['final_only']);
  record.verifiedDbDev = finalDbStat.dev;
  record.verifiedDbIno = finalDbStat.ino;
  record.allocation = null;
  record.sidecarDev = null;
  record.sidecarIno = null;
  record.sidecarSeal = null;
  return Object.freeze({
    status: 'verified_existing',
    recoveryId: record.recoveryId,
    dbPath: record.dbPath,
    publicSummary: () => Object.freeze({
      recoveryId: record.recoveryId,
      status: 'verified_existing'
    })
  });
}

function executePartialPublicationSteps({ record, target, partialPin, anchorPin, sidecarPin, validatedContent, fsImpl, step }) {
  step('before-fsync-partial', { target });
  assertMutationTopology(record, fsImpl, ['partial_present']);
  assertDataFingerprint(fsImpl, partialPin, validatedContent);
  assertPinnedPath(fsImpl, record.partialPath, partialPin, 2);
  assertPinnedPath(fsImpl, record.anchorPath, anchorPin, 2);
  assertPinnedPath(fsImpl, record.allocationPath, sidecarPin, 1);
  fsyncRecoveryData(fsImpl, partialPin.fd, 'Validated partial data fsync failed before publication.');

  step('before-link', { target });
  assertMutationTopology(record, fsImpl, ['partial_present']);
  assertDataFingerprint(fsImpl, partialPin, validatedContent);
  assertAllocationFileForMutation(record, record.partialPath, 2, fsImpl);
  assertPinnedPath(fsImpl, record.partialPath, partialPin, 2);
  assertPinnedPath(fsImpl, record.anchorPath, anchorPin, 2);
  assertPinnedPath(fsImpl, record.allocationPath, sidecarPin, 1);
  try {
    fsImpl.linkSync(record.partialPath, record.dbPath);
  } catch (linkErr) {
    if (linkErr && linkErr.code === 'EEXIST') {
      throw recoveryError('SENSOR_RECOVERY_TARGET_DIVERGENT', 'Target database already exists; no-replace publication blocked.', 409);
    }
    throw linkErr;
  }
  step('after-link', { target });
  assertMutationTopology(record, fsImpl, ['reconcile_required']);
  assertDataFingerprint(fsImpl, partialPin, validatedContent);

  assertAllocationFileForMutation(record, record.partialPath, 3, fsImpl);
  assertPinnedPath(fsImpl, record.partialPath, partialPin, 3);
  assertPinnedPath(fsImpl, record.dbPath, partialPin, 3);
  assertPinnedPath(fsImpl, record.anchorPath, anchorPin, 3);
  assertPinnedPath(fsImpl, record.allocationPath, sidecarPin, 1);
  fsyncRecoveryDirectory(record, fsImpl, 'Directory fsync failed after final link creation.');
  step('after-publish-link-fsync', { target });
  assertMutationTopology(record, fsImpl, ['reconcile_required']);
  assertPinnedPath(fsImpl, record.partialPath, partialPin, 3);
  assertPinnedPath(fsImpl, record.dbPath, partialPin, 3);
  assertPinnedPath(fsImpl, record.anchorPath, anchorPin, 3);
  assertPinnedPath(fsImpl, record.allocationPath, sidecarPin, 1);
  fsImpl.unlinkSync(record.partialPath);
  fsyncRecoveryDirectory(record, fsImpl, 'Directory fsync failed after partial unlink.');
  step('after-partial-unlink', { target });
  assertMutationTopology(record, fsImpl, ['reconcile_required']);
  assertPinnedPath(fsImpl, record.dbPath, partialPin, 2);
  assertPinnedPath(fsImpl, record.anchorPath, anchorPin, 2);
  assertPinnedPath(fsImpl, record.allocationPath, sidecarPin, 1);
  fsImpl.unlinkSync(record.anchorPath);
  fsyncRecoveryDirectory(record, fsImpl, 'Directory fsync failed after anchor unlink.');
  step('after-anchor-unlink', { target });
  assertMutationTopology(record, fsImpl, ['reconcile_required']);
  assertPinnedPath(fsImpl, record.dbPath, partialPin, 1);
  assertPinnedPath(fsImpl, record.allocationPath, sidecarPin, 1);
  removeAllocationSidecar(record, fsImpl, sidecarPin);
  fsyncRecoveryDirectory(record, fsImpl, 'Directory fsync failed after sidecar unlink.');
  record.sidecarDev = null;
  record.sidecarIno = null;
  record.sidecarSeal = null;
  step('after-unlink', { target });

  try {
    fsyncFile(record.ledgerPath, fsImpl);
    fsyncDirectory(record.rootPath, fsImpl);
  } catch (fsyncErr) {
    const failure = recoveryError('SENSOR_RECOVERY_FSYNC_UNCERTAIN', 'Directory fsync failed after publication; reconcile required.', 500);
    failure.cause = sanitizeErrorCause(fsyncErr);
    throw failure;
  }
  const finalStat = assertPinnedPath(fsImpl, record.dbPath, partialPin, 1);
  assertDataFingerprint(fsImpl, partialPin, validatedContent);
  const finalSeal = captureFileSeal(fsImpl, record.dbPath, finalStat.dev, finalStat.ino, 1);
  step('after-fsync', { target });
  assertPinnedPath(fsImpl, record.dbPath, partialPin, 1);
  if (!matchesFileSeal(fsImpl, record.dbPath, finalSeal)) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Published database changed after the final durability check.', 409);
  }
  record.verifiedDbDev = finalStat.dev;
  record.verifiedDbIno = finalStat.ino;
  record.verifiedDbSeal = finalSeal;
  record.allocation = null;
}

async function publishFromPartialTarget({ record, target, allocationToken, validatePartial, fsImpl, step }) {
  assertMutationTopology(record, fsImpl, ['partial_present']);
  const existingAlloc = loadAllocationSidecar(record, fsImpl, allocationToken);
  if (!existingAlloc) {
    throw recoveryError('SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED', 'Partial recovery database has no committed policy-owned allocation.', 409);
  }
  record.allocation = existingAlloc;

  if (typeof validatePartial !== 'function') {
    throw recoveryError('SENSOR_RECOVERY_PARTIAL_INVALID', 'Positive expected-DLA validation callback is required for publication.', 400);
  }

  let partialPin;
  let anchorPin;
  let sidecarPin;
  try {
    partialPin = pinPrivateFile(fsImpl, record.partialPath, existingAlloc.dev, existingAlloc.ino, 2, 'Partial');
    anchorPin = pinPrivateFile(fsImpl, record.anchorPath, existingAlloc.dev, existingAlloc.ino, 2, 'Anchor');
    sidecarPin = pinPrivateFile(fsImpl, record.allocationPath, record.sidecarDev, record.sidecarIno, 1, 'Allocation sidecar');
    recheckTargetIdentities(record, fsImpl);
    assertMutationTopology(record, fsImpl, ['partial_present']);
    assertPinnedPath(fsImpl, record.partialPath, partialPin, 2);
    assertPinnedPath(fsImpl, record.anchorPath, anchorPin, 2);
    assertPinnedPath(fsImpl, record.allocationPath, sidecarPin, 1);

    let proof;
    try {
      proof = await validateUnderLease({ callback: validatePartial, filePath: record.partialPath, record, fsImpl, pin: partialPin, links: 2, allocation: existingAlloc,
        controlPins: [{ path: record.anchorPath, pin: anchorPin, links: 2, mutableData: true }, { path: record.allocationPath, pin: sidecarPin, links: 1 }] });
    } catch (valErr) {
      if (valErr && (typeof valErr.code === 'string') && (
        valErr.code.startsWith('SENSOR_RECOVERY_') ||
        /^(?:EACCES|EIO|EPERM|ENOENT|ENOTDIR|EMFILE|ENFILE|ENOMEM|ENOSPC|EDQUOT|EROFS)$/.test(valErr.code) ||
        /^SQLITE_(?:IOERR(?:_.*)?|BUSY(?:_.*)?|LOCKED(?:_.*)?|FULL|READONLY|CANTOPEN|NOMEM)$/.test(valErr.code)
      )) throw valErr;
      const failure = recoveryError('SENSOR_RECOVERY_PARTIAL_INVALID', 'Partial recovery database validation failed.', 400);
      failure.cause = sanitizeErrorCause(valErr);
      throw failure;
    }
    verifyDlaProof(proof, record);
    const validatedContent = captureDataFingerprint(fsImpl, partialPin.fd);
    recheckTargetIdentities(record, fsImpl);
    assertPinnedPath(fsImpl, record.partialPath, partialPin, 2);
    assertPinnedPath(fsImpl, record.anchorPath, anchorPin, 2);
    assertPinnedPath(fsImpl, record.allocationPath, sidecarPin, 1);

    executePartialPublicationSteps({ record, target, partialPin, anchorPin, sidecarPin, validatedContent, fsImpl, step });
  } finally {
    closePins(fsImpl, [sidecarPin, anchorPin, partialPin]);
  }

  return Object.freeze({
    status: 'published',
    recoveryId: record.recoveryId,
    dbPath: record.dbPath,
    publicSummary: () => Object.freeze({
      recoveryId: record.recoveryId,
      status: 'published'
    })
  });
}

async function publishRecoveryTarget({
  target,
  allocationToken = null,
  validatePartial,
  validateExisting,
  fs: fsImpl = fs,
  step = () => {}
}) {
  const record = getVerifiedTargetRecord(target);
  const externalStep = step;
  step = (...args) => runRecoveryExternal(externalStep, ...args);
  return runTargetMutationAsync(record, async () => {

  recheckTargetIdentities(record, fsImpl);
  assertMutationTopology(record, fsImpl, ['empty', 'partial_present', 'reconcile_required', 'final_only']);
  let dbStat = null;
  let dbExists = false;
  try {
    dbStat = fsImpl.lstatSync(record.dbPath);
    dbExists = true;
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }

  if (dbExists) {
    return await reconcileExistingTarget({ record, target, dbStat, allocationToken, validateExisting, fsImpl, step });
  }

  return await publishFromPartialTarget({ record, target, allocationToken, validatePartial, fsImpl, step });
  });
}

function inspectDirectoryAndLedger(record, fsImpl) {
  let rStat;
  try {
    rStat = fsImpl.lstatSync(record.rootPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return { exists: false, errorStatus: 'not_found' };
    if (err && (err.code === 'EACCES' || err.code === 'EPERM')) return { exists: true, errorStatus: 'inaccessible' };
    throw err;
  }
  if (rStat.isSymbolicLink() || !rStat.isDirectory() || (rStat.mode & 0o777) !== DIR_MODE || rStat.uid !== process.getuid() || rStat.dev !== record.rootDev || rStat.ino !== record.rootIno) {
    return { exists: true, errorStatus: 'corrupt' };
  }

  let dirStat;
  try {
    dirStat = fsImpl.lstatSync(record.targetDir);
  } catch (err) {
    if (err && err.code === 'ENOENT') return { exists: false, errorStatus: 'not_found' };
    if (err && (err.code === 'EACCES' || err.code === 'EPERM')) return { exists: true, errorStatus: 'inaccessible' };
    throw err;
  }

  if (dirStat.isSymbolicLink() || !dirStat.isDirectory() || (dirStat.mode & 0o777) !== DIR_MODE || dirStat.uid !== process.getuid() || dirStat.dev !== record.targetDirDev || dirStat.ino !== record.targetDirIno) {
    return { exists: true, errorStatus: 'corrupt' };
  }
  if (fsImpl.realpathSync(record.targetDir) !== record.targetDir) {
    return { exists: true, errorStatus: 'corrupt' };
  }

  let ledgerStat;
  try {
    ledgerStat = fsImpl.lstatSync(record.ledgerPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return { exists: true, errorStatus: 'unbound' };
    if (err && (err.code === 'EACCES' || err.code === 'EPERM')) return { exists: true, errorStatus: 'inaccessible' };
    throw err;
  }

  if (ledgerStat.isSymbolicLink() || !ledgerStat.isFile() || ledgerStat.nlink !== 1 || (ledgerStat.mode & 0o777) !== FILE_MODE || ledgerStat.uid !== process.getuid() || ledgerStat.dev !== record.targetDirDev) {
    return { exists: true, errorStatus: 'corrupt' };
  }

  let ledger;
  try {
    const raw = readBoundedFileSync(record.ledgerPath, fsImpl, 4096);
    ledger = JSON.parse(raw);
  } catch (_) {
    return { exists: true, errorStatus: 'corrupt' };
  }

  try {
    validateExactLedger(ledger, record.recoveryId, record.jobId, record.archiveSha256);
  } catch (err) {
    if (err && err.code === 'SENSOR_RECOVERY_TARGET_DIVERGENT') {
      return { exists: true, errorStatus: 'divergent', ledger };
    }
    return { exists: true, errorStatus: 'corrupt', ledger };
  }

  const boundaryIntact = rStat.ino === record.rootIno && dirStat.ino === record.targetDirIno && ledgerStat.ino === record.ledgerIno;
  return { exists: true, ledger, boundaryIntact };
}

function allocationTopology(record, fsImpl) {
  const names = [record.partialPath, record.anchorPath, record.dbPath, record.allocationPath];
  const stats = names.map(name => {
    try { return fsImpl.lstatSync(name); }
    catch (err) { if (err && err.code === 'ENOENT') return null; throw err; }
  });
  const [partial, anchor, final, sidecar] = stats;
  const data = [partial, anchor, final].filter(Boolean);
  const owned = data.length > 0 && data.every(stat => stat.dev === data[0].dev && stat.ino === data[0].ino &&
    matchesPrivateFile(stat, data[0].dev, data[0].ino, data[0].nlink));
  if (!sidecar) {
    if (!partial && !anchor && !final) return { status: 'empty', partial, anchor, final, sidecar };
    if (!partial && !anchor && final && matchesPrivateFile(final, record.targetDirDev, final.ino, 1)) return { status: 'final_only', partial, anchor, final, sidecar };
    if (final && (final.isSymbolicLink() || !final.isFile())) return { status: 'corrupt', partial, anchor, final, sidecar };
    if ((partial && (partial.isSymbolicLink() || !partial.isFile())) || (anchor && (anchor.isSymbolicLink() || !anchor.isFile()))) return { status: 'corrupt', partial, anchor, final, sidecar };
    return { status: 'manual_resolution_required', partial, anchor, final, sidecar };
  }
  if (!matchesPrivateFile(sidecar, record.targetDirDev, sidecar.ino, 1)) return { status: 'manual_resolution_required', partial, anchor, final, sidecar };
  if (record.allocation && record.allocation.sidecarOnly && data.length) {
    return { status: 'manual_resolution_required', partial, anchor, final, sidecar };
  }
  try {
    const allocation = loadAllocationSidecar(record, fsImpl);
    if (!allocation) return { status: 'manual_resolution_required', partial, anchor, final, sidecar };
    if (!data.length) return allocation.sidecarOnly ? { status: 'sidecar_only', partial, anchor, final, sidecar } : { status: 'manual_resolution_required', partial, anchor, final, sidecar };
    const same = data.every(stat => stat.dev === allocation.dev && stat.ino === allocation.ino);
    if (!same || !owned) return { status: 'manual_resolution_required', partial, anchor, final, sidecar };
  } catch (err) {
    if (err && typeof err.code === 'string' && err.code.startsWith('SENSOR_RECOVERY_')) {
      return { status: 'manual_resolution_required', partial, anchor, final, sidecar };
    }
    throw err;
  }
  if (partial && anchor && !final && partial.nlink === 2 && anchor.nlink === 2) return { status: 'partial_present', partial, anchor, final, sidecar };
  if (!partial && anchor && !final && anchor.nlink === 1) return { status: 'reconcile_required', partial, anchor, final, sidecar };
  if (final && partial && anchor && final.nlink === 3 && partial.nlink === 3 && anchor.nlink === 3) return { status: 'reconcile_required', partial, anchor, final, sidecar };
  if (final && !partial && anchor && final.nlink === 2 && anchor.nlink === 2) return { status: 'reconcile_required', partial, anchor, final, sidecar };
  if (final && !partial && !anchor && final.nlink === 1) return { status: 'reconcile_required', partial, anchor, final, sidecar };
  return { status: 'manual_resolution_required', partial, anchor, final, sidecar };
}

function manualAllocationError(message) {
  return recoveryError('SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED', message, 409);
}

function assertMutationTopology(record, fsImpl, accepted) {
  const topology = allocationTopology(record, fsImpl);
  if (!accepted.includes(topology.status)) {
    throw manualAllocationError('Recovery allocation topology requires manual resolution.');
  }
  return topology;
}

function inspectDataFilesStatus(record, boundaryIntact, fsImpl) {
  let topology;
  try { topology = allocationTopology(record, fsImpl); }
  catch (err) {
    if (err && (err.code === 'EACCES' || err.code === 'EPERM')) return { status: 'inaccessible', dbStat: null, partialStat: null };
    throw err;
  }
  const { partial: partialStat, final: dbStat } = topology;
  if (topology.status !== 'empty' && topology.status !== 'final_only' && topology.status !== 'partial_present' && topology.status !== 'reconcile_required') {
    return { status: topology.status, dbStat, partialStat };
  }
  if (topology.status === 'partial_present' || topology.status === 'reconcile_required') return { status: topology.status, dbStat, partialStat };
  if (!dbStat) return { status: 'empty', dbStat, partialStat };
  const isVerified = Boolean(boundaryIntact && record.verifiedDbDev !== null && matchesPrivateFile(dbStat, record.verifiedDbDev, record.verifiedDbIno, 1) && matchesFileSeal(fsImpl, record.dbPath, record.verifiedDbSeal));
  return { status: isVerified ? 'published' : 'unverified', dbStat, partialStat };
}

function inspectRecoveryTarget({ target, fs: fsImpl = fs }) {
  const record = getVerifiedTargetRecord(target);

  const dirLedger = inspectDirectoryAndLedger(record, fsImpl);
  if (dirLedger.errorStatus) {
    return Object.freeze({
      exists: dirLedger.exists,
      status: dirLedger.errorStatus,
      recoveryId: record.recoveryId,
      ledger: dirLedger.ledger || null,
      publicSummary: () => Object.freeze({ recoveryId: record.recoveryId, status: dirLedger.errorStatus })
    });
  }

  const { status, dbStat, partialStat } = inspectDataFilesStatus(record, dirLedger.boundaryIntact, fsImpl);

  return Object.freeze({
    exists: true,
    status,
    recoveryId: record.recoveryId,
    ledger: dirLedger.ledger,
    dbStat,
    partialStat,
    publicSummary: () => Object.freeze({ recoveryId: record.recoveryId, status })
  });
}

module.exports = {
  LEDGER_CONTRACT_VERSION,
  TARGET_DB_FILENAME,
  TARGET_PARTIAL_FILENAME,
  TARGET_LEDGER_FILENAME,
  TARGET_ALLOCATION_FILENAME,
  TARGET_ALLOCATION_ANCHOR_FILENAME,
  normalizeRecoveryProtectedRoots,
  validateRecoveryRoot,
  resolveRecoveryTarget,
  allocateRecoveryPartial,
  publishRecoveryTarget,
  cleanTransientPartial,
  withRecoveryTargetMutation,
  runRecoveryExternal,
  assertRecoveryValidationLease,
  validateRetainedRecoveryPartial,
  inspectRecoveryTarget
};
