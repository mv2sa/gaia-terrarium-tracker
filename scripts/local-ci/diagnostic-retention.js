'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_OWNER_FILE = 'owner.json';
const DEFAULT_PREFIX = 'node-coverage-';
const DEFAULT_MAX_COUNT = 10;
const DEFAULT_MAX_BYTES = 50 * 1024 * 1024; // 50 MiB
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

function validateBounds(maxCount, maxBytes) {
  if (typeof maxCount !== 'number' || !Number.isInteger(maxCount) || maxCount <= 0) {
    throw new Error('INVALID_MAX_COUNT');
  }
  if (typeof maxBytes !== 'number' || !Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new Error('INVALID_MAX_BYTES');
  }
}

function validatePrefix(prefix) {
  if (typeof prefix !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(prefix)) {
    throw new Error('INVALID_PREFIX');
  }
}

function validateOwnerFileName(name) {
  if (typeof name !== 'string' || name === '.' || name === '..' || !/^[a-zA-Z0-9_.-]{1,64}$/.test(name)) {
    throw new Error('INVALID_OWNER_FILENAME');
  }
}

function validateToken(token) {
  if (typeof token !== 'string' || token.length < 1 || token.length > 256 || /[\s\0/\\]/.test(token)) {
    throw new Error('INVALID_TOKEN');
  }
}

function assertWithinScratch(targetPath, scratchDir, fsImpl = fs) {
  if (typeof targetPath !== 'string' || !targetPath || targetPath.includes('\0')) {
    throw new Error('INVALID_TARGET_PATH');
  }
  if (typeof scratchDir !== 'string' || !scratchDir || scratchDir.includes('\0')) {
    throw new Error('INVALID_SCRATCH_DIR');
  }
  const resolvedScratch = path.resolve(scratchDir);
  const resolvedTarget = path.resolve(targetPath);

  try {
    const scratchStat = fsImpl.lstatSync(resolvedScratch);
    if (scratchStat.isSymbolicLink()) {
      throw new Error(`Refusing access: scratch root is a symlink: ${resolvedScratch}`);
    }
  } catch (err) {
    if (err && err.code !== 'ENOENT') throw err;
  }

  if (resolvedTarget !== resolvedScratch && !resolvedTarget.startsWith(resolvedScratch + path.sep)) {
    throw new Error(`Refusing access: path escapes scratch root: ${resolvedTarget}`);
  }

  let realScratch;
  try {
    realScratch = fsImpl.realpathSync(resolvedScratch);
  } catch (err) {
    if (err && err.code === 'ENOENT') return resolvedTarget;
    throw err;
  }

  let realTarget;
  try {
    realTarget = fsImpl.realpathSync(resolvedTarget);
  } catch (err) {
    if (err && err.code === 'ENOENT') return resolvedTarget;
    throw err;
  }

  if (realTarget !== realScratch && !realTarget.startsWith(realScratch + path.sep)) {
    throw new Error(`Refusing access: resolved realpath escapes scratch root: ${realTarget}`);
  }

  return resolvedTarget;
}

function validateScratchRoot(resolvedScratch, fsImpl, getuid) {
  let stat;
  try {
    stat = fsImpl.lstatSync(resolvedScratch);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      fsImpl.mkdirSync(resolvedScratch, { recursive: true, mode: PRIVATE_DIR_MODE });
      try {
        fsImpl.chmodSync(resolvedScratch, PRIVATE_DIR_MODE);
      } catch (_err) {}
      const createdStat = fsImpl.lstatSync(resolvedScratch);
      if (createdStat.isSymbolicLink() || !createdStat.isDirectory()) {
        throw new Error('UNSAFE_SCRATCH_ROOT: newly created scratch root is not a plain directory');
      }
      if ((createdStat.mode & 0o777) !== PRIVATE_DIR_MODE) {
        throw new Error(`UNSAFE_SCRATCH_ROOT: newly created scratch root mode is ${(createdStat.mode & 0o777).toString(8)}, expected 700`);
      }
      if (getuid && typeof createdStat.uid === 'number' && createdStat.uid !== getuid()) {
        throw new Error('UNSAFE_SCRATCH_ROOT: foreign UID on newly created scratch dir');
      }
      const realCreated = fsImpl.realpathSync(resolvedScratch);
      if (realCreated !== resolvedScratch) {
        throw new Error(`UNSAFE_SCRATCH_ROOT: scratch root contains symlink ancestry: ${resolvedScratch} -> ${realCreated}`);
      }
      return;
    }
    throw err;
  }

  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`UNSAFE_SCRATCH_ROOT: scratch root is not a plain directory: ${resolvedScratch}`);
  }
  if ((stat.mode & 0o777) !== PRIVATE_DIR_MODE) {
    throw new Error(`UNSAFE_SCRATCH_ROOT: scratch root mode is ${(stat.mode & 0o777).toString(8)}, expected 700: ${resolvedScratch}`);
  }
  if (getuid && typeof stat.uid === 'number' && stat.uid !== getuid()) {
    throw new Error(`UNSAFE_SCRATCH_ROOT: scratch root belongs to foreign UID ${stat.uid}`);
  }
  const real = fsImpl.realpathSync(resolvedScratch);
  if (real !== resolvedScratch) {
    throw new Error(`UNSAFE_SCRATCH_ROOT: scratch root contains symlink ancestry: ${resolvedScratch} -> ${real}`);
  }
}

