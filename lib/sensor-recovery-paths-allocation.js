'use strict';

const crypto = require('crypto');
const {
  ALLOCATION_CONTRACT_VERSION,
  TARGET_ALLOCATION_ANCHOR_FILENAME,
  ALLOCATION_TOKEN_RE,
  FILE_MODE,
  recoveryError,
  matchesPrivateFile,
  readBoundedFileSync,
  fsyncDirectory,
  writeAllSync,
  validateExactAllocation
} = require('./sensor-recovery-paths-guards');
const {
  assertPrivateDescriptor, pinPrivateFile, assertPinnedPath, closePin, closePins,
  captureFileSeal, matchesFileSeal
} = require('./sensor-recovery-paths-pin');

function retainSidecarIdentity(record, stat, seal) {
  record.sidecarDev = stat.dev;
  record.sidecarIno = stat.ino;
  record.sidecarSeal = seal;
}

function persistAllocationSidecar(record, { token, dev, ino }, fsImpl) {
  const sidecarPayload = JSON.stringify({
    allocated_at_utc: new Date().toISOString(),
    allocation_token: token,
    anchor_filename: TARGET_ALLOCATION_ANCHOR_FILENAME,
    archive_sha256: record.archiveSha256,
    contract_version: ALLOCATION_CONTRACT_VERSION,
    job_id: record.jobId,
    partial_dev: dev,
    partial_ino: ino,
    recovery_id: record.recoveryId
  });

  const flags = fsImpl.constants.O_CREAT | fsImpl.constants.O_EXCL | fsImpl.constants.O_WRONLY | fsImpl.constants.O_NOFOLLOW;
  let fd;
  try {
    fd = fsImpl.openSync(record.allocationPath, flags, FILE_MODE);
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      throw recoveryError('SENSOR_RECOVERY_TARGET_DIVERGENT', 'Allocation sidecar collision detected.', 409);
    }
    throw err;
  }

  let sidecarPin;
  try {
    writeAllSync(fsImpl, fd, Buffer.from(sidecarPayload, 'utf8'));
    fsImpl.fsyncSync(fd);
    const descriptorStat = assertPrivateDescriptor(fsImpl, fd, record.targetDirDev, fsImpl.fstatSync(fd).ino, 1, 'Allocation sidecar');
    const pathStat = fsImpl.lstatSync(record.allocationPath);
    if (!matchesPrivateFile(pathStat, descriptorStat.dev, descriptorStat.ino, 1)) {
      throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Persisted allocation sidecar identity is unsafe: name differs from its creation descriptor.', 500);
    }
    sidecarPin = pinPrivateFile(fsImpl, record.allocationPath, descriptorStat.dev, descriptorStat.ino, 1, 'Allocation sidecar');
    const seal = captureFileSeal(fsImpl, record.allocationPath, descriptorStat.dev, descriptorStat.ino, 1);
    if (!seal) throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Persisted allocation sidecar could not be sealed.', 500);
    retainSidecarIdentity(record, descriptorStat, seal);
  } finally {
    try {
      fsImpl.closeSync(fd);
    } finally {
      if (sidecarPin) closePin(fsImpl, sidecarPin);
    }
  }
}

