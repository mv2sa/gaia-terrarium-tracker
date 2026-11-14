'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const { types } = require('node:util');

const MAX_RECEIPT_BYTES = 8 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
const READ_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW |
  fs.constants.O_CLOEXEC | fs.constants.O_NONBLOCK;
const LEAF = /^[A-Za-z0-9._-]{1,128}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function safeCode(error) {
  if (!error || (typeof error !== 'object' && typeof error !== 'function') || types.isProxy(error)) return '';
  const descriptor = Object.getOwnPropertyDescriptor(error, 'code');
  return descriptor && Object.hasOwn(descriptor, 'value') && typeof descriptor.value === 'string'
    ? descriptor.value : '';
}

function publicationError(code, uncertain = false) {
  return Object.assign(new Error('Backup destination filesystem operation failed.'), { code, uncertain });
}

function mapFsError(error, uncertain = false) {
  const raw = safeCode(error);
  if (raw.startsWith('BACKUP_DELIVERY_')) return error;
  if (raw === 'ENOSPC') return publicationError('BACKUP_DELIVERY_DISK_FULL', uncertain);
  if (raw === 'EEXIST') return publicationError('BACKUP_DELIVERY_CONFLICT', uncertain);
  return publicationError(uncertain ? 'BACKUP_DELIVERY_COMPLETION_UNCERTAIN' : 'BACKUP_DELIVERY_IO_FAILED', uncertain);
}

function safeLeaf(leaf) { return typeof leaf === 'string' && LEAF.test(leaf) && leaf !== '.' && leaf !== '..'; }

function leafPath(rootFd, leaf) {
  if (!Number.isSafeInteger(rootFd) || rootFd < 0 || !safeLeaf(leaf)) throw publicationError('BACKUP_DELIVERY_INVALID_INPUT');
  return `/proc/self/fd/${rootFd}/${leaf}`;
}

function identityFromStat(stat) {
  const values = { dev: stat?.dev, ino: stat?.ino, uid: stat?.uid, mode: stat?.mode & 0o7777,
    nlink: stat?.nlink, size: stat?.size };
  if (!Object.values(values).every(Number.isSafeInteger) || Object.values(values).some(value => value < 0)) {
    throw publicationError('BACKUP_DELIVERY_FILESYSTEM_UNSUPPORTED');
  }
  return Object.freeze(values);
}

function sameObject(left, right) {
  return Boolean(left && right && left.dev === right.dev && left.ino === right.ino &&
    left.uid === right.uid && left.mode === right.mode);
}

function sameState(left, right) {
  return sameObject(left, right) && left.nlink === right.nlink && left.size === right.size;
}

function validatePrivateFile(stat, uid, allowedLinks, maxBytes) {
  const identity = identityFromStat(stat);
  if (!stat.isFile() || identity.uid !== uid || identity.mode !== 0o600 ||
      !allowedLinks.includes(identity.nlink) || identity.size > maxBytes) {
    throw publicationError('BACKUP_DELIVERY_FILESYSTEM_UNSUPPORTED');
  }
  return identity;
}

