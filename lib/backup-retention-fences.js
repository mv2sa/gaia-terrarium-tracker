'use strict';

const defaultFs = require('node:fs');
const defaultPath = require('node:path');
const { spawn: defaultSpawn, spawnSync: defaultSpawnSync } = require('node:child_process');

const FLOCK_TIMEOUT_MS = 5000;
const RENAMEAT2_SCRIPT = [
  'import ctypes, errno, os, sys',
  'libc = ctypes.CDLL(None, use_errno=True)',
  'fn = libc.renameat2',
  'fn.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]',
  'fn.restype = ctypes.c_int',
  'rc = fn(3, os.fsencode(sys.argv[1]), 4, os.fsencode(sys.argv[2]), 1)',
  'if rc == 0:',
  '    sys.exit(0)',
  'e = ctypes.get_errno()',
  'sys.exit(76 if e == errno.EEXIST else (77 if e in (errno.ENOSPC, errno.EDQUOT) else 78))'
].join('\n');

function fenceError(code, status) {
  return Object.assign(new Error(code), { code, status });
}

function uidOf(effectiveUid) {
  return typeof effectiveUid === 'function' ? effectiveUid() :
    effectiveUid === undefined ? process.getuid() : effectiveUid;
}

function sameDirId(a, b) {
  return ['dev', 'ino', 'uid', 'mode'].every(key => String(a[key]) === String(b[key]));
}

function openStrictPrivateDir({
  root,
  fs = defaultFs,
  path = defaultPath,
  uid = process.getuid(),
  allowMissing = false,
  createTarget = false,
  unavailableCode = 'BACKUP_RETENTION_APPLY_UNAVAILABLE',
  unavailableStatus = 503
}) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || path.resolve(root) !== root) {
    throw fenceError(unavailableCode, unavailableStatus);
  }
  const flags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC;
  const fds = [];
  const nodes = [];
  try {
    let cursor = path.parse(root).root;
    let fd = fs.openSync(cursor, flags);
    fds.push(fd);
    const segments = root.slice(cursor.length).split(path.sep).filter(Boolean);
    for (let i = -1; i < segments.length; i++) {
      if (i >= 0) {
        const parentFd = fd;
        const nextPath = `/proc/self/fd/${parentFd}/${segments[i]}`;
        cursor = path.join(cursor, segments[i]);
        try {
          fd = fs.openSync(nextPath, flags);
        } catch (error) {
          if (createTarget && i === segments.length - 1 && error?.code === 'ENOENT') {
            try { fs.mkdirSync(nextPath, { mode: 0o700 }); }
            catch (mkErr) { if (mkErr?.code !== 'EEXIST') throw mkErr; }
            try { fs.fsyncSync(parentFd); } catch (_) { /* best effort */ }
            fd = fs.openSync(nextPath, flags);
          } else if (allowMissing && error?.code === 'ENOENT') {
            for (let k = fds.length - 1; k >= 0; k--) {
              try { fs.closeSync(fds[k]); } catch (_) { /* cleanup */ }
            }
            return null;
          } else {
            throw error;
          }
        }
        fds.push(fd);
      }
      const stat = fs.fstatSync(fd, { bigint: true });
      const target = i === segments.length - 1;
      const mode = Number(stat.mode) & 0o7777;
      const owner = Number(stat.uid);
      const stickyRoot = owner === 0 && (mode & 0o1000) !== 0;
      const safe = target
        ? (stat.isDirectory() && owner === uid && mode === 0o700)
        : (stat.isDirectory() && (owner === 0 || owner === uid) && ((mode & 0o022) === 0 || stickyRoot));
      const lstat = fs.lstatSync(cursor, { bigint: true });
      if (!safe || !sameDirId(stat, lstat) || fs.realpathSync(`/proc/self/fd/${fd}`) !== cursor) {
        throw fenceError(unavailableCode, unavailableStatus);
      }
      nodes.push({ fd, path: cursor, stat, target });
    }
    const finalNode = nodes[nodes.length - 1];
    let closed = false;
    return {
      fd: finalNode.fd,
      dev: finalNode.stat.dev,
      assertPlacement() {
        if (closed) throw fenceError(unavailableCode, unavailableStatus);
        for (const node of nodes) {
          const fst = fs.fstatSync(node.fd, { bigint: true });
          const lst = fs.lstatSync(node.path, { bigint: true });
          const mode = Number(fst.mode) & 0o7777;
          if (!fst.isDirectory() || (node.target && (Number(fst.uid) !== uid || mode !== 0o700)) ||
              !sameDirId(fst, node.stat) || !sameDirId(fst, lst) ||
              fs.realpathSync(`/proc/self/fd/${node.fd}`) !== node.path) {
            throw fenceError(unavailableCode, unavailableStatus);
          }
        }
      },
      close() {
        if (closed) return;
        closed = true;
        let failed = false;
        for (let i = fds.length - 1; i >= 0; i--) {
          try { fs.closeSync(fds[i]); } catch (_) { failed = true; }
        }
        if (failed) throw fenceError(unavailableCode, unavailableStatus);
      }
    };
  } catch (error) {
    for (let i = fds.length - 1; i >= 0; i--) {
      try { fs.closeSync(fds[i]); } catch (_) { /* already failing */ }
    }
    if (error?.code === unavailableCode) throw error;
    throw fenceError(unavailableCode, unavailableStatus);
  }
}

