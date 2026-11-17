'use strict';

const nodeFs = require('fs');
const nodePath = require('path');
const nodeCrypto = require('crypto');
const { withAnchoredDirs, assertProcFdPath } = require('../resident-care-anchor');
const { createKeeperStateLock } = require('./state-lock');
const { createProviderState } = require('./provider-state');

const LOCK_NAME = '.keeper-ai-state.lock';
const OWNER_NAME = 'owner.json';
const MAX_OWNER_BYTES = 4096;
const ERROR_CODES = new Set([
  'KEEPER_AI_MIGRATION_USAGE_INVALID', 'KEEPER_AI_MIGRATION_CONFIRMATION_REQUIRED',
  'KEEPER_AI_MIGRATION_NAMESPACE_REQUIRED',
  'KEEPER_AI_MIGRATION_RECOVERY_REQUIRED', 'KEEPER_AI_MIGRATION_STATE_INVALID',
  'KEEPER_AI_MIGRATION_LOCK_NOT_ABANDONED', 'KEEPER_AI_MIGRATION_LOCK_UNSAFE',
  'KEEPER_AI_MIGRATION_FAILED', 'STATE_CORRUPT', 'STATE_PATH_UNSAFE',
  'STATE_FILE_TOO_LARGE', 'STATE_MIGRATION_PENDING', 'STATE_MUTATION_CONFLICT',
  'FILE_LOCK_BUSY', 'STATE_OFFLINE_LOCKED'
]);

function usageError(code = 'KEEPER_AI_MIGRATION_USAGE_INVALID') {
  return Object.assign(new Error(code), { code });
}

function parseOfflineArgs(argv = []) {
  if (!Array.isArray(argv)) throw usageError();
  const options = { notesDir: null, apply: false, recover: false, cleanupLock: false,
    confirmRuntimeStopped: false, confirmPidNamespace: false, help: false };
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (typeof arg !== 'string') throw usageError();
    if (arg === '--help' || arg === '-h') {
      if (seen.has('help')) throw usageError();
      seen.add('help');
      options.help = true;
      continue;
    }
    if (['--apply', '--recover', '--cleanup-lock', '--confirm-runtime-stopped',
      '--confirm-pid-namespace'].includes(arg)) {
      if (seen.has(arg)) throw usageError();
      seen.add(arg);
      if (arg === '--apply') options.apply = true;
      if (arg === '--recover') options.recover = true;
      if (arg === '--cleanup-lock') options.cleanupLock = true;
      if (arg === '--confirm-runtime-stopped') options.confirmRuntimeStopped = true;
      if (arg === '--confirm-pid-namespace') options.confirmPidNamespace = true;
      continue;
    }
    let value;
    if (arg === '--notes-dir') {
      if (seen.has(arg) || index + 1 >= argv.length || typeof argv[index + 1] !== 'string' ||
          argv[index + 1].startsWith('--')) throw usageError();
      seen.add(arg);
      value = argv[++index];
    } else if (typeof arg === 'string' && arg.startsWith('--notes-dir=')) {
      if (seen.has('--notes-dir')) throw usageError();
      seen.add('--notes-dir');
      value = arg.slice('--notes-dir='.length);
    } else {
      throw usageError();
    }
    if (!value || value.includes('\0') || !nodePath.isAbsolute(value) || nodePath.resolve(value) !== value) throw usageError();
    options.notesDir = value;
  }
  if (options.help) {
    if (seen.size !== 1) throw usageError();
    return options;
  }
  if (!options.notesDir || (options.recover && !options.apply) ||
      (options.cleanupLock && !options.apply) ||
      (options.apply && !options.confirmRuntimeStopped) ||
      (options.cleanupLock && !options.confirmPidNamespace)) throw usageError(
        options.apply && !options.confirmRuntimeStopped
          ? 'KEEPER_AI_MIGRATION_CONFIRMATION_REQUIRED'
          : options.cleanupLock && !options.confirmPidNamespace
            ? 'KEEPER_AI_MIGRATION_NAMESPACE_REQUIRED' : undefined);
  return options;
}

function safeCode(error) {
  return ERROR_CODES.has(error?.code) ? error.code : 'KEEPER_AI_MIGRATION_FAILED';
}

function advisoryLockState(notesDir, { fs, path, processImpl = process }) {
  return withAnchoredDirs(fs, path, notesDir, ['auth'], false, ctx => {
    if (!ctx) return 'absent';
    let inspected;
    try {
      inspected = inspectCanonicalLock(ctx, { fs, path, notesDir, processImpl });
      return inspected.state;
    } finally {
      if (inspected?.ownerFd !== undefined) fs.closeSync(inspected.ownerFd);
      if (inspected?.lockFd !== undefined) fs.closeSync(inspected.lockFd);
    }
  }, 'KEEPER_AI');
}