function createOwnedTemp({ fs: fsImpl = fs, rootFd, attemptId, purpose = 'archive', uid = process.getuid() } = {}) {
  if (!UUID.test(attemptId || '') || !['archive', 'receipt'].includes(purpose) ||
      !Number.isSafeInteger(uid) || uid < 0) throw publicationError('BACKUP_DELIVERY_INVALID_INPUT');
  const leaf = purpose === 'receipt' ? `backup-delivery-${attemptId}.receipt.tmp` : `backup-delivery-${attemptId}.tmp`;
  const target = leafPath(rootFd, leaf);
  const flags = fsImpl.constants.O_WRONLY | fsImpl.constants.O_CREAT | fsImpl.constants.O_EXCL |
    fsImpl.constants.O_NOFOLLOW | fsImpl.constants.O_CLOEXEC;
  let fd;
  let created = false;
  try {
    fd = fsImpl.openSync(target, flags, 0o600);
    created = true;
    const opened = fsImpl.fstatSync(fd);
    const identity = validatePrivateFile(opened, uid, [1], 0);
    const named = fsImpl.lstatSync(target);
    if (!sameState(identity, identityFromStat(named))) throw publicationError('BACKUP_DELIVERY_COMPLETION_UNCERTAIN', true);
    return Object.freeze({ leaf, fd, identity });
  } catch (error) {
    if (fd !== undefined) {
      const closing = fd;
      fd = undefined;
      try { fsImpl.closeSync(closing); } catch (_) { throw publicationError('BACKUP_DELIVERY_CLOSE_UNCERTAIN', true); }
    }
    if (created && error?.uncertain !== true) throw publicationError('BACKUP_DELIVERY_COMPLETION_UNCERTAIN', true);
    throw mapFsError(error, created || error?.uncertain === true);
  }
}

function writeAll({ fs: fsImpl = fs, fd, bytes } = {}) {
  if (!Number.isSafeInteger(fd) || fd < 0 || types.isProxy(bytes) ||
      !(Buffer.isBuffer(bytes) || bytes instanceof Uint8Array)) throw publicationError('BACKUP_DELIVERY_INVALID_INPUT');
  let offset = 0;
  while (offset < bytes.byteLength) {
    let written;
    try { written = fsImpl.writeSync(fd, bytes, offset, bytes.byteLength - offset, null); }
    catch (error) { throw mapFsError(error, true); }
    if (!Number.isSafeInteger(written) || written <= 0 || written > bytes.byteLength - offset) {
      throw publicationError('BACKUP_DELIVERY_COMPLETION_UNCERTAIN', true);
    }
    offset += written;
  }
  return offset;
}

function syncAndClose({ fs: fsImpl = fs, fd } = {}) {
  if (!Number.isSafeInteger(fd) || fd < 0) throw publicationError('BACKUP_DELIVERY_INVALID_INPUT');
  let syncFailure = null;
  try { fsImpl.fsyncSync(fd); } catch (error) { syncFailure = mapFsError(error, true); }
  try { fsImpl.closeSync(fd); }
  catch (_) {
    const closeFailure = publicationError('BACKUP_DELIVERY_CLOSE_UNCERTAIN', true);
    const priorCode = safeCode(syncFailure);
    if (priorCode) closeFailure.priorCode = priorCode;
    throw closeFailure;
  }
  if (syncFailure) throw syncFailure;
}