function verifyNestedEntries(dirPath, fsImpl, getuid, maxDepth = 10) {
  function scan(current, depth) {
    if (depth > maxDepth) {
      return { ok: false, reason: 'UNSAFE_NESTED_DEPTH' };
    }
    let entries;
    try {
      entries = fsImpl.readdirSync(current, { withFileTypes: true });
    } catch (_err) {
      return { ok: false, reason: 'READDIR_FAILED' };
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      let stat;
      try {
        stat = fsImpl.lstatSync(full);
      } catch (_err) {
        return { ok: false, reason: 'LSTAT_FAILED' };
      }
      if (stat.isSymbolicLink()) {
        return { ok: false, reason: 'UNSAFE_NESTED_SYMLINK' };
      }
      if (getuid && typeof stat.uid === 'number' && stat.uid !== getuid()) {
        return { ok: false, reason: 'FOREIGN_NESTED_UID' };
      }
      if (stat.isDirectory()) {
        const sub = scan(full, depth + 1);
        if (!sub.ok) return sub;
      } else if (!stat.isFile()) {
        return { ok: false, reason: 'UNSAFE_NESTED_SPECIAL_NODE' };
      }
    }
    return { ok: true };
  }
  return scan(dirPath, 0);
}

function measureDirectoryBytes(dirPath, fsImpl, maxDepth = 10) {
  let total = 0;
  function walk(current, depth) {
    if (depth > maxDepth) {
      throw Object.assign(new Error('DIRECTORY_DEPTH_EXCEEDED'), { code: 'UNSAFE_DEPTH' });
    }
    const entries = fsImpl.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      const stat = fsImpl.lstatSync(full);
      if (stat.isSymbolicLink()) {
        throw Object.assign(new Error('UNSAFE_SYMLINK_IN_RUN_DIR'), { code: 'UNSAFE_SYMLINK' });
      }
      if (stat.isDirectory()) {
        walk(full, depth + 1);
      } else if (stat.isFile()) {
        total += stat.size;
      } else {
        throw Object.assign(new Error('UNSAFE_SPECIAL_FILE_IN_RUN_DIR'), { code: 'UNSAFE_SPECIAL' });
      }
    }
  }
  walk(dirPath, 0);
  return total;
}

function writeOwnerFile(runDir, ownerFileName, data, fsImpl) {
  const ownerPath = path.join(runDir, ownerFileName);
  const content = JSON.stringify(data, null, 2);
  fsImpl.writeFileSync(ownerPath, content, { flag: 'wx', mode: PRIVATE_FILE_MODE });
  const stat = fsImpl.lstatSync(ownerPath);
  return { ownerPath, stat };
}