function awaitChildStatus(createChild, timeoutMs = FLOCK_TIMEOUT_MS, signal = null) {
  if (signal?.aborted) {
    return Promise.resolve({ error: null, status: null, signal: 'ABORT', aborted: true });
  }
  return new Promise(resolve => {
    let child;
    try {
      child = createChild();
    } catch (error) {
      resolve({ error, status: null, signal: null });
      return;
    }
    let settled = false;
    let killReason = null;
    let postSpawnError = null;
    const done = res => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(res);
    };
    const killChild = reason => {
      if (!killReason) killReason = reason;
      try { child.kill('SIGKILL'); } catch (_) { /* best effort */ }
    };
    const onAbort = () => killChild('ABORT');
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => killChild('TIMEOUT'), Math.max(1, timeoutMs));
    if (typeof timer.unref === 'function') timer.unref();
    child.once('error', error => {
      if (typeof child.pid === 'number' && child.pid > 0) {
        postSpawnError = error;
        try { child.kill('SIGKILL'); } catch (_) { /* best effort */ }
        return;
      }
      done({ error, status: null, signal: null, aborted: killReason === 'ABORT' });
    });
    child.once('close', (status, sig) => {
      if (killReason === 'ABORT') {
        done({ error: postSpawnError, status, signal: sig || 'ABORT', aborted: true });
      } else if (killReason === 'TIMEOUT') {
        done({ error: postSpawnError, status, signal: sig || 'SIGKILL' });
      } else if (postSpawnError) {
        done({ error: postSpawnError, status, signal: sig });
      } else {
        done({ error: null, status, signal: sig });
      }
    });
    if (signal?.aborted) onAbort();
  });
}

function interpretFlockResult(res, { conflictCode, conflictStatus, unavailableCode, unavailableStatus }) {
  if (res?.error || res?.signal) throw fenceError(unavailableCode, unavailableStatus);
  if (res?.status === 75) throw fenceError(conflictCode, conflictStatus);
  if (res?.status !== 0) throw fenceError(unavailableCode, unavailableStatus);
  return true;
}

function acquireFdFlock({
  fd,
  shared = false,
  spawnSync: spawnSyncImpl = defaultSpawnSync,
  conflictCode = 'BACKUP_RETENTION_LOCK_HELD',
  conflictStatus = 409,
  unavailableCode = 'BACKUP_RETENTION_APPLY_UNAVAILABLE',
  unavailableStatus = 503
}) {
  if (!Number.isSafeInteger(fd) || fd < 0) {
    throw fenceError(unavailableCode, unavailableStatus);
  }
  const modeFlag = shared ? '--shared' : '--exclusive';
  let res;
  try {
    res = spawnSyncImpl('/usr/bin/flock', [modeFlag, '--nonblock', '--conflict-exit-code', '75', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', fd],
      env: { LC_ALL: 'C' },
      timeout: FLOCK_TIMEOUT_MS
    });
  } catch (_) {
    throw fenceError(unavailableCode, unavailableStatus);
  }
  return interpretFlockResult(res, { conflictCode, conflictStatus, unavailableCode, unavailableStatus });
}