function readOwnedFile({ fs: fsImpl = fs, rootFd, leaf, expectedIdentity, uid = process.getuid(),
  maxBytes, expectedLinks = [1], includeBytes = false, crypto: cryptoImpl = crypto } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || !expectedIdentity || !Number.isSafeInteger(uid) || uid < 0) {
    throw publicationError('BACKUP_DELIVERY_INVALID_INPUT');
  }
  const target = leafPath(rootFd, leaf);
  let fd;
  let bytes;
  try {
    fd = fsImpl.openSync(target, READ_FLAGS);
    const initialStat = fsImpl.fstatSync(fd);
    const initial = validatePrivateFile(initialStat, uid, expectedLinks, maxBytes);
    const pathIdentity = identityFromStat(fsImpl.lstatSync(target));
    if (!sameState(initial, pathIdentity) || !sameObject(initial, expectedIdentity) || initial.size !== expectedIdentity.size) {
      throw publicationError('BACKUP_DELIVERY_OWNERSHIP_UNCERTAIN', true);
    }
    if (includeBytes) bytes = Buffer.alloc(initial.size);
    const chunk = includeBytes ? null : Buffer.alloc(READ_CHUNK_BYTES);
    const hash = cryptoImpl.createHash('sha256');
    let count = 0;
    while (count < initial.size) {
      const length = Math.min(READ_CHUNK_BYTES, initial.size - count);
      const targetBuffer = includeBytes ? bytes : chunk;
      const bufferOffset = includeBytes ? count : 0;
      let read;
      try { read = fsImpl.readSync(fd, targetBuffer, bufferOffset, length, count); }
      catch (error) { throw mapFsError(error, true); }
      if (!Number.isSafeInteger(read) || read <= 0 || read > length) throw publicationError('BACKUP_DELIVERY_READBACK_UNCERTAIN', true);
      hash.update(targetBuffer.subarray(bufferOffset, bufferOffset + read));
      count += read;
    }
    const digest = hash.digest('hex');
    const finalStat = fsImpl.fstatSync(fd);
    const final = identityFromStat(finalStat);
    const finalPath = identityFromStat(fsImpl.lstatSync(target));
    if (!sameState(initial, final) || !sameState(initial, finalPath)) throw publicationError('BACKUP_DELIVERY_OWNERSHIP_UNCERTAIN', true);
    const closing = fd;
    fd = undefined;
    try { fsImpl.closeSync(closing); } catch (_) { throw publicationError('BACKUP_DELIVERY_CLOSE_UNCERTAIN', true); }
    return Object.freeze({ identity: final, bytes: count, sha256: digest, content: bytes });
  } catch (error) {
    if (fd !== undefined) {
      const closing = fd;
      fd = undefined;
      try { fsImpl.closeSync(closing); } catch (_) { bytes?.fill(0); throw publicationError('BACKUP_DELIVERY_CLOSE_UNCERTAIN', true); }
    }
    bytes?.fill(0);
    throw mapFsError(error, error?.uncertain === true);
  }
}

function inspectOwnedLeaf({ fs: fsImpl = fs, rootFd, leaf, expectedIdentity, uid = process.getuid(),
  allowedLinks = [1, 2], maxBytes = Number.MAX_SAFE_INTEGER } = {}) {
  const target = leafPath(rootFd, leaf);
  try {
    const stat = fsImpl.lstatSync(target);
    const actual = validatePrivateFile(stat, uid, allowedLinks, maxBytes);
    if (!sameObject(actual, expectedIdentity)) return Object.freeze({ present: true, owned: false, identity: actual });
    return Object.freeze({ present: true, owned: true, identity: actual });
  } catch (error) {
    if (safeCode(error) === 'ENOENT') return Object.freeze({ present: false, owned: false, identity: null });
    throw mapFsError(error, true);
  }
}

function publishHardLink({ fs: fsImpl = fs, rootFd, sourceLeaf, finalLeaf, expectedIdentity,
  uid = process.getuid() } = {}) {
  const source = leafPath(rootFd, sourceLeaf);
  const target = leafPath(rootFd, finalLeaf);
  if (!expectedIdentity || !Number.isSafeInteger(uid)) throw publicationError('BACKUP_DELIVERY_INVALID_INPUT');
  try {
    fsImpl.linkSync(source, target);
  } catch (error) {
    let final;
    try { final = inspectOwnedLeaf({ fs: fsImpl, rootFd, leaf: finalLeaf, expectedIdentity, uid }); }
    catch (_) { throw publicationError('BACKUP_DELIVERY_COMPLETION_UNCERTAIN', true); }
    if (final.present && final.owned) return Object.freeze({ published: true, identity: final.identity, replayed: true });
    if (safeCode(error) === 'EEXIST' && final.present) return Object.freeze({ published: false, conflict: true, identity: final.identity });
    if (safeCode(error) === 'EEXIST' && !final.present) return Object.freeze({ published: false, conflict: true, identity: null });
    throw mapFsError(error, true);
  }
  let final;
  try { final = inspectOwnedLeaf({ fs: fsImpl, rootFd, leaf: finalLeaf, expectedIdentity, uid }); }
  catch (_) { throw publicationError('BACKUP_DELIVERY_COMPLETION_UNCERTAIN', true); }
  if (!final.present || !final.owned) throw publicationError('BACKUP_DELIVERY_COMPLETION_UNCERTAIN', true);
  return Object.freeze({ published: true, identity: final.identity, replayed: false });
}

