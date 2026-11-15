'use strict';

const path = require('path');
const crypto = require('crypto');
const defaultFs = require('fs');
const { performance } = require('perf_hooks');

const MAX_PAYLOAD_ENTRIES = 5000;
const MAX_FILE_BYTES = 50 * 1024 * 1024; // 50 MiB
const MAX_TOTAL_BYTES = 512 * 1024 * 1024; // 512 MiB
const MAX_PRIVATE_SNAPSHOT_BYTES = 512 * 1024 * 1024; // 512 MiB
const MAX_OWNED_TEMP_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
const DEFAULT_TIMEOUT_MS = 120000;
const MIN_TIMEOUT_MS = 1;

function resourcesError(message, code = 'RESOURCE_ERROR') {
  const err = new Error(message);
  err.code = code;
  return err;
}

function failureWithCleanup(failures, message) {
  const primary = failures[0];
  const error = new AggregateError(failures, message, { cause: primary });
  error.code = primary?.code;
  return error;
}

function clampInteger(value, min, max, defaultValue) {
  if (value === undefined) return defaultValue;
  if (!Number.isSafeInteger(value) || value < min) {
    throw resourcesError('Limit value must be a safe integer greater than zero', 'LIMIT_INVALID');
  }
  if (value > max) return max;
  return value;
}

function normalizeRecoveryLimits(input = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw resourcesError('Recovery limits must be an object', 'LIMIT_INVALID');
  }
  const allowed = ['maxEntries', 'maxFileBytes', 'maxTotalBytes', 'maxPrivateSnapshotBytes', 'maxScratchBytes', 'maxDurationMs'];
  if (Reflect.ownKeys(input).some(key => typeof key !== 'string' || !allowed.includes(key))) {
    throw resourcesError('Recovery limits contain an unknown property', 'LIMIT_INVALID');
  }

  const maxEntries = clampInteger(input.maxEntries, 1, MAX_PAYLOAD_ENTRIES, MAX_PAYLOAD_ENTRIES);
  const maxFileBytes = clampInteger(input.maxFileBytes, 1, MAX_FILE_BYTES, MAX_FILE_BYTES);
  const maxTotalBytes = clampInteger(input.maxTotalBytes, 1, MAX_TOTAL_BYTES, MAX_TOTAL_BYTES);
  const maxPrivateSnapshotBytes = clampInteger(
    input.maxPrivateSnapshotBytes,
    1,
    MAX_PRIVATE_SNAPSHOT_BYTES,
    MAX_PRIVATE_SNAPSHOT_BYTES
  );
  const maxScratchBytes = clampInteger(
    input.maxScratchBytes,
    1,
    MAX_OWNED_TEMP_BYTES,
    MAX_OWNED_TEMP_BYTES
  );
  const maxDurationMs = clampInteger(
    input.maxDurationMs,
    MIN_TIMEOUT_MS,
    DEFAULT_TIMEOUT_MS,
    DEFAULT_TIMEOUT_MS
  );

  return Object.freeze({
    maxEntries,
    maxFileBytes,
    maxTotalBytes,
    maxPrivateSnapshotBytes,
    maxScratchBytes,
    maxDurationMs
  });
}

function isPathOverlap(pathA, pathB) {
  if (typeof pathA !== 'string' || typeof pathB !== 'string') return false;
  const normA = path.resolve(pathA);
  const normB = path.resolve(pathB);
  if (normA === normB) return true;
  const prefixA = normA.endsWith(path.sep) ? normA : normA + path.sep;
  const prefixB = normB.endsWith(path.sep) ? normB : normB + path.sep;
  return normB.startsWith(prefixA) || normA.startsWith(prefixB);
}

