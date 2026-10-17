'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { performance } = require('perf_hooks');
const { spawnSync, spawn: defaultSpawn } = require('child_process');
const { createSourceSessionApi } = require('./source-session');

const FLOCK_EXECUTABLE = '/usr/bin/flock';
const SOURCE_SESSION_BASENAME = '.gaia-source-session.json';
const SOURCE_ANCHOR_BASENAME = '.gaia-source-session.lease';
const LOCK_BUSY_EXIT_CODE = 75;
const LOCK_EXECUTION_TIMEOUT_MS = 5000;
const DEFAULT_CAPTURE_BUDGET_MS = 120000;
const REQUIRED_ROOTS = Object.freeze(['A', 'N', 'R', 'T']);
const LEASE_ENV = Object.freeze({
  sessionPath: 'GAIA_CAPTURE_SESSION',
  required: 'GAIA_CAPTURE_SESSION_REQUIRED',
  inheritedFd: 'GAIA_SOURCE_LEASE_FD'
});

// Allow only known local Linux filesystems. Unknown magic values fail closed:
// a private-looking path on a network or unsupported filesystem is not a lease.
const LOCAL_FILESYSTEM_TYPES = new Set([
  0xef53, // ext2/3/4
  0x58465342, // XFS
  0x9123683e, // Btrfs
  0xf2f52010, // F2FS
  0x794c7630, // overlayfs
  0x01021994 // tmpfs
]);

const SESSION_ID_PATTERN = /^[0-9a-f]{32}$/;
const TRUSTED_REPOSITORY_ROOT = path.resolve(__dirname, '..');
const TRUSTED_FFMPEG_EXECUTABLE = '/usr/bin/ffmpeg';

function sourceLeaseError(code, message, cause) {
  const error = new Error(message, arguments.length >= 3 ? { cause } : undefined);
  error.code = code;
  return error;
}

function safeErrorCode(value) {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) return undefined;
  try {
    return typeof value.code === 'string' ? value.code : undefined;
  } catch (_) {
    return undefined;
  }
}

function compareInode(left, right) {
  return String(left.dev) === String(right.dev) && String(left.ino) === String(right.ino);
}

function keysExactly(value, expected) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  // This helper is only used for JSON-parsed profile objects, whose keys are strings.
  const keys = Object.keys(value);
  return keys.length === expected.length && expected.every(key => Object.hasOwn(value, key));
}

function freezeDeep(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freezeDeep(child);
  return Object.freeze(value);
}