function loadOrphanAllocation(record, sidecar, fsImpl) {
  if (record.dbPath) {
    let dbStat;
    try { dbStat = fsImpl.lstatSync(record.dbPath); }
    catch (err) { if (!err || err.code !== 'ENOENT') throw err; }
    if (dbStat && dbStat.dev === sidecar.partial_dev && dbStat.ino === sidecar.partial_ino && dbStat.nlink === 1) {
      return {
        token: sidecar.allocation_token, dev: sidecar.partial_dev, ino: sidecar.partial_ino,
        jobId: sidecar.job_id, archiveSha256: sidecar.archive_sha256,
        recoveryId: sidecar.recovery_id, orphanRecovered: true
      };
    }
  }
  let anchorStat;
  try { anchorStat = fsImpl.lstatSync(record.anchorPath); }
  catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
    if (!record.dbPath) throw recoveryError('SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED', 'Allocation sidecar has no data or anchor ownership proof.', 409);
    let finalStat;
    try { finalStat = fsImpl.lstatSync(record.dbPath); }
    catch (finalErr) {
      if (finalErr && finalErr.code === 'ENOENT') {
        return { token: sidecar.allocation_token, dev: sidecar.partial_dev, ino: sidecar.partial_ino, jobId: sidecar.job_id, archiveSha256: sidecar.archive_sha256, recoveryId: sidecar.recovery_id, sidecarOnly: true };
      }
      throw finalErr;
    }
    if (finalStat.dev === sidecar.partial_dev && finalStat.ino === sidecar.partial_ino && finalStat.nlink === 1) {
      return {
        token: sidecar.allocation_token, dev: sidecar.partial_dev, ino: sidecar.partial_ino,
        jobId: sidecar.job_id, archiveSha256: sidecar.archive_sha256,
        recoveryId: sidecar.recovery_id, orphanRecovered: true
      };
    }
    throw recoveryError('SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED', 'Missing anchor does not match the final allocation.', 409);
  }
  let finalStat = null;
  try { finalStat = fsImpl.lstatSync(record.dbPath); }
  catch (err) { if (!err || err.code !== 'ENOENT') throw err; }
  const links = finalStat && finalStat.dev === sidecar.partial_dev && finalStat.ino === sidecar.partial_ino ? finalStat.nlink : 1;
  if (!matchesPrivateFile(anchorStat, sidecar.partial_dev, sidecar.partial_ino, links)) {
    throw recoveryError('SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED', 'Allocation anchor identity is unsafe.', 409);
  }
  return {
    token: sidecar.allocation_token, dev: sidecar.partial_dev, ino: sidecar.partial_ino,
    jobId: sidecar.job_id, archiveSha256: sidecar.archive_sha256,
    recoveryId: sidecar.recovery_id, orphanRecovered: true
  };
}

function loadAllocationSidecar(record, fsImpl, expectedToken = null) {
  if (record.allocation && expectedToken !== null && expectedToken !== record.allocation.token) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Supplied allocation token conflicts with retained ownership.', 409);
  }
  let sStat;
  try {
    sStat = fsImpl.lstatSync(record.allocationPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }

  if (!matchesPrivateFile(sStat, record.targetDirDev, sStat.ino, 1)) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Durable allocation sidecar file has unsafe attributes.', 500);
  }

  const raw = readBoundedFileSync(record.allocationPath, fsImpl, 4096);
  let sidecar;
  try {
    sidecar = JSON.parse(raw);
  } catch (_) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Durable allocation sidecar is corrupt.', 500);
  }

  validateExactAllocation(sidecar, record.recoveryId, record.jobId, record.archiveSha256,
    expectedToken !== null ? expectedToken : (record.allocation && record.allocation.token));
  if (record.allocation && (sidecar.partial_dev !== record.allocation.dev || sidecar.partial_ino !== record.allocation.ino)) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Reloaded allocation conflicts with retained data identity.', 409);
  }
  if (record.sidecarIno != null && (sStat.dev !== record.sidecarDev || sStat.ino !== record.sidecarIno)) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Reloaded sidecar conflicts with retained metadata identity.', 409);
  }
  const sidecarSeal = captureFileSeal(fsImpl, record.allocationPath, sStat.dev, sStat.ino, 1);
  if (!sidecarSeal || (record.sidecarSeal && !matchesFileSeal(fsImpl, record.allocationPath, record.sidecarSeal))) {
    throw recoveryError('SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED', 'Allocation sidecar changed since ownership was retained.', 409);
  }

  let partialStat;
  try {
    partialStat = fsImpl.lstatSync(record.partialPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      const orphan = loadOrphanAllocation(record, sidecar, fsImpl);
      retainSidecarIdentity(record, sStat, sidecarSeal);
      return orphan;
    }
    throw err;
  }

  if (partialStat.dev !== sidecar.partial_dev || partialStat.ino !== sidecar.partial_ino) {
    throw recoveryError('SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED', 'Partial database inode does not match durable allocation anchor.', 409);
  }

  let anchorStat;
  try {
    anchorStat = fsImpl.lstatSync(record.anchorPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw recoveryError('SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED', 'Committed allocation anchor is missing.', 409);
    }
    throw err;
  }
  let finalStat = null;
  try { finalStat = fsImpl.lstatSync(record.dbPath); }
  catch (err) { if (!err || err.code !== 'ENOENT') throw err; }
  const linkCount = finalStat && finalStat.dev === sidecar.partial_dev && finalStat.ino === sidecar.partial_ino ? 3 : 2;
  if (finalStat && (finalStat.dev !== sidecar.partial_dev || finalStat.ino !== sidecar.partial_ino)) {
    throw recoveryError('SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED', 'Final target conflicts with retained allocation identity.', 409);
  }
  if (!matchesPrivateFile(anchorStat, sidecar.partial_dev, sidecar.partial_ino, linkCount)) {
    throw recoveryError('SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED', 'Allocation anchor does not share the partial inode.', 409);
  }

  const allocation = {
    token: sidecar.allocation_token,
    dev: sidecar.partial_dev,
    ino: sidecar.partial_ino,
    jobId: sidecar.job_id,
    archiveSha256: sidecar.archive_sha256,
    recoveryId: sidecar.recovery_id
  };
  retainSidecarIdentity(record, sStat, sidecarSeal);
  return allocation;
}

