'use strict';

const fs = require('fs');
const path = require('path');
const { fsyncDirectory } = require('../../lib/atomic-write');

function fail(message) {
  throw new Error(message || 'Unsafe administrative private storage.');
}

function writeAll(fsImpl, descriptor, bytes) {
  let offset = 0;
  while (offset < bytes.length) {
    const written = fsImpl.writeSync(descriptor, bytes, offset, bytes.length - offset, null);
    if (!Number.isInteger(written) || written <= 0) fail('Short write to administrative storage.');
    offset += written;
  }
}

function trustedDirectory(directory, { fsImpl = fs, uid = process.getuid(), privateMode = false, inodeMap } = {}) {
  const resolved = path.resolve(directory);
  const chain = [];
  for (let current = resolved; ; current = path.dirname(current)) {
    chain.unshift(current);
    if (current === path.dirname(current)) break;
  }
  let leaf;
  for (const current of chain) {
    const stat = fsImpl.lstatSync(current);
    const stickyTmp = ['/tmp', '/var/tmp'].includes(current) && stat.uid === 0 && (stat.mode & 0o1000);
    const reason = stat.isSymbolicLink() ? 'symlink' : !stat.isDirectory() ? 'type' :
      ![0, uid].includes(stat.uid) ? 'owner' : (stat.mode & 0o022) && !stickyTmp ? 'mode' : null;
    if (reason) {
      const actualMode = stat.mode & 0o7777;
      const detail = reason === 'mode' ? `mode 0${actualMode.toString(8)} is group/other-writable` : reason;
      throw Object.assign(new Error(`Untrusted or noncanonical directory ancestry: ${current} (${detail}).`),
        { offendingPath: current, reason, actualMode });
    }
    const identity = `${stat.dev}:${stat.ino}`;
    if (inodeMap?.has(current) && inodeMap.get(current) !== identity) fail('Directory ancestry inode changed.');
    inodeMap?.set(current, identity);
    if (current === resolved) leaf = stat;
  }
  if (fsImpl.realpathSync(resolved) !== resolved) fail('Directory ancestry contains a symlink.');
  if (privateMode && (leaf.uid !== uid || (leaf.mode & 0o777) !== 0o700)) fail('Private directory must have canonical 0700 mode.');
  return leaf;
}

function ensurePrivateDirectory(directory, options = {}) {
  const fsImpl = options.fsImpl || fs;
  try {
    trustedDirectory(directory, { ...options, fsImpl, privateMode: true });
    return;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const parent = path.dirname(path.resolve(directory));
  trustedDirectory(parent, { ...options, fsImpl });
  fsImpl.mkdirSync(directory, { mode: 0o700 });
  fsyncDirectory(fsImpl, parent);
  trustedDirectory(directory, { ...options, fsImpl, privateMode: true });
}

function sameFileState(first, second) {
  return first.dev === second.dev && first.ino === second.ino && first.uid === second.uid &&
    first.nlink === second.nlink && first.size === second.size && first.mode === second.mode &&
    first.mtimeMs === second.mtimeMs && first.ctimeMs === second.ctimeMs;
}

function readPrivateRegularFile(file, { fsImpl = fs, uid = process.getuid(), maxBytes = 200000, inodeMap } = {}) {
  const absolute = path.resolve(file);
  const parent = path.dirname(absolute);
  trustedDirectory(parent, { fsImpl, uid, privateMode: true, inodeMap });
  const before = fsImpl.lstatSync(absolute);
  if (!before.isFile() || before.isSymbolicLink() || before.uid !== uid ||
      (before.mode & 0o777) !== 0o600 || before.nlink !== 1 || before.size > maxBytes) {
    fail('Administrative file is not a bounded private single-link regular file.');
  }
  const flags = fsImpl.constants.O_RDONLY | fsImpl.constants.O_NOFOLLOW;
  const descriptor = fsImpl.openSync(absolute, flags);
  let bytes;
  try {
    const opened = fsImpl.fstatSync(descriptor);
    if (!opened.isFile() || opened.mode !== before.mode || !sameFileState(before, opened)) {
      fail('Administrative file changed while opening.');
    }
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = fsImpl.readSync(descriptor, buffer, length, buffer.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length !== opened.size || length > maxBytes) fail('Administrative file changed while reading.');
    const after = fsImpl.fstatSync(descriptor);
    if (!sameFileState(opened, after)) fail('Administrative file changed during read.');
    bytes = buffer.subarray(0, length);
  } finally {
    fsImpl.closeSync(descriptor);
  }
  trustedDirectory(parent, { fsImpl, uid, privateMode: true, inodeMap });
  const afterPath = fsImpl.lstatSync(absolute);
  if (!sameFileState(before, afterPath)) fail('Administrative file pathname changed during read.');
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) fail('Administrative file is not valid UTF-8.');
  return { bytes, text, stat: afterPath };
}

function assertExclusiveTarget(file, options = {}) {
  const fsImpl = options.fsImpl || fs;
  const absolute = path.resolve(file);
  if (path.resolve(file) !== file) fail('Administrative output path must be canonical and absolute.');
  trustedDirectory(path.dirname(absolute), { ...options, fsImpl, privateMode: true });
  try {
    fsImpl.lstatSync(absolute);
    fail('Administrative output already exists.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return absolute;
}

function writeExclusivePrivateFile(file, content, { fsImpl = fs, uid = process.getuid(), maxBytes = 200000, inodeMap } = {}) {
  const absolute = assertExclusiveTarget(file, { fsImpl, uid, inodeMap });
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
  if (bytes.length > maxBytes) fail('Administrative output exceeds its byte limit.');
  const flags = fsImpl.constants.O_CREAT | fsImpl.constants.O_EXCL | fsImpl.constants.O_WRONLY |
    fsImpl.constants.O_NOFOLLOW;
  const descriptor = fsImpl.openSync(absolute, flags, 0o600);
  try {
    const stat = fsImpl.fstatSync(descriptor);
    if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o777) !== 0o600 || stat.nlink !== 1) {
      fail('Exclusive administrative output has unsafe inode attributes.');
    }
    writeAll(fsImpl, descriptor, bytes);
    fsImpl.fsyncSync(descriptor);
  } finally {
    fsImpl.closeSync(descriptor);
  }
  fsyncDirectory(fsImpl, path.dirname(absolute));
  const readBack = readPrivateRegularFile(absolute, { fsImpl, uid, maxBytes, inodeMap });
  if (!readBack.bytes.equals(bytes)) fail('Exclusive administrative output did not persist exact bytes.');
  return absolute;
}

module.exports = {
  trustedDirectory,
  ensurePrivateDirectory,
  readPrivateRegularFile,
  assertExclusiveTarget,
  writeExclusivePrivateFile,
  sameFileState
};
