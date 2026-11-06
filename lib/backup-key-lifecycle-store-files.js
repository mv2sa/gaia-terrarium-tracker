'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { types } = require('node:util');
const { getLifecycleFailure, lifecycleError } = require('./backup-key-lifecycle-contract');

const DB_LEAF = 'lifecycle.sqlite';
const JOURNAL_LEAF = `${DB_LEAF}-journal`;
const WAL_LEAF = `${DB_LEAF}-wal`;
const SHM_LEAF = `${DB_LEAF}-shm`;
const BUSY_TIMEOUT_MS = 1000;
const MAX_DATABASE_BYTES = 128 * 1024 * 1024;
const MAX_JOURNAL_BYTES = 256 * 1024 * 1024;
const O_DIRECTORY = fs.constants.O_DIRECTORY;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW;
const O_CLOEXEC = fs.constants.O_CLOEXEC;
const O_NONBLOCK = fs.constants.O_NONBLOCK;

function rawCode(error) {
  if (error === null || (typeof error !== 'object' && typeof error !== 'function') || types.isProxy(error)) {
    return '';
  }
  const descriptor = Object.getOwnPropertyDescriptor(error, 'code');
  return descriptor && Object.hasOwn(descriptor, 'value') && typeof descriptor.value === 'string'
    ? descriptor.value : '';
}

function safeDirectoryStat(stat) {
  const uid = process.getuid();
  const trustedOwner = stat.uid === 0 || stat.uid === uid;
  const writableByGroupOrWorld = (stat.mode & 0o022) !== 0;
  const sticky = (stat.mode & 0o1000) !== 0;
  return stat.isDirectory() && trustedOwner && (!writableByGroupOrWorld || sticky);
}

function privateFileStat(stat, maxBytes) {
  return stat.isFile() && stat.uid === process.getuid() && (stat.mode & 0o7777) === 0o600 &&
    stat.nlink === 1 && Number.isSafeInteger(stat.size) && stat.size >= 0 && stat.size <= maxBytes;
}

function identity(stat) {
  return Object.freeze({ dev: stat.dev, ino: stat.ino, uid: stat.uid, mode: stat.mode & 0o7777 });
}

function sameIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.uid === right.uid && left.mode === right.mode;
}

function ensureFixed(error, fallback) {
  if (getLifecycleFailure(error)) return error;
  return lifecycleError(fallback);
}

function closeDescriptors(session) {
  let failed = false;
  if (session.fileFd !== undefined) {
    const current = session.fileFd;
    session.fileFd = undefined;
    try { session.fsImpl.closeSync(current); } catch (_) { failed = true; }
  }
  for (let index = session.descriptors.length - 1; index >= 0; index--) {
    const current = session.descriptors[index];
    session.descriptors[index] = undefined;
    try { session.fsImpl.closeSync(current); } catch (_) { failed = true; }
  }
  session.descriptors.length = 0;
  session.rootFd = undefined;
  if (failed) throw lifecycleError('UNSETTLED');
}

function openRootTree(session) {
  const flags = fs.constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;
  let currentFd;
  let cursor = '/';
  try {
    currentFd = session.fsImpl.openSync('/', flags);
    session.descriptors.push(currentFd);
    let stat = session.fsImpl.fstatSync(currentFd);
    if (!safeDirectoryStat(stat)) throw lifecycleError('UNSAFE_PATH');
    session.nodes.push({ fd: currentFd, path: '/', identity: identity(stat) });
    for (const segment of session.storeRoot.split(path.sep).filter(Boolean)) {
      currentFd = session.fsImpl.openSync(`/proc/self/fd/${currentFd}/${segment}`, flags);
      session.descriptors.push(currentFd);
      cursor = path.join(cursor, segment);
      stat = session.fsImpl.fstatSync(currentFd);
      if (!safeDirectoryStat(stat) || session.fsImpl.realpathSync(`/proc/self/fd/${currentFd}`) !== cursor) {
        throw lifecycleError('UNSAFE_PATH');
      }
      session.nodes.push({ fd: currentFd, path: cursor, identity: identity(stat) });
    }
    const target = session.nodes[session.nodes.length - 1];
    if (target.identity.uid !== process.getuid() || target.identity.mode !== 0o700) {
      throw lifecycleError('UNSAFE_PATH');
    }
    session.rootFd = currentFd;
    session.rootIdentity = target.identity;
  } catch (error) {
    try { closeDescriptors(session); }
    catch (_) { throw lifecycleError('UNSETTLED'); }
    throw ensureFixed(error, 'UNSAFE_PATH');
  }
}