async function acquireFdFlockAsync({
  fd,
  shared = false,
  spawn: spawnImpl = defaultSpawn,
  spawnSync: spawnSyncImpl = undefined,
  signal = null,
  timeoutMs = FLOCK_TIMEOUT_MS,
  conflictCode = 'BACKUP_RETENTION_LOCK_HELD',
  conflictStatus = 409,
  unavailableCode = 'BACKUP_RETENTION_APPLY_UNAVAILABLE',
  unavailableStatus = 503
}) {
  if (!Number.isSafeInteger(fd) || fd < 0) {
    throw fenceError(unavailableCode, unavailableStatus);
  }
  if (signal?.aborted) throw fenceError('BACKUP_RETENTION_ABORTED', 503);
  if (typeof spawnSyncImpl === 'function') {
    return acquireFdFlock({
      fd, shared, spawnSync: spawnSyncImpl,
      conflictCode, conflictStatus, unavailableCode, unavailableStatus
    });
  }
  const modeFlag = shared ? '--shared' : '--exclusive';
  const res = await awaitChildStatus(
    () => spawnImpl('/usr/bin/flock', [modeFlag, '--nonblock', '--conflict-exit-code', '75', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', fd], env: { LC_ALL: 'C' }, shell: false
    }),
    timeoutMs,
    signal
  );
  if (res?.aborted) throw fenceError('BACKUP_RETENTION_ABORTED', 503);
  return interpretFlockResult(res, { conflictCode, conflictStatus, unavailableCode, unavailableStatus });
}

function acquireDirectoryFence({
  root,
  shared = false,
  fs = defaultFs,
  path = defaultPath,
  effectiveUid,
  spawnSync = defaultSpawnSync,
  allowMissing = false,
  createTarget = false,
  conflictCode = 'BACKUP_RETENTION_ACTIVE_CONTENTION',
  conflictStatus = 409,
  unavailableCode = 'BACKUP_RETENTION_APPLY_UNAVAILABLE',
  unavailableStatus = 503
}) {
  const uid = uidOf(effectiveUid);
  const session = openStrictPrivateDir({
    root, fs, path, uid, allowMissing, createTarget, unavailableCode, unavailableStatus
  });
  if (!session) return null;
  try {
    acquireFdFlock({
      fd: session.fd, shared, spawnSync,
      conflictCode, conflictStatus, unavailableCode, unavailableStatus
    });
    session.assertPlacement();
    return session;
  } catch (error) {
    try { session.close(); } catch (_) { /* already failing */ }
    throw error;
  }
}

async function acquireDirectoryFenceAsync({
  root,
  shared = false,
  fs = defaultFs,
  path = defaultPath,
  effectiveUid,
  spawn = defaultSpawn,
  spawnSync = undefined,
  allowMissing = false,
  createTarget = false,
  conflictCode = 'BACKUP_RETENTION_ACTIVE_CONTENTION',
  conflictStatus = 409,
  unavailableCode = 'BACKUP_RETENTION_APPLY_UNAVAILABLE',
  unavailableStatus = 503
}) {
  const uid = uidOf(effectiveUid);
  const session = openStrictPrivateDir({
    root, fs, path, uid, allowMissing, createTarget, unavailableCode, unavailableStatus
  });
  if (!session) return null;
  try {
    await acquireFdFlockAsync({
      fd: session.fd, shared, spawn, spawnSync,
      conflictCode, conflictStatus, unavailableCode, unavailableStatus
    });
    session.assertPlacement();
    return session;
  } catch (error) {
    try { session.close(); } catch (_) { /* already failing */ }
    throw error;
  }
}

function acquireDestinationSharedFence({ fd, spawnSync = undefined }) {
  return acquireFdFlock({
    fd,
    shared: true,
    ...(spawnSync ? { spawnSync } : {}),
    conflictCode: 'BACKUP_DELIVERY_DESTINATION_UNAVAILABLE',
    conflictStatus: 503,
    unavailableCode: 'BACKUP_DELIVERY_DESTINATION_UNAVAILABLE',
    unavailableStatus: 503
  });
}

function acquireDestinationSharedFenceAsync({ fd, spawn = defaultSpawn, spawnSync = undefined }) {
  return acquireFdFlockAsync({
    fd,
    shared: true,
    spawn,
    spawnSync,
    conflictCode: 'BACKUP_DELIVERY_DESTINATION_UNAVAILABLE',
    conflictStatus: 503,
    unavailableCode: 'BACKUP_DELIVERY_DESTINATION_UNAVAILABLE',
    unavailableStatus: 503
  });
}