function readOwnerFileDescriptor(ownerPath, record, fsImpl, getuid) {
  const flags = (fsImpl.constants?.O_RDONLY || 0) | (fsImpl.constants?.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fsImpl.openSync(ownerPath, flags);
  } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'ENOTDIR')) {
      return { ok: false, reason: 'OWNER_FILE_SYMLINK' };
    }
    if (err && err.code === 'ENOENT') {
      return { ok: false, reason: 'OWNER_FILE_MISSING' };
    }
    return { ok: false, reason: 'OWNER_FILE_ACCESS_FAILED' };
  }

  try {
    const fstat = fsImpl.fstatSync(fd);
    if (!fstat.isFile()) return { ok: false, reason: 'OWNER_FILE_NOT_REGULAR' };
    if (fstat.nlink !== 1) return { ok: false, reason: 'HARDLINKED_TOKEN' };
    if ((fstat.mode & 0o777) !== PRIVATE_FILE_MODE) return { ok: false, reason: 'FOREIGN_OWNER_MODE' };
    if (getuid && typeof fstat.uid === 'number' && fstat.uid !== getuid()) {
      return { ok: false, reason: 'FOREIGN_OWNER_UID' };
    }
    if (fstat.dev !== record.identity.ownerDev || fstat.ino !== record.identity.ownerIno) {
      return { ok: false, reason: 'OWNER_FILE_REPLACED' };
    }
    if (fstat.size > 65536) return { ok: false, reason: 'OWNER_FILE_TOO_LARGE' };

    const buf = Buffer.alloc(fstat.size);
    const bytesRead = fsImpl.readSync(fd, buf, 0, fstat.size, 0);
    if (bytesRead !== fstat.size) return { ok: false, reason: 'OWNER_FILE_CORRUPT' };

    let parsed;
    try {
      parsed = JSON.parse(buf.toString('utf8'));
    } catch (_err) {
      return { ok: false, reason: 'OWNER_FILE_CORRUPT' };
    }

    if (!parsed || typeof parsed !== 'object') return { ok: false, reason: 'OWNER_FILE_INVALID' };
    if (parsed.token !== record.token) return { ok: false, reason: 'TOKEN_MISMATCH' };
    if (parsed.runId !== record.runId) return { ok: false, reason: 'RUN_ID_MISMATCH' };

    return { ok: true, parsed };
  } finally {
    try {
      fsImpl.closeSync(fd);
    } catch (_) {}
  }
}

function verifyRunIdentity(record, scratchDir, fsImpl, ownerFileName, getuid) {
  let dirStat;
  try {
    dirStat = fsImpl.lstatSync(record.runDir);
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ok: false, reason: 'NOT_FOUND' };
    return { ok: false, reason: 'LSTAT_FAILED' };
  }

  if (dirStat.isSymbolicLink()) return { ok: false, reason: 'UNSAFE_SYMLINK' };
  if (!dirStat.isDirectory()) return { ok: false, reason: 'NOT_A_DIRECTORY' };

  try {
    assertWithinScratch(record.runDir, scratchDir, fsImpl);
  } catch (_err) {
    return { ok: false, reason: 'PATH_CONTAINMENT_VIOLATION' };
  }

  if ((dirStat.mode & 0o777) !== PRIVATE_DIR_MODE) return { ok: false, reason: 'FOREIGN_MODE' };
  if (getuid && typeof dirStat.uid === 'number' && dirStat.uid !== getuid()) {
    return { ok: false, reason: 'FOREIGN_UID' };
  }
  if (dirStat.dev !== record.identity.dev || dirStat.ino !== record.identity.ino) {
    return { ok: false, reason: 'IDENTITY_SUBSTITUTION' };
  }

  const ownerPath = record.ownerPath || path.join(record.runDir, ownerFileName);
  return readOwnerFileDescriptor(ownerPath, record, fsImpl, getuid);
}

