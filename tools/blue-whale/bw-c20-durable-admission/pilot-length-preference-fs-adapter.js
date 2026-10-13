'use strict';

// Native preference replacement allowlist: anchored read/dirs -> exclusive 0600 temp -> one
// UTF-8 write -> temp fsync/close -> exact rename -> pinned-parent 'r' fsync. One unresettable
// phase sequence: idle -> intent -> created -> prepared -> written -> synced -> closed -> renamed -> complete.
// Synchronous hooks: assertBoundary, onIntent, onTempCreated, onPrepared, onTempSynced, onRenamed,
// onParentSynced, onOwnedCleanup. Descriptors are frozen scalar/copies only; this is not authority,
// issuer or receipt. Normalize nlink only for the authenticated source; retained aliases stay
// untouched. runAnchored preserves the first refusal across native masking and swallowed cleanup.

const nodeFs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  createLengthPreferenceFsPins, assertIdentityString, expectFile, isRegular, isRealDirectory,
  normalizeSourceStat, sameId, toId, PAIR_NLINK, SINGLE_NLINK
} = require('./pilot-length-preference-fs-pins');

const PROC_FD = '/proc/self/fd';
const PROC_PATH = /^\/proc\/self\/fd\/(\d+)(?:\/([^/]+))?$/;
const PREFERENCE_LIMIT = 1024 * 1024;
const PHASES = Object.freeze(['idle', 'intent', 'created', 'prepared', 'written', 'synced', 'closed', 'renamed', 'complete']);
const HOOKS = Object.freeze([
  'assertBoundary', 'onIntent', 'onTempCreated', 'onPrepared', 'onTempSynced', 'onRenamed', 'onParentSynced', 'onOwnedCleanup'
]);
const UNSUPPORTED = Object.freeze([
  'writeSync', 'writevSync', 'appendFileSync', 'truncateSync', 'ftruncateSync', 'linkSync', 'symlinkSync',
  'chmodSync', 'fchmodSync', 'lchmodSync', 'chownSync', 'fchownSync', 'lchownSync', 'copyFileSync', 'cpSync',
  'rmSync', 'rmdirSync', 'mkdirSync', 'mkdtempSync', 'utimesSync', 'futimesSync', 'lutimesSync',
  'createWriteStream', 'createReadStream', 'readFileSync', 'existsSync', 'opendirSync', 'readdirSync',
  'accessSync', 'fdatasyncSync', 'openAsBlob'
]);

function preferenceMismatch(reason, detail) {
  const suffix = detail === undefined ? '' : ` (${detail})`;
  const err = new Error(`LENGTH_PREFERENCE_ALLOCATION_MISMATCH: ${reason}${suffix}`);
  err.code = 'LENGTH_PREFERENCE_ALLOCATION_MISMATCH';
  err.reason = reason;
  return err;
}

const show = value => (typeof value === 'string' ? value : String(value));
const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function closeQuietly(impl, fd) {
  try { impl.closeSync(fd); } catch (_) { /* descriptor may already be closed */ }
}
function normalizeOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('createLengthPreferenceFsAdapter requires an options object');
  }
  const hooks = {};
  for (const name of HOOKS) {
    if (typeof options[name] !== 'function') throw new TypeError(`createLengthPreferenceFsAdapter requires a ${name} hook`);
    hooks[name] = options[name];
  }
  for (const key of ['sourcePath', 'retainedPath']) {
    if (typeof options[key] !== 'string' || !path.isAbsolute(options[key]) || path.resolve(options[key]) !== options[key]) {
      throw preferenceMismatch(key === 'sourcePath' ? 'SOURCE_NOT_CANONICAL' : 'RETAINED_NOT_CANONICAL', show(options[key]));
    }
  }
  const { sourcePath, retainedPath } = options;
  if (sourcePath === retainedPath) throw preferenceMismatch('SOURCE_RETAINED_SAME_PATH', sourcePath);
  const parentPath = options.parentPath === undefined ? path.dirname(sourcePath) : options.parentPath;
  if (parentPath !== path.dirname(sourcePath)) throw preferenceMismatch('PARENT_NOT_SOURCE_DIRNAME', show(parentPath));
  const expectedDev = options.expectedDev ?? options.expectedSourceDev;
  const expectedIno = options.expectedIno ?? options.expectedSourceIno;
  assertIdentityString(expectedDev, 'expectedDev', preferenceMismatch);
  assertIdentityString(expectedIno, 'expectedIno', preferenceMismatch);
  const { expectedParentDev, expectedParentIno } = options;
  if ((expectedParentDev === undefined) !== (expectedParentIno === undefined)) {
    throw preferenceMismatch('EXPECTED_PARENT_IDENTITY_INCOMPLETE');
  }
  if (expectedParentDev !== undefined) {
    assertIdentityString(expectedParentDev, 'expectedParentDev', preferenceMismatch);
    assertIdentityString(expectedParentIno, 'expectedParentIno', preferenceMismatch);
  }
  const fsImpl = options.fsImpl ?? nodeFs;
  const C = fsImpl.constants || {};
  for (const key of ['O_RDONLY', 'O_WRONLY', 'O_CREAT', 'O_EXCL', 'O_DIRECTORY', 'O_NOFOLLOW', 'O_NONBLOCK']) {
    if (!Number.isInteger(C[key]) || (key !== 'O_RDONLY' && C[key] <= 0)) throw preferenceMismatch('FS_CONSTANTS_UNSUPPORTED', key);
  }
  return Object.freeze({
    sourcePath, retainedPath, parentPath, expectedDev, expectedIno, expectedParentDev, expectedParentIno,
    fsImpl, hooks: Object.freeze(hooks)
  });
}