function assertSafeContainedPath(rootDir, relativePath) {
  if (typeof rootDir !== 'string' || !path.isAbsolute(rootDir) || path.resolve(rootDir) !== rootDir) {
    throw resourcesError('Root must be an absolute normalized path', 'PATH_ESCAPE_FORBIDDEN');
  }
  if (typeof relativePath !== 'string' || !relativePath.trim()) {
    throw resourcesError('Relative path must be a non-empty string', 'PATH_ESCAPE_FORBIDDEN');
  }
  if (path.isAbsolute(relativePath) || /[\x00-\x1f\x7f]/.test(relativePath)) {
    throw resourcesError(`Absolute or null-containing path forbidden: ${relativePath}`, 'PATH_ESCAPE_FORBIDDEN');
  }
  if (relativePath.includes('\\')) {
    throw resourcesError(`Backslash characters forbidden in path: ${relativePath}`, 'PATH_ESCAPE_FORBIDDEN');
  }
  if (relativePath.split('/').some(part => !part || part === '.' || part === '..')) {
    throw resourcesError(`Path escapes root: ${relativePath}`, 'PATH_ESCAPE_FORBIDDEN');
  }
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, relativePath);
  if (!resolvedTarget.startsWith(resolvedRoot + path.sep)) {
    throw resourcesError(`Path escapes root: ${relativePath}`, 'PATH_ESCAPE_FORBIDDEN');
  }
  return resolvedTarget;
}

function statIdentity(stat) {
  const exact = value => {
    if (typeof value === 'bigint') return value;
    if (!Number.isSafeInteger(value)) throw resourcesError('Filesystem identity is not lossless', 'IDENTITY_INVALID');
    return BigInt(value);
  };
  return { dev: exact(stat.dev), ino: exact(stat.ino) };
}

function sameIdentity(left, right) {
  const a = statIdentity(left), b = statIdentity(right);
  return a.dev === b.dev && a.ino === b.ino;
}

function inspectChain(target, fsImpl, { allowMissing = false } = {}) {
  const parts = target.split(path.sep).filter(Boolean);
  let current = path.parse(target).root;
  let last;
  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index]);
    try { last = fsImpl.lstatSync(current, { bigint: true }); }
    catch (error) {
      if (allowMissing && error?.code === 'ENOENT') return null;
      throw error;
    }
    if (last.isSymbolicLink()) throw resourcesError('Symbolic link in protected path', 'SYMLINK_FORBIDDEN');
    if (index < parts.length - 1 && !last.isDirectory()) throw resourcesError('Path parent is not a directory', 'FILE_INVALID');
    if (last.isDirectory()) {
      const mode = Number(last.mode);
      const stickyRoot = (mode & 0o1000) !== 0 && BigInt(last.uid) === 0n;
      if ((mode & 0o022) !== 0 && !stickyRoot) throw resourcesError('Path parent is writable by other users', 'PATH_UNSAFE');
    }
  }
  return last;
}

function assertRegular(stat) {
  if (!stat.isFile()) throw resourcesError('Target is not a regular file', 'FILE_INVALID');
  if (BigInt(stat.nlink) !== 1n) throw resourcesError('Hard-linked data is unsupported', 'HARDLINK_FORBIDDEN');
  if (typeof process.getuid === 'function' && BigInt(stat.uid) !== BigInt(process.getuid())) {
    throw resourcesError('Data file is not owned by the caller', 'FILE_OWNER_INVALID');
  }
}

function positiveByteBound(value, maximum = MAX_PRIVATE_SNAPSHOT_BYTES) {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw resourcesError('Invalid file byte bound', 'LIMIT_INVALID');
  return value;
}

function createTemporaryBudget(maxBytes, check = () => {}) {
  positiveByteBound(maxBytes, MAX_OWNED_TEMP_BYTES);
  let temporaryBytes = 0, peakTemporaryBytes = 0, generation = 0;
  return {
    reserve(bytes) {
      check();
      if (!Number.isSafeInteger(bytes) || bytes < 0 || temporaryBytes + bytes > maxBytes) {
        throw resourcesError('Owned temporary allocation exceeds its budget', 'SCRATCH_LIMIT_EXCEEDED');
      }
      temporaryBytes += bytes;
      peakTemporaryBytes = Math.max(peakTemporaryBytes, temporaryBytes);
      const issuedGeneration = generation;
      let released = false;
      return () => { if (!released && issuedGeneration === generation) { temporaryBytes -= bytes; released = true; } };
    },
    measurements: () => ({ temporaryBytes, peakTemporaryBytes }),
    reset() { temporaryBytes = 0; generation++; }
  };
}

