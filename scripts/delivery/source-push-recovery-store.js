'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { fsyncDirectory } = require('../../lib/atomic-write');
const { canonicalBytes, domainHash } = require('./source-push-recovery-codec');

const ID = /^[a-f0-9]{32}$/;
const MAX_PLAN_BYTES = 262144;
const MAX_APPROVAL_BYTES = 16384;
const MAX_REVIEW_BYTES = 65536;
const MAX_RAW_BOUND_BYTES = 131072;
const MAX_ARTIFACT_BYTES = 131072;
const ARTIFACT_NAMES = Object.freeze({ claim: 'claim.json', plan: 'plan.json', approval: 'approval.json', handoff: 'handoff.json' });
const INPUT_LIMITS = Object.freeze({ plan: MAX_PLAN_BYTES, approval: MAX_APPROVAL_BYTES, review: MAX_REVIEW_BYTES });
const inputBindings = new WeakMap();
const fail = () => { throw new Error('Unsafe or unresolved source journal.'); };

function modeBits(stat) { return Number(BigInt(stat.mode) & 0o7777n); }
function permissionBits(stat) { return Number(BigInt(stat.mode) & 0o7777n); }
function decimal(value) { return BigInt(value).toString(10); }
function within(root, target, paths = path) {
  const relative = paths.relative(root, target);
  return relative !== '' && !relative.startsWith('..') && !paths.isAbsolute(relative);
}
function freezeJson(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freezeJson);
    Object.freeze(value);
  }
  return value;
}
function parseJson(bytes) {
  try {
    const text = bytes.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(bytes)) fail();
    return JSON.parse(text);
  } catch (_) { fail(); }
}
function sameDirectory(left, right) {
  return left.path === right.path && left.device === right.device && left.inode === right.inode
    && left.uid === right.uid && left.mode === right.mode;
}
function createSourcePushRecoveryStore({ fsImpl = fs, pathImpl = path, commonDir, registryDir, storeDir, uid = process.getuid() } = {}) {
  const disk = fsImpl, paths = pathImpl;
  for (const value of [commonDir, registryDir, storeDir]) {
    if (typeof value !== 'string' || !paths.isAbsolute(value) || paths.resolve(value) !== value) fail();
  }
  if (!within(commonDir, registryDir, paths) || !within(registryDir, storeDir, paths)) fail();
  const pushRecoveryRoot = paths.join(registryDir, 'push-recovery-v1');
  const ownerUid = BigInt(uid);

  function statDirectory(directory) {
    const canonical = paths.resolve(directory);
    if (canonical !== directory || disk.realpathSync(directory) !== directory) fail();
    const stat = disk.lstatSync(directory, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink() || ![0n, ownerUid].includes(stat.uid)) fail();
    const mode = stat.mode & 0o7777n;
    const stickyTemp = ['/tmp', '/var/tmp'].includes(directory) && stat.uid === 0n && Boolean(mode & 0o1000n);
    if ((mode & 0o022n) && !stickyTemp) fail();
    return { path: directory, device: decimal(stat.dev), inode: decimal(stat.ino), uid: Number(stat.uid), mode: Number(mode) };
  }

  function assertPrivateDirectory(directory) {
    const metadata = statDirectory(directory);
    if (metadata.uid !== Number(ownerUid) || metadata.mode !== 0o700) fail();
    return metadata;
  }

  function directoryChain(directory) {
    const chain = [];
    for (let current = directory; ; current = paths.dirname(current)) {
      chain.push(statDirectory(current));
      if (current === paths.dirname(current)) break;
    }
    return chain;
  }

  function exactStat(stat) {
    return {
      device: decimal(stat.dev),
      inode: decimal(stat.ino),
      uid: Number(stat.uid),
      mode: modeBits(stat),
      nlink: Number(stat.nlink),
      size: Number(stat.size),
      mtimeNs: decimal(stat.mtimeNs),
      ctimeNs: decimal(stat.ctimeNs)
    };
  }

  function sameStat(left, right) {
    return left.dev === right.dev && left.ino === right.ino && left.uid === right.uid
      && left.mode === right.mode && left.nlink === right.nlink && left.size === right.size
      && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
  }

  function readSecureFile(file, maxBytes, allowedRoot, privateInput = false) {
    if (typeof file !== 'string') fail();
    const target = paths.resolve(file);
    if (target !== file || (allowedRoot && !within(allowedRoot, target, paths))
      || !Number.isSafeInteger(maxBytes) || maxBytes < 1) fail();
    const parent = paths.dirname(target);
    const parentsBefore = directoryChain(parent);
    if (privateInput) assertPrivateDirectory(parent);
    const before = disk.lstatSync(target, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.uid !== ownerUid
      || permissionBits(before) !== 0o600 || before.size < 1n || before.size > BigInt(maxBytes)
      || disk.realpathSync(target) !== target) fail();
    const fd = disk.openSync(target, disk.constants.O_RDONLY | disk.constants.O_NOFOLLOW);
    try {
      const opened = disk.fstatSync(fd, { bigint: true });
      if (!opened.isFile() || !sameStat(before, opened) || opened.size > BigInt(maxBytes)) fail();
      const bytes = Buffer.alloc(Number(opened.size));
      let offset = 0;
      while (offset < bytes.length) {
        const count = disk.readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (count === 0) fail();
        offset += count;
      }
      const extra = Buffer.allocUnsafe(1);
      if (disk.readSync(fd, extra, 0, 1, offset) !== 0) fail();
      const afterFd = disk.fstatSync(fd, { bigint: true });
      const afterPath = disk.lstatSync(target, { bigint: true });
      const parentsAfter = directoryChain(parent);
      if (!sameStat(opened, afterFd) || !sameStat(afterFd, afterPath) || disk.realpathSync(target) !== target
        || parentsBefore.length !== parentsAfter.length
        || parentsBefore.some((entry, index) => !sameDirectory(entry, parentsAfter[index]))) fail();
      return { bytes, file: { path: target, ...exactStat(afterFd), sha256: crypto.createHash('sha256').update(bytes).digest('hex') }, directories: parentsAfter };
    } finally { disk.closeSync(fd); }
  }
  function readBoundedFile(file, maxBytes) {
    return readSecureFile(file, maxBytes, commonDir);
  }
  function inputLimit(kind) {
    if (typeof kind !== 'string' || !Object.hasOwn(INPUT_LIMITS, kind)) fail();
    return INPUT_LIMITS[kind];
  }
  function readPrivateRecoveryInput(file, kind) {
    const limit = inputLimit(kind);
    try {
      const captured = readSecureFile(file, limit, undefined, true);
      const bound = Object.freeze({ value: freezeJson(parseJson(captured.bytes)), file: Object.freeze(captured.file),
        bytes: Buffer.from(captured.bytes) });
      inputBindings.set(bound, { kind, file: bound.file, bytes: Buffer.from(bound.bytes) });
      return bound;
    } catch (_) { fail(); }
  }
  function bindAutonomousRecoveryPlan(bytes) {
    if (!Buffer.isBuffer(bytes) || bytes.length < 1 || bytes.length > MAX_PLAN_BYTES) fail();
    try {
      const copy = Buffer.from(bytes);
      const bound = Object.freeze({ value: freezeJson(parseJson(copy)), file: null, bytes: Buffer.from(copy) });
      inputBindings.set(bound, { kind: 'autonomous-plan', file: null, bytes: copy });
      return bound;
    } catch (_) { fail(); }
  }
  function assertBoundPrivateFile(boundFile, { kind } = {}) {
    const limit = inputLimit(kind), original = boundFile && inputBindings.get(boundFile);
    if (!original || !Buffer.isBuffer(boundFile.bytes) || !boundFile.bytes.equals(original.bytes)) fail();
    if (kind === 'plan' && original.kind === 'autonomous-plan') {
      if (boundFile.file !== null || original.file !== null || original.bytes.length < 1 || original.bytes.length > limit) fail();
      return;
    }
    if (original.kind !== kind) fail();
    let fileMatches = false;
    try { fileMatches = canonicalBytes(boundFile.file).equals(canonicalBytes(original.file)); }
    catch (_) { fail(); }
    if (!fileMatches || original.file.size > limit) fail();
    let current;
    try { current = readSecureFile(original.file.path, limit, undefined, true); }
    catch (_) { fail(); }
    if (!canonicalBytes(current.file).equals(canonicalBytes(original.file)) || !current.bytes.equals(original.bytes)) fail();
  }

  function captureSnapshot(filePaths, maxBytes = MAX_RAW_BOUND_BYTES) {
    if (!Array.isArray(filePaths) || !filePaths.length || filePaths.length > 8
      || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_RAW_BOUND_BYTES) fail();
    const ordered = [...filePaths].sort();
    if (new Set(ordered).size !== ordered.length) fail();
    let totalBytes = 0;
    const files = [], directories = new Map(), rawBytes = new Map();
    for (const file of ordered) {
      const read = readBoundedFile(file, Math.min(MAX_RAW_BOUND_BYTES, maxBytes - totalBytes));
      totalBytes += read.bytes.length;
      if (totalBytes > maxBytes) fail();
      files.push(read.file);
      rawBytes.set(file, read.bytes);
      for (const directory of read.directories) directories.set(directory.path, directory);
    }
    const directoryList = [...directories.values()].sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
    const snapshotBody = { directories: directoryList, files };
    return {
      snapshot: { ...snapshotBody, sha256: domainHash('source-push-recovery-snapshot-v1', snapshotBody) },
      rawBytes
    };
  }

  function compareSnapshots(expected, current) {
    if (!expected || !Array.isArray(expected.files) || !Array.isArray(expected.directories)
      || expected.sha256 !== domainHash('source-push-recovery-snapshot-v1', {
        directories: expected.directories,
        files: expected.files
      })) return false;
    return canonicalBytes(expected).equals(canonicalBytes(current));
  }

  function readArtifact(intentId, type) {
    if (!ID.test(intentId) || !Object.hasOwn(ARTIFACT_NAMES, type)) fail();
    const file = paths.join(pushRecoveryRoot, intentId, ARTIFACT_NAMES[type]);
    const bound = readBoundedFile(file, type === 'plan' ? MAX_PLAN_BYTES
      : type === 'approval' ? MAX_APPROVAL_BYTES : MAX_ARTIFACT_BYTES);
    let value;
    try { value = JSON.parse(bound.bytes.toString('utf8')); } catch (_) { fail(); }
    return { value, file: bound.file, bytes: bound.bytes };
  }

  function ensurePushRecoveryRoot() {
    assertPrivateDirectory(registryDir);
    try { return assertPrivateDirectory(pushRecoveryRoot); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      disk.mkdirSync(pushRecoveryRoot, { mode: 0o700 });
      fsyncDirectory(disk, registryDir);
      return assertPrivateDirectory(pushRecoveryRoot);
    }
  }

  function createIntentDirectory(intentId) {
    if (!ID.test(intentId)) fail();
    ensurePushRecoveryRoot();
    const directory = paths.join(pushRecoveryRoot, intentId);
    disk.mkdirSync(directory, { mode: 0o700 });
    fsyncDirectory(disk, pushRecoveryRoot);
    assertPrivateDirectory(directory);
    return directory;
  }

  function writeIntentArtifact(intentId, type, bytes) {
    if (!ID.test(intentId) || !Object.hasOwn(ARTIFACT_NAMES, type) || !Buffer.isBuffer(bytes)) fail();
    const maxBytes = type === 'plan' ? MAX_PLAN_BYTES : type === 'approval' ? MAX_APPROVAL_BYTES : MAX_ARTIFACT_BYTES;
    if (bytes.length < 1 || bytes.length > maxBytes) fail();
    const directory = paths.join(pushRecoveryRoot, intentId);
    assertPrivateDirectory(directory);
    const file = paths.join(directory, ARTIFACT_NAMES[type]);
    const fd = disk.openSync(file, disk.constants.O_WRONLY | disk.constants.O_CREAT | disk.constants.O_EXCL | disk.constants.O_NOFOLLOW, 0o600);
    try {
      let offset = 0;
      while (offset < bytes.length) {
        const count = disk.writeSync(fd, bytes, offset, bytes.length - offset, offset);
        if (count === 0) fail();
        offset += count;
      }
      disk.fsyncSync(fd);
      const stat = disk.fstatSync(fd, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || stat.uid !== ownerUid || permissionBits(stat) !== 0o600
        || stat.size !== BigInt(bytes.length)) fail();
    } finally { disk.closeSync(fd); }
    fsyncDirectory(disk, directory);
    const reread = readBoundedFile(file, maxBytes);
    if (!reread.bytes.equals(bytes)) fail();
    return reread.file;
  }

  function readIntentArtifacts(intentId) {
    if (!ID.test(intentId)) fail();
    const directory = paths.join(pushRecoveryRoot, intentId);
    assertPrivateDirectory(directory);
    const legacyNames = ['approval.json', 'claim.json', 'handoff.json', 'plan.json'];
    const autonomousNames = ['claim.json', 'handoff.json', 'plan.json'];
    const names = disk.readdirSync(directory).sort();
    const isLegacy = names.length === legacyNames.length && names.every((name, index) => name === legacyNames[index]);
    const isAutonomous = names.length === autonomousNames.length && names.every((name, index) => name === autonomousNames[index]);
    if (!isLegacy && !isAutonomous) fail();
    const claim = readArtifact(intentId, 'claim');
    const plan = readArtifact(intentId, 'plan');
    const approval = isLegacy ? readArtifact(intentId, 'approval') : null;
    const handoff = readArtifact(intentId, 'handoff');
    return { claim, plan, approval, handoff };
  }

  return Object.freeze({
    pushRecoveryRoot,
    directoryMetadata: statDirectory,
    privateDirectoryMetadata: assertPrivateDirectory,
    captureSnapshot,
    compareSnapshots,
    readPrivateRecoveryInput,
    bindAutonomousRecoveryPlan,
    assertBoundPrivateFile,
    createIntentDirectory,
    writeIntentArtifact,
    readIntentArtifacts
  });
}

// Reuse the existing durable replacement. The typed authority fence runs only after the
// temporary file was written and synced, immediately before the ownership-changing rename.
function fenceAtomicRename(disk, fence) {
  return Object.create(disk, { renameSync: { value(from, to) {
    if (fence() !== undefined) throw new Error('Invalid source recovery rename fence.');
    return disk.renameSync(from, to);
  } } });
}

module.exports = { createSourcePushRecoveryStore, fenceAtomicRename };