function buildRestoreStagingFenceHandle({ fd, canonicalDir, initialStat, fs }) {
  let closed = false;
  const assertPlacement = () => {
    if (closed) throw fenceError('RESTORE_FENCE_UNAVAILABLE', 503);
    try {
      const fst = fs.fstatSync(fd, { bigint: true });
      const lst = fs.lstatSync(canonicalDir, { bigint: true });
      if (!fst.isDirectory() || !sameDirId(fst, initialStat) || !sameDirId(fst, lst) ||
          fs.realpathSync(`/proc/self/fd/${fd}`) !== canonicalDir) {
        throw fenceError('RESTORE_FENCE_UNAVAILABLE', 503);
      }
    } catch (err) {
      if (err?.code === 'RESTORE_FENCE_UNAVAILABLE') throw err;
      throw fenceError('RESTORE_FENCE_UNAVAILABLE', 503);
    }
  };
  return {
    fd,
    assertPlacement,
    close() {
      if (closed) return;
      closed = true;
      try { fs.closeSync(fd); } catch (_) { /* best effort */ }
    }
  };
}

function acquireRestoreStagingSharedFence({ restoreStagingDir, fs = defaultFs, path = defaultPath, spawnSync = undefined }) {
  if (typeof restoreStagingDir !== 'string' || !restoreStagingDir) {
    throw fenceError('RESTORE_FENCE_UNAVAILABLE', 503);
  }
  const flags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC;
  let fd;
  let canonicalDir;
  let initialStat;
  try {
    canonicalDir = fs.realpathSync(path.resolve(restoreStagingDir));
    fd = fs.openSync(canonicalDir, flags);
    initialStat = fs.fstatSync(fd, { bigint: true });
  } catch (_) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (__) { /* already failing */ } }
    throw fenceError('RESTORE_FENCE_UNAVAILABLE', 503);
  }
  try {
    acquireFdFlock({
      fd,
      shared: true,
      ...(spawnSync ? { spawnSync } : {}),
      conflictCode: 'RESTORE_LOCKED',
      conflictStatus: 409,
      unavailableCode: 'RESTORE_FENCE_UNAVAILABLE',
      unavailableStatus: 503
    });
    const handle = buildRestoreStagingFenceHandle({ fd, canonicalDir, initialStat, fs });
    handle.assertPlacement();
    return handle;
  } catch (error) {
    try { fs.closeSync(fd); } catch (_) { /* already failing */ }
    throw error;
  }
}

async function acquireRestoreStagingSharedFenceAsync({ restoreStagingDir, fs = defaultFs, path = defaultPath,
  spawn = defaultSpawn, spawnSync = undefined }) {
  if (typeof restoreStagingDir !== 'string' || !restoreStagingDir) {
    throw fenceError('RESTORE_FENCE_UNAVAILABLE', 503);
  }
  const flags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC;
  let fd;
  let canonicalDir;
  let initialStat;
  try {
    canonicalDir = fs.realpathSync(path.resolve(restoreStagingDir));
    fd = fs.openSync(canonicalDir, flags);
    initialStat = fs.fstatSync(fd, { bigint: true });
  } catch (_) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (__) { /* already failing */ } }
    throw fenceError('RESTORE_FENCE_UNAVAILABLE', 503);
  }
  try {
    await acquireFdFlockAsync({
      fd,
      shared: true,
      spawn,
      spawnSync,
      conflictCode: 'RESTORE_LOCKED',
      conflictStatus: 409,
      unavailableCode: 'RESTORE_FENCE_UNAVAILABLE',
      unavailableStatus: 503
    });
    const handle = buildRestoreStagingFenceHandle({ fd, canonicalDir, initialStat, fs });
    handle.assertPlacement();
    return handle;
  } catch (error) {
    try { fs.closeSync(fd); } catch (_) { /* already failing */ }
    throw error;
  }
}

function interpretRenameResult(res) {
  if (res?.error || res?.signal) throw Object.assign(new Error('EIO'), { code: 'EIO' });
  if (res?.status === 0) return true;
  if (res?.status === 76) throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
  if (res?.status === 77) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
  throw Object.assign(new Error('EIO'), { code: 'EIO' });
}

function validateRenameArgs(srcDirFd, srcLeaf, dstDirFd, dstLeaf) {
  if (!Number.isSafeInteger(srcDirFd) || srcDirFd < 0 || !Number.isSafeInteger(dstDirFd) || dstDirFd < 0 ||
      typeof srcLeaf !== 'string' || !srcLeaf || srcLeaf.includes('/') || srcLeaf.includes('\0') ||
      typeof dstLeaf !== 'string' || !dstLeaf || dstLeaf.includes('/') || dstLeaf.includes('\0')) {
    throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' });
  }
}