function createDiagnosticRetention({
  scratchDir,
  maxCount = DEFAULT_MAX_COUNT,
  maxBytes = DEFAULT_MAX_BYTES,
  fsImpl = fs,
  clock = Date.now,
  tokenGenerator = crypto.randomUUID,
  getuid = (typeof process.getuid === 'function' ? () => process.getuid() : undefined),
  prefix = DEFAULT_PREFIX,
  ownerFileName = DEFAULT_OWNER_FILE
} = {}) {
  if (typeof scratchDir !== 'string' || !scratchDir) {
    throw new Error('SCRATCH_DIR_REQUIRED');
  }

  validateBounds(maxCount, maxBytes);
  validatePrefix(prefix);
  validateOwnerFileName(ownerFileName);

  const resolvedScratch = path.resolve(scratchDir);
  const runs = new Map();

  function allocate({ prefix: customPrefix, preserveSuccess = false } = {}) {
    const activePrefix = customPrefix || prefix;
    validatePrefix(activePrefix);
    assertWithinScratch(resolvedScratch, resolvedScratch, fsImpl);
    validateScratchRoot(resolvedScratch, fsImpl, getuid);

    const runPrefix = path.join(resolvedScratch, activePrefix);
    const runDir = fsImpl.mkdtempSync(runPrefix);
    try {
      fsImpl.chmodSync(runDir, PRIVATE_DIR_MODE);
    } catch (_err) {}

    const runId = path.basename(runDir);
    const token = tokenGenerator();
    validateToken(token);
    const dirStat = fsImpl.lstatSync(runDir);

    if (getuid && typeof dirStat.uid === 'number' && dirStat.uid !== getuid()) {
      throw new Error('FOREIGN_RUN_DIR_UID');
    }

    const { ownerPath, stat: ownerStat } = writeOwnerFile(
      runDir,
      ownerFileName,
      { runId, token, pid: process.pid, allocatedAt: clock() },
      fsImpl
    );

    const record = {
      runId,
      runDir,
      token,
      ownerPath,
      active: true,
      status: 'active',
      hasEvidence: false,
      consumed: false,
      allocatedAt: clock(),
      completedAt: null,
      bytes: 0,
      evicted: false,
      preserveSuccess: Boolean(preserveSuccess),
      identity: {
        dev: dirStat.dev,
        ino: dirStat.ino,
        ownerDev: ownerStat.dev,
        ownerIno: ownerStat.ino
      }
    };

    runs.set(runId, record);

    return {
      runId,
      runDir,
      token,
      markComplete: (opts) => completeRun(runId, opts),
      markConsumed: () => consumeEvidence(runId),
      verify: () => verifyRun(runId)
    };
  }

  function completeRun(runId, { status = 'passed', hasEvidence = false, bytes, keepSuccess } = {}) {
    const record = runs.get(runId);
    if (!record) return { ok: false, reason: 'RUN_NOT_FOUND' };
    if (!record.active) return { ok: false, reason: 'RUN_NOT_ACTIVE' };

    let measuredBytes;
    try {
      measuredBytes = measureDirectoryBytes(record.runDir, fsImpl);
    } catch (err) {
      return {
        ok: false,
        reason: 'MEASUREMENT_FAILED',
        error: (err && err.code) || 'UNKNOWN'
      };
    }

    let finalBytes = measuredBytes;
    if (typeof bytes === 'number') {
      if (bytes < measuredBytes) {
        return { ok: false, reason: 'BYTES_UNDERREPORT_FORBIDDEN' };
      }
      finalBytes = bytes;
    }

    record.active = false;
    record.status = status;
    record.hasEvidence = Boolean(hasEvidence);
    record.completedAt = clock();
    record.bytes = finalBytes;

    if (keepSuccess !== undefined) {
      record.preserveSuccess = Boolean(keepSuccess);
    }

    return {
      ok: true,
      runId,
      status: record.status,
      hasEvidence: record.hasEvidence,
      bytes: record.bytes
    };
  }

  function consumeEvidence(runId) {
    const record = runs.get(runId);
    if (!record) return { ok: false, reason: 'RUN_NOT_FOUND' };
    record.consumed = true;
    return { ok: true, runId, consumed: true };
  }

  function verifyRun(runId) {
    const record = runs.get(runId);
    if (!record) return { ok: false, reason: 'RUN_NOT_FOUND' };
    if (record.evicted) return { ok: false, reason: 'ALREADY_EVICTED' };
    return verifyRunIdentity(record, resolvedScratch, fsImpl, ownerFileName, getuid);
  }

  function removeRun(runId) {
    const record = runs.get(runId);
    if (!record) return { ok: false, reason: 'RUN_NOT_FOUND' };
    if (record.evicted) return { ok: false, reason: 'ALREADY_EVICTED' };
    if (record.active) return { ok: false, reason: 'RUN_ACTIVE' };
    if (record.hasEvidence && !record.consumed) {
      return { ok: false, reason: 'UNCONSUMED_EVIDENCE' };
    }

    const verification = verifyRunIdentity(record, resolvedScratch, fsImpl, ownerFileName, getuid);
    if (!verification.ok) return verification;

    const nestedCheck = verifyNestedEntries(record.runDir, fsImpl, getuid);
    if (!nestedCheck.ok) return nestedCheck;

    try {
      fsImpl.rmSync(record.runDir, { recursive: true, force: true });
    } catch (err) {
      return { ok: false, reason: 'CLEANUP_FAILED', error: (err && err.code) || 'UNKNOWN' };
    }

    record.evicted = true;
    return { ok: true, runId };
  }

  function prune({ maxCount: pruneMaxCount, maxBytes: pruneMaxBytes } = {}) {
    const boundCount = typeof pruneMaxCount === 'number' ? pruneMaxCount : maxCount;
    const boundBytes = typeof pruneMaxBytes === 'number' ? pruneMaxBytes : maxBytes;
    validateBounds(boundCount, boundBytes);

    const nonEvicted = [];
    for (const r of runs.values()) {
      if (!r.evicted) nonEvicted.push(r);
    }

    let currentCount = nonEvicted.length;
    let currentBytes = nonEvicted.reduce((acc, r) => acc + (r.bytes || 0), 0);

    const eligible = nonEvicted.filter(r => {
      if (r.active) return false;
      if (r.hasEvidence && !r.consumed) return false;
      return true;
    });

    eligible.sort((a, b) => (a.allocatedAt || 0) - (b.allocatedAt || 0));

    const evicted = [];
    const refusals = [];
    const failures = [];

    for (const r of eligible) {
      if (currentCount <= boundCount && currentBytes <= boundBytes) {
        break;
      }

      const verification = verifyRunIdentity(r, resolvedScratch, fsImpl, ownerFileName, getuid);
      if (!verification.ok) {
        refusals.push({ runId: r.runId, reason: verification.reason });
        continue;
      }

      const nestedCheck = verifyNestedEntries(r.runDir, fsImpl, getuid);
      if (!nestedCheck.ok) {
        refusals.push({ runId: r.runId, reason: nestedCheck.reason });
        continue;
      }

      try {
        fsImpl.rmSync(r.runDir, { recursive: true, force: true });
        r.evicted = true;
        evicted.push(r.runId);
        currentCount--;
        currentBytes -= (r.bytes || 0);
      } catch (_err) {
        failures.push({ runId: r.runId, reason: 'CLEANUP_FAILED' });
      }
    }

    return {
      evicted,
      refusals,
      failures,
      retained: nonEvicted.filter(r => !r.evicted).map(r => ({
        runId: r.runId,
        active: r.active,
        hasEvidence: r.hasEvidence,
        consumed: r.consumed,
        bytes: r.bytes
      })),
      currentCount,
      currentBytes
    };
  }

  function getRun(runId) {
    const record = runs.get(runId);
    if (!record) return null;
    return {
      runId: record.runId,
      runDir: record.runDir,
      active: record.active,
      status: record.status,
      hasEvidence: record.hasEvidence,
      consumed: record.consumed,
      allocatedAt: record.allocatedAt,
      completedAt: record.completedAt,
      bytes: record.bytes,
      evicted: record.evicted
    };
  }

  function listRuns() {
    return Array.from(runs.keys()).map(getRun);
  }

  function getSummary() {
    const all = Array.from(runs.values());
    const nonEvicted = all.filter(r => !r.evicted);
    return {
      totalAllocated: all.length,
      activeCount: nonEvicted.filter(r => r.active).length,
      unconsumedEvidenceCount: nonEvicted.filter(r => !r.active && r.hasEvidence && !r.consumed).length,
      eligibleCount: nonEvicted.filter(r => !r.active && (!r.hasEvidence || r.consumed)).length,
      evictedCount: all.filter(r => r.evicted).length,
      currentCount: nonEvicted.length,
      currentBytes: nonEvicted.reduce((acc, r) => acc + (r.bytes || 0), 0)
    };
  }

  return {
    allocate,
    completeRun,
    consumeEvidence,
    verifyRun,
    removeRun,
    prune,
    getRun,
    listRuns,
    getSummary
  };
}

module.exports = {
  assertWithinScratch,
  measureDirectoryBytes,
  createDiagnosticRetention
};