function assertOwnedAllocationSidecar(record, fsImpl) {
  let sStat;
  try {
    sStat = fsImpl.lstatSync(record.allocationPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Owned allocation sidecar is missing.', 409);
    }
    throw err;
  }

  if (record.sidecarDev !== null && record.sidecarIno !== null && (sStat.dev !== record.sidecarDev || sStat.ino !== record.sidecarIno)) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Durable allocation sidecar identity mismatch or unowned.', 409);
  }

  if (!matchesPrivateFile(sStat, record.targetDirDev, sStat.ino, 1)) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Durable allocation sidecar file has unsafe attributes.', 500);
  }
  if (record.sidecarSeal && !matchesFileSeal(fsImpl, record.allocationPath, record.sidecarSeal)) {
    throw recoveryError('SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED', 'Allocation sidecar changed since ownership was retained.', 409);
  }

  const raw = readBoundedFileSync(record.allocationPath, fsImpl, 4096);
  let sidecar;
  try {
    sidecar = JSON.parse(raw);
  } catch (_) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Durable allocation sidecar is corrupt.', 500);
  }

  if (!record.allocation) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Allocation sidecar has no retained ownership proof.', 409);
  }
  validateExactAllocation(sidecar, record.recoveryId, record.jobId, record.archiveSha256, record.allocation.token);
  if (sidecar.partial_dev !== record.allocation.dev || sidecar.partial_ino !== record.allocation.ino) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Allocation sidecar dev/ino does not match owned allocation.', 409);
  }
  const seal = captureFileSeal(fsImpl, record.allocationPath, sStat.dev, sStat.ino, 1);
  if (!seal) throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Allocation sidecar could not be sealed.', 409);
  if (!record.sidecarSeal) retainSidecarIdentity(record, sStat, seal);
}