function ensureRoot(session) {
  if (session.rootFd === undefined) openRootTree(session);
}

function assertRootIdentity(session) {
  try {
    for (const node of session.nodes) {
      const descriptorStat = session.fsImpl.fstatSync(node.fd);
      const pathStat = session.fsImpl.lstatSync(node.path);
      if (!safeDirectoryStat(descriptorStat) || !safeDirectoryStat(pathStat) ||
          !sameIdentity(identity(descriptorStat), node.identity) ||
          !sameIdentity(identity(pathStat), node.identity) ||
          session.fsImpl.realpathSync(`/proc/self/fd/${node.fd}`) !== node.path) {
        throw lifecycleError('UNSAFE_PATH');
      }
    }
  } catch (error) { throw ensureFixed(error, 'UNSAFE_PATH'); }
}

function inspectLeaf(session, leaf, maxBytes, missingCode) {
  let stat;
  try { stat = session.fsImpl.lstatSync(`/proc/self/fd/${session.rootFd}/${leaf}`); }
  catch (error) {
    if (rawCode(error) === 'ENOENT') {
      if (missingCode) throw lifecycleError(missingCode);
      return null;
    }
    throw ensureFixed(error, 'UNSAFE_PATH');
  }
  if (!privateFileStat(stat, maxBytes)) throw lifecycleError('UNSAFE_PATH');
  return stat;
}

function assertDirectoryEntries(session, { allowMissingDatabase = false, allowJournal = false }) {
  let entries;
  try { entries = session.fsImpl.readdirSync(`/proc/self/fd/${session.rootFd}`); }
  catch (error) { throw ensureFixed(error, 'UNSAFE_PATH'); }
  if (!Array.isArray(entries)) throw lifecycleError('UNSAFE_PATH');
  const names = new Set(entries);
  if (names.has(WAL_LEAF) || names.has(SHM_LEAF)) throw lifecycleError('UNSAFE_PATH');
  for (const name of names) {
    if (name !== DB_LEAF && !(allowJournal && name === JOURNAL_LEAF)) throw lifecycleError('UNSAFE_PATH');
  }
  const databaseStat = inspectLeaf(session, DB_LEAF, MAX_DATABASE_BYTES,
    allowMissingDatabase ? null : 'NOT_INITIALIZED');
  if (databaseStat === null && names.has(DB_LEAF)) throw lifecycleError('UNSAFE_PATH');
  if (names.has(JOURNAL_LEAF)) inspectLeaf(session, JOURNAL_LEAF, MAX_JOURNAL_BYTES, null);
  return databaseStat;
}

function assertPinnedFile(session) {
  try {
    const descriptorStat = session.fsImpl.fstatSync(session.fileFd);
    const pathStat = inspectLeaf(session, DB_LEAF, MAX_DATABASE_BYTES, 'NOT_INITIALIZED');
    if (!privateFileStat(descriptorStat, MAX_DATABASE_BYTES) ||
        !sameIdentity(identity(descriptorStat), session.fileIdentity) ||
        !sameIdentity(identity(pathStat), session.fileIdentity)) throw lifecycleError('UNSAFE_PATH');
  } catch (error) { throw ensureFixed(error, 'UNSAFE_PATH'); }
}

