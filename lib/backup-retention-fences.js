'use strict';

const defaultFs = require('node:fs');
const defaultPath = require('node:path');
const { spawnSync: defaultSpawnSync } = require('node:child_process');

const FLOCK_TIMEOUT_MS = 5000;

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
        cursor = path.join(cursor, segments[i]);
        try {
          fd = fs.openSync(`/proc/self/fd/${fd}/${segments[i]}`, flags);
        } catch (error) {
          if (allowMissing && error?.code === 'ENOENT') {
            for (let k = fds.length - 1; k >= 0; k--) {
              try { fs.closeSync(fds[k]); } catch (_) { /* cleanup */ }
            }
            return null;
          }
          throw error;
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
  if (res?.error || res?.signal) throw fenceError(unavailableCode, unavailableStatus);
  if (res?.status === 75) throw fenceError(conflictCode, conflictStatus);
  if (res?.status !== 0) throw fenceError(unavailableCode, unavailableStatus);
  return true;
}

function acquireDirectoryFence({
  root,
  shared = false,
  fs = defaultFs,
  path = defaultPath,
  effectiveUid,
  spawnSync = defaultSpawnSync,
  allowMissing = false,
  conflictCode = 'BACKUP_RETENTION_ACTIVE_CONTENTION',
  conflictStatus = 409,
  unavailableCode = 'BACKUP_RETENTION_APPLY_UNAVAILABLE',
  unavailableStatus = 503
}) {
  const uid = uidOf(effectiveUid);
  const session = openStrictPrivateDir({
    root, fs, path, uid, allowMissing, unavailableCode, unavailableStatus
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

function acquireDestinationSharedFence({ fd, fs = defaultFs, spawnSync = undefined }) {
  if (fs !== defaultFs && typeof spawnSync !== 'function') return true;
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

function acquireRestoreStagingSharedFence({ restoreStagingDir, fs = defaultFs, spawnSync = undefined }) {
  if ((fs !== defaultFs && typeof spawnSync !== 'function') ||
      typeof restoreStagingDir !== 'string' || !restoreStagingDir) {
    return { close() {} };
  }
  const flags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC;
  let fd;
  try {
    fd = fs.openSync(restoreStagingDir, flags);
  } catch (error) {
    if (error?.code === 'ENOENT') return { close() {} };
    throw fenceError('RESTORE_LOCKED', 409);
  }
  try {
    acquireFdFlock({
      fd,
      shared: true,
      ...(spawnSync ? { spawnSync } : {}),
      conflictCode: 'RESTORE_LOCKED',
      conflictStatus: 409,
      unavailableCode: 'RESTORE_LOCKED',
      unavailableStatus: 409
    });
    let closed = false;
    return {
      fd,
      close() {
        if (closed) return;
        closed = true;
        try { fs.closeSync(fd); } catch (_) { /* best effort */ }
      }
    };
  } catch (error) {
    try { fs.closeSync(fd); } catch (_) { /* already failing */ }
    throw error;
  }
}

module.exports = Object.freeze({
  openStrictPrivateDir,
  acquireFdFlock,
  acquireDirectoryFence,
  acquireDestinationSharedFence,
  acquireRestoreStagingSharedFence
});