function createLengthPreferenceFsAdapter(options) {
  const cfg = normalizeOptions(options);
  const { sourcePath, retainedPath, parentPath, fsImpl, hooks } = cfg;
  let firstFailure = null;
  let op = null;
  function fail(err) {
    if (!firstFailure) firstFailure = err;
    if (op) op.poisoned = true;
    return err;
  }
  function mismatch(reason, detail) { return fail(preferenceMismatch(reason, detail)); }
  function host(work) { try { return work(); } catch (err) { throw fail(err); } }
  const pins = createLengthPreferenceFsPins({ fsImpl, cfg, mismatch, host });
  const { pairId, parentId, ancestors } = pins;
  const C = fsImpl.constants;
  const DIR_FLAGS = C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW;
  const READ_FLAGS = C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK;
  const TEMP_FLAGS = C.O_CREAT | C.O_EXCL | C.O_WRONLY | C.O_NOFOLLOW;
  const leafName = path.basename(sourcePath);
  const tempPattern = new RegExp(`^${escapeRegExp(leafName)}\\.${process.pid}\\.\\d+\\.[0-9a-f]{16}\\.tmp$`);

  op = {
    phase: 'idle', poisoned: false, tempName: null, tempPath: null, tempId: null, owned: false,
    bytes: null, sha256: null, parentSynced: false, parentSyncInfo: null
  };
  const tracked = new Map();
  let active = false;

  // ---- failure latch ----------------------------------------------------------------------
  function callHook(name, ...args) {
    let result;
    try { result = hooks[name](...args); } catch (err) { throw fail(err); }
    if (result && typeof result.then === 'function') throw mismatch('HOOK_ASYNC_REFUSED', name);
    return result;
  }
  const boundary = label => callHook('assertBoundary', label);
  const usable = () => { if (op.poisoned) throw mismatch('OPERATION_POISONED', op.phase); };
  const atLeast = phase => PHASES.indexOf(op.phase) >= PHASES.indexOf(phase);
  const replaced = () => atLeast('renamed');
  const fstatBig = fd => fsImpl.fstatSync(fd, { bigint: true });
  const bigStat = target => pins.stat(target);

  function base() {
    return {
      sourcePath, retainedPath, parentPath,
      sourceDev: String(pairId.dev), sourceIno: String(pairId.ino),
      parentDev: String(parentId.dev), parentIno: String(parentId.ino)
    };
  }
  function tempScalars() {
    return { tempPath: op.tempPath, tempName: op.tempName, dev: String(op.tempId.dev), ino: String(op.tempId.ino) };
  }

  // ---- pinned identity revalidation ---------------------------------------------------------
  const revalidateAncestors = () => pins.verifyAncestors();
  const revalidateParent = () => pins.verifyParent();

  function expectation() {
    return replaced()
      ? { source: op.tempId, sourceNlink: SINGLE_NLINK, retainedNlink: SINGLE_NLINK }
      : { source: pairId, sourceNlink: PAIR_NLINK, retainedNlink: PAIR_NLINK };
  }

  // Source/retained names must be exactly the original pair (nlink 2) until the rename, and
  // exactly the new temp inode / old retained inode (nlink 1 each) afterwards.
  const revalidatePair = () => {
    const want = expectation();
    return pins.verifyPair(want.source, want.sourceNlink, want.retainedNlink);
  };

  function verifyDirEntry(entry) {
    const stat = host(() => fstatBig(entry.fd));
    const link = host(() => fsImpl.readlinkSync(`${PROC_FD}/${entry.fd}`));
    if (!isRealDirectory(stat) || !sameId(stat, entry.id) || link !== entry.path) throw mismatch('DIR_DESCRIPTOR_DRIFT', String(entry.fd));
  }

  function verifySourceFd(entry) {
    const want = expectation();
    const link = host(() => fsImpl.readlinkSync(`${PROC_FD}/${entry.fd}`));
    if (link !== sourcePath) throw mismatch('SOURCE_DESCRIPTOR_DRIFT', `${entry.fd} -> ${link}`);
    const stat = host(() => fstatBig(entry.fd));
    if (!sameId(stat, entry.id)) throw mismatch('SOURCE_DESCRIPTOR_REUSED', String(entry.fd));
    expectFile(stat, want.source, want.sourceNlink, 'source-fd', mismatch);
    return stat;
  }

  function verifyTempFd(entry, size) {
    if (op.tempId === null || !op.owned) throw mismatch('TEMP_NOT_OWNED', String(entry.fd));
    if (!entry.parent) throw mismatch('TEMP_PARENT_UNTRACKED', String(entry.fd));
    verifyDirEntry(entry.parent);
    const stat = host(() => fstatBig(entry.fd));
    expectFile(stat, entry.id, SINGLE_NLINK, 'temp-fd', mismatch);
    const link = host(() => fsImpl.readlinkSync(`${PROC_FD}/${entry.fd}`));
    if (link !== op.tempPath) throw mismatch('TEMP_DESCRIPTOR_ALIAS', `${entry.fd} -> ${link}`);
    if (size !== undefined && stat.size !== BigInt(size)) throw mismatch('TEMP_SIZE_MISMATCH', String(stat.size));
    expectFile(bigStat(op.tempPath), op.tempId, SINGLE_NLINK, 'temp-name', mismatch);
    return stat;
  }

  // ---- proc-fd path resolution (only tracked, re-verified directory descriptors) ---------------
  function parseProc(target) {
    const match = typeof target === 'string' ? PROC_PATH.exec(target) : null;
    if (!match) return null;
    const entry = tracked.get(Number(match[1]));
    if (!entry || entry.role !== 'dir') throw mismatch('PROC_DIR_UNTRACKED', target);
    verifyDirEntry(entry);
    return { entry, leaf: match[2] === undefined ? null : match[2] };
  }

  function resolveNamed(target) {
    if (target === sourcePath) return sourcePath;
    const parsed = parseProc(target);
    return parsed && parsed.leaf !== null ? path.join(parsed.entry.path, parsed.leaf) : null;
  }

  // ---- source stat presentation ------------------------------------------------------------
  function presentStat(method, target, big, statOptions) {
    const want = expectation();
    if (statOptions && statOptions.bigint) return replaced() ? big : normalizeSourceStat(big);
    const real = host(() => (typeof method === 'function' ? method(target, statOptions) : undefined));
    if (String(real.ino) !== String(big.ino) || String(real.dev) !== String(big.dev) ||
        !real.isFile() || real.nlink !== Number(want.sourceNlink) || (real.mode & 0o777) !== 0o600) {
      throw mismatch('SOURCE_STAT_CHANGED', sourcePath);
    }
    revalidatePair();
    return replaced() ? real : normalizeSourceStat(real);
  }

  function statSourcePath(method, target, statOptions) {
    revalidateAncestors();
    revalidatePair();
    revalidateParent();
    const big = host(() => fsImpl[method](target, { bigint: true }));
    const want = expectation();
    expectFile(big, want.source, want.sourceNlink, 'source-stat', mismatch);
    return presentStat((t, o) => fsImpl[method](t, o), target, big, statOptions);
  }

  function statSourceFd(entry, statOptions) {
    revalidateAncestors();
    revalidatePair();
    revalidateParent();
    const big = verifySourceFd(entry);
    return presentStat((t, o) => fsImpl.fstatSync(t, o), entry.fd, big, statOptions);
  }

  // ---- open handlers -----------------------------------------------------------------------
  function openDirectory(target) {
    let expected = target;
    if (typeof target === 'string' && target.startsWith(`${PROC_FD}/`)) {
      const parsed = parseProc(target);
      if (!parsed || parsed.leaf === null) throw mismatch('DIR_OPEN_TARGET_REFUSED', show(target));
      expected = path.join(parsed.entry.path, parsed.leaf);
    }
    const id = typeof expected === 'string' ? ancestors.get(expected) : undefined;
    if (!id) throw mismatch('DIR_OPEN_OUTSIDE_ANCHOR', show(target));
    revalidateAncestors();
    const fd = host(() => fsImpl.openSync(target, DIR_FLAGS));
    try {
      const stat = fstatBig(fd);
      if (!isRealDirectory(stat) || !sameId(stat, id)) throw mismatch('DIR_OPEN_IDENTITY_MISMATCH', expected);
      if (fsImpl.readlinkSync(`${PROC_FD}/${fd}`) !== expected) throw mismatch('DIR_OPEN_ALIAS', expected);
    } catch (err) {
      closeQuietly(fsImpl, fd);
      throw fail(err);
    }
    tracked.set(fd, { role: 'dir', fd, path: expected, id });
    return fd;
  }

  function openSourceRead(target) {
    if (resolveNamed(target) !== sourcePath) throw mismatch('READ_OPEN_NON_SOURCE', show(target));
    revalidateAncestors();
    revalidatePair();
    revalidateParent();
    const want = expectation();
    const fd = host(() => fsImpl.openSync(target, READ_FLAGS));
    try {
      expectFile(fstatBig(fd), want.source, want.sourceNlink, 'source-open', mismatch);
      if (fsImpl.readlinkSync(`${PROC_FD}/${fd}`) !== sourcePath) throw mismatch('SOURCE_OPEN_ALIAS', String(fd));
    } catch (err) {
      closeQuietly(fsImpl, fd);
      throw fail(err);
    }
    tracked.set(fd, { role: 'source-read', fd, id: want.source });
    return fd;
  }

  function openTemp(target, mode) {
    if (op.phase !== 'idle') throw mismatch('TEMP_REOPEN', op.phase);
    if (mode !== 0o600) throw mismatch('TEMP_MODE_NOT_PRIVATE', String(mode));
    const parsed = parseProc(target);
    if (!parsed || parsed.leaf === null || parsed.entry.path !== parentPath) throw mismatch('TEMP_OUTSIDE_PARENT', show(target));
    if (!tempPattern.test(parsed.leaf)) throw mismatch('TEMP_NAME_UNSUPPORTED', parsed.leaf);
    revalidateAncestors();
    revalidatePair();
    revalidateParent();
    op.tempName = parsed.leaf;
    op.tempPath = path.join(parentPath, parsed.leaf);
    callHook('onIntent', Object.freeze({
      ...base(), tempPath: op.tempPath, tempName: op.tempName, flags: TEMP_FLAGS, mode
    }));
    op.phase = 'intent';
    boundary('temp-create');
    usable();
    verifyDirEntry(parsed.entry);
    revalidateAncestors();
    revalidatePair();
    revalidateParent();
    // EEXIST (or any host failure) never grants ownership: `owned` stays false.
    const fd = host(() => fsImpl.openSync(target, TEMP_FLAGS, mode));
    try {
      const stat = fstatBig(fd);
      if (!isRegular(stat)) throw mismatch('TEMP_NOT_REGULAR', op.tempPath);
      op.tempId = toId(stat);
      op.owned = !sameId(stat, pairId);
      if (!op.owned) throw mismatch('TEMP_IS_SOURCE', op.tempPath);
      expectFile(stat, op.tempId, SINGLE_NLINK, 'temp-create', mismatch);
      if (stat.size !== 0n) throw mismatch('TEMP_NOT_EMPTY', String(stat.size));
      if (fsImpl.readlinkSync(`${PROC_FD}/${fd}`) !== op.tempPath) throw mismatch('TEMP_DESCRIPTOR_ALIAS', String(fd));
      expectFile(bigStat(op.tempPath), op.tempId, SINGLE_NLINK, 'temp-name', mismatch);
      verifyDirEntry(parsed.entry);
      revalidatePair();
      revalidateParent();
    } catch (err) {
      closeQuietly(fsImpl, fd);
      throw fail(err);
    }
    tracked.set(fd, { role: 'temp', fd, id: op.tempId, parent: parsed.entry });
    op.phase = 'created';
    try {
      callHook('onTempCreated', Object.freeze({ ...base(), ...tempScalars(), mode: '600', nlink: '1', size: '0' }));
    } catch (err) {
      tracked.delete(fd);
      closeQuietly(fsImpl, fd);
      throw err;
    }
    return fd;
  }

  function openParentSync(target) {
    if (op.phase !== 'renamed') throw mismatch('PARENT_SYNC_PHASE', op.phase);
    const parsed = parseProc(target);
    if (!parsed || parsed.leaf !== null || parsed.entry.path !== parentPath) throw mismatch('PARENT_SYNC_TARGET_REFUSED', show(target));
    revalidateAncestors();
    revalidateParent();
    const fd = host(() => fsImpl.openSync(target, 'r'));
    try {
      const stat = fstatBig(fd);
      if (!isRealDirectory(stat) || !sameId(stat, parentId)) throw mismatch('PARENT_SYNC_IDENTITY_MISMATCH', parentPath);
      if (fsImpl.readlinkSync(`${PROC_FD}/${fd}`) !== parentPath) throw mismatch('PARENT_SYNC_ALIAS', String(fd));
    } catch (err) {
      closeQuietly(fsImpl, fd);
      throw fail(err);
    }
    tracked.set(fd, { role: 'parent-sync', fd, path: parentPath, id: parentId });
    return fd;
  }

  // ---- phase helpers -----------------------------------------------------------------------
  function readbackSource() {
    const parentEntry = [...tracked.values()].find(entry => entry.role === 'dir' && entry.path === parentPath);
    if (!parentEntry) throw mismatch('READBACK_PARENT_UNTRACKED', parentPath);
    verifyDirEntry(parentEntry);
    const fd = host(() => fsImpl.openSync(`${PROC_FD}/${parentEntry.fd}/${leafName}`, READ_FLAGS));
    let readError = null;
    try {
      expectFile(fstatBig(fd), op.tempId, SINGLE_NLINK, 'readback', mismatch);
      if (fsImpl.readlinkSync(`${PROC_FD}/${fd}`) !== sourcePath) throw mismatch('READBACK_ALIAS', String(fd));
      const out = Buffer.alloc(op.bytes.length);
      let offset = 0;
      while (offset < out.length) {
        const count = fsImpl.readSync(fd, out, offset, out.length - offset, offset);
        if (!count) throw mismatch('READBACK_SHORT', String(offset));
        offset += count;
      }
      if (fsImpl.readSync(fd, Buffer.alloc(1), 0, 1, offset) !== 0) throw mismatch('READBACK_LONGER', String(offset));
      if (!out.equals(op.bytes)) throw mismatch('READBACK_MISMATCH', sourcePath);
    } catch (err) {
      readError = fail(err);
      throw readError;
    } finally {
      try { fsImpl.closeSync(fd); } catch (err) {
        const closeError = fail(err);
        if (!readError) throw closeError;
      }
    }
  }

  function verifyReplacedNames() {
    const source = bigStat(sourcePath);
    expectFile(source, op.tempId, SINGLE_NLINK, 'source-after-rename', mismatch);
    if (source.size !== BigInt(op.bytes.length)) throw mismatch('SOURCE_SIZE_MISMATCH', String(source.size));
    expectFile(bigStat(retainedPath), pairId, SINGLE_NLINK, 'retained-after-rename', mismatch);
    return source;
  }

  function replacementObserved() {
    if (op.tempId === null) return false;
    try {
      const source = fsImpl.lstatSync(sourcePath, { bigint: true });
      const retained = fsImpl.lstatSync(retainedPath, { bigint: true });
      return isRegular(source) && sameId(source, op.tempId) && source.nlink === SINGLE_NLINK &&
        isRegular(retained) && sameId(retained, pairId) && retained.nlink === SINGLE_NLINK;
    } catch (_) {
      return false;
    }
  }

  function writeTemp(entry, data, encoding) {
    if (op.phase !== 'created') throw mismatch('WRITE_PHASE', op.phase);
    if (typeof data !== 'string' || encoding !== 'utf8') throw mismatch('UNSUPPORTED_WRITE_SHAPE', typeof data);
    const bytes = Buffer.from(data, 'utf8');
    if (!bytes.length || bytes.length > PREFERENCE_LIMIT) throw mismatch('WRITE_SIZE_UNSUPPORTED', String(bytes.length));
    verifyTempFd(entry, 0);
    revalidateAncestors();
    revalidatePair();
    revalidateParent();
    op.bytes = Buffer.from(bytes);
    op.sha256 = crypto.createHash('sha256').update(op.bytes).digest('hex');
    callHook('onPrepared', Object.freeze({
      ...base(), ...tempScalars(), byteLength: op.bytes.length, sha256: op.sha256, bytes: Buffer.from(op.bytes)
    }));
    op.phase = 'prepared';
    boundary('write-prepared');
    usable();
    verifyTempFd(entry, 0);
    revalidateAncestors();
    revalidatePair();
    revalidateParent();
    // The delegate receives its own copy: nothing a hook or caller holds can alias it.
    host(() => fsImpl.writeFileSync(entry.fd, Buffer.from(op.bytes)));
    const after = host(() => fstatBig(entry.fd));
    if (!sameId(after, op.tempId) || after.size !== BigInt(op.bytes.length)) throw mismatch('WRITE_SIZE_MISMATCH', String(after.size));
    op.phase = 'written';
  }

  function syncTemp(entry) {
    if (op.phase !== 'written') throw mismatch('FSYNC_PHASE', op.phase);
    verifyTempFd(entry, op.bytes.length);
    host(() => fsImpl.fsyncSync(entry.fd));
    verifyTempFd(entry, op.bytes.length);
    op.phase = 'synced';
    callHook('onTempSynced', Object.freeze({ ...base(), ...tempScalars(), byteLength: op.bytes.length }));
  }

  function syncParent(entry) {
    if (op.phase !== 'renamed') throw mismatch('PARENT_FSYNC_PHASE', op.phase);
    verifyDirEntry(entry);
    host(() => fsImpl.fsyncSync(entry.fd));
    revalidateAncestors();
    revalidateParent();
    const source = verifyReplacedNames();
    readbackSource();
    op.parentSynced = true;
    op.parentSyncInfo = Object.freeze({
      ...base(), ...tempScalars(), byteLength: op.bytes.length, sha256: op.sha256,
      size: String(source.size), nlink: String(source.nlink), readbackVerified: true
    });
  }

  function renameTemp(from, to) {
    if (op.phase !== 'closed') throw mismatch('RENAME_PHASE', op.phase);
    const fromParsed = parseProc(from);
    const toParsed = parseProc(to);
    if (!fromParsed || !toParsed || fromParsed.leaf === null || toParsed.leaf === null ||
        fromParsed.entry !== toParsed.entry || fromParsed.entry.path !== parentPath) {
      throw mismatch('RENAME_TARGET_REFUSED', `${show(from)} -> ${show(to)}`);
    }
    if (fromParsed.leaf !== op.tempName || path.join(parentPath, toParsed.leaf) !== sourcePath) {
      throw mismatch('RENAME_NOT_OWN_TEMP_TO_SOURCE', `${fromParsed.leaf} -> ${toParsed.leaf}`);
    }
    revalidateAncestors();
    revalidatePair();
    revalidateParent();
    const temp = bigStat(op.tempPath);
    expectFile(temp, op.tempId, SINGLE_NLINK, 'temp-before-rename', mismatch);
    if (temp.size !== BigInt(op.bytes.length)) throw mismatch('TEMP_SIZE_MISMATCH', String(temp.size));
    try {
      fsImpl.renameSync(from, to);
    } catch (err) {
      if (err && err.replacementVisible === true || replacementObserved()) {
        op.phase = 'renamed';
        op.owned = false;
        if (err && typeof err === 'object') err.replacementVisible = true;
      }
      throw fail(err);
    }
    op.phase = 'renamed';
    op.owned = false;
    try {
      revalidateAncestors();
      revalidateParent();
      const source = verifyReplacedNames();
      callHook('onRenamed', Object.freeze({
        ...base(), ...tempScalars(), byteLength: op.bytes.length, sha256: op.sha256, mode: '600',
        nlink: String(source.nlink), size: String(source.size),
        previousDev: String(pairId.dev), previousIno: String(pairId.ino), previousNlink: '1'
      }));
    } catch (err) {
      // The real rename already happened: tell the native writer the replacement is visible.
      throw Object.assign(err, { replacementVisible: true });
    }
  }

  function unlinkOwnedTemp(target) {
    const parsed = parseProc(target);
    if (!parsed || parsed.leaf === null || parsed.entry.path !== parentPath || parsed.leaf !== op.tempName) {
      throw mismatch('UNLINK_TARGET_REFUSED', show(target));
    }
    revalidateAncestors();
    revalidateParent();
    let stat;
    try { stat = fsImpl.lstatSync(op.tempPath, { bigint: true }); } catch (err) {
      if (err && err.code === 'ENOENT') throw err; // already gone: nothing foreign is touched
      throw fail(err);
    }
    // EEXIST, a renamed-away temp name recreated by someone else, links or substitutes are foreign.
    if (!op.owned || op.tempId === null) throw mismatch('UNLINK_FOREIGN_TEMP', op.tempName);
    expectFile(stat, op.tempId, SINGLE_NLINK, 'unlink-temp', (reason, detail) => mismatch(`UNLINK_FOREIGN_${reason}`, detail));
    host(() => fsImpl.unlinkSync(target));
    op.owned = false;
    callHook('onOwnedCleanup', Object.freeze({ ...base(), ...tempScalars(), phase: op.phase }));
  }

  function closeEntry(entry) {
    if (entry.role === 'temp') {
      if (!op.poisoned && op.phase === 'synced') op.phase = 'closed';
      else if (!op.poisoned) throw mismatch('TEMP_CLOSE_BEFORE_SYNC', op.phase);
    } else if (entry.role === 'parent-sync' && op.parentSynced && !op.poisoned) {
      revalidateAncestors();
      revalidateParent();
      verifyReplacedNames();
      op.phase = 'complete';
      callHook('onParentSynced', op.parentSyncInfo);
    }
  }

  function verifyCloseDescriptor(entry) {
    const stat = host(() => fstatBig(entry.fd));
    if (entry.role === 'dir' || entry.role === 'parent-sync') {
      if (!isRealDirectory(stat) || !sameId(stat, entry.id)) throw mismatch('CLOSE_DESCRIPTOR_REUSED', String(entry.fd));
      return;
    }
    if (entry.role === 'source-read' || entry.role === 'temp') {
      if (!isRegular(stat) || !sameId(stat, entry.id)) throw mismatch('CLOSE_DESCRIPTOR_REUSED', String(entry.fd));
      // Release authenticates ownership of this fd, not mutable admission metadata.
      return;
    }
    throw mismatch('CLOSE_DESCRIPTOR_ROLE_UNSUPPORTED', entry.role);
  }

  // ---- facade ------------------------------------------------------------------------------
  const facade = {};
  facade.constants = fsImpl.constants;

  facade.realpathSync = function realpathSync(target, realpathOptions) {
    boundary('realpath');
    usable();
    if (typeof target !== 'string' || !ancestors.has(target)) throw mismatch('REALPATH_OUTSIDE_ANCHOR', show(target));
    revalidateAncestors();
    return host(() => fsImpl.realpathSync(target, realpathOptions));
  };

  facade.readlinkSync = function readlinkSync(target, linkOptions) {
    boundary('readlink');
    usable();
    const match = typeof target === 'string' ? PROC_PATH.exec(target) : null;
    if (!match || match[2] !== undefined || !tracked.has(Number(match[1]))) throw mismatch('READLINK_REFUSED', show(target));
    return host(() => fsImpl.readlinkSync(target, linkOptions));
  };

  facade.openSync = function openSync(target, flags, mode) {
    boundary('open');
    usable();
    if (flags === 'r') return openParentSync(target);
    if (flags === DIR_FLAGS) return openDirectory(target);
    if (flags === READ_FLAGS) return openSourceRead(target);
    if (flags === TEMP_FLAGS) return openTemp(target, mode);
    throw mismatch('UNSUPPORTED_OPEN_FLAGS', show(flags));
  };

  facade.fstatSync = function fstatSync(fd, statOptions) {
    boundary('stat');
    usable();
    const entry = tracked.get(fd);
    if (!entry) throw mismatch('UNTRACKED_FSTAT_REFUSED', show(fd));
    if (entry.role === 'source-read') return statSourceFd(entry, statOptions);
    if (entry.role === 'temp') verifyTempFd(entry);
    else verifyDirEntry(entry);
    return host(() => fsImpl.fstatSync(fd, statOptions));
  };

  facade.lstatSync = function lstatSync(target, statOptions) {
    boundary('stat');
    usable();
    if (resolveNamed(target) !== sourcePath) throw mismatch('LSTAT_TARGET_REFUSED', show(target));
    return statSourcePath('lstatSync', target, statOptions);
  };

  facade.statSync = function statSync(target, statOptions) {
    boundary('stat');
    usable();
    if (resolveNamed(target) !== sourcePath) throw mismatch('STAT_TARGET_REFUSED', show(target));
    return statSourcePath('statSync', target, statOptions);
  };

  facade.readSync = function readSync(fd, buffer, offset, length, position) {
    boundary('read');
    usable();
    const entry = tracked.get(fd);
    if (!entry || entry.role !== 'source-read') throw mismatch('UNTRACKED_READ_REFUSED', show(fd));
    verifySourceFd(entry);
    revalidatePair();
    return host(() => fsImpl.readSync(fd, buffer, offset, length, position));
  };

  facade.writeFileSync = function writeFileSync(file, data, encoding) {
    boundary('write');
    usable();
    const entry = typeof file === 'number' ? tracked.get(file) : undefined;
    if (!entry || entry.role !== 'temp') {
      let target = null;
      try { target = fstatBig(file); } catch (_) { target = null; }
      if (target && sameId(target, pairId)) throw mismatch('UNTRACKED_PAIR_WRITE', show(file));
      throw mismatch('UNTRACKED_WRITE_REFUSED', show(file));
    }
    return writeTemp(entry, data, encoding);
  };

  facade.fsyncSync = function fsyncSync(fd) {
    boundary('fsync');
    usable();
    const entry = tracked.get(fd);
    if (entry && entry.role === 'temp') return syncTemp(entry);
    if (entry && entry.role === 'parent-sync') return syncParent(entry);
    throw mismatch('FSYNC_TARGET_REFUSED', show(fd));
  };

  facade.closeSync = function closeSync(fd) {
    let boundaryError = null;
    try { boundary('close'); } catch (err) { boundaryError = err; }
    const entry = tracked.get(fd);
    if (!entry) throw mismatch('UNTRACKED_CLOSE_REFUSED', show(fd));
    try { verifyCloseDescriptor(entry); } catch (err) { throw firstFailure || err; }
    let closeError = null;
    try { fsImpl.closeSync(fd); } catch (err) { closeError = fail(err); }
    tracked.delete(fd);
    if (boundaryError) throw firstFailure || boundaryError;
    if (closeError) throw firstFailure || closeError;
    closeEntry(entry);
    return undefined;
  };

  facade.renameSync = function renameSync(from, to) {
    boundary('rename');
    usable();
    return renameTemp(from, to);
  };

  facade.unlinkSync = function unlinkSync(target) {
    // Cleanup stays available after poisoning, but only for the exact still-owned temp.
    boundary('unlink');
    return unlinkOwnedTemp(target);
  };

  for (const name of UNSUPPORTED) {
    facade[name] = function unsupported() { throw mismatch(`UNSUPPORTED_ENTRYPOINT:${name}`); };
  }
  Object.defineProperty(facade, 'promises', {
    enumerable: false,
    get() { throw mismatch('UNSUPPORTED_ENTRYPOINT:promises'); }
  });

  facade.assertPreferenceAllocation = function assertPreferenceAllocation() {
    boundary('assert');
    usable();
    revalidateAncestors();
    revalidatePair();
    revalidateParent();
    return Object.freeze({ ...base(), phase: op.phase });
  };

  // Run the native anchored call; rethrow the first authoritative failure past the native
  // anchor's masking, and surface swallowed cleanup/close failures even if the call "succeeds".
  facade.runAnchored = function runAnchored(work) {
    if (typeof work !== 'function') throw new TypeError('runAnchored requires a function');
    if (active) throw mismatch('INVOCATION_ALREADY_ACTIVE', sourcePath);
    if (firstFailure) throw firstFailure;
    active = true;
    const settle = (err, ok) => {
      active = false;
      if (!ok && !firstFailure) fail(err);
      if (ok && !firstFailure && op.phase !== 'complete') {
        err = mismatch('OPERATION_INCOMPLETE', op.phase);
        ok = false;
      }
      if (firstFailure && firstFailure !== err) {
        if (replaced()) Object.assign(firstFailure, { replacementVisible: true });
        throw firstFailure;
      }
      if (!ok) throw err;
    };
    let result;
    try {
      result = work();
    } catch (err) {
      return settle(err, false);
    }
    if (result && typeof result.then === 'function') {
      return Promise.resolve(result).then(
        value => { settle(null, true); return value; },
        err => settle(err, false)
      );
    }
    settle(null, true);
    return result;
  };

  return Object.freeze(facade);
}

module.exports = { createLengthPreferenceFsAdapter, preferenceMismatch, PREFERENCE_LIMIT };