function createSourceLeaseApi(dependencies = {}) {
  const fsImpl = dependencies.fs || fs;
  const pathImpl = dependencies.path || path;
  const cryptoImpl = dependencies.crypto || crypto;
  const processImpl = dependencies.process || process;
  const spawnSyncImpl = dependencies.spawnSync || spawnSync;
  const wallNow = dependencies.now || Date.now;
  const monotonicNow = dependencies.monotonicNow || (() => performance.now());
  const leaseStates = new WeakMap();

  function currentUid() {
    if (typeof processImpl.getuid !== 'function') {
      throw sourceLeaseError('SOURCE_LEASE_PLATFORM_UNSUPPORTED', 'Managed source leases require a POSIX UID-capable process.');
    }
    return BigInt(processImpl.getuid());
  }

  function requireLinux() {
    if (processImpl.platform !== 'linux') {
      throw sourceLeaseError('SOURCE_LEASE_PLATFORM_UNSUPPORTED', 'Managed source leases currently require Linux flock semantics.');
    }
    if (typeof fsImpl.statfsSync !== 'function' || !fsImpl.constants?.O_NOFOLLOW) {
      throw sourceLeaseError('SOURCE_LEASE_PLATFORM_UNSUPPORTED', 'This runtime lacks required Linux filesystem protections.');
    }
    currentUid();
  }

  function requirePlainRecord(value, label, allowedKeys = null) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw sourceLeaseError('SOURCE_LEASE_INPUT_INVALID', `${label} must be a plain data object.`);
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw sourceLeaseError('SOURCE_LEASE_INPUT_INVALID', `${label} must be a plain data object.`);
    }
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== 'string' || (allowedKeys && !allowedKeys.includes(key))) {
        throw sourceLeaseError('SOURCE_LEASE_INPUT_INVALID', `${label} contains an unsupported property.`);
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) {
        throw sourceLeaseError('SOURCE_LEASE_INPUT_INVALID', `${label} must contain data properties only.`);
      }
    }
    return value;
  }

  function requireAbsoluteCanonicalArgument(candidate, label) {
    if (typeof candidate !== 'string' || !candidate || !pathImpl.isAbsolute(candidate) ||
        pathImpl.resolve(candidate) !== candidate) {
      throw sourceLeaseError('SOURCE_LEASE_PATH_INVALID', `${label} must be an absolute normalized path.`);
    }
    return candidate;
  }

  function pathIsInside(root, candidate) {
    const relative = pathImpl.relative(root, candidate);
    return relative === '' || (relative !== '..' && !relative.startsWith(`..${pathImpl.sep}`) &&
      !pathImpl.isAbsolute(relative));
  }

  function statPath(filePath, label) {
    try {
      return fsImpl.lstatSync(filePath, { bigint: true });
    } catch (error) {
      throw sourceLeaseError('SOURCE_LEASE_PATH_UNAVAILABLE', `${label} is unavailable.`, error);
    }
  }

  function assertNoUnsafeAncestorWrites(rootPath) {
    let current = pathImpl.dirname(rootPath);
    while (true) {
      const stat = statPath(current, 'A source-root ancestor');
      if (stat.isSymbolicLink() || !stat.isDirectory() || fsImpl.realpathSync(current) !== current) {
        throw sourceLeaseError('SOURCE_LEASE_PATH_UNSAFE', 'A source-root ancestor is not canonical.');
      }
      const permissions = Number(stat.mode & 0o7777n);
      const writableByGroupOrOther = (permissions & 0o022) !== 0;
      const protectedStickyRoot = (permissions & 0o1000) !== 0 && stat.uid === 0n;
      if (writableByGroupOrOther && !protectedStickyRoot) {
        throw sourceLeaseError('SOURCE_LEASE_PATH_UNSAFE', 'A source-root ancestor has unsafe write permissions.');
      }
      const parent = pathImpl.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }

  function assertPrivateDirectory(directory, label) {
    const stat = statPath(directory, label);
    if (stat.isSymbolicLink() || !stat.isDirectory() || fsImpl.realpathSync(directory) !== directory) {
      throw sourceLeaseError('SOURCE_LEASE_ROOT_INVALID', `${label} must be a canonical non-symlink directory.`);
    }
    if (stat.uid !== currentUid() || Number(stat.mode & 0o777n) !== 0o700) {
      throw sourceLeaseError('SOURCE_LEASE_ROOT_PERMISSIONS', `${label} must be caller-owned with exact mode 0700.`);
    }
    assertNoUnsafeAncestorWrites(directory);
    let filesystemType;
    try {
      filesystemType = Number(fsImpl.statfsSync(directory).type) >>> 0;
    } catch (error) {
      throw sourceLeaseError('SOURCE_LEASE_FILESYSTEM_UNSUPPORTED', `${label} filesystem type could not be verified.`, error);
    }
    if (!LOCAL_FILESYSTEM_TYPES.has(filesystemType)) {
      throw sourceLeaseError('SOURCE_LEASE_FILESYSTEM_UNSUPPORTED', `${label} is not on an admitted local filesystem.`);
    }
    return Object.freeze({ path: directory, dev: String(stat.dev), ino: String(stat.ino) });
  }

  function assertSafeDirectoryParent(directory, label) {
    const stat = statPath(directory, label);
    if (stat.isSymbolicLink() || !stat.isDirectory() || fsImpl.realpathSync(directory) !== directory) {
      throw sourceLeaseError('SOURCE_LEASE_PATH_UNSAFE', `${label} must be a canonical non-symlink directory.`);
    }
    assertNoUnsafeAncestorWrites(directory);
    return Object.freeze({ path: directory, dev: String(stat.dev), ino: String(stat.ino) });
  }

  function normalizeRoots(roots) {
    requirePlainRecord(roots, 'roots', REQUIRED_ROOTS);
    if (!keysExactly(roots, REQUIRED_ROOTS)) {
      throw sourceLeaseError('SOURCE_LEASE_ROOTS_REQUIRED', 'Source roots must contain exactly N, R, T, and A.');
    }
    const normalized = {};
    for (const rootName of REQUIRED_ROOTS) {
      const rootPath = requireAbsoluteCanonicalArgument(roots[rootName], `${rootName} root`);
      normalized[rootName] = assertPrivateDirectory(rootPath, `${rootName} root`);
    }
    for (let leftIndex = 0; leftIndex < REQUIRED_ROOTS.length; leftIndex++) {
      for (let rightIndex = leftIndex + 1; rightIndex < REQUIRED_ROOTS.length; rightIndex++) {
        const left = normalized[REQUIRED_ROOTS[leftIndex]].path;
        const right = normalized[REQUIRED_ROOTS[rightIndex]].path;
        if (pathIsInside(left, right) || pathIsInside(right, left)) {
          throw sourceLeaseError('SOURCE_LEASE_ROOTS_OVERLAP', 'Source roots must be disjoint directories.');
        }
      }
    }
    return Object.freeze(normalized);
  }

  function sourcePathsFromRoots(roots) {
    return freezeDeep(Object.fromEntries(REQUIRED_ROOTS.map(name => [name, roots[name].path])));
  }

  function expectedAnchorPath(sessionPath) {
    return pathImpl.join(pathImpl.dirname(sessionPath), SOURCE_ANCHOR_BASENAME);
  }

  function assertSessionPath(sessionPath, roots) {
    requireAbsoluteCanonicalArgument(sessionPath, 'sessionPath');
    if (REQUIRED_ROOTS.some(name => pathIsInside(roots[name].path, sessionPath) ||
        pathIsInside(sessionPath, roots[name].path))) {
      throw sourceLeaseError('SOURCE_LEASE_SESSION_PATH_INVALID', 'Temporary session metadata must be outside and disjoint from all source roots.');
    }
    return sessionPath;
  }

  function assertFileMetadata(stat, label, expectedMode) {
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n || stat.uid !== currentUid() ||
        Number(stat.mode & 0o777n) !== expectedMode) {
      throw sourceLeaseError('SOURCE_LEASE_FILE_UNSAFE', `${label} must be a caller-owned private regular file without hard links.`);
    }
  }

  function assertStableFilePath(filePath, before, label) {
    const after = statPath(filePath, label);
    assertFileMetadata(after, label, Number(before.mode & 0o777n));
    if (!compareInode(before, after) || fsImpl.realpathSync(filePath) !== filePath) {
      throw sourceLeaseError('SOURCE_LEASE_FILE_REPLACED', `${label} changed while it was being checked.`);
    }
    return after;
  }

  function readTemporarySessionRecord(sessionPath, expectedRootPaths = null) {
    requireLinux();
    requireAbsoluteCanonicalArgument(sessionPath, 'sessionPath');
    const profileStat = tryStat(sessionPath, 'Temporary source session record');
    if (!profileStat) {
      throw sourceLeaseError('SOURCE_LEASE_SESSION_REQUIRED', 'No temporary source session record exists at this path.');
    }
    assertFileMetadata(profileStat, 'Temporary source session record', 0o600);
    if (profileStat.size > 65536n) {
      throw sourceLeaseError('SOURCE_LEASE_SESSION_INVALID', 'Temporary source session record exceeds its fixed size limit.');
    }
    if (fsImpl.realpathSync(sessionPath) !== sessionPath) {
      throw sourceLeaseError('SOURCE_LEASE_SESSION_INVALID', 'Temporary source session record is not canonical.');
    }
    const sessionDirectory = pathImpl.dirname(sessionPath);
    assertPrivateDirectory(sessionDirectory, 'Temporary source session directory');
    let fd;
    let raw;
    try {
      fd = fsImpl.openSync(sessionPath, fsImpl.constants.O_RDONLY | fsImpl.constants.O_NOFOLLOW);
      const openedStat = fsImpl.fstatSync(fd, { bigint: true });
      assertFileMetadata(openedStat, 'Temporary source session record', 0o600);
      if (!compareInode(profileStat, openedStat)) {
        throw sourceLeaseError('SOURCE_LEASE_SESSION_REPLACED', 'Temporary source session record changed while opening.');
      }
      raw = fsImpl.readFileSync(fd);
      assertStableFilePath(sessionPath, profileStat, 'Temporary source session record');
    } catch (error) {
      if (safeErrorCode(error)?.startsWith('SOURCE_LEASE_')) throw error;
      throw sourceLeaseError('SOURCE_LEASE_SESSION_INVALID', 'Temporary source session record could not be read safely.', error);
    } finally {
      if (fd !== undefined) {
        try { fsImpl.closeSync(fd); } catch (_) {}
      }
    }

    let parsed;
    try {
      parsed = JSON.parse(raw.toString('utf8'));
    } catch (error) {
      throw sourceLeaseError('SOURCE_LEASE_SESSION_INVALID', 'Temporary source session record is malformed.', error);
    }
    if (!keysExactly(parsed, ['schema', 'kind', 'sessionId', 'roots', 'anchor']) ||
        parsed.schema !== 1 || parsed.kind !== 'gaia-temporary-source-session' ||
        !SESSION_ID_PATTERN.test(parsed.sessionId)) {
      throw sourceLeaseError('SOURCE_LEASE_SESSION_INVALID', 'Temporary source session record schema is unsupported.');
    }
    requirePlainRecord(parsed.roots, 'profile roots', REQUIRED_ROOTS);
    if (!keysExactly(parsed.roots, REQUIRED_ROOTS)) {
      throw sourceLeaseError('SOURCE_LEASE_SESSION_INVALID', 'Temporary source session roots are incomplete.');
    }

    const registeredPaths = {};
    for (const name of REQUIRED_ROOTS) {
      const rootEntry = parsed.roots[name];
      if (!keysExactly(rootEntry, ['path', 'dev', 'ino']) || typeof rootEntry.path !== 'string' ||
          !/^\d+$/.test(rootEntry.dev) || !/^\d+$/.test(rootEntry.ino)) {
        throw sourceLeaseError('SOURCE_LEASE_SESSION_INVALID', 'Temporary source session has invalid root identity data.');
      }
      registeredPaths[name] = rootEntry.path;
    }
    if (expectedRootPaths) {
      const requested = normalizeRoots(expectedRootPaths);
      for (const name of REQUIRED_ROOTS) {
        if (requested[name].path !== registeredPaths[name]) {
          throw sourceLeaseError('SOURCE_LEASE_ROOT_MISMATCH', 'Requested roots differ from the temporary source session.');
        }
      }
    }

    const roots = normalizeRoots(registeredPaths);
    assertSessionPath(sessionPath, roots);
    for (const name of REQUIRED_ROOTS) {
      const recorded = parsed.roots[name];
      const actual = roots[name];
      if (recorded.path !== actual.path || recorded.dev !== actual.dev || recorded.ino !== actual.ino) {
        throw sourceLeaseError('SOURCE_LEASE_ROOT_REPLACED', 'A temporary source root changed identity.');
      }
    }
    const anchorPath = expectedAnchorPath(sessionPath);
    if (!keysExactly(parsed.anchor, ['path', 'dev', 'ino']) || parsed.anchor.path !== anchorPath ||
        !/^\d+$/.test(parsed.anchor.dev) || !/^\d+$/.test(parsed.anchor.ino)) {
      throw sourceLeaseError('SOURCE_LEASE_SESSION_INVALID', 'Temporary source session has invalid anchor identity data.');
    }
    const anchorStat = validateAnchorPath(anchorPath);
    if (parsed.anchor.dev !== String(anchorStat.dev) || parsed.anchor.ino !== String(anchorStat.ino)) {
      throw sourceLeaseError('SOURCE_LEASE_ANCHOR_REPLACED', 'The temporary source anchor differs from its recorded inode identity.');
    }
    const profile = freezeDeep(parsed);
    const digest = cryptoImpl.createHash('sha256').update(raw).digest('hex');
    return Object.freeze({
      sessionPath,
      anchorPath,
      profile,
      roots,
      sourcePaths: sourcePathsFromRoots(roots),
      fingerprint: digest,
      sessionDirectory
    });
  }

  function tryStat(filePath, label) {
    try {
      return fsImpl.lstatSync(filePath, { bigint: true });
    } catch (error) {
      if (safeErrorCode(error) === 'ENOENT') return null;
      throw sourceLeaseError('SOURCE_LEASE_PATH_UNAVAILABLE', `${label} could not be inspected.`, error);
    }
  }

  function validateAnchorPath(anchorPath) {
    const stat = statPath(anchorPath, 'Managed source lease anchor');
    assertFileMetadata(stat, 'Managed source lease anchor', 0o600);
    if (fsImpl.realpathSync(anchorPath) !== anchorPath) {
      throw sourceLeaseError('SOURCE_LEASE_ANCHOR_UNSAFE', 'Managed source lease anchor is not canonical.');
    }
    return stat;
  }

  function openAnchor(context) {
    const before = validateAnchorPath(context.anchorPath);
    assertAnchorMatchesProfile(context, before);
    let fd;
    try {
      fd = fsImpl.openSync(context.anchorPath, fsImpl.constants.O_RDONLY | fsImpl.constants.O_NOFOLLOW);
      const opened = fsImpl.fstatSync(fd, { bigint: true });
      assertFileMetadata(opened, 'Managed source lease anchor', 0o600);
      if (!compareInode(before, opened)) {
        throw sourceLeaseError('SOURCE_LEASE_ANCHOR_REPLACED', 'Managed source lease anchor changed while opening.');
      }
      assertStableFilePath(context.anchorPath, before, 'Managed source lease anchor');
      return Object.freeze({ fd, stat: opened });
    } catch (error) {
      if (fd !== undefined) {
        try { fsImpl.closeSync(fd); } catch (_) {}
      }
      if (safeErrorCode(error)?.startsWith('SOURCE_LEASE_')) throw error;
      throw sourceLeaseError('SOURCE_LEASE_ANCHOR_UNSAFE', 'Managed source lease anchor could not be opened safely.', error);
    }
  }

  function assertAnchorUnchanged(context, opened) {
    const current = validateAnchorPath(context.anchorPath);
    assertAnchorMatchesProfile(context, current);
    const descriptorStat = fsImpl.fstatSync(opened.fd, { bigint: true });
    assertFileMetadata(descriptorStat, 'Managed source lease anchor', 0o600);
    if (!compareInode(opened.stat, current) || !compareInode(opened.stat, descriptorStat)) {
      throw sourceLeaseError('SOURCE_LEASE_ANCHOR_REPLACED', 'Managed source lease anchor changed during lease acquisition.');
    }
  }

  function assertAnchorMatchesProfile(context, stat) {
    if (context.profile.anchor.path !== context.anchorPath ||
        context.profile.anchor.dev !== String(stat.dev) || context.profile.anchor.ino !== String(stat.ino)) {
      throw sourceLeaseError('SOURCE_LEASE_ANCHOR_REPLACED', 'Managed source lease anchor differs from its enrolled inode identity.');
    }
  }

  function validateFlockExecutable() {
    const executableStat = statPath(FLOCK_EXECUTABLE, 'Trusted flock executable');
    if (executableStat.isSymbolicLink() || !executableStat.isFile() || executableStat.uid !== 0n ||
        executableStat.nlink !== 1n || (Number(executableStat.mode & 0o777n) & 0o022) !== 0 ||
        (Number(executableStat.mode & 0o111n) === 0) || fsImpl.realpathSync(FLOCK_EXECUTABLE) !== FLOCK_EXECUTABLE) {
      throw sourceLeaseError('SOURCE_LEASE_FLOCK_UNTRUSTED', 'The fixed /usr/bin/flock executable is not trusted.');
    }
    const binDirectory = pathImpl.dirname(FLOCK_EXECUTABLE);
    const directoryStat = statPath(binDirectory, 'Trusted executable directory');
    if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory() || directoryStat.uid !== 0n ||
        (Number(directoryStat.mode & 0o777n) & 0o022) !== 0 || fsImpl.realpathSync(binDirectory) !== binDirectory) {
      throw sourceLeaseError('SOURCE_LEASE_FLOCK_UNTRUSTED', 'The fixed flock executable directory is not trusted.');
    }

    let fd;
    try {
      fd = fsImpl.openSync(FLOCK_EXECUTABLE, fsImpl.constants.O_RDONLY | fsImpl.constants.O_NOFOLLOW);
      const opened = fsImpl.fstatSync(fd, { bigint: true });
      if (!compareInode(executableStat, opened)) {
        throw sourceLeaseError('SOURCE_LEASE_FLOCK_UNTRUSTED', 'The fixed flock executable changed while opening.');
      }
      const digest = cryptoImpl.createHash('sha256').update(fsImpl.readFileSync(fd)).digest('hex');
      const after = statPath(FLOCK_EXECUTABLE, 'Trusted flock executable');
      if (after.isSymbolicLink() || !after.isFile() || after.uid !== 0n || after.nlink !== 1n ||
          !compareInode(executableStat, after) || fsImpl.realpathSync(FLOCK_EXECUTABLE) !== FLOCK_EXECUTABLE) {
        throw sourceLeaseError('SOURCE_LEASE_FLOCK_UNTRUSTED', 'The fixed flock executable changed while verifying.');
      }
      return Object.freeze({ path: FLOCK_EXECUTABLE, dev: String(opened.dev), ino: String(opened.ino), sha256: digest });
    } catch (error) {
      if (safeErrorCode(error)?.startsWith('SOURCE_LEASE_')) throw error;
      throw sourceLeaseError('SOURCE_LEASE_FLOCK_UNTRUSTED', 'The fixed flock executable could not be verified.', error);
    } finally {
      if (fd !== undefined) {
        try { fsImpl.closeSync(fd); } catch (_) {}
      }
    }
  }

  function validateInheritedFd(inheritedFd, context) {
    if (!Number.isSafeInteger(inheritedFd) || inheritedFd < 0) {
      throw sourceLeaseError('SOURCE_LEASE_INHERITED_FD_INVALID', 'An inherited lease FD must be a non-negative integer.');
    }
    let stat;
    try {
      stat = fsImpl.fstatSync(inheritedFd, { bigint: true });
    } catch (error) {
      throw sourceLeaseError('SOURCE_LEASE_INHERITED_FD_INVALID', 'The inherited lease FD is not open.', error);
    }
    assertFileMetadata(stat, 'Inherited source lease FD', 0o600);
    const anchor = validateAnchorPath(context.anchorPath);
    if (!compareInode(stat, anchor)) {
      throw sourceLeaseError('SOURCE_LEASE_INHERITED_FD_FOREIGN', 'The inherited FD does not refer to this source profile anchor.');
    }
  }

  function invokeFlock(anchorFd, mode) {
    const flockIdentity = validateFlockExecutable();
    const lockArgs = mode === 'shared'
      ? ['--shared', '--nonblock', '--conflict-exit-code', String(LOCK_BUSY_EXIT_CODE), '3']
      : ['--exclusive', '--nonblock', '--conflict-exit-code', String(LOCK_BUSY_EXIT_CODE), '3'];
    let result;
    try {
      result = spawnSyncImpl(FLOCK_EXECUTABLE, lockArgs, {
        encoding: 'utf8',
        timeout: LOCK_EXECUTION_TIMEOUT_MS,
        env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' },
        stdio: ['ignore', 'pipe', 'pipe', anchorFd]
      });
    } catch (error) {
      throw sourceLeaseError('SOURCE_LEASE_FLOCK_FAILED', 'The fixed flock helper could not be invoked.', error);
    }
    if (result?.error) {
      throw sourceLeaseError('SOURCE_LEASE_FLOCK_FAILED', 'The fixed flock helper failed to run.', result.error);
    }
    if (result?.status === LOCK_BUSY_EXIT_CODE) {
      throw sourceLeaseError('SOURCE_LEASE_BUSY', 'A managed source writer or capture currently holds the source lease.');
    }
    if (result?.status !== 0 || result?.signal) {
      throw sourceLeaseError('SOURCE_LEASE_FLOCK_FAILED', 'The fixed flock helper did not establish the requested kernel lock.');
    }
    return flockIdentity;
  }

  function revalidateContext(context) {
    const current = readTemporarySessionRecord(context.sessionPath);
    if (current.fingerprint !== context.fingerprint || current.anchorPath !== context.anchorPath) {
      throw sourceLeaseError('SOURCE_LEASE_SESSION_CHANGED', 'Temporary source session record changed during lease acquisition.');
    }
    return current;
  }

  function createLease(context, anchorFd, anchorStat, mode, flockIdentity) {
    const lease = Object.freeze({
      close() {
        const state = leaseStates.get(lease);
        if (!state || !state.active) return false;
        state.active = false;
        fsImpl.closeSync(state.anchorFd);
        return true;
      }
    });
    leaseStates.set(lease, {
      active: true,
      anchorFd,
      mode,
      anchorStat,
      sessionPath: context.sessionPath,
      anchorPath: context.anchorPath,
      profile: context.profile,
      roots: context.roots,
      sourcePaths: context.sourcePaths,
      flockIdentity
    });
    return lease;
  }

  function acquireLease(context, mode, inheritedFd = undefined) {
    requireLinux();
    const before = revalidateContext(context);
    if (inheritedFd !== undefined) validateInheritedFd(inheritedFd, before);
    const opened = openAnchor(before);
    let lockAcquired = false;
    try {
      const flockIdentity = invokeFlock(opened.fd, mode);
      lockAcquired = true;
      assertAnchorUnchanged(before, opened);
      const after = revalidateContext(before);
      assertAnchorUnchanged(after, opened);
      return createLease(after, opened.fd, opened.stat, mode, flockIdentity);
    } catch (error) {
      // Closing the descriptor releases kernel flock state; never issue LOCK_UN,
      // because inherited writer children may share the open file description.
      try { fsImpl.closeSync(opened.fd); } catch (_) {}
      if (lockAcquired && !safeErrorCode(error)) {
        throw sourceLeaseError('SOURCE_LEASE_VERIFY_FAILED', 'The source lease could not be revalidated after flock.', error);
      }
      throw error;
    }
  }

  function holdWriterSourceLease({ sessionPath, roots = undefined, inheritedFd = undefined } = {}) {
    requireLinux();
    if (inheritedFd === undefined) {
      throw sourceLeaseError('SOURCE_LEASE_INHERITED_FD_REQUIRED', 'A child writer must validate the inherited session anchor FD.');
    }
    const context = readTemporarySessionRecord(sessionPath, roots);
    return acquireLease(context, 'shared', inheritedFd);
  }

  function sourceLeaseSpawnOptions(opaqueLease, existingOptions = {}) {
    const state = leaseStates.get(opaqueLease);
    if (!state || !state.active) {
      throw sourceLeaseError('SOURCE_LEASE_HANDLE_INVALID', 'An active source-lease handle is required.');
    }
    const context = readTemporarySessionRecord(state.sessionPath);
    assertAnchorUnchanged(context, { fd: state.anchorFd, stat: state.anchorStat });
    requirePlainRecord(existingOptions, 'spawn options');
    const options = {};
    for (const key of Reflect.ownKeys(existingOptions)) {
      options[key] = existingOptions[key];
    }

    const suppliedStdio = options.stdio;
    let stdio;
    if (suppliedStdio === undefined) stdio = ['pipe', 'pipe', 'pipe'];
    else if (typeof suppliedStdio === 'string') stdio = [suppliedStdio, suppliedStdio, suppliedStdio];
    else if (Array.isArray(suppliedStdio)) stdio = [...suppliedStdio];
    else throw sourceLeaseError('SOURCE_LEASE_SPAWN_OPTIONS_INVALID', 'Child stdio must be a Node spawn stdio string or array.');

    while (stdio.length < 3) stdio.push(undefined);

    const ipcIndex = stdio.indexOf('ipc');
    const inheritedFd = stdio.length;
    if (ipcIndex === -1) stdio.push(state.anchorFd);
    else stdio.splice(ipcIndex, 0, state.anchorFd);
    const actualFdIndex = ipcIndex === -1 ? inheritedFd : ipcIndex;
    const inheritedEnvironment = options.env === undefined || options.env === processImpl.env
      ? { ...(processImpl.env || {}) }
      : options.env;
    requirePlainRecord(inheritedEnvironment, 'spawn environment');
    options.env = {
      ...inheritedEnvironment,
      [LEASE_ENV.sessionPath]: state.sessionPath,
      [LEASE_ENV.required]: '1',
      [LEASE_ENV.inheritedFd]: String(actualFdIndex)
    };
    options.stdio = stdio;
    return options;
  }

  const sourceSessionApi = createSourceSessionApi({
    fsImpl,
    pathImpl,
    cryptoImpl,
    processImpl,
    defaultSpawn: dependencies.spawn || defaultSpawn,
    requiredRoots: REQUIRED_ROOTS,
    sessionBasename: SOURCE_SESSION_BASENAME,
    anchorBasename: SOURCE_ANCHOR_BASENAME,
    trustedRepositoryRoot: TRUSTED_REPOSITORY_ROOT,
    trustedFfmpegExecutable: TRUSTED_FFMPEG_EXECUTABLE,
    sourceLeaseError,
    requireLinux,
    requirePlainRecord,
    requireAbsoluteCanonicalArgument,
    pathIsInside,
    assertPrivateDirectory,
    assertSafeDirectoryParent,
    assertFileMetadata,
    statPath,
    normalizeRoots,
    sourcePathsFromRoots,
    tryStat,
    validateAnchorPath,
    readTemporarySessionRecord,
    acquireLease,
    sourceLeaseSpawnOptions
  });

  function checkSignal(signal) {
    if (signal === undefined || signal === null) return;
    if (typeof signal !== 'object' || typeof signal.aborted !== 'boolean') {
      throw sourceLeaseError('SOURCE_CUT_SIGNAL_INVALID', 'signal must be an AbortSignal-like object.');
    }
    if (signal.aborted) {
      throw sourceLeaseError('SOURCE_CUT_ABORTED', 'The coherent source cut was aborted.', signal.reason);
    }
  }

  function checkBudget(startedAt, maxDurationMs) {
    const now = monotonicNow();
    if (!Number.isFinite(now) || now < startedAt || now - startedAt > maxDurationMs) {
      throw sourceLeaseError('SOURCE_CUT_BUDGET_EXCEEDED', 'The coherent source cut exceeded its elapsed-time budget.');
    }
  }

  function normalizeCaptureLimits(limits) {
    if (limits === undefined) return DEFAULT_CAPTURE_BUDGET_MS;
    requirePlainRecord(limits, 'capture limits', ['maxDurationMs']);
    const maxDurationMs = limits.maxDurationMs;
    if (typeof maxDurationMs !== 'number' || !Number.isFinite(maxDurationMs) || maxDurationMs <= 0) {
      throw sourceLeaseError('SOURCE_CUT_LIMIT_INVALID', 'maxDurationMs must be a positive finite number.');
    }
    return maxDurationMs;
  }

  async function withCoherentSourceCut(options = {}, capture) {
    requirePlainRecord(options, 'source-cut options', ['session', 'limits', 'signal']);
    if (typeof capture !== 'function') {
      throw sourceLeaseError('SOURCE_CUT_CALLBACK_REQUIRED', 'A capture callback is required.');
    }
    const maxDurationMs = normalizeCaptureLimits(options.limits);
    const startedAt = monotonicNow();
    if (!Number.isFinite(startedAt)) {
      throw sourceLeaseError('SOURCE_CUT_CLOCK_INVALID', 'The monotonic capture clock returned a non-finite value.');
    }
    checkSignal(options.signal);
    return sourceSessionApi.withCaptureFence(options.session, async ({ sessionPath, roots }) => {
      let lease = null;
      let callbackFailed = false;
      try {
        const context = readTemporarySessionRecord(sessionPath, sourcePathsFromRoots(roots));
        checkBudget(startedAt, maxDurationMs);
        lease = acquireLease(context, 'exclusive');
        checkSignal(options.signal);
        checkBudget(startedAt, maxDurationMs);
        const cutoff = wallNow();
        if (!Number.isFinite(cutoff)) {
          throw sourceLeaseError('SOURCE_CUT_CLOCK_INVALID', 'The capture cutoff clock returned a non-finite value.');
        }
        const result = await capture(Object.freeze({
          sourcePaths: context.sourcePaths,
          cutoff
        }));
        checkSignal(options.signal);
        checkBudget(startedAt, maxDurationMs);
        const after = readTemporarySessionRecord(context.sessionPath, sourcePathsFromRoots(roots));
        if (after.fingerprint !== context.fingerprint) {
          throw sourceLeaseError('SOURCE_CUT_SESSION_CHANGED', 'The temporary source session changed during the coherent cut.');
        }
        const stateAfter = leaseStates.get(lease);
        assertAnchorUnchanged(after, { fd: stateAfter.anchorFd, stat: stateAfter.anchorStat });
        return result;
      } catch (error) {
        callbackFailed = true;
        throw error;
      } finally {
        if (lease) {
          try {
            lease.close();
          } catch (closeError) {
            if (!callbackFailed) throw closeError;
          }
        }
      }
    });
  }

  return Object.freeze({
    createSourceWorkspace: sourceSessionApi.createSourceWorkspace,
    createTemporarySourceSession: sourceSessionApi.createTemporarySourceSession,
    holdWriterSourceLease,
    sourceLeaseSpawnOptions,
    withCoherentSourceCut
  });
}

const defaultApi = createSourceLeaseApi();

module.exports = {
  FLOCK_EXECUTABLE,
  SOURCE_SESSION_BASENAME,
  SOURCE_ANCHOR_BASENAME,
  LEASE_ENV,
  createSourceLeaseApi,
  ...defaultApi
};
