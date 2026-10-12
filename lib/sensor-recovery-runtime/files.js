'use strict';

const path = require('path');
const nodeFs = require('fs');

function assertPrivateDirectory(dirPath, fsImpl = nodeFs) {
  if (typeof dirPath !== 'string' || !path.isAbsolute(dirPath) || path.normalize(dirPath) !== dirPath) {
    throw new Error('Private directory path must be absolute and normalized.');
  }
  const stat = fsImpl.lstatSync(dirPath);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o700 ||
      (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
      fsImpl.realpathSync(dirPath) !== dirPath) {
    throw new Error('Directory must be canonical, owned, and private mode 0700.');
  }
  return Object.freeze({ dev: stat.dev, ino: stat.ino, uid: stat.uid });
}

function assertDirectoryIdentity(dirPath, identity, fsImpl = nodeFs) {
  const current = assertPrivateDirectory(dirPath, fsImpl);
  if (current.dev !== identity.dev || current.ino !== identity.ino || current.uid !== identity.uid) {
    throw new Error('Private directory identity changed during file operation.');
  }
  return current;
}

function assertPrivateRegularFile(filePath, fsImpl = nodeFs, expected = {}) {
  const stat = fsImpl.lstatSync(filePath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 ||
      (stat.mode & 0o777) !== 0o600 ||
      (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
      (expected.dev !== undefined && stat.dev !== expected.dev) ||
      (expected.ino !== undefined && stat.ino !== expected.ino)) {
    throw new Error('File must be an owned regular single-link file with mode 0600.');
  }
  return stat;
}

function assertPrivateDestination(filePath, fsImpl = nodeFs) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || path.normalize(filePath) !== filePath) {
    throw new Error('Private destination path must be absolute and normalized.');
  }
  const dirPath = path.dirname(filePath);
  const directory = assertPrivateDirectory(dirPath, fsImpl);
  try {
    fsImpl.lstatSync(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return directory;
    throw err;
  }
  throw new Error('Private destination must not already exist.');
}

function createExclusivePrivateFile(filePath, fsImpl = nodeFs) {
  const dirPath = path.dirname(filePath);
  const dirIdentity = assertPrivateDirectory(dirPath, fsImpl);
  const flags = fsImpl.constants.O_CREAT | fsImpl.constants.O_EXCL | fsImpl.constants.O_WRONLY |
    (fsImpl.constants.O_NOFOLLOW || 0);
  const fd = fsImpl.openSync(filePath, flags, 0o600);
  let opened = null;
  try {
    if (typeof fsImpl.fchmodSync === 'function') fsImpl.fchmodSync(fd, 0o600);
    opened = fsImpl.fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || (opened.mode & 0o777) !== 0o600 ||
        (typeof process.getuid === 'function' && opened.uid !== process.getuid())) {
      throw new Error('New file did not receive private single-link ownership.');
    }
    assertDirectoryIdentity(dirPath, dirIdentity, fsImpl);
    const named = assertPrivateRegularFile(filePath, fsImpl, { dev: opened.dev, ino: opened.ino });
    // lstat itself can be interposed by a replacement between the descriptor
    // checks and the name check. Re-read the name so a raced replacement is
    // not accepted merely because the first lstat returned stale metadata.
    assertPrivateRegularFile(filePath, fsImpl, { dev: opened.dev, ino: opened.ino });
    return Object.freeze({ fd, dirPath, dirIdentity, dev: named.dev, ino: named.ino });
  } catch (err) {
    if (!opened) {
      try { opened = fsImpl.fstatSync(fd); } catch (_) {}
    }
    try { fsImpl.closeSync(fd); } catch (_) {}
    try {
      const current = fsImpl.lstatSync(filePath);
      if (opened && current.dev === opened.dev && current.ino === opened.ino) fsImpl.unlinkSync(filePath);
    } catch (_) {
      // The caller owns cleanup; a failed identity check must never unlink a foreign replacement.
    }
    throw err;
  }
}

function writeExclusivePrivateFile(filePath, bytes, fsImpl = nodeFs) {
  const payload = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  let allocation;
  try {
    allocation = createExclusivePrivateFile(filePath, fsImpl);
  } catch (err) {
    if (!err || err.code !== 'EEXIST') throw err;
    const existing = readFreshSecret(filePath, { fs: fsImpl, expectedBytes: payload.length });
    if (existing.equals(payload)) return true;
    throw new Error('Existing private artifact differs; refusing overwrite.');
  }
  let primary = null;
  try {
    fsImpl.writeFileSync(allocation.fd, payload);
    fsImpl.fsyncSync(allocation.fd);
    assertDirectoryIdentity(allocation.dirPath, allocation.dirIdentity, fsImpl);
    assertPrivateRegularFile(filePath, fsImpl, allocation);
    return true;
  } catch (err) {
    primary = err;
    throw err;
  } finally {
    fsImpl.closeSync(allocation.fd);
    if (primary) {
      try {
        assertDirectoryIdentity(allocation.dirPath, allocation.dirIdentity, fsImpl);
        assertPrivateRegularFile(filePath, fsImpl, allocation);
        fsImpl.unlinkSync(filePath);
      } catch (_) {
        // Preserve primary failure and never remove a path that no longer names our inode.
      }
    }
  }
}

function readFreshSecret(filePath, { fs: fsImpl = nodeFs, expectedBytes = 32 } = {}) {
  const dirPath = path.dirname(filePath);
  const dirIdentity = assertPrivateDirectory(dirPath, fsImpl);
  const before = assertPrivateRegularFile(filePath, fsImpl);
  const flags = fsImpl.constants.O_RDONLY | (fsImpl.constants.O_NOFOLLOW || 0);
  const fd = fsImpl.openSync(filePath, flags);
  try {
    const opened = fsImpl.fstatSync(fd);
    if (opened.dev !== before.dev || opened.ino !== before.ino || opened.nlink !== 1 ||
        !opened.isFile() || (opened.mode & 0o777) !== 0o600 ||
        (typeof process.getuid === 'function' && opened.uid !== process.getuid())) {
      throw new Error('Secret file identity or permissions changed during open.');
    }
    assertDirectoryIdentity(dirPath, dirIdentity, fsImpl);
    const bytes = fsImpl.readFileSync(fd);
    const after = fsImpl.fstatSync(fd);
    assertDirectoryIdentity(dirPath, dirIdentity, fsImpl);
    assertPrivateRegularFile(filePath, fsImpl, { dev: after.dev, ino: after.ino });
    if (after.dev !== opened.dev || after.ino !== opened.ino || bytes.length !== expectedBytes) {
      throw new Error('Secret file changed or has an invalid length.');
    }
    return bytes;
  } finally {
    fsImpl.closeSync(fd);
  }
}

module.exports = {
  assertPrivateDirectory,
  assertDirectoryIdentity,
  assertPrivateRegularFile,
  assertPrivateDestination,
  createExclusivePrivateFile,
  writeExclusivePrivateFile,
  readFreshSecret
};
