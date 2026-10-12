'use strict';

// Bounded native-I/O compatibility adapter for the native care-ledger anchor
// (lib/resident-care-anchor.js).
//
// On disk the care ledger is an authenticated source/retained hardlink pair: one private
// 0600 regular inode reachable through exactly two canonical names (nlink === 2). The
// native anchor only accepts a leaf whose nlink === 1. This module exposes a deliberately
// SMALL, allowlisted `fs` facade the native anchor can drive unchanged. It:
//   * validates operation authority and the exact physical pair BEFORE any source open,
//   * rejects truncating/creating/replacing/non-append/alias source flags before the host
//     open (O_TRUNC is refused independently of the write access bits, including
//     O_RDONLY|O_TRUNC),
//   * pins the opened descriptor's bigint identity and closes+refuses aliases,
//   * reports nlink as 1 ONLY for the verified source, and only after the real returned
//     bigint identity/mode/owner/nlink===2 has been compared to the pinned pair,
//   * re-validates the pair, the care parent directory identity and symlink ancestors at
//     intercepted boundaries,
//   * refuses destructive or write-capable non-source operations, and
//   * reports append progress through required callbacks.
//
// Truthful unit scope: the adapter is NOT the main source authority, a history witness or a
// publication issuer, and it cannot grant authority on its own. `assertOperation` must be
// supplied by the caller and is asserted at every intercepted open/read/stat/write/fsync/
// mkdir/unlink/close/realpath/readlink boundary. The adapter only ever mutates the exact
// verified source leaf through the native anchor; it never mutates global `fs`, unrelated
// files, or any other path.
//
// Lifetime: construct a fresh adapter per native anchored invocation (record, correction and
// replay each get their own). An adapter supports unlimited read operations but at most one
// append operation; a failed preparation or any append/sync/certification failure poisons the
// whole operation permanently (there is no caller-controlled reset, so no caller boolean can
// re-authorise writes), and a completed operation cannot be reused.
//
// Integration API -- surviving the native anchor's open-error masking:
//   lib/resident-care-anchor.js deliberately converts almost every source/directory open
//   failure into a generic `<prefix>_PATH_UNSAFE` error, which would hide the specific
//   integrity reason a guard raised (for example PAIR_NLINK_MISMATCH). This module keeps the
//   first authoritative failure (an allocation-mismatch guard or an `assertOperation`
//   denial) tagged with a per-invocation generation and exposes `adapter.runAnchored(fn)`.
//   Integration MUST drive the native anchored call through that wrapper:
//
//     const adapter = createCareFsAdapter({ ... });
//     const service = createResidentWeightsService({ fs: adapter, lock: activeBaselineDelegate, ... });
//     await adapter.runAnchored(() => service.record(input));
//
//   `runAnchored` rethrows the retained authoritative failure when the wrapped call rejects
//   with a masked (different) error, and otherwise propagates the original error unchanged.
//   It supports synchronous and promise-returning functions. It does NOT accept a caller
//   authority boolean: the guards remain the sole authority, and a caller cannot re-enable a
//   poisoned or spent operation.

const fs = require('fs');
const path = require('path');

const PROC_FD = '/proc/self/fd';
const PRIVATE_FILE_MODE = 0o600n;
const PRIVATE_DIR_MODE = 0o700n;
const PAIR_NLINK = 2n;

function allocationMismatch(reason, detail) {
  const suffix = detail === undefined ? '' : ` (${detail})`;
  const err = new Error(`CARE_ALLOCATION_MISMATCH: ${reason}${suffix}`);
  err.code = 'CARE_ALLOCATION_MISMATCH';
  err.reason = reason;
  return err;
}

function assertIdentityString(value, label) {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    throw allocationMismatch('EXPECTED_IDENTITY_INVALID', `${label} must be a non-negative integer string`);
  }
}

function assertNoSymlinkAncestors(impl, target, fail) {
  const absolute = path.resolve(target);
  const root = path.parse(absolute).root;
  let current = root;
  for (const part of absolute.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let stat;
    try {
      stat = impl.lstatSync(current);
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      throw err;
    }
    if (typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink()) {
      throw fail('SYMLINK_ANCESTOR', current);
    }
  }
  return absolute;
}