function withSourceFile({ root, relativePath, maxBytes, fsImpl, check }, operation) {
  positiveByteBound(maxBytes);
  check();
  const fullPath = assertSafeContainedPath(root, relativePath);
  const before = inspectChain(fullPath, fsImpl);
  assertRegular(before);
  if (BigInt(before.size) > BigInt(maxBytes)) throw resourcesError(`File size exceeds maximum ${maxBytes}`, 'LIMIT_EXCEEDED');
  if (!fsImpl.constants?.O_NOFOLLOW) throw resourcesError('No-follow file access is unavailable', 'PLATFORM_UNSUPPORTED');
  const fd = fsImpl.openSync(fullPath, fsImpl.constants.O_RDONLY | fsImpl.constants.O_NOFOLLOW);
  let failed = false, primary;
  try {
    const opened = fsImpl.fstatSync(fd, { bigint: true });
    assertRegular(opened);
    if (!sameIdentity(before, opened) || BigInt(opened.size) !== BigInt(before.size)) {
      throw resourcesError('File changed while opening', 'FILE_CHANGED');
    }
    const value = operation({ fd, stat: opened, fullPath, size: Number(opened.size) });
    check();
    const after = inspectChain(fullPath, fsImpl);
    const final = fsImpl.fstatSync(fd, { bigint: true });
    if (!sameIdentity(opened, after) || !sameIdentity(opened, final) || BigInt(final.size) !== BigInt(opened.size) ||
        final.mtimeNs !== opened.mtimeNs || final.ctimeNs !== opened.ctimeNs) {
      throw resourcesError('File changed during read', 'FILE_CHANGED');
    }
    return value;
  } catch (error) { failed = true; primary = error; throw error; }
  finally {
    try { fsImpl.closeSync(fd); }
    catch (error) { if (failed) throw failureWithCleanup([primary, error], 'File read and close both failed'); throw error; }
  }
}

function canonicalProtectionPath(candidate, fsImpl = defaultFs) {
  let current = path.resolve(candidate);
  const suffix = [];
  while (true) {
    try { return path.join(fsImpl.realpathSync(current), ...suffix); }
    catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(error?.code)) throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      suffix.unshift(path.basename(current));
      current = parent;
    }
  }
}

function deriveForbiddenPaths({ sourceRoots, repos, scratchDir, passwordFile, additionalRoots = [], fs: fsImpl = defaultFs } = {}) {
  const forbidden = new Set();

  if (sourceRoots && typeof sourceRoots === 'object') {
    for (const key of ['N', 'R', 'T', 'A']) {
      if (typeof sourceRoots[key] === 'string' && sourceRoots[key].trim()) {
        forbidden.add(canonicalProtectionPath(sourceRoots[key], fsImpl));
      }
    }
  }

  if (repos && typeof repos === 'object') {
    if (typeof repos.appRepoDir === 'string' && repos.appRepoDir.trim()) {
      forbidden.add(canonicalProtectionPath(repos.appRepoDir, fsImpl));
    }
    if (typeof repos.mediaRepoDir === 'string' && repos.mediaRepoDir.trim()) {
      forbidden.add(canonicalProtectionPath(repos.mediaRepoDir, fsImpl));
    }
    if (typeof repos.passwordFile === 'string' && repos.passwordFile.trim()) {
      forbidden.add(canonicalProtectionPath(repos.passwordFile, fsImpl));
    }
    if (typeof repos.scratchDir === 'string' && repos.scratchDir.trim()) {
      forbidden.add(canonicalProtectionPath(repos.scratchDir, fsImpl));
    }
  }

  if (typeof scratchDir === 'string' && scratchDir.trim()) {
    forbidden.add(canonicalProtectionPath(scratchDir, fsImpl));
  }
  if (typeof passwordFile === 'string' && passwordFile.trim()) {
    forbidden.add(canonicalProtectionPath(passwordFile, fsImpl));
  }

  if (Array.isArray(additionalRoots)) {
    for (const extra of additionalRoots) {
      if (typeof extra === 'string' && extra.trim()) {
        forbidden.add(canonicalProtectionPath(extra, fsImpl));
      }
    }
  }

  return Array.from(forbidden);
}