function pinFile(session, existingStat) {
  let fd;
  try {
    fd = session.fsImpl.openSync(`/proc/self/fd/${session.rootFd}/${DB_LEAF}`,
      fs.constants.O_RDWR | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
    const descriptorStat = session.fsImpl.fstatSync(fd);
    const pathStat = session.fsImpl.lstatSync(`/proc/self/fd/${session.rootFd}/${DB_LEAF}`);
    if (!privateFileStat(descriptorStat, MAX_DATABASE_BYTES) || !privateFileStat(pathStat, MAX_DATABASE_BYTES) ||
        descriptorStat.dev !== pathStat.dev || descriptorStat.ino !== pathStat.ino ||
        descriptorStat.dev !== existingStat.dev || descriptorStat.ino !== existingStat.ino) {
      throw lifecycleError('UNSAFE_PATH');
    }
    session.fileFd = fd;
    fd = undefined;
    session.fileIdentity = identity(descriptorStat);
  } catch (error) {
    if (fd !== undefined) {
      try { session.fsImpl.closeSync(fd); } catch (_) { throw lifecycleError('UNSETTLED'); }
    }
    throw ensureFixed(error, 'UNSAFE_PATH');
  }
}

function assertPlacement(session, options) {
  ensureRoot(session);
  assertRootIdentity(session);
  const { allowJournal = true } = options || {};
  assertDirectoryEntries(session, { allowJournal });
  assertPinnedFile(session);
  return true;
}

function openDatabase(session, create) {
  let opened;
  try {
    opened = new session.Database(session.dbPath, { fileMustExist: true, timeout: BUSY_TIMEOUT_MS });
    assertPlacement(session, { allowJournal: !create });
    return opened;
  } catch (error) {
    if (opened) {
      try { opened.close(); } catch (_) { throw lifecycleError('UNSETTLED'); }
    }
    if (create && rawCode(error) === 'EEXIST') throw lifecycleError('CONFLICT');
    throw ensureFixed(error, 'STORE_UNAVAILABLE');
  }
}

function openExisting(session) {
  ensureRoot(session);
  const stat = assertDirectoryEntries(session, { allowJournal: true });
  pinFile(session, stat);
  return openDatabase(session, false);
}

function openNew(session) {
  ensureRoot(session);
  assertRootIdentity(session);
  const found = assertDirectoryEntries(session, { allowMissingDatabase: true });
  if (found) throw lifecycleError('CONFLICT');
  let fd;
  try {
    fd = session.fsImpl.openSync(`/proc/self/fd/${session.rootFd}/${DB_LEAF}`, fs.constants.O_CREAT |
      fs.constants.O_EXCL | fs.constants.O_RDWR | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK, 0o600);
    const stat = session.fsImpl.fstatSync(fd);
    const pathStat = session.fsImpl.lstatSync(`/proc/self/fd/${session.rootFd}/${DB_LEAF}`);
    if (!privateFileStat(stat, MAX_DATABASE_BYTES) || stat.size !== 0 ||
        !privateFileStat(pathStat, MAX_DATABASE_BYTES) || stat.dev !== pathStat.dev || stat.ino !== pathStat.ino) {
      throw lifecycleError('UNSAFE_PATH');
    }
    session.fileFd = fd;
    fd = undefined;
    session.fileIdentity = identity(stat);
    assertPlacement(session);
  } catch (error) {
    if (fd !== undefined) {
      try { session.fsImpl.closeSync(fd); } catch (_) { throw lifecycleError('UNSETTLED'); }
    }
    if (rawCode(error) === 'EEXIST') throw lifecycleError('CONFLICT');
    throw ensureFixed(error, 'UNSAFE_PATH');
  }
  return openDatabase(session, true);
}

function syncDurability(session) {
  assertPlacement(session, { allowJournal: true });
  try {
    session.fsImpl.fsyncSync(session.fileFd);
    session.fsImpl.fsyncSync(session.rootFd);
    assertPlacement(session, { allowJournal: true });
  } catch (error) { throw ensureFixed(error, 'STORE_UNAVAILABLE'); }
}

function closeHandles(session) {
  closeDescriptors(session);
}

function createLifecycleStoreFiles({ storeRoot, fsImpl, Database }) {
  const session = { storeRoot, dbPath: path.join(storeRoot, DB_LEAF), fsImpl, Database,
    descriptors: [], nodes: [], rootFd: undefined, rootIdentity: undefined, fileFd: undefined,
    fileIdentity: undefined };
  return Object.freeze({
    openExisting() { return openExisting(session); },
    openNew() { return openNew(session); },
    assertPlacement(options) { return assertPlacement(session, options); },
    syncDurability() { return syncDurability(session); },
    closeHandles() { return closeHandles(session); }
  });
}

module.exports = Object.freeze({ createLifecycleStoreFiles });