function removeOwnedLink({ fs: fsImpl = fs, rootFd, leaf, expectedIdentity, uid = process.getuid(),
  allowedLinks = [1, 2] } = {}) {
  const target = leafPath(rootFd, leaf);
  const found = inspectOwnedLeaf({ fs: fsImpl, rootFd, leaf, expectedIdentity, uid, allowedLinks });
  if (!found.present) return Object.freeze({ removed: false, absent: true });
  if (!found.owned) throw publicationError('BACKUP_DELIVERY_OWNERSHIP_UNCERTAIN', true);
  try { fsImpl.unlinkSync(target); }
  catch (error) { throw mapFsError(error, true); }
  const remaining = inspectOwnedLeaf({ fs: fsImpl, rootFd, leaf, expectedIdentity, uid, allowedLinks });
  if (remaining.present) throw publicationError('BACKUP_DELIVERY_OWNERSHIP_UNCERTAIN', true);
  return Object.freeze({ removed: true, absent: false });
}

function syncDirectory({ fs: fsImpl = fs, rootFd } = {}) {
  if (!Number.isSafeInteger(rootFd) || rootFd < 0) throw publicationError('BACKUP_DELIVERY_INVALID_INPUT');
  try { fsImpl.fsyncSync(rootFd); }
  catch (error) { throw mapFsError(error, true); }
}

function receiptLeaf(attemptId) {
  if (!UUID.test(attemptId || '')) throw publicationError('BACKUP_DELIVERY_INVALID_INPUT');
  return `backup-delivery-${attemptId}.receipt.json`;
}

function archiveLeaf(attemptId) {
  if (!UUID.test(attemptId || '')) throw publicationError('BACKUP_DELIVERY_INVALID_INPUT');
  return `backup-delivery-${attemptId}.zip`;
}

function receiptTempLeaf(attemptId) {
  if (!UUID.test(attemptId || '')) throw publicationError('BACKUP_DELIVERY_INVALID_INPUT');
  return `backup-delivery-${attemptId}.receipt.tmp`;
}

function archiveTempLeaf(attemptId) {
  if (!UUID.test(attemptId || '')) throw publicationError('BACKUP_DELIVERY_INVALID_INPUT');
  return `backup-delivery-${attemptId}.tmp`;
}

function inspectReceipt({ fs: fsImpl = fs, rootFd, leaf, expectedIdentity, uid = process.getuid() } = {}) {
  const found = inspectOwnedLeaf({ fs: fsImpl, rootFd, leaf, expectedIdentity, uid,
    allowedLinks: [1, 2], maxBytes: MAX_RECEIPT_BYTES });
  if (!found.present || !found.owned) return Object.freeze({ ...found, content: null });
  const result = readOwnedFile({ fs: fsImpl, rootFd, leaf, expectedIdentity: found.identity, uid,
    maxBytes: MAX_RECEIPT_BYTES, expectedLinks: [1, 2], includeBytes: true });
  return Object.freeze({ ...found, identity: result.identity, content: result.content,
    sha256: result.sha256, bytes: result.bytes });
}

function fileNames(attemptId) {
  return Object.freeze({ archive: archiveLeaf(attemptId), archiveTemp: archiveTempLeaf(attemptId),
    receipt: receiptLeaf(attemptId), receiptTemp: receiptTempLeaf(attemptId) });
}

module.exports = Object.freeze({ MAX_RECEIPT_BYTES, READ_CHUNK_BYTES, identityFromStat, sameObject,
  sameState, publicationError, mapFsError, safeCode, createOwnedTemp, writeAll, syncAndClose,
  readOwnedFile, inspectOwnedLeaf, inspectReceipt, publishHardLink, removeOwnedLink, syncDirectory,
  archiveLeaf, archiveTempLeaf, receiptLeaf, receiptTempLeaf, fileNames });