function assertDisjointPaths(pathsWithLabels, fsImpl = defaultFs) {
  if (!Array.isArray(pathsWithLabels)) return;
  for (let i = 0; i < pathsWithLabels.length; i++) {
    for (let j = i + 1; j < pathsWithLabels.length; j++) {
      const a = pathsWithLabels[i];
      const b = pathsWithLabels[j];
      if (a?.path && b?.path && isPathOverlap(canonicalProtectionPath(a.path, fsImpl), canonicalProtectionPath(b.path, fsImpl))) {
        throw resourcesError(
          `${a.label || 'Path'} (${a.path}) overlaps with ${b.label || 'Path'} (${b.path})`,
          'PATH_OVERLAP_FORBIDDEN'
        );
      }
    }
  }
}

function validateScratchParent(scratchParent, fsImpl) {
  if (typeof scratchParent !== 'string' || !scratchParent.trim()) {
    throw resourcesError('Configured private scratch directory is required', 'SCRATCH_PARENT_REQUIRED');
  }

  const resolved = path.resolve(scratchParent);
  let stat;
  try {
    stat = fsImpl.lstatSync(resolved, { bigint: true });
  } catch {
    throw resourcesError(`Scratch parent directory does not exist: ${resolved}`, 'SCRATCH_PARENT_NOT_FOUND');
  }

  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw resourcesError(`Scratch parent must be a directory and not a symlink: ${resolved}`, 'SCRATCH_PARENT_INVALID');
  }

  if (Number(stat.mode) % 512 !== 0o700) {
    throw resourcesError(
      'Scratch parent permissions must be 0700',
      'SCRATCH_PARENT_INSECURE'
    );
  }

  let real;
  try {
    real = fsImpl.realpathSync(resolved);
  } catch (err) {
    throw resourcesError(`Scratch parent realpath failed: ${err.message}`, 'SCRATCH_PARENT_INVALID');
  }
  if (real !== resolved) {
    throw resourcesError(`Scratch parent path must be canonical: ${resolved}`, 'SCRATCH_PARENT_NON_CANONICAL');
  }

  if (typeof process.getuid === 'function' && BigInt(stat.uid) !== BigInt(process.getuid())) {
    throw resourcesError(
      `Scratch parent owner UID (${stat.uid}) does not match current process UID (${process.getuid()}): ${resolved}`,
      'SCRATCH_PARENT_OWNER_MISMATCH'
    );
  }
  inspectChain(resolved, fsImpl);
  statIdentity(stat);

  return { resolved, stat };
}