function processState(owner, processImpl = process) {
  try {
    processImpl.kill(owner.pid, 0);
    return 'live';
  } catch (error) {
    if (error?.code === 'ESRCH') return 'dead';
    return 'unknown';
  }
}

function readBounded(fd, fs) {
  const chunks = Buffer.alloc(MAX_OWNER_BYTES + 1);
  let offset = 0;
  while (offset < chunks.length) {
    const count = fs.readSync(fd, chunks, offset, chunks.length - offset, offset);
    if (!Number.isSafeInteger(count) || count < 0 || count > chunks.length - offset) {
      throw usageError('STATE_PATH_UNSAFE');
    }
    if (!count) break;
    offset += count;
  }
  if (offset > MAX_OWNER_BYTES) return null;
  return new TextDecoder('utf-8', { fatal: true }).decode(chunks.subarray(0, offset));
}

function inspectCanonicalLock(ctx, { fs, path, notesDir, processImpl = process }) {
  const authPath = `/proc/self/fd/${ctx.dirFd}`;
  const lockPath = `${authPath}/${LOCK_NAME}`;
  let lockFd;
  let ownerFd;
  let retain = false;
  try {
    let lockStat;
    try { lockStat = fs.lstatSync(lockPath); } catch (error) {
      if (error.code === 'ENOENT') return { state: 'absent' };
      return { state: 'unknown' };
    }
    if (lockStat.isSymbolicLink() || !lockStat.isDirectory() || lockStat.uid !== process.getuid() ||
        (lockStat.mode & 0o777) !== 0o700) return { state: 'unsafe' };
    lockFd = fs.openSync(lockPath, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    const openedLock = fs.fstatSync(lockFd);
    if (openedLock.dev !== lockStat.dev || openedLock.ino !== lockStat.ino ||
        openedLock.uid !== process.getuid() || (openedLock.mode & 0o777) !== 0o700) return { state: 'unsafe' };
    assertProcFdPath(fs, lockFd, path.join(notesDir, 'auth', LOCK_NAME), 'KEEPER_AI');
    const lockFdPath = `/proc/self/fd/${lockFd}`;
    const entries = fs.readdirSync(lockFdPath).sort();
    if (entries.length !== 1 || entries[0] !== OWNER_NAME) return { state: 'unsafe' };
    const ownerPath = `${lockFdPath}/${OWNER_NAME}`;
    const ownerStat = fs.lstatSync(ownerPath);
    if (ownerStat.isSymbolicLink() || !ownerStat.isFile() || ownerStat.nlink !== 1 ||
        ownerStat.uid !== process.getuid() || ![0o600, 0o644].includes(ownerStat.mode & 0o777) ||
        !Number.isSafeInteger(ownerStat.size) || ownerStat.size < 1 || ownerStat.size > MAX_OWNER_BYTES) {
      return { state: 'unsafe' };
    }
    ownerFd = fs.openSync(ownerPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const openedOwner = fs.fstatSync(ownerFd);
    if (!openedOwner.isFile() || openedOwner.nlink !== 1 || openedOwner.uid !== process.getuid() ||
        openedOwner.dev !== ownerStat.dev || openedOwner.ino !== ownerStat.ino ||
        ![0o600, 0o644].includes(openedOwner.mode & 0o777) ||
        openedOwner.size < 1 || openedOwner.size > MAX_OWNER_BYTES) return { state: 'unsafe' };
    const ownerBytes = readBounded(ownerFd, fs);
    if (ownerBytes === null) return { state: 'unsafe' };
    const ownerAfter = fs.fstatSync(ownerFd);
    if (ownerAfter.size !== openedOwner.size || ownerAfter.dev !== openedOwner.dev ||
        ownerAfter.ino !== openedOwner.ino) return { state: 'unknown' };
    let owner;
    try { owner = JSON.parse(ownerBytes); } catch (_) { return { state: 'unknown' }; }
    const allowed = new Set(['pid', 'start_ticks', 'token', 'createdAt', 'leaseUntil', 'reclaimed']);
    if (!owner || typeof owner !== 'object' || Array.isArray(owner) ||
        Object.keys(owner).some(key => !allowed.has(key)) ||
        !Number.isSafeInteger(owner.pid) || owner.pid < 1 || typeof owner.start_ticks !== 'string' ||
        !owner.start_ticks || typeof owner.token !== 'string' || !/^[a-f0-9]{32,128}$/i.test(owner.token) ||
        typeof owner.createdAt !== 'string' || !Number.isFinite(Date.parse(owner.createdAt)) ||
        typeof owner.leaseUntil !== 'string' || !Number.isFinite(Date.parse(owner.leaseUntil)) ||
        (owner.reclaimed !== undefined && typeof owner.reclaimed !== 'boolean')) return { state: 'unknown' };
    ctx.recheck();
    const parentNow = fs.lstatSync(lockPath);
    const childNow = fs.lstatSync(ownerPath);
    if (parentNow.dev !== openedLock.dev || parentNow.ino !== openedLock.ino ||
        childNow.dev !== openedOwner.dev || childNow.ino !== openedOwner.ino) return { state: 'unknown' };
    retain = true;
    return { state: processState(owner, processImpl), owner, ownerBytes, lockFd, ownerFd,
      lockStat: openedLock, ownerStat: openedOwner, lockPath, ownerPath, entries };
  } catch (_) { return { state: 'unknown' }; }
  finally {
    if (!retain) {
      if (ownerFd !== undefined) fs.closeSync(ownerFd);
      if (lockFd !== undefined) fs.closeSync(lockFd);
    }
  }
}

function cleanupAbandonedLock(ctx, dependencies) {
  const { fs, path, notesDir } = dependencies;
  const inspected = inspectCanonicalLock(ctx, dependencies);
  try {
    if (inspected.state === 'absent') return 'absent';
    if (inspected.state === 'unsafe') throw Object.assign(new Error('KEEPER_AI_MIGRATION_LOCK_UNSAFE'), { code: 'KEEPER_AI_MIGRATION_LOCK_UNSAFE' });
    if (inspected.state !== 'dead') throw Object.assign(new Error('KEEPER_AI_MIGRATION_LOCK_NOT_ABANDONED'), { code: 'KEEPER_AI_MIGRATION_LOCK_NOT_ABANDONED' });
    ctx.recheck();
    const auth = fs.fstatSync(ctx.dirFd);
    if (auth.uid !== process.getuid() || (auth.mode & 0o777) !== 0o700) throw usageError('STATE_PATH_UNSAFE');
    const lockFdPath = `/proc/self/fd/${inspected.lockFd}`;
    const currentDir = fs.fstatSync(inspected.lockFd);
    const currentOwner = fs.fstatSync(inspected.ownerFd);
    const namedDir = fs.lstatSync(inspected.lockPath);
    const namedOwner = fs.lstatSync(`${lockFdPath}/${OWNER_NAME}`);
    const entries = fs.readdirSync(lockFdPath).sort();
    const bytes = readBounded(inspected.ownerFd, fs);
    if (currentDir.dev !== inspected.lockStat.dev || currentDir.ino !== inspected.lockStat.ino ||
        !currentDir.isDirectory() || currentDir.uid !== process.getuid() || (currentDir.mode & 0o777) !== 0o700 ||
        currentOwner.dev !== inspected.ownerStat.dev || currentOwner.ino !== inspected.ownerStat.ino ||
        !namedDir.isDirectory() || namedDir.dev !== currentDir.dev || namedDir.ino !== currentDir.ino ||
        namedDir.uid !== process.getuid() || (namedDir.mode & 0o777) !== 0o700 ||
        !namedOwner.isFile() || namedOwner.dev !== currentOwner.dev || namedOwner.ino !== currentOwner.ino ||
        namedOwner.nlink !== 1 || namedOwner.uid !== process.getuid() ||
        ![0o600, 0o644].includes(namedOwner.mode & 0o777) ||
        entries.length !== 1 || entries[0] !== OWNER_NAME || bytes !== inspected.ownerBytes ||
        processState(inspected.owner, dependencies.processImpl || process) !== 'dead') {
      throw Object.assign(new Error('KEEPER_AI_MIGRATION_LOCK_NOT_ABANDONED'), { code: 'KEEPER_AI_MIGRATION_LOCK_NOT_ABANDONED' });
    }
    ctx.recheck();
    assertProcFdPath(fs, inspected.lockFd, path.join(notesDir, 'auth', LOCK_NAME), 'KEEPER_AI');
    fs.unlinkSync(`${lockFdPath}/${OWNER_NAME}`);
    fs.fsyncSync(inspected.lockFd);
    ctx.recheck();
    const finalAuth = fs.fstatSync(ctx.dirFd);
    if (finalAuth.uid !== process.getuid() || (finalAuth.mode & 0o777) !== 0o700) throw usageError('STATE_PATH_UNSAFE');
    assertProcFdPath(fs, inspected.lockFd, path.join(notesDir, 'auth', LOCK_NAME), 'KEEPER_AI');
    const finalDir = fs.lstatSync(inspected.lockPath);
    if (!finalDir.isDirectory() || finalDir.dev !== currentDir.dev || finalDir.ino !== currentDir.ino ||
        finalDir.uid !== process.getuid() || (finalDir.mode & 0o777) !== 0o700) throw usageError('STATE_PATH_UNSAFE');
    fs.rmdirSync(inspected.lockPath);
    fs.fsyncSync(ctx.dirFd);
    ctx.recheck();
    return 'removed';
  } finally {
    if (inspected.ownerFd !== undefined) fs.closeSync(inspected.ownerFd);
    if (inspected.lockFd !== undefined) fs.closeSync(inspected.lockFd);
  }
}

function runOfflineMigration(options, deps = {}) {
  const fs = deps.fs || nodeFs;
  const path = deps.path || nodePath;
  const crypto = deps.crypto || nodeCrypto;
  const processImpl = deps.process || process;
  const lockFactory = deps.createKeeperStateLock || createKeeperStateLock;
  const stateFactory = deps.createProviderState || createProviderState;
  let parsed;
  try {
    if (options === undefined || (options && Object.hasOwn(options, 'argv'))) {
      parsed = parseOfflineArgs(options?.argv || []);
    } else {
      if (!isParsedOptions(options)) throw usageError();
      parsed = options;
    }
    for (const name of ['apply', 'recover', 'cleanupLock', 'confirmRuntimeStopped', 'confirmPidNamespace', 'help']) {
      if (typeof parsed[name] !== 'boolean') throw usageError();
    }
    if (parsed.help) return { status: 'help' };
    if (!parsed.notesDir || !path.isAbsolute(parsed.notesDir) || path.resolve(parsed.notesDir) !== parsed.notesDir) {
      throw usageError();
    }
    if (parsed.apply && !parsed.confirmRuntimeStopped) throw usageError('KEEPER_AI_MIGRATION_CONFIRMATION_REQUIRED');
    if (parsed.cleanupLock && !parsed.confirmPidNamespace) throw usageError('KEEPER_AI_MIGRATION_NAMESPACE_REQUIRED');
    if (parsed.recover && !parsed.apply) throw usageError();
    if (parsed.cleanupLock && !parsed.apply) throw usageError();

    const state = stateFactory({ notesDir: parsed.notesDir, fs, path, crypto,
      ...(parsed.apply ? { offlineCapability: undefined } : {}) });
    if (!parsed.apply) {
      const migration = state.inspectMigration();
      const canonicalLock = advisoryLockState(parsed.notesDir, { fs, path, processImpl });
      return { status: 'dry_run', migration: migration.state, canonical_lock: canonicalLock };
    }

    const keeperLock = lockFactory({ notesDir: parsed.notesDir, fs, path, crypto });
    return keeperLock.withOfflineGate(capability => {
      const offlineState = stateFactory({ notesDir: parsed.notesDir, fs, path, crypto, offlineCapability: capability });
      return keeperLock.withOfflineAuthority(capability, ctx => {
        const before = offlineState.inspectMigration();
        if (before.state === 'prepared' && !parsed.recover) {
          throw Object.assign(new Error('KEEPER_AI_MIGRATION_RECOVERY_REQUIRED'), { code: 'KEEPER_AI_MIGRATION_RECOVERY_REQUIRED' });
        }
        if (!['empty', 'legacy', 'prepared', 'committed'].includes(before.state)) {
          throw Object.assign(new Error('KEEPER_AI_MIGRATION_STATE_INVALID'), { code: 'KEEPER_AI_MIGRATION_STATE_INVALID' });
        }
        let lockCleanup = 'not_requested';
        if (parsed.cleanupLock) lockCleanup = cleanupAbandonedLock(ctx, { fs, path, notesDir: parsed.notesDir, processImpl });
        const migrated = offlineState.ensure({
          recover: parsed.recover,
          legacyRuntimeStopped: true
        });
        const verified = offlineState.inspectMigration();
        if (verified.state !== 'committed') {
          throw Object.assign(new Error('KEEPER_AI_MIGRATION_STATE_INVALID'), { code: 'KEEPER_AI_MIGRATION_STATE_INVALID' });
        }
        return { status: 'applied', migration: verified.state, cleanup_lock: lockCleanup,
          active_provider: migrated.active_provider };
      });
    });
  } catch (error) {
    const code = safeCode(error);
    throw Object.assign(new Error(code), { code });
  }
}

function isParsedOptions(value) {
  const names = ['notesDir', 'apply', 'recover', 'cleanupLock', 'confirmRuntimeStopped',
    'confirmPidNamespace', 'help'];
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !names.includes(key))) return false;
  return Object.hasOwn(value, 'notesDir') && names.slice(1).every(key => typeof value[key] === 'boolean');
}

module.exports = { runOfflineMigration, parseOfflineArgs };