function removeAllocationSidecar(record, fsImpl, sidecarPin = null) {
  try {
    fsImpl.lstatSync(record.allocationPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }
  if (sidecarPin) assertPinnedPath(fsImpl, record.allocationPath, sidecarPin, 1);
  assertOwnedAllocationSidecar(record, fsImpl);
  fsImpl.unlinkSync(record.allocationPath);
}

function assertAbsent(fsImpl, filePath, message) {
  try {
    fsImpl.lstatSync(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }
  throw recoveryError('SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED', message, 409);
}

function assertCleanupRemainder(record, fsImpl, pins, dataLinks) {
  assertAbsent(fsImpl, record.dbPath, 'Final target appeared during cleanup.');
  assertAbsent(fsImpl, record.partialPath, 'Partial path was replaced during cleanup.');
  try {
    assertPinnedPath(fsImpl, record.anchorPath, pins.anchor, dataLinks);
    assertPinnedPath(fsImpl, record.allocationPath, pins.sidecar, 1);
  } catch (err) {
    if (err && err.code === 'SENSOR_RECOVERY_STORAGE_INSECURE') {
      throw recoveryError('SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED', 'Cleanup ownership changed; remaining names are retained.', 409);
    }
    throw err;
  }
}

function allocateRecoveryPartialCore(record, {
  allocationToken,
  content,
  fsImpl
}) {
  if (allocationToken !== null && (typeof allocationToken !== 'string' || !ALLOCATION_TOKEN_RE.test(allocationToken))) {
    throw recoveryError('SENSOR_RECOVERY_TARGET_INVALID', 'Invalid allocationToken: must be non-empty bounded string if provided.', 400);
  }

  const existing = loadAllocationSidecar(record, fsImpl, allocationToken);
  if (existing) {
    if (existing.sidecarOnly) throw recoveryError('SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED', 'Metadata-only allocation cannot be reused.', 409);
    let partialStat = null;
    try { partialStat = fsImpl.lstatSync(record.partialPath); }
    catch (err) { if (!err || err.code !== 'ENOENT') throw err; }
    if (!partialStat) {
      const anchorStat = fsImpl.lstatSync(record.anchorPath);
      if (allocationToken !== existing.token || anchorStat.dev !== existing.dev || anchorStat.ino !== existing.ino || anchorStat.nlink !== 1) {
        throw recoveryError('SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED', 'Anchor-only allocation cannot be rebound or replaced.', 409);
      }
      fsImpl.linkSync(record.anchorPath, record.partialPath);
      fsyncDirectory(record.targetDir, fsImpl);
      partialStat = fsImpl.lstatSync(record.partialPath);
    }
    if (partialStat.dev === existing.dev && partialStat.ino === existing.ino && allocationToken === existing.token) {
      record.allocation = existing;
      return Object.freeze({ allocationToken: existing.token, partialPath: record.partialPath, dev: existing.dev, ino: existing.ino });
    }
  }
  for (const name of [record.partialPath, record.anchorPath, record.dbPath, record.allocationPath]) {
    try { fsImpl.lstatSync(name); throw recoveryError('SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED', 'Recovery allocation residue requires manual resolution.', 409); }
    catch (err) { if (!err || err.code !== 'ENOENT') throw err; }
  }

  const token = allocationToken || crypto.randomUUID();
  const flags = fsImpl.constants.O_CREAT | fsImpl.constants.O_EXCL | fsImpl.constants.O_WRONLY | fsImpl.constants.O_NOFOLLOW;
  let fd;
  try {
    fd = fsImpl.openSync(record.partialPath, flags, FILE_MODE);
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      throw recoveryError('SENSOR_RECOVERY_TARGET_DIVERGENT', 'Partial allocation race detected; partial file already exists.', 409);
    }
    throw err;
  }

  let newStat;
  try {
    if (content !== null) {
      const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
      writeAllSync(fsImpl, fd, buf);
    }
    newStat = assertPrivateDescriptor(fsImpl, fd, record.targetDirDev, fsImpl.fstatSync(fd).ino, 1, 'Created partial');
    const namedStat = fsImpl.lstatSync(record.partialPath);
    if (!matchesPrivateFile(namedStat, newStat.dev, newStat.ino, 1)) {
      throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Created partial name differs from its creation descriptor.', 500);
    }
    fsImpl.fsyncSync(fd);
    fsImpl.linkSync(record.partialPath, record.anchorPath);
    const partialNamed = fsImpl.lstatSync(record.partialPath);
    const anchorNamed = fsImpl.lstatSync(record.anchorPath);
    if (!matchesPrivateFile(partialNamed, newStat.dev, newStat.ino, 2) || !matchesPrivateFile(anchorNamed, newStat.dev, newStat.ino, 2)) {
      throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Partial and anchor names do not match their creation descriptor.', 500);
    }
    fsyncDirectory(record.targetDir, fsImpl);
    persistAllocationSidecar(record, { token, dev: newStat.dev, ino: newStat.ino }, fsImpl);
    fsyncDirectory(record.targetDir, fsImpl);
  } finally {
    fsImpl.closeSync(fd);
  }
  record.allocation = {
    token,
    dev: newStat.dev,
    ino: newStat.ino,
    jobId: record.jobId,
    archiveSha256: record.archiveSha256,
    recoveryId: record.recoveryId
  };

  return Object.freeze({
    allocationToken: token,
    partialPath: record.partialPath,
    dev: newStat.dev,
    ino: newStat.ino
  });
}

function cleanTransientPartialCore(record, {
  allocationToken,
  fsImpl
}) {
  let finalStat = null;
  try { finalStat = fsImpl.lstatSync(record.dbPath); }
  catch (err) { if (!err || err.code !== 'ENOENT') throw err; }
  if (finalStat) throw recoveryError('SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED', 'Published or foreign final target blocks allocation cleanup.', 409);
  let sidecarPresent = true;
  try { fsImpl.lstatSync(record.allocationPath); }
  catch (err) { if (err && err.code === 'ENOENT') sidecarPresent = false; else throw err; }
  if (!sidecarPresent) {
    for (const name of [record.partialPath, record.anchorPath]) {
      try { fsImpl.lstatSync(name); throw recoveryError('SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED', 'Uncommitted allocation residue requires manual resolution.', 409); }
      catch (err) { if (!err || err.code !== 'ENOENT') throw err; }
    }
    return false;
  }
  const existing = loadAllocationSidecar(record, fsImpl, allocationToken);
  if (!existing || allocationToken === null) {
    throw recoveryError('SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED', 'Explicit matching token is required for allocation cleanup.', 409);
  }
  record.allocation = existing;
  if (existing.sidecarOnly) {
    assertOwnedAllocationSidecar(record, fsImpl);
    const sidecarPin = pinPrivateFile(fsImpl, record.allocationPath, record.sidecarDev, record.sidecarIno, 1, 'Allocation sidecar');
    try {
      assertAbsent(fsImpl, record.dbPath, 'Final target blocks allocation metadata cleanup.');
      assertAbsent(fsImpl, record.partialPath, 'Partial residue blocks allocation metadata cleanup.');
      assertAbsent(fsImpl, record.anchorPath, 'Anchor residue blocks allocation metadata cleanup.');
      assertPinnedPath(fsImpl, record.allocationPath, sidecarPin, 1);
      fsyncDirectory(record.targetDir, fsImpl);
      assertAbsent(fsImpl, record.dbPath, 'Final target appeared before metadata cleanup.');
      assertAbsent(fsImpl, record.partialPath, 'Partial residue appeared before metadata cleanup.');
      assertAbsent(fsImpl, record.anchorPath, 'Anchor residue appeared before metadata cleanup.');
      assertPinnedPath(fsImpl, record.allocationPath, sidecarPin, 1);
      removeAllocationSidecar(record, fsImpl, sidecarPin);
      fsyncDirectory(record.targetDir, fsImpl);
      assertAbsent(fsImpl, record.dbPath, 'Final target appeared during metadata cleanup.');
      assertAbsent(fsImpl, record.partialPath, 'Partial residue appeared during metadata cleanup.');
      assertAbsent(fsImpl, record.anchorPath, 'Anchor residue appeared during metadata cleanup.');
      record.sidecarDev = null;
      record.sidecarIno = null;
      record.sidecarSeal = null;
      record.allocation = null;
      return true;
    } finally { closePins(fsImpl, [sidecarPin]); }
  }
  let partialStat;
  try {
    partialStat = fsImpl.lstatSync(record.partialPath);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
    partialStat = null;
  }

  if (partialStat && !matchesPrivateFile(partialStat, record.targetDirDev, existing.ino, 2)) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Partial recovery database has unsafe private-file attributes.');
  }
  assertOwnedAllocationSidecar(record, fsImpl);
  const expectedLinks = partialStat ? 2 : 1;
  const partialPin = partialStat ? pinPrivateFile(fsImpl, record.partialPath, existing.dev, existing.ino, 2, 'Partial') : null;
  let anchorPin;
  let sidecarPin;
  try {
    anchorPin = pinPrivateFile(fsImpl, record.anchorPath, existing.dev, existing.ino, expectedLinks, 'Anchor');
    sidecarPin = pinPrivateFile(fsImpl, record.allocationPath, record.sidecarDev, record.sidecarIno, 1, 'Allocation sidecar');
    const pins = { anchor: anchorPin, sidecar: sidecarPin };
    assertAbsent(fsImpl, record.dbPath, 'Final target blocks allocation cleanup.');
    if (partialPin) assertPinnedPath(fsImpl, record.partialPath, partialPin, 2);
    assertPinnedPath(fsImpl, record.anchorPath, anchorPin, expectedLinks);
    assertPinnedPath(fsImpl, record.allocationPath, sidecarPin, 1);
    if (partialPin) {
      fsImpl.unlinkSync(record.partialPath);
      fsyncDirectory(record.targetDir, fsImpl);
      assertCleanupRemainder(record, fsImpl, pins, 1);
    }
    assertAbsent(fsImpl, record.dbPath, 'Final target blocks allocation cleanup.');
    assertAbsent(fsImpl, record.partialPath, 'Partial path was replaced during cleanup.');
    assertPinnedPath(fsImpl, record.anchorPath, anchorPin, 1);
    assertPinnedPath(fsImpl, record.allocationPath, sidecarPin, 1);
    fsImpl.unlinkSync(record.anchorPath);
    fsyncDirectory(record.targetDir, fsImpl);
    assertAbsent(fsImpl, record.dbPath, 'Final target appeared during cleanup.');
    assertAbsent(fsImpl, record.partialPath, 'Partial path appeared during cleanup.');
    assertAbsent(fsImpl, record.anchorPath, 'Anchor path was replaced during cleanup.');
    assertPinnedPath(fsImpl, record.allocationPath, sidecarPin, 1);
    removeAllocationSidecar(record, fsImpl, sidecarPin);
    fsyncDirectory(record.targetDir, fsImpl);
    assertAbsent(fsImpl, record.dbPath, 'Final target appeared during cleanup.');
    assertAbsent(fsImpl, record.partialPath, 'Partial path appeared during cleanup.');
    assertAbsent(fsImpl, record.anchorPath, 'Anchor path appeared during cleanup.');
    assertAbsent(fsImpl, record.allocationPath, 'Allocation metadata was replaced during cleanup.');
    record.sidecarDev = null;
    record.sidecarIno = null;
    record.sidecarSeal = null;
    record.allocation = null;
    return true;
  } finally { closePins(fsImpl, [sidecarPin, anchorPin, partialPin]); }
}

module.exports = {
  persistAllocationSidecar,
  loadAllocationSidecar,
  removeAllocationSidecar,
  assertOwnedAllocationSidecar,
  allocateRecoveryPartialCore,
  cleanTransientPartialCore
};