function createOperationContext({
  scratchParent,
  prefix = 'op',
  limits = {},
  signal,
  fs: fsImpl = defaultFs,
  clock = performance
} = {}) {
  const { resolved: parentDir, stat: parentStat } = validateScratchParent(scratchParent, fsImpl);

  if (typeof prefix !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(prefix)) {
    throw resourcesError(`Invalid operation prefix: ${prefix}`, 'PREFIX_INVALID');
  }

  const normalizedLimits = normalizeRecoveryLimits(limits);
  if (!clock || typeof clock.now !== 'function') throw resourcesError('A monotonic clock is required', 'CLOCK_INVALID');
  const startTime = clock.now();
  if (!Number.isFinite(startTime)) throw resourcesError('Clock returned an invalid value', 'CLOCK_INVALID');
  let lastTime = startTime;
  const opId = crypto.randomUUID();
  const dir = path.join(parentDir, `${prefix}-${opId}`);

  fsImpl.mkdirSync(dir, { recursive: false, mode: 0o700 });
  const dirStat = fsImpl.lstatSync(dir, { bigint: true });
  const { dev: expectedDev, ino: expectedIno } = statIdentity(dirStat);
  const expectedUid = dirStat.uid;

  const repoScratch = path.join(dir, 'repo-scratch');
  try {
    for (const name of ['home', 'tmp', 'cache', 'repo-scratch', 'repo-scratch/home', 'repo-scratch/tmp', 'repo-scratch/cache']) {
      fsImpl.mkdirSync(path.join(dir, name), { recursive: false, mode: 0o700 });
    }
  } catch (primary) {
    try {
      const current = fsImpl.lstatSync(dir, { bigint: true });
      if (current.isSymbolicLink() || !sameIdentity(current, dirStat)) throw resourcesError('Allocation was replaced', 'CLEANUP_IDENTITY_MISMATCH');
      fsImpl.rmSync(dir, { recursive: true, force: false });
    } catch (cleanupError) { throw new AggregateError([primary, cleanupError], 'Operation allocation and cleanup failed'); }
    throw primary;
  }

  let cleaned = false;

  function check() {
    if (cleaned) throw resourcesError('Operation context is already closed', 'OPERATION_CLOSED');
    if (signal?.aborted) {
      throw resourcesError('Operation was aborted', 'OPERATION_ABORTED');
    }
    const now = clock.now();
    if (!Number.isFinite(now) || now < lastTime) throw resourcesError('Monotonic clock moved backwards or became invalid', 'CLOCK_INVALID');
    lastTime = now;
    if (now - startTime > normalizedLimits.maxDurationMs) {
      throw resourcesError(
        `Operation exceeded timeout of ${normalizedLimits.maxDurationMs}ms`,
        'TIMEOUT_EXCEEDED'
      );
    }
  }

  const temporary = createTemporaryBudget(normalizedLimits.maxScratchBytes, check);

  function cleanup() {
    if (cleaned) return;
    const currentParent = fsImpl.lstatSync(parentDir, { bigint: true });
    if (currentParent.isSymbolicLink() || !sameIdentity(parentStat, currentParent) || fsImpl.realpathSync(parentDir) !== parentDir) {
      throw resourcesError('Directory identity mismatch during cleanup: parent was replaced', 'CLEANUP_IDENTITY_MISMATCH');
    }

    let stat;
    try {
      stat = fsImpl.lstatSync(dir, { bigint: true });
    } catch (err) {
      if (err.code === 'ENOENT') {
        cleaned = true;
        return;
      }
      throw err;
    }

    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw resourcesError(
        `Directory identity mismatch during cleanup (not a directory): ${dir}`,
        'CLEANUP_IDENTITY_MISMATCH'
      );
    }

    if (BigInt(stat.dev) !== expectedDev || BigInt(stat.ino) !== expectedIno) {
      throw resourcesError(
        `Directory identity mismatch during cleanup: expected ${expectedDev}:${expectedIno}, got ${stat.dev}:${stat.ino}`,
        'CLEANUP_IDENTITY_MISMATCH'
      );
    }

    if (typeof process.getuid === 'function' && BigInt(stat.uid) !== BigInt(expectedUid)) {
      throw resourcesError(
        `Directory owner mismatch during cleanup: expected UID ${expectedUid}, got ${stat.uid}`,
        'CLEANUP_OWNER_MISMATCH'
      );
    }

    fsImpl.rmSync(dir, { recursive: true, force: false });
    cleaned = true;
    temporary.reset();
  }

  return {
    dir,
    repoScratchDir: repoScratch,
    limits: normalizedLimits,
    signal,
    check,
    reserveTempBytes: temporary.reserve,
    measurements: temporary.measurements,
    cleanup
  };
}

function readBoundedFile({ root, relativePath, maxBytes, check = () => {}, fs: fsImpl = defaultFs }) {
  positiveByteBound(maxBytes, MAX_FILE_BYTES);
  return withSourceFile({ root, relativePath, maxBytes, fsImpl, check }, ({ fd, size }) => {
    const buffer = Buffer.alloc(size);
    let position = 0;
    while (position < size) {
      check();
      const read = fsImpl.readSync(fd, buffer, position, Math.min(65536, size - position), position);
      if (read === 0) throw resourcesError('Unexpected EOF reading bounded file', 'FILE_READ_FAILED');
      position += read;
    }
    return buffer;
  });
}

function hashBoundedFile({ root, relativePath, maxBytes, check = () => {}, fs: fsImpl = defaultFs }) {
  return withSourceFile({ root, relativePath, maxBytes, fsImpl, check }, ({ fd, size }) => {
    const hash = crypto.createHash('sha256');
    const chunkSize = 64 * 1024;
    const buf = Buffer.alloc(chunkSize);
    let bytesRead = 0;
    while (bytesRead < size) {
      check();
      const toRead = Math.min(chunkSize, size - bytesRead);
      const read = fsImpl.readSync(fd, buf, 0, toRead, bytesRead);
      if (read === 0) break;
      hash.update(buf.subarray(0, read));
      bytesRead += read;
    }
    if (bytesRead !== size) {
      throw resourcesError(`Unexpected EOF hashing ${relativePath}`, 'FILE_READ_FAILED');
    }
    return {
      size,
      sha256: hash.digest('hex')
    };
  });
}

