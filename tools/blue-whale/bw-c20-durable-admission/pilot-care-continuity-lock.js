'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { withFileMutationLock } = require('../../../lib/fs-mutation-lock');
const { currentProcessIdentity } = require('./pilot-component-authority-process');

const PROTECTED_OPTIONS = new Set([
  'fsImpl', 'token', 'ownerPayload', 'startupRecovery', 'isOwnerAlive', 'busyError'
]);
const SAFE_OPTIONS = new Set(['nowMs', 'staleMs']);
const OWNER_NAME = 'owner.json';

function refusal(reason, target, cause) {
  const busy = reason === 'LOCK_BUSY';
  const error = new Error(`Care continuity lock refused: ${reason}`);
  error.code = busy ? 'CARE_CONTINUITY_LOCK_BUSY' : 'CARE_CONTINUITY_LOCK_REFUSED';
  error.reason = reason;
  error.path = target;
  if (cause !== undefined) error.cause = cause;
  return error;
}

function sameInode(left, right) {
  return Boolean(left && right && left.dev === right.dev && left.ino === right.ino);
}

function isPrivateDirectory(stat, uid) {
  return stat.isDirectory() && (stat.mode & 0o077) === 0 &&
    (uid === undefined || stat.uid === uid);
}

function ownDataOptions(options) {
  if (options === undefined) return {};
  if (!options || typeof options !== 'object' || Array.isArray(options) ||
      (Object.getPrototypeOf(options) !== Object.prototype && Object.getPrototypeOf(options) !== null)) {
    throw refusal('OPTIONS_INVALID', '<options>');
  }
  const result = {};
  for (const key of Reflect.ownKeys(options)) {
    if (typeof key !== 'string') throw refusal('OPTIONS_INVALID', '<options>');
    if (PROTECTED_OPTIONS.has(key)) throw refusal('CALLER_LOCK_CONTROL_FORBIDDEN', '<options>');
    if (!SAFE_OPTIONS.has(key)) throw refusal('OPTION_UNSUPPORTED', '<options>');
    const descriptor = Object.getOwnPropertyDescriptor(options, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw refusal('OPTIONS_INVALID', '<options>');
    result[key] = descriptor.value;
  }
  if (result.nowMs !== undefined && typeof result.nowMs !== 'function') {
    throw refusal('OPTIONS_INVALID', '<options>');
  }
  if (result.staleMs !== undefined && (!Number.isFinite(result.staleMs) || result.staleMs <= 0)) {
    throw refusal('OPTIONS_INVALID', '<options>');
  }
  return result;
}

function validateIdentity(identity, target) {
  if (!identity || !Number.isSafeInteger(identity.pid) || identity.pid <= 0 ||
      identity.pid !== process.pid || typeof identity.bootId !== 'string' ||
      !/^[0-9a-f-]{36}$/.test(identity.bootId) || typeof identity.startTicks !== 'string' ||
      !/^\d+$/.test(identity.startTicks)) {
    throw refusal('PROCESS_IDENTITY_UNVERIFIABLE', target);
  }
  return { pid: identity.pid, boot_id: identity.bootId, start_ticks: identity.startTicks };
}

function createCareContinuityLock(deps = {}) {
  if (!deps || typeof deps !== 'object' || Array.isArray(deps)) {
    throw refusal('DEPENDENCIES_INVALID', '<dependencies>');
  }
  const fsImpl = deps.fs || fs;
  const primitive = deps.primitive || withFileMutationLock;
  const readIdentity = deps.currentProcessIdentity || currentProcessIdentity;
  if (!fsImpl || typeof primitive !== 'function' || typeof readIdentity !== 'function') {
    throw refusal('DEPENDENCIES_INVALID', '<dependencies>');
  }

  async function withLock(lockPath, work, options) {
    const safeOptions = ownDataOptions(options);
    if (typeof lockPath !== 'string' || !path.isAbsolute(lockPath) ||
        path.resolve(lockPath) !== lockPath || lockPath.includes('\0') || typeof work !== 'function') {
      throw refusal('LOCK_ARGUMENTS_INVALID', typeof lockPath === 'string' ? lockPath : '<path>');
    }
    const target = lockPath;
    const parent = path.dirname(target);
    const baseName = path.basename(target);
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    let parentPin;
    try {
      if (fsImpl.realpathSync(parent) !== parent) throw refusal('LOCK_PARENT_NOT_CANONICAL', target);
      parentPin = fsImpl.lstatSync(parent);
    } catch (error) {
      if (error && error.code === 'CARE_CONTINUITY_LOCK_REFUSED') throw error;
      throw refusal('LOCK_PARENT_UNAVAILABLE', target, error);
    }
    if (!isPrivateDirectory(parentPin, uid)) throw refusal('LOCK_PARENT_NOT_PRIVATE', target);

    let existing;
    try { existing = fsImpl.lstatSync(target); }
    catch (error) { if (!error || error.code !== 'ENOENT') throw refusal('LOCK_PATH_UNVERIFIABLE', target, error); }
    if (existing) throw refusal('LOCK_ALREADY_PRESENT', target);
    let siblings;
    try { siblings = fsImpl.readdirSync(parent); }
    catch (error) { throw refusal('LOCK_PARENT_UNREADABLE', target, error); }
    if (siblings.some(name => name.startsWith(`${baseName}.releasing-`))) {
      throw refusal('RELEASE_TOMBSTONE_PRESENT', target);
    }

    const processIdentity = validateIdentity(readIdentity(), target);
    const token = crypto.randomBytes(24).toString('hex');
    const ownerPayload = processIdentity;
    let directoryFd = null;
    let directoryPin = null;
    let ownerPin = null;
    let ownerBytes = null;
    let ownerPublished = false;
    let releaseTombstone = null;
    let tombstonePin = null;
    let ownedReleaseCompleted = false;
    let latchedViolation = null;
    let callbackStarted = false;
    let callbackFailed = false;
    let callbackError;

    const latch = (reason, cause) => {
      if (!latchedViolation) latchedViolation = refusal(reason, target, cause);
      return latchedViolation;
    };
    const fail = (reason, cause) => { throw latch(reason, cause); };
    const statPath = (filename) => {
      try { return fsImpl.lstatSync(filename); }
      catch (error) { return { error }; }
    };
    const checkParent = () => {
      let canonical;
      let found;
      try {
        canonical = fsImpl.realpathSync(parent);
        found = fsImpl.lstatSync(parent);
      } catch (error) { fail('LOCK_PARENT_UNAVAILABLE', error); }
      if (canonical !== parent || !isPrivateDirectory(found, uid) || !sameInode(found, parentPin)) {
        fail('LOCK_PARENT_CHANGED');
      }
      return found;
    };
    const checkDirectory = (filename, expectedPin) => {
      checkParent();
      const found = statPath(filename);
      if (found.error || !isPrivateDirectory(found, uid) || !sameInode(found, expectedPin)) {
        fail('LOCK_DIRECTORY_CHANGED', found.error);
      }
      return found;
    };
    const directoryOwnerPath = () => {
      if (!Number.isSafeInteger(directoryFd)) fail('LOCK_DIRECTORY_DESCRIPTOR_UNAVAILABLE');
      return `/proc/self/fd/${directoryFd}/${OWNER_NAME}`;
    };
    const checkOwner = (directory, directoryIdentity) => {
      checkDirectory(directory, directoryIdentity);
      const ownerPath = directoryOwnerPath();
      const ownerStat = statPath(ownerPath);
      if (ownerStat.error || !ownerStat.isFile() || ownerStat.isSymbolicLink() ||
          ownerStat.nlink !== 1 || (ownerStat.mode & 0o077) !== 0 ||
          (uid !== undefined && ownerStat.uid !== uid) || !sameInode(ownerStat, ownerPin)) {
        fail('LOCK_OWNER_CHANGED', ownerStat.error);
      }
      let bytes;
      const constants = fsImpl.constants || {};
      if (typeof constants.O_NOFOLLOW !== 'number') fail('NOFOLLOW_UNAVAILABLE');
      let readFd;
      try { readFd = fsImpl.openSync(ownerPath, constants.O_RDONLY | constants.O_NOFOLLOW); }
      catch (error) { fail('LOCK_OWNER_READ_FAILED', error); }
      try {
        const openedOwner = fsImpl.fstatSync(readFd);
        if (!sameInode(openedOwner, ownerPin) || !openedOwner.isFile() || openedOwner.nlink !== 1) {
          fail('LOCK_OWNER_CHANGED');
        }
        bytes = fsImpl.readFileSync(readFd);
      } catch (error) {
        if (!latchedViolation) latch('LOCK_OWNER_READ_FAILED', error);
        throw latchedViolation;
      } finally {
        try { fsImpl.closeSync(readFd); }
        catch (error) { fail('LOCK_OWNER_READ_CLOSE_FAILED', error); }
      }
      if (!Buffer.isBuffer(bytes)) bytes = Buffer.from(bytes);
      if (!ownerBytes || !bytes.equals(ownerBytes)) fail('LOCK_OWNER_BYTES_CHANGED');
      let parsed;
      try { parsed = JSON.parse(bytes.toString('utf8')); }
      catch (error) { fail('LOCK_OWNER_MALFORMED', error); }
      if (!parsed || parsed.token !== token || parsed.pid !== processIdentity.pid ||
          parsed.boot_id !== processIdentity.boot_id || parsed.start_ticks !== processIdentity.start_ticks) {
        fail('LOCK_OWNER_IDENTITY_CHANGED');
      }
      return { ownerPath, ownerStat, bytes };
    };
    const checkNoUnexpectedContents = (directory) => {
      let entries;
      try { entries = fsImpl.readdirSync(directory); }
      catch (error) { fail('LOCK_DIRECTORY_READ_FAILED', error); }
      if (entries.length !== 1 || entries[0] !== OWNER_NAME) fail('LOCK_UNEXPECTED_CONTENTS');
    };
    const checkNoTombstones = () => {
      checkParent();
      let names;
      try { names = fsImpl.readdirSync(parent); }
      catch (error) { fail('LOCK_PARENT_UNREADABLE', error); }
      if (names.some(name => name.startsWith(`${baseName}.releasing-`) &&
          path.join(parent, name) !== releaseTombstone)) fail('RELEASE_TOMBSTONE_CHANGED');
    };

    const guardedFs = new Proxy(fsImpl, {
      get(actual, property) {
        if (property === 'mkdirSync') return (filename, mkdirOptions) => {
          const resolved = typeof filename === 'string' ? path.resolve(filename) : filename;
          if (resolved === parent) {
            checkDirectory(parent, parentPin);
            return actual.mkdirSync(filename, mkdirOptions);
          }
          if (resolved !== target) return actual.mkdirSync(filename, mkdirOptions);
          if (directoryPin) fail('LOCK_ACQUIRE_REPEATED');
          checkParent();
          checkNoTombstones();
          try { actual.mkdirSync(filename, mkdirOptions); }
          catch (error) {
            if (error && error.code === 'EEXIST') fail('LOCK_BUSY', error);
            throw error;
          }
          checkParent();
          const created = statPath(target);
          if (created.error || !isPrivateDirectory(created, uid)) fail('LOCK_DIRECTORY_UNSAFE', created.error);
          const constants = actual.constants || {};
          if (typeof constants.O_DIRECTORY !== 'number' || typeof constants.O_NOFOLLOW !== 'number') {
            fail('DIRECTORY_PIN_UNAVAILABLE');
          }
          try { directoryFd = actual.openSync(target, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); }
          catch (error) { fail('DIRECTORY_PIN_FAILED', error); }
          const openedDirectory = actual.fstatSync(directoryFd);
          if (!isPrivateDirectory(openedDirectory, uid) || !sameInode(openedDirectory, created)) {
            fail('LOCK_DIRECTORY_CHANGED');
          }
          directoryPin = openedDirectory;
          checkParent();
          checkNoTombstones();
          return undefined;
        };
        if (property === 'writeFileSync') return (filename, data, writeOptions) => {
          const resolved = typeof filename === 'string' ? path.resolve(filename) : filename;
          const ownerPath = path.join(target, OWNER_NAME);
          if (resolved !== ownerPath) {
            const rel = typeof resolved === 'string' ? path.relative(target, resolved) : '..';
            if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) fail('LOCK_UNEXPECTED_WRITE');
            return actual.writeFileSync(filename, data, writeOptions);
          }
          if (!directoryPin || ownerPublished || ownerPin) fail('OWNER_PUBLICATION_REPEATED');
          checkDirectory(target, directoryPin);
          checkNoTombstones();
          let entries;
          try { entries = actual.readdirSync(target); }
          catch (error) { fail('LOCK_DIRECTORY_READ_FAILED', error); }
          if (entries.length !== 0) fail('OWNER_PUBLICATION_COLLISION');
          if (typeof data !== 'string' && !Buffer.isBuffer(data)) fail('OWNER_PUBLICATION_INVALID');
          ownerBytes = Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(data, 'utf8');
          let owner;
          try { owner = JSON.parse(ownerBytes.toString('utf8')); }
          catch (error) { fail('OWNER_PUBLICATION_INVALID', error); }
          const keys = Object.keys(owner || {}).sort();
          if (keys.join(',') !== 'boot_id,createdAt,leaseUntil,pid,start_ticks,token' ||
              owner.token !== token || owner.pid !== processIdentity.pid ||
              owner.boot_id !== processIdentity.boot_id || owner.start_ticks !== processIdentity.start_ticks ||
              !Number.isFinite(Date.parse(owner.createdAt)) || !Number.isFinite(Date.parse(owner.leaseUntil))) {
            fail('OWNER_PUBLICATION_INVALID');
          }
          const constants = actual.constants || {};
          if (typeof constants.O_NOFOLLOW !== 'number') fail('NOFOLLOW_UNAVAILABLE');
          const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
          let descriptor;
          const pinnedOwnerPath = directoryOwnerPath();
          checkParent();
          try { descriptor = actual.openSync(pinnedOwnerPath, flags, 0o600); }
          catch (error) {
            if (error && error.code === 'EEXIST') fail('OWNER_PUBLICATION_COLLISION', error);
            fail('OWNER_PUBLICATION_FAILED', error);
          }
          try {
            ownerPin = actual.fstatSync(descriptor);
            if (!ownerPin.isFile() || ownerPin.nlink !== 1 || (ownerPin.mode & 0o077) !== 0 ||
                (uid !== undefined && ownerPin.uid !== uid)) fail('OWNER_PUBLICATION_UNSAFE');
            const onDisk = statPath(pinnedOwnerPath);
            if (onDisk.error || !sameInode(ownerPin, onDisk) || onDisk.isSymbolicLink()) {
              fail('OWNER_PUBLICATION_RACE', onDisk.error);
            }
            checkParent();
            checkDirectory(target, directoryPin);
            actual.writeFileSync(descriptor, data, writeOptions);
            ownerPublished = true;
          } catch (error) {
            if (!latchedViolation) latch('OWNER_PUBLICATION_FAILED', error);
            throw latchedViolation;
          } finally {
            try { actual.closeSync(descriptor); }
            catch (error) { fail('OWNER_PUBLICATION_CLOSE_FAILED', error); }
          }
          checkOwner(target, directoryPin);
          checkNoTombstones();
          return undefined;
        };
        if (property === 'readFileSync') return (filename, encoding) => {
          const resolved = typeof filename === 'string' ? path.resolve(filename) : filename;
          const allowed = resolved === path.join(target, OWNER_NAME) ||
            (releaseTombstone && resolved === path.join(releaseTombstone, OWNER_NAME));
          if (allowed) {
            const directory = path.dirname(resolved);
            const expected = directory === target ? directoryPin : tombstonePin;
            let owner;
            try { owner = checkOwner(directory, expected); }
            catch (error) { throw error; }
            if (typeof encoding === 'string') return owner.bytes.toString(encoding);
            if (encoding && typeof encoding === 'object' && encoding.encoding) {
              return owner.bytes.toString(encoding.encoding);
            }
            return Buffer.from(owner.bytes);
          }
          const rel = typeof resolved === 'string' ? path.relative(target, resolved) : '..';
          if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) fail('LOCK_UNEXPECTED_READ');
          return actual.readFileSync(filename, encoding);
        };
        if (property === 'renameSync') return (from, to) => {
          const source = typeof from === 'string' ? path.resolve(from) : from;
          const destination = typeof to === 'string' ? path.resolve(to) : to;
          if (source !== target || typeof destination !== 'string' ||
              !destination.startsWith(`${target}.releasing-${token}-`) ||
              !/^[0-9a-f]{12}$/.test(destination.slice(`${target}.releasing-${token}-`.length))) {
            if (source === target || (typeof source === 'string' && source.startsWith(`${target}.releasing-`))) {
              fail('UNAUTHORIZED_LOCK_RENAME');
            }
            return actual.renameSync(from, to);
          }
          if (!ownerPublished || !directoryPin || releaseTombstone) fail('LOCK_RELEASE_STATE_INVALID');
          checkNoTombstones();
          checkOwner(target, directoryPin);
          checkNoUnexpectedContents(target);
          checkParent();
          try { actual.renameSync(from, to); }
          catch (error) { fail('LOCK_RELEASE_RENAME_FAILED', error); }
          releaseTombstone = destination;
          const moved = statPath(destination);
          if (moved.error || !isPrivateDirectory(moved, uid) || !sameInode(moved, directoryPin)) {
            fail('LOCK_RELEASE_RENAME_RACE', moved.error);
          }
          tombstonePin = moved;
          checkOwner(destination, tombstonePin);
          const sourceAfter = statPath(target);
          if (!sourceAfter.error) fail('LOCK_RELEASE_SOURCE_REAPPEARED');
          if (sourceAfter.error.code !== 'ENOENT') fail('LOCK_RELEASE_SOURCE_UNVERIFIABLE', sourceAfter.error);
          return undefined;
        };
        if (property === 'rmSync') return (filename, rmOptions) => {
          const resolved = typeof filename === 'string' ? path.resolve(filename) : filename;
          if (!releaseTombstone || resolved !== releaseTombstone || !ownerPublished ||
              !rmOptions || rmOptions.recursive !== true) {
            if (resolved === target || (typeof resolved === 'string' && resolved.startsWith(`${target}.releasing-`))) {
              fail('UNAUTHORIZED_LOCK_REMOVAL');
            }
            return actual.rmSync(filename, rmOptions);
          }
          checkOwner(releaseTombstone, tombstonePin);
          checkNoUnexpectedContents(releaseTombstone);
          const ownerPath = directoryOwnerPath();
          checkParent();
          checkDirectory(releaseTombstone, tombstonePin);
          try { actual.unlinkSync(ownerPath); }
          catch (error) { fail('LOCK_RELEASE_UNLINK_FAILED', error); }
          let entries;
          try { entries = actual.readdirSync(releaseTombstone); }
          catch (error) { fail('LOCK_RELEASE_DIRECTORY_READ_FAILED', error); }
          if (entries.length !== 0) fail('LOCK_UNEXPECTED_CONTENTS');
          checkDirectory(releaseTombstone, tombstonePin);
          checkParent();
          try { actual.rmdirSync(releaseTombstone); }
          catch (error) { fail('LOCK_RELEASE_RMDIR_FAILED', error); }
          ownedReleaseCompleted = true;
          return undefined;
        };
        if (property === 'unlinkSync' || property === 'rmdirSync') return (filename, ...args) => {
          const resolved = typeof filename === 'string' ? path.resolve(filename) : filename;
          if (resolved === target || (typeof resolved === 'string' &&
              (resolved.startsWith(`${target}/`) || resolved.startsWith(`${target}.releasing-`)))) {
            fail('UNAUTHORIZED_LOCK_REMOVAL');
          }
          return actual[property](filename, ...args);
        };
        const value = Reflect.get(actual, property, actual);
        return typeof value === 'function' ? value.bind(actual) : value;
      }
    });

    const guardedWork = async () => {
      if (!ownerPublished || !directoryPin || latchedViolation) fail('LOCK_NOT_OWNED');
      checkParent();
      checkOwner(target, directoryPin);
      checkNoTombstones();
      checkNoUnexpectedContents(target);
      callbackStarted = true;
      try { return await work(); }
      catch (error) {
        callbackFailed = true;
        callbackError = error;
        throw error;
      }
    };

    let result;
    let nativeError;
    let nativeThrew = false;
    try {
      result = await primitive(target, guardedWork, {
        ...safeOptions,
        fsImpl: guardedFs,
        token,
        ownerPayload,
        startupRecovery: false,
        busyError: () => refusal('LOCK_BUSY', target)
      });
    } catch (error) { nativeThrew = true; nativeError = error; }

    try { checkParent(); } catch (_) { /* Preserve the latched refusal while completing cleanup. */ }

    if (ownerPublished && !ownedReleaseCompleted) {
      const current = statPath(target);
      if (!current.error) {
        if (directoryPin && sameInode(current, directoryPin)) {
          if (!latchedViolation) latch('LOCK_NOT_RELEASED');
        } else if (!latchedViolation) latch('LOCK_DIRECTORY_CHANGED');
      } else if (current.error.code !== 'ENOENT' && !latchedViolation) {
        latch('LOCK_RELEASE_STATE_UNVERIFIABLE', current.error);
      }
      if (releaseTombstone) {
        const tomb = statPath(releaseTombstone);
        if (!tomb.error && !latchedViolation) latch('LOCK_TOMBSTONE_NOT_REMOVED');
        if (tomb.error && tomb.error.code !== 'ENOENT' && !latchedViolation) {
          latch('LOCK_TOMBSTONE_UNVERIFIABLE', tomb.error);
        }
      }
      try {
        const afterNames = fsImpl.readdirSync(parent);
        if (afterNames.some(name => name.startsWith(`${baseName}.releasing-`) &&
            path.join(parent, name) !== releaseTombstone)) {
          if (!latchedViolation) latch('RELEASE_TOMBSTONE_CHANGED');
        }
      } catch (error) { if (!latchedViolation) latch('LOCK_PARENT_UNREADABLE', error); }
    } else if (!callbackStarted && !nativeThrew && !latchedViolation) {
      latch('LOCK_NOT_ACQUIRED');
    }

    if (directoryFd !== null) {
      try {
        fsImpl.closeSync(directoryFd);
        directoryFd = null;
      } catch (error) { if (!latchedViolation) latch('LOCK_DIRECTORY_DESCRIPTOR_CLOSE_FAILED', error); }
    }

    if (latchedViolation) {
      if (callbackFailed) latchedViolation.cause = callbackError;
      else if (nativeThrew && nativeError !== latchedViolation) latchedViolation.cause = nativeError;
      throw latchedViolation;
    }
    if (nativeThrew) throw nativeError;
    if (!callbackStarted) throw refusal('LOCK_NOT_ACQUIRED', target);
    return result;
  }

  return Object.freeze({ withLock });
}

module.exports = { createCareContinuityLock };