function readBigIntStat(impl, filePath, fail) {
  let stat;
  try {
    stat = impl.lstatSync(filePath, { bigint: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') throw fail('PAIR_FILE_MISSING', filePath);
    throw err;
  }
  return stat;
}

function assertPrivateRegular(stat, label, filePath, fail) {
  if (typeof stat.isFile !== 'function' || !stat.isFile() ||
      (typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink())) {
    throw fail('PAIR_NOT_REGULAR_FILE', `${label}:${filePath}`);
  }
  if ((stat.mode & 0o777n) !== PRIVATE_FILE_MODE) {
    throw fail('PAIR_MODE_MISMATCH', `${label}:${filePath}`);
  }
  if (typeof process.getuid === 'function' && stat.uid !== BigInt(process.getuid())) {
    throw fail('PAIR_OWNER_MISMATCH', `${label}:${filePath}`);
  }
}

function closeQuietly(impl, fd) {
  try { impl.closeSync(fd); } catch (_) { /* descriptor may already be closed */ }
}

// Clone a real stat object, preserving its prototype (isFile/isDirectory/date getters) and
// every field, overriding ONLY `nlink` to the native-compatible single-link count. The
// bigint option is preserved (1n for BigIntStats, 1 for number Stats).
function normalizeSourceStat(real) {
  const clone = Object.create(Object.getPrototypeOf(real));
  Object.assign(clone, real);
  clone.nlink = typeof real.nlink === 'bigint' ? 1n : 1;
  return clone;
}

function describeTarget(target) {
  return typeof target === 'string' ? target : String(target);
}

function createCareFsAdapter(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('createCareFsAdapter requires an options object');
  }

  const { sourcePath, retainedPath, expectedDev, expectedIno } = options;
  const { assertOperation, onBeforeAppend, onFileSynced, onDirectorySynced } = options;
  const fsImpl = options.fsImpl ?? fs;

  for (const [name, fn] of [
    ['assertOperation', assertOperation],
    ['onBeforeAppend', onBeforeAppend],
    ['onFileSynced', onFileSynced],
    ['onDirectorySynced', onDirectorySynced]
  ]) {
    if (typeof fn !== 'function') {
      throw new TypeError(`createCareFsAdapter requires a ${name} callback`);
    }
  }

  if (typeof sourcePath !== 'string' || !sourcePath.trim()) {
    throw new TypeError('sourcePath must be a non-empty string');
  }
  if (typeof retainedPath !== 'string' || !retainedPath.trim()) {
    throw new TypeError('retainedPath must be a non-empty string');
  }

  const resolvedSource = path.resolve(sourcePath);
  const resolvedRetained = path.resolve(retainedPath);
  if (resolvedSource !== sourcePath) throw allocationMismatch('SOURCE_NOT_CANONICAL', sourcePath);
  if (resolvedRetained !== retainedPath) throw allocationMismatch('RETAINED_NOT_CANONICAL', retainedPath);
  if (resolvedSource === resolvedRetained) throw allocationMismatch('SOURCE_RETAINED_SAME_PATH', sourcePath);

  assertIdentityString(expectedDev, 'expectedDev');
  assertIdentityString(expectedIno, 'expectedIno');

  // Authoritative-failure retention. `retain` tags a guard/denial with the current invocation
  // generation so `runAnchored` can rethrow it past the native anchor's generic masking.
  let failureGeneration = 0;
  let retainedFailure = null;
  function retain(err) {
    if (!retainedFailure || retainedFailure.generation !== failureGeneration) {
      retainedFailure = { error: err, generation: failureGeneration };
    }
    return err;
  }
  function mismatch(reason, detail) {
    return retain(allocationMismatch(reason, detail));
  }
  function assertBoundary(op) {
    try {
      assertOperation(op);
    } catch (err) {
      throw retain(err);
    }
  }

  assertNoSymlinkAncestors(fsImpl, sourcePath, mismatch);
  assertNoSymlinkAncestors(fsImpl, retainedPath, mismatch);

  const sourceDir = path.dirname(sourcePath);

  // Validate BOTH real identities before any nlink normalization can be observed. The
  // provided expected identity strings are never trusted alone; they must match the real
  // physical pair, and the pair must be exactly two links to one private regular inode.
  function validatePair(source, retained) {
    assertPrivateRegular(source, 'source', sourcePath, mismatch);
    assertPrivateRegular(retained, 'retained', retainedPath, mismatch);
    if (source.dev !== retained.dev || source.ino !== retained.ino) {
      throw mismatch('PAIR_INODE_MISMATCH', sourcePath);
    }
    if (String(source.dev) !== expectedDev || String(source.ino) !== expectedIno) {
      throw mismatch('PAIR_IDENTITY_MISMATCH', sourcePath);
    }
    if (source.nlink !== PAIR_NLINK || retained.nlink !== PAIR_NLINK) {
      throw mismatch('PAIR_NLINK_MISMATCH', `${sourcePath} nlink=${source.nlink}`);
    }
    return { source, retained };
  }

  const pairSource = readBigIntStat(fsImpl, sourcePath, mismatch);
  const pairRetained = readBigIntStat(fsImpl, retainedPath, mismatch);
  validatePair(pairSource, pairRetained);
  const pairDev = pairSource.dev;
  const pairIno = pairSource.ino;

  // F2: pin the care parent directory identity and private mode at construction.
  const dirStat = readBigIntStat(fsImpl, sourceDir, mismatch);
  if (typeof dirStat.isDirectory !== 'function' || !dirStat.isDirectory() ||
      (typeof dirStat.isSymbolicLink === 'function' && dirStat.isSymbolicLink())) {
    throw mismatch('SOURCE_DIR_NOT_DIRECTORY', sourceDir);
  }
  if ((dirStat.mode & 0o777n) !== PRIVATE_DIR_MODE) throw mismatch('SOURCE_DIR_MODE_MISMATCH', sourceDir);
  if (typeof process.getuid === 'function' && dirStat.uid !== BigInt(process.getuid())) {
    throw mismatch('SOURCE_DIR_OWNER_MISMATCH', sourceDir);
  }
  const dirDev = dirStat.dev;
  const dirIno = dirStat.ino;

  // Single append operation state. Never reset by an unrelated open/read, so an unrelated
  // descriptor between the file fsync and the parent fsync cannot drop certification.
  const appendOp = {
    started: false, poisoned: false, completed: false, prepared: false,
    planned: null, preSize: null, written: 0, fileSynced: false
  };
  const tracked = new Map();

  function poisonAppend(err) {
    if (appendOp.started) appendOp.poisoned = true;
    return err;
  }

  function protectAppend(fn) {
    return (...args) => {
      try { return fn(...args); } catch (err) { throw poisonAppend(retain(err)); }
    };
  }

  function revalidatePair() {
    const source = readBigIntStat(fsImpl, sourcePath, mismatch);
    const retained = readBigIntStat(fsImpl, retainedPath, mismatch);
    validatePair(source, retained);
    return { source, retained };
  }

  function revalidateAncestors() {
    assertNoSymlinkAncestors(fsImpl, sourcePath, mismatch);
    assertNoSymlinkAncestors(fsImpl, retainedPath, mismatch);
  }

  function revalidateParentDir() {
    const stat = readBigIntStat(fsImpl, sourceDir, mismatch);
    if (typeof stat.isDirectory !== 'function' || !stat.isDirectory() ||
        (typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink())) {
      throw mismatch('SOURCE_DIR_NOT_DIRECTORY', sourceDir);
    }
    if (stat.dev !== dirDev || stat.ino !== dirIno) throw mismatch('SOURCE_DIR_IDENTITY_MISMATCH', sourceDir);
    if ((stat.mode & 0o777n) !== PRIVATE_DIR_MODE) throw mismatch('SOURCE_DIR_MODE_MISMATCH', sourceDir);
    if (typeof process.getuid === 'function' && stat.uid !== BigInt(process.getuid())) {
      throw mismatch('SOURCE_DIR_OWNER_MISMATCH', sourceDir);
    }
    return stat;
  }

  function isPinnedDir(stat) {
    return typeof stat.isDirectory === 'function' && stat.isDirectory() &&
      !(typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink()) &&
      stat.dev === dirDev && stat.ino === dirIno && (stat.mode & 0o777n) === PRIVATE_DIR_MODE;
  }

  function resolveProcLeaf(candidate) {
    if (typeof candidate !== 'string' || !candidate.startsWith(`${PROC_FD}/`)) return null;
    const rest = candidate.slice(PROC_FD.length + 1);
    const slash = rest.indexOf('/');
    if (slash <= 0) return null;
    const fdPart = rest.slice(0, slash);
    const leaf = rest.slice(slash + 1);
    if (!/^\d+$/.test(fdPart) || !leaf || leaf.includes('/')) return null;
    let dir;
    try {
      dir = fsImpl.readlinkSync(`${PROC_FD}/${fdPart}`);
    } catch (_) {
      return null;
    }
    return path.join(dir, leaf);
  }

  function isExactSource(candidate) {
    if (candidate === sourcePath) return true;
    return resolveProcLeaf(candidate) === sourcePath;
  }

  function isPairIdentity(stat) {
    return stat.dev === pairDev && stat.ino === pairIno;
  }

  function validatePinnedSource(stat) {
    if (typeof stat.isFile !== 'function' || !stat.isFile() ||
        (typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink())) {
      throw mismatch('SOURCE_NOT_REGULAR_FILE', sourcePath);
    }
    if (!isPairIdentity(stat)) throw mismatch('SOURCE_IDENTITY_MISMATCH', sourcePath);
    if (stat.nlink !== PAIR_NLINK) throw mismatch('SOURCE_NLINK_MISMATCH', `${sourcePath} nlink=${stat.nlink}`);
    if ((stat.mode & 0o777n) !== PRIVATE_FILE_MODE) throw mismatch('SOURCE_MODE_MISMATCH', sourcePath);
    if (typeof process.getuid === 'function' && stat.uid !== BigInt(process.getuid())) {
      throw mismatch('SOURCE_OWNER_MISMATCH', sourcePath);
    }
  }

  function assertTrackedSourceFd(fd) {
    let link;
    try {
      link = fsImpl.readlinkSync(`${PROC_FD}/${fd}`);
    } catch (_) {
      tracked.delete(fd);
      throw mismatch('SOURCE_DESCRIPTOR_UNRESOLVABLE', String(fd));
    }
    if (link !== sourcePath) {
      tracked.delete(fd);
      throw mismatch('SOURCE_DESCRIPTOR_DRIFT', `${fd} -> ${link}`);
    }
  }

  // F1: compare the actual returned bigint identity/mode/owner/nlink===2 to the pinned pair,
  // and only then normalize nlink. The bigint prestate dev/ino is used for comparison so
  // there is no precision loss on either the bigint or the number return path.
  function statSourcePath(method, target, statOptions) {
    revalidatePair();
    revalidateParentDir();
    const big = fsImpl[method](target, { bigint: true });
    validatePinnedSource(big);
    if (statOptions && statOptions.bigint) return normalizeSourceStat(big);
    const real = fsImpl[method](target, statOptions);
    validateNumberStat(real, big);
    revalidatePair();
    return normalizeSourceStat(real);
  }

  function validateNumberStat(real, big) {
    if (String(real.ino) !== String(big.ino) || String(real.dev) !== String(big.dev)) {
      throw mismatch('SOURCE_STAT_CHANGED', sourcePath);
    }
    if (!real.isFile() || real.nlink !== 2 || (real.mode & 0o777) !== 0o600 ||
        (typeof process.getuid === 'function' && real.uid !== process.getuid())) {
      throw mismatch('SOURCE_STAT_METADATA_CHANGED', sourcePath);
    }
  }

  // Explicit native-anchor FS allowlist. Nothing else (writeFile, appendFile, truncate,
  // ftruncate, rename, link, chmod, symlink, ...) is exposed, so there is no unguarded
  // destructive capability.
  const facade = {};
  facade.constants = fsImpl.constants;

  facade.realpathSync = function realpathSync(target, realpathOptions) {
    assertBoundary('realpath');
    revalidateAncestors();
    return fsImpl.realpathSync(target, realpathOptions);
  };

  facade.readlinkSync = function readlinkSync(target, linkOptions) {
    assertBoundary('readlink');
    return fsImpl.readlinkSync(target, linkOptions);
  };

  facade.openSync = function openSync(target, flags, mode) {
    assertBoundary('open');
    if (typeof flags !== 'number') throw mismatch('UNSUPPORTED_OPEN_FLAGS', describeTarget(flags));

    const constants = fsImpl.constants;

    // M1: refuse truncating opens INDEPENDENTLY of the write access bits, before any host
    // open -- including O_RDONLY|O_TRUNC, which would otherwise reach the host and truncate.
    if (flags & constants.O_TRUNC) throw mismatch('SOURCE_TRUNC_OPEN', describeTarget(target));
    if (typeof constants.O_TMPFILE === 'number' && (flags & constants.O_TMPFILE)) {
      throw mismatch('SOURCE_TMPFILE_OPEN', describeTarget(target));
    }

    revalidateAncestors();
    revalidatePair();

    const writeCapable = (flags & (constants.O_WRONLY | constants.O_RDWR)) !== 0;
    const exactSource = isExactSource(target);

    // No creation capability: revalidatePair already proved the enrolled source exists, so a
    // create request can never mint or replace a file. The native anchor's empty-ledger path
    // opens O_CREAT|O_EXCL first and falls back to a plain append on EEXIST; we refuse the
    // create before any host effect and report the truthful EEXIST so that fallback runs.
    if (flags & constants.O_CREAT) {
      if (!exactSource) throw mismatch('WRITABLE_NON_SOURCE_OPEN', describeTarget(target));
      if (!(flags & constants.O_EXCL)) throw mismatch('SOURCE_CREATE_OPEN', describeTarget(target));
      throw Object.assign(new Error('EEXIST: care source already exists'), { code: 'EEXIST' });
    }

    if (writeCapable) {
      if (!exactSource) throw mismatch('WRITABLE_NON_SOURCE_OPEN', describeTarget(target));
      if (!(flags & constants.O_APPEND)) throw mismatch('SOURCE_NON_APPEND_WRITE_OPEN', describeTarget(target));
      if (appendOp.poisoned) throw mismatch('OPERATION_POISONED', sourcePath);
      if (appendOp.completed) throw mismatch('OPERATION_SPENT', sourcePath);
      if (appendOp.started) throw mismatch('SOURCE_REOPEN', sourcePath);
    }

    const fd = arguments.length >= 3
      ? fsImpl.openSync(target, flags, mode)
      : fsImpl.openSync(target, flags);

    // Pin the actual descriptor identity; close + refuse any unexpected descriptor/alias.
    let pinned;
    try {
      pinned = fsImpl.fstatSync(fd, { bigint: true });
    } catch (err) {
      closeQuietly(fsImpl, fd);
      throw err;
    }

    if (writeCapable) {
      if (!isPairIdentity(pinned) || pinned.nlink !== PAIR_NLINK ||
          typeof pinned.isFile !== 'function' || !pinned.isFile()) {
        closeQuietly(fsImpl, fd);
        throw mismatch('SOURCE_OPEN_IDENTITY_MISMATCH', sourcePath);
      }
      let link = null;
      try { link = fsImpl.readlinkSync(`${PROC_FD}/${fd}`); } catch (_) { link = null; }
      if (link !== sourcePath) {
        closeQuietly(fsImpl, fd);
        throw mismatch('SOURCE_OPEN_ALIAS', describeTarget(link));
      }
      appendOp.started = true;
      appendOp.prepared = false;
      appendOp.planned = null;
      appendOp.preSize = null;
      appendOp.written = 0;
      appendOp.fileSynced = false;
      tracked.set(fd, { role: 'append' });
    } else if (exactSource) {
      if (!isPairIdentity(pinned) || pinned.nlink !== PAIR_NLINK ||
          typeof pinned.isFile !== 'function' || !pinned.isFile()) {
        closeQuietly(fsImpl, fd);
        throw mismatch('SOURCE_OPEN_IDENTITY_MISMATCH', sourcePath);
      }
      tracked.set(fd, { role: 'read' });
    }
    return fd;
  };

  facade.fstatSync = function fstatSync(fd, statOptions) {
    assertBoundary('stat');
    const entry = tracked.get(fd);
    if (entry) {
      revalidatePair();
      revalidateParentDir();
      assertTrackedSourceFd(fd);
      const big = fsImpl.fstatSync(fd, { bigint: true });
      validatePinnedSource(big);
      if (statOptions && statOptions.bigint) return normalizeSourceStat(big);
      const real = fsImpl.fstatSync(fd, statOptions);
      validateNumberStat(real, big);
      revalidatePair();
      return normalizeSourceStat(real);
    }
    return fsImpl.fstatSync(fd, statOptions);
  };

  facade.lstatSync = function lstatSync(target, statOptions) {
    assertBoundary('stat');
    if (isExactSource(target)) {
      revalidateAncestors();
      return statSourcePath('lstatSync', target, statOptions);
    }
    return fsImpl.lstatSync(target, statOptions);
  };

  facade.statSync = function statSync(target, statOptions) {
    assertBoundary('stat');
    if (isExactSource(target)) {
      revalidateAncestors();
      return statSourcePath('statSync', target, statOptions);
    }
    return fsImpl.statSync(target, statOptions);
  };

  facade.readSync = function readSync(fd, buffer, offset, length, position) {
    assertBoundary('read');
    const entry = tracked.get(fd);
    if (entry) {
      assertTrackedSourceFd(fd);
      revalidatePair();
    }
    return fsImpl.readSync(fd, buffer, offset, length, position);
  };

  facade.writeSync = protectAppend(function writeSync(fd, buffer, offset, length, position) {
    assertBoundary('write');
    const entry = tracked.get(fd);
    if (!entry || entry.role !== 'append') {
      // Never delegate a write to an untracked descriptor; report a pair target specifically.
      let target = null;
      try { target = fsImpl.fstatSync(fd, { bigint: true }); } catch (_) { target = null; }
      if (target && isPairIdentity(target)) throw mismatch('UNTRACKED_PAIR_WRITE', String(fd));
      throw mismatch('UNTRACKED_WRITE_REFUSED', String(fd));
    }
    if (appendOp.poisoned) throw mismatch('OPERATION_POISONED', String(fd));
    if (appendOp.completed) throw mismatch('OPERATION_SPENT', String(fd));
    if (typeof buffer === 'string' || !Buffer.isBuffer(buffer)) {
      throw mismatch('UNSUPPORTED_WRITE_SHAPE', typeof buffer);
    }
    if (position !== undefined && position !== null) {
      throw mismatch('POSITIONAL_WRITE_UNSUPPORTED', String(position));
    }
    if (!Number.isInteger(offset) || !Number.isInteger(length) || offset < 0 || length < 0) {
      throw mismatch('UNSUPPORTED_WRITE_SHAPE', `${offset}/${length}`);
    }
    revalidateAncestors();
    revalidatePair();
    assertTrackedSourceFd(fd);

    if (appendOp.planned === null) {
      // M4: the first write must be the full planned buffer starting at offset 0. Capture an
      // immutable copy before the first actual write so later content cannot be mutated in.
      if (offset !== 0 || length !== buffer.length || length === 0) {
        throw poisonAppend(mismatch('FIRST_WRITE_NOT_FULL', `${offset}/${length}/${buffer.length}`));
      }
      const pre = fsImpl.fstatSync(fd, { bigint: true });
      validatePinnedSource(pre);
      appendOp.planned = Buffer.from(buffer);
      appendOp.preSize = pre.size;
    } else {
      // Every subsequent write must be the contiguous, exact remaining content of the plan.
      if (length === 0) throw poisonAppend(mismatch('ZERO_SIZE_WRITE', String(offset)));
      if (buffer.length !== appendOp.planned.length) {
        throw poisonAppend(mismatch('WRITE_BUFFER_CHANGED', `${buffer.length}/${appendOp.planned.length}`));
      }
      if (offset !== appendOp.written) throw poisonAppend(mismatch('WRITE_OFFSET_GAP', `${offset}/${appendOp.written}`));
      const remaining = appendOp.planned.length - appendOp.written;
      if (length !== remaining) throw poisonAppend(mismatch('WRITE_LENGTH_MISMATCH', `${length}/${remaining}`));
      if (!buffer.subarray(offset, offset + length).equals(appendOp.planned.subarray(offset, offset + length))) {
        throw poisonAppend(mismatch('WRITE_CONTENT_CHANGED', String(offset)));
      }
    }

    if (!appendOp.prepared) {
      // Mark prepared only after the callback succeeds; a failure poisons the operation.
      try {
        onBeforeAppend(Object.freeze({
          dev: String(pairDev),
          ino: String(pairIno),
          size: Number(appendOp.preSize),
          path: sourcePath,
          bytes: Buffer.from(appendOp.planned),
          bytesWritten: 0,
          plannedLength: appendOp.planned.length
        }));
      } catch (err) {
        throw poisonAppend(retain(err));
      }
      appendOp.prepared = true;
    }

    let count;
    const current = fsImpl.fstatSync(fd, { bigint: true });
    validatePinnedSource(current);
    if (current.size !== appendOp.preSize + BigInt(appendOp.written)) {
      throw mismatch('WRITE_SIZE_MISMATCH', String(current.size));
    }
    try {
      count = fsImpl.writeSync(fd, appendOp.planned, offset, length);
    } catch (err) {
      throw poisonAppend(err);
    }
    // Genuine short writes (0 < count < length) are preserved and returned so the native
    // write-all loop continues; invalid or non-progress counts are never certifiable.
    if (!Number.isSafeInteger(count) || count < 0 || count > length) {
      throw poisonAppend(mismatch('WRITE_COUNT_INVALID', String(count)));
    }
    if (count === 0) throw Object.assign(new Error('EIO: writeSync returned no progress'), { code: 'EIO' });
    if (count > 0) {
      appendOp.written += count;
      const after = fsImpl.fstatSync(fd, { bigint: true });
      if (!isPairIdentity(after) || after.size !== appendOp.preSize + BigInt(appendOp.written)) {
        throw poisonAppend(mismatch('WRITE_SIZE_MISMATCH', String(after.size)));
      }
    }
    return count;
  });

  facade.fsyncSync = protectAppend(function fsyncSync(fd) {
    assertBoundary('fsync');
    const entry = tracked.get(fd);
    if (entry && entry.role === 'append') {
      assertTrackedSourceFd(fd);
      revalidatePair();
      revalidateAncestors();
      if (appendOp.poisoned) throw mismatch('OPERATION_POISONED', String(fd));
      if (appendOp.planned === null || appendOp.written !== appendOp.planned.length) {
        // Incomplete or unplanned progress must never be certified.
        throw poisonAppend(mismatch('FSYNC_INCOMPLETE_PROGRESS',
          `${appendOp.written}/${appendOp.planned ? appendOp.planned.length : 'none'}`));
      }
      const pre = fsImpl.fstatSync(fd, { bigint: true });
      if (!isPairIdentity(pre) || pre.size !== appendOp.preSize + BigInt(appendOp.written)) {
        throw poisonAppend(mismatch('FSYNC_IDENTITY_MISMATCH', String(fd)));
      }
      try {
        fsImpl.fsyncSync(fd);
      } catch (err) {
        throw poisonAppend(err);
      }
      const post = fsImpl.fstatSync(fd, { bigint: true });
      if (!isPairIdentity(post) || post.size !== appendOp.preSize + BigInt(appendOp.written)) {
        throw poisonAppend(mismatch('FSYNC_IDENTITY_MISMATCH', String(fd)));
      }
      onFileSynced(Object.freeze({
        fd, path: sourcePath,
        bytesWritten: appendOp.written, plannedLength: appendOp.planned.length
      }));
      appendOp.fileSynced = true;
      return undefined;
    }

    let link = null;
    try { link = fsImpl.readlinkSync(`${PROC_FD}/${fd}`); } catch (_) { link = null; }
    if (link === sourceDir) {
      if (appendOp.poisoned) throw mismatch('OPERATION_POISONED', String(fd));
      const dirFdStat = fsImpl.fstatSync(fd, { bigint: true });
      if (!isPinnedDir(dirFdStat)) throw mismatch('SOURCE_DIR_IDENTITY_MISMATCH', sourceDir);
      const certifiable = appendOp.fileSynced && !appendOp.poisoned && !appendOp.completed &&
        appendOp.planned !== null && appendOp.written === appendOp.planned.length;
      if (!certifiable && appendOp.started && !appendOp.completed) {
        throw poisonAppend(mismatch('DIRSYNC_WITHOUT_FILE_SYNC', String(fd)));
      }
      // Real pinned-parent fsync first; the certification callback then revalidates the
      // CURRENT source/pair/ancestors/parent and full progress before it may fire.
      fsImpl.fsyncSync(fd);
      if (certifiable) {
        revalidateAncestors();
        revalidatePair();
        revalidateParentDir();
        if (appendOp.poisoned || appendOp.written !== appendOp.planned.length) {
          throw poisonAppend(mismatch('DIRSYNC_PROGRESS_CHANGED', String(fd)));
        }
        appendOp.completed = true;
        onDirectorySynced(Object.freeze({
          fd, path: sourceDir,
          bytesWritten: appendOp.written, plannedLength: appendOp.planned.length
        }));
      }
      return undefined;
    }
    return fsImpl.fsyncSync(fd);
  });

  facade.mkdirSync = function mkdirSync(target, mode) {
    assertBoundary('mkdir');
    revalidateAncestors();
    revalidateParentDir();
    const resolved = resolveProcLeaf(target);
    if (resolved === null) throw mismatch('MKDIR_NON_ANCHOR_PATH', describeTarget(target));
    // Only directories on the path to the pinned care parent may be created.
    if (resolved !== sourceDir && !sourceDir.startsWith(resolved + path.sep)) {
      throw mismatch('MKDIR_OUTSIDE_ANCHOR', resolved);
    }
    const parent = path.dirname(resolved);
    if (parent !== sourceDir && !sourceDir.startsWith(parent + path.sep)) {
      throw mismatch('MKDIR_PARENT_OUTSIDE_ANCHOR', parent);
    }
    if (mode !== undefined && mode !== null && (mode & 0o777) !== 0o700) {
      throw mismatch('MKDIR_MODE_NOT_PRIVATE', String(mode));
    }
    return fsImpl.mkdirSync(target, mode === undefined ? 0o700 : mode);
  };

  facade.unlinkSync = function unlinkSync(target) {
    assertBoundary('unlink');
    // Native creation is never admitted, so its created-file cleanup has no legitimate use.
    throw mismatch('UNLINK_REFUSED', describeTarget(target));
  };

  facade.closeSync = function closeSync(fd) {
    let assertError = null;
    try { assertOperation('close'); } catch (err) { assertError = retain(err); }
    let closeError = null;
    try {
      fsImpl.closeSync(fd);
    } catch (err) {
      closeError = err;
    }
    tracked.delete(fd);
    if (assertError) throw assertError;
    if (closeError) throw closeError;
    return undefined;
  };

  // Parent-integration helper to re-verify the exact pair; never used by the native anchor.
  facade.assertCareAllocation = function assertCareAllocation() {
    assertBoundary('assert');
    revalidatePair();
    revalidateParentDir();
    return Object.freeze({ sourcePath, retainedPath, dev: String(pairDev), ino: String(pairIno) });
  };

  // Integration API: run a native anchored invocation so a retained authoritative failure is
  // rethrown instead of the native anchor's generic `<prefix>_PATH_UNSAFE` masking. Supports
  // synchronous and promise-returning functions.
  let invocationActive = false;
  facade.runAnchored = function runAnchored(fn) {
    if (typeof fn !== 'function') throw new TypeError('runAnchored requires a function');
    if (invocationActive) throw allocationMismatch('INVOCATION_ALREADY_ACTIVE', sourcePath);
    invocationActive = true;
    failureGeneration += 1;
    const generation = failureGeneration;
    retainedFailure = null;
    const reroute = err => {
      const retained = retainedFailure;
      if (retained && retained.generation === generation && retained.error !== err) return retained.error;
      return err;
    };
    let result;
    try {
      result = fn();
    } catch (err) {
      invocationActive = false;
      throw reroute(err);
    }
    if (result && typeof result.then === 'function') {
      return Promise.resolve(result).catch(err => { throw reroute(err); })
        .finally(() => { invocationActive = false; });
    }
    invocationActive = false;
    return result;
  };

  return facade;
}

module.exports = { createCareFsAdapter, allocationMismatch };