function copyBoundedFile({
  sourceRoot,
  sourcePath,
  destinationRoot,
  destinationPath,
  expected,
  maxBytes,
  check = () => {},
  fs: fsImpl = defaultFs
}) {
  const destFullPath = assertSafeContainedPath(destinationRoot, destinationPath);
  inspectChain(destFullPath, fsImpl, { allowMissing: true });
  let destFd = null;
  let created = null;
  try {
    const result = withSourceFile({ root: sourceRoot, relativePath: sourcePath, maxBytes, fsImpl, check }, ({ fd: srcFd, stat, size }) => {
      if (expected?.size !== undefined && size !== expected.size) throw resourcesError('Source size does not match plan', 'SIZE_MISMATCH');
      if (expected?.sha256 !== undefined && !/^[a-f0-9]{64}$/.test(expected.sha256)) throw resourcesError('Expected checksum is invalid', 'CHECKSUM_MISMATCH');
      const destDir = path.dirname(destFullPath);
      fsImpl.mkdirSync(destDir, { recursive: true, mode: 0o700 });
      inspectChain(destDir, fsImpl);
      destFd = fsImpl.openSync(destFullPath,
        fsImpl.constants.O_WRONLY | fsImpl.constants.O_CREAT | fsImpl.constants.O_EXCL | fsImpl.constants.O_NOFOLLOW, 0o600);
      created = fsImpl.fstatSync(destFd, { bigint: true });
      const hash = crypto.createHash('sha256');
      const buffer = Buffer.alloc(65536);
      let position = 0;
      while (position < size) {
        check();
        const read = fsImpl.readSync(srcFd, buffer, 0, Math.min(buffer.length, size - position), position);
        if (read === 0) throw resourcesError('Unexpected EOF copying source', 'FILE_READ_FAILED');
        let written = 0;
        while (written < read) {
          check();
          const count = fsImpl.writeSync(destFd, buffer, written, read - written);
          if (count === 0) throw resourcesError('Write made no progress', 'FILE_WRITE_FAILED');
          written += count;
        }
        hash.update(buffer.subarray(0, read));
        position += read;
      }
      const sha256 = hash.digest('hex');
      if (expected?.sha256 !== undefined && expected.sha256 !== sha256) throw resourcesError('Copied checksum differs from plan', 'CHECKSUM_MISMATCH');
      fsImpl.futimesSync(destFd, stat.atime, stat.mtime);
      fsImpl.fsyncSync(destFd);
      fsImpl.closeSync(destFd);
      destFd = null;
      return { size, sha256 };
    });
    return result;
  } catch (primary) {
    const failures = [primary];
    if (destFd !== null) {
      try { fsImpl.closeSync(destFd); } catch (error) { failures.push(error); }
      destFd = null;
    }
    if (created) try {
      const current = fsImpl.lstatSync(destFullPath, { bigint: true });
      if (!sameIdentity(created, current) || current.isSymbolicLink()) throw resourcesError('Copied file was replaced before cleanup', 'CLEANUP_IDENTITY_MISMATCH');
      fsImpl.unlinkSync(destFullPath);
    } catch (error) { if (error?.code !== 'ENOENT') failures.push(error); }
    if (failures.length > 1) throw failureWithCleanup(failures, 'Copy and owned cleanup failed');
    throw primary;
  }
}

module.exports = {
  MAX_PAYLOAD_ENTRIES,
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES,
  MAX_PRIVATE_SNAPSHOT_BYTES,
  MAX_OWNED_TEMP_BYTES,
  DEFAULT_TIMEOUT_MS,
  resourcesError,
  normalizeRecoveryLimits,
  createTemporaryBudget,
  isPathOverlap,
  canonicalProtectionPath,
  assertSafeContainedPath,
  deriveForbiddenPaths,
  assertDisjointPaths,
  createOperationContext,
  readBoundedFile,
  hashBoundedFile,
  copyBoundedFile
};