function renameAt2NoReplaceSync({
  srcDirFd,
  srcLeaf,
  dstDirFd,
  dstLeaf,
  spawnSync: spawnSyncImpl = defaultSpawnSync
}) {
  validateRenameArgs(srcDirFd, srcLeaf, dstDirFd, dstLeaf);
  let res;
  try {
    res = spawnSyncImpl('/usr/bin/python3', ['-I', '-S', '-B', '-c', RENAMEAT2_SCRIPT, srcLeaf, dstLeaf], {
      stdio: ['ignore', 'ignore', 'ignore', srcDirFd, dstDirFd],
      env: { LC_ALL: 'C' },
      shell: false,
      timeout: FLOCK_TIMEOUT_MS
    });
  } catch (_) {
    throw Object.assign(new Error('EIO'), { code: 'EIO' });
  }
  return interpretRenameResult(res);
}

async function renameAt2NoReplaceAsync({
  srcDirFd,
  srcLeaf,
  dstDirFd,
  dstLeaf,
  spawn: spawnImpl = defaultSpawn,
  spawnSync: spawnSyncImpl = undefined,
  timeoutMs = FLOCK_TIMEOUT_MS,
  signal = null
}) {
  validateRenameArgs(srcDirFd, srcLeaf, dstDirFd, dstLeaf);
  if (typeof spawnSyncImpl === 'function') {
    return renameAt2NoReplaceSync({ srcDirFd, srcLeaf, dstDirFd, dstLeaf, spawnSync: spawnSyncImpl });
  }
  const res = await awaitChildStatus(
    () => spawnImpl('/usr/bin/python3', ['-I', '-S', '-B', '-c', RENAMEAT2_SCRIPT, srcLeaf, dstLeaf], {
      stdio: ['ignore', 'ignore', 'ignore', srcDirFd, dstDirFd], env: { LC_ALL: 'C' }, shell: false
    }),
    timeoutMs,
    signal
  );
  return interpretRenameResult(res);
}

function pathsOverlap(left, right, pathImpl = defaultPath) {
  const inside = (parent, child) => {
    const rel = pathImpl.relative(parent, child);
    return rel === '' || (!pathImpl.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${pathImpl.sep}`));
  };
  return inside(left, right) || inside(right, left);
}

function resolveOverlapDescriptor(rawRoot, fsImpl, pathImpl) {
  if (typeof rawRoot !== 'string' || !rawRoot) return null;
  const resolved = pathImpl.resolve(rawRoot);
  let canonical = resolved;
  let stat = null;
  try { canonical = fsImpl.realpathSync(resolved); }
  catch (err) {
    if (err?.code === 'ENOENT') {
      let cur = pathImpl.dirname(resolved);
      const tail = [pathImpl.basename(resolved)];
      while (cur !== pathImpl.dirname(cur)) {
        try {
          canonical = pathImpl.join(fsImpl.realpathSync(cur), ...tail.reverse());
          break;
        } catch (ancErr) {
          if (ancErr?.code !== 'ENOENT') break;
          tail.push(pathImpl.basename(cur));
          cur = pathImpl.dirname(cur);
        }
      }
    }
  }
  try { stat = fsImpl.lstatSync(canonical, { bigint: true }); } catch (_) { stat = null; }
  return { resolved, canonical, stat };
}

function assertRootsDisjoint({ leftRoots = [], rightRoots = [], fs = defaultFs, path = defaultPath }) {
  const left = leftRoots.map(r => resolveOverlapDescriptor(r, fs, path)).filter(Boolean);
  const right = rightRoots.map(r => resolveOverlapDescriptor(r, fs, path)).filter(Boolean);
  for (const a of left) {
    for (const b of right) {
      if (pathsOverlap(a.resolved, b.resolved, path) || pathsOverlap(a.canonical, b.canonical, path) ||
          (a.stat && b.stat && a.stat.dev === b.stat.dev && a.stat.ino === b.stat.ino)) {
        throw fenceError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
      }
    }
  }
}

module.exports = Object.freeze({
  openStrictPrivateDir,
  assertRootsDisjoint,
  acquireFdFlock,
  acquireFdFlockAsync,
  acquireDirectoryFence,
  acquireDirectoryFenceAsync,
  acquireDestinationSharedFence,
  acquireDestinationSharedFenceAsync,
  acquireRestoreStagingSharedFence,
  acquireRestoreStagingSharedFenceAsync,
  renameAt2NoReplaceSync,
  renameAt2NoReplaceAsync
});
