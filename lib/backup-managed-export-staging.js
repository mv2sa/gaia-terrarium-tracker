'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  publishCreateOnly
} = require('./backup-key-file-publication');

const PREFIX = 'managed-export-';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const FINGERPRINT = /^[0-9a-f]{64}$/;
const RECEIPT_LIMIT = 8 * 1024;
const CHUNK_BYTES = 128 * 1024;
const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;
const DIRECTORY_FLAGS = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY |
  fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC;
const READ_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW |
  fs.constants.O_CLOEXEC | fs.constants.O_NONBLOCK;

function fixedError(code) { return Object.assign(new Error(code), { code }); }

function isJobId(value) { return typeof value === 'string' && UUID.test(value); }
function isCanonicalUuid(value) { return typeof value === 'string' && CANONICAL_UUID.test(value); }

function managedExportJobFilePaths(stagingDir, jobId) {
  if (!isJobId(jobId)) throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
  const base = `${PREFIX}${jobId}`;
  return Object.freeze({
    archivePath: path.join(stagingDir, `${base}.zip`),
    readyPath: path.join(stagingDir, `${base}.zip`),
    tmpPath: path.join(stagingDir, `${base}.zip.tmp`),
    scratchDir: path.join(stagingDir, `${base}.d`),
    receiptPath: path.join(stagingDir, `${base}.receipt.json`),
    archiveLeaf: `${base}.zip`,
    tmpLeaf: `${base}.zip.tmp`,
    scratchLeaf: `${base}.d`,
    receiptLeaf: `${base}.receipt.json`
  });
}

function isSafeDirectory(stat) {
  const uid = process.getuid();
  const trustedOwner = stat.uid === 0 || stat.uid === uid;
  const writable = (stat.mode & 0o022) !== 0;
  const sticky = (stat.mode & 0o1000) !== 0;
  const trustedStickySharedDirectory = stat.uid === 0 && sticky;
  return stat.isDirectory() && trustedOwner && (!writable || trustedStickySharedDirectory);
}

function directoryIdentity(stat) {
  return Object.freeze({ dev: stat.dev, ino: stat.ino, uid: stat.uid, mode: stat.mode & 0o7777 });
}

function sameDirectoryIdentity(left, right) {
  return Boolean(left && right && left.dev === right.dev && left.ino === right.ino &&
    left.uid === right.uid && left.mode === right.mode);
}

function openPrivateStagingRoot(fsImpl, pathImpl, stagingDir, create) {
  const targetRoot = pathImpl.resolve(stagingDir);
  if (!pathImpl.isAbsolute(targetRoot) || typeof process.getuid !== 'function' ||
      !fsImpl.constants?.O_NOFOLLOW || !fsImpl.constants?.O_DIRECTORY || typeof fsImpl.fsyncSync !== 'function') {
    throw fixedError('BACKUP_EXPORT_STAGING_UNSAFE');
  }
  const descriptors = [];
  let currentFd;
  let cursor = pathImpl.parse(targetRoot).root;
  try {
    currentFd = fsImpl.openSync(cursor, DIRECTORY_FLAGS);
    descriptors.push(currentFd);
    const rootStat = fsImpl.fstatSync(currentFd);
    if (!isSafeDirectory(rootStat) || fsImpl.realpathSync(`/proc/self/fd/${currentFd}`) !== cursor) {
      throw fixedError('BACKUP_EXPORT_STAGING_UNSAFE');
    }
    const segments = targetRoot.slice(cursor.length).split(pathImpl.sep).filter(Boolean);
    if (segments.length === 0 && (rootStat.uid !== process.getuid() ||
        (rootStat.mode & 0o7777) !== DIRECTORY_MODE)) throw fixedError('BACKUP_EXPORT_STAGING_UNSAFE');
    for (let index = 0; index < segments.length; index++) {
      const segment = segments[index];
      const final = index === segments.length - 1;
      const nextPath = `/proc/self/fd/${currentFd}/${segment}`;
      let nextFd;
      let created = false;
      try { nextFd = fsImpl.openSync(nextPath, DIRECTORY_FLAGS); }
      catch (error) {
        if (!create || error?.code !== 'ENOENT') throw error;
        try {
          fsImpl.mkdirSync(nextPath, { mode: DIRECTORY_MODE });
          created = true;
          fsImpl.fsyncSync(currentFd);
        } catch (mkdirError) {
          if (mkdirError?.code !== 'EEXIST') throw mkdirError;
        }
        if (created) fsImpl.chmodSync(nextPath, DIRECTORY_MODE);
        nextFd = fsImpl.openSync(nextPath, DIRECTORY_FLAGS);
      }
      descriptors.push(nextFd);
      currentFd = nextFd;
      cursor = pathImpl.join(cursor, segment);
      let stat = fsImpl.fstatSync(nextFd);
      if (created) {
        fsImpl.fsyncSync(nextFd);
        stat = fsImpl.fstatSync(nextFd);
      }
      if (!isSafeDirectory(stat) || fsImpl.realpathSync(`/proc/self/fd/${nextFd}`) !== cursor ||
          (final && (stat.uid !== process.getuid() || (stat.mode & 0o7777) !== DIRECTORY_MODE))) {
        throw fixedError('BACKUP_EXPORT_STAGING_UNSAFE');
      }
    }
    if (cursor !== targetRoot) throw fixedError('BACKUP_EXPORT_STAGING_UNSAFE');
    const finalFd = currentFd;
    const identity = directoryIdentity(fsImpl.fstatSync(finalFd));
    let closeFailed = false;
    for (let index = descriptors.length - 1; index >= 0; index--) {
      if (descriptors[index] === finalFd) continue;
      const closing = descriptors[index];
      descriptors[index] = undefined;
      try { fsImpl.closeSync(closing); } catch (_) { closeFailed = true; }
    }
    if (closeFailed) throw fixedError('BACKUP_EXPORT_STAGING_UNSAFE');
    return { fd: finalFd, identity, path: targetRoot };
  } catch (error) {
    let closeFailed = false;
    for (let index = descriptors.length - 1; index >= 0; index--) {
      const closing = descriptors[index];
      if (closing === undefined) continue;
      descriptors[index] = undefined;
      try { fsImpl.closeSync(closing); } catch (_) { closeFailed = true; }
    }
    if (closeFailed) throw fixedError('BACKUP_EXPORT_STAGING_UNSAFE');
    if (error?.code === 'BACKUP_EXPORT_STAGING_UNSAFE') throw error;
    throw fixedError('BACKUP_EXPORT_STAGING_UNSAFE');
  }
}

function closeRoot(fsImpl, root) {
  if (!root || root.fd === undefined) return;
  const fd = root.fd;
  root.fd = undefined;
  try { fsImpl.closeSync(fd); }
  catch (_) { throw fixedError('BACKUP_EXPORT_STAGING_UNSAFE'); }
}

function assertRootPlacement(fsImpl, root) {
  try {
    const descriptorStat = fsImpl.fstatSync(root.fd);
    const pathStat = fsImpl.lstatSync(root.path);
    if (!isSafeDirectory(descriptorStat) || descriptorStat.uid !== process.getuid() ||
        (descriptorStat.mode & 0o7777) !== DIRECTORY_MODE ||
        !sameDirectoryIdentity(directoryIdentity(descriptorStat), root.identity) ||
        !isSafeDirectory(pathStat) || pathStat.uid !== process.getuid() ||
        (pathStat.mode & 0o7777) !== DIRECTORY_MODE ||
        !sameDirectoryIdentity(directoryIdentity(pathStat), root.identity) ||
        fsImpl.realpathSync(`/proc/self/fd/${root.fd}`) !== root.path) {
      throw fixedError('BACKUP_EXPORT_STAGING_UNSAFE');
    }
  } catch (_) { throw fixedError('BACKUP_EXPORT_STAGING_UNSAFE'); }
}

function leafPath(rootFd, leaf) { return `/proc/self/fd/${rootFd}/${leaf}`; }

function lstatLeaf(fsImpl, rootFd, leaf) {
  try { return fsImpl.lstatSync(leafPath(rootFd, leaf)); }
  catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
  }
}

function validPrivateFile(stat, size = undefined) {
  return Boolean(stat && stat.isFile() && stat.uid === process.getuid() &&
    (stat.mode & 0o7777) === FILE_MODE && stat.nlink === 1 && stat.size >= 0 &&
    (size === undefined || stat.size === size));
}

function sameFileState(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size &&
    left.nlink === right.nlink && left.uid === right.uid && left.mode === right.mode &&
    left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}

function fileIdentity(stat) {
  return Object.freeze({ dev: stat.dev, ino: stat.ino, uid: stat.uid, mode: stat.mode & 0o7777,
    nlink: stat.nlink, size: stat.size });
}

function sameFileIdentity(left, right) {
  return Boolean(left && right && left.dev === right.dev && left.ino === right.ino &&
    left.uid === right.uid && left.mode === right.mode && left.nlink === right.nlink &&
    left.size === right.size);
}

function readPrivateFileAtRoot(fsImpl, root, leaf, maxBytes) {
  let fd;
  let bytes;
  try {
    assertRootPlacement(fsImpl, root);
    fd = fsImpl.openSync(leafPath(root.fd, leaf), READ_FLAGS);
    const initial = fsImpl.fstatSync(fd);
    if (!validPrivateFile(initial) || initial.size > maxBytes) throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
    bytes = Buffer.alloc(initial.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = fsImpl.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!Number.isInteger(count) || count <= 0 || count > bytes.length - offset) {
        throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
      }
      offset += count;
    }
    const final = fsImpl.fstatSync(fd);
    const pathStat = fsImpl.lstatSync(leafPath(root.fd, leaf));
    if (!sameFileState(initial, final) || !validPrivateFile(pathStat, initial.size) ||
        pathStat.dev !== initial.dev || pathStat.ino !== initial.ino) {
      throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
    }
    const identity = fileIdentity(initial);
    const closing = fd;
    fd = undefined;
    fsImpl.closeSync(closing);
    assertRootPlacement(fsImpl, root);
    return { bytes, identity };
  } catch (error) {
    bytes?.fill(0);
    if (fd !== undefined) {
      const closing = fd;
      fd = undefined;
      try { fsImpl.closeSync(closing); } catch (_) { throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN'); }
    }
    if (error?.code === 'BACKUP_EXPORT_COMPLETION_UNCERTAIN') throw error;
    throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
  }
}

function inspectPrivateFileAtRoot(fsImpl, root, leaf) {
  let fd;
  const buffer = Buffer.alloc(CHUNK_BYTES);
  const hash = crypto.createHash('sha256');
  let size = 0;
  try {
    assertRootPlacement(fsImpl, root);
    fd = fsImpl.openSync(leafPath(root.fd, leaf), READ_FLAGS);
    const initial = fsImpl.fstatSync(fd);
    if (!validPrivateFile(initial)) throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
    let offset = 0;
    while (offset < initial.size) {
      const count = fsImpl.readSync(fd, buffer, 0, Math.min(buffer.length, initial.size - offset), offset);
      if (!Number.isInteger(count) || count <= 0 || count > initial.size - offset) {
        throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
      }
      hash.update(buffer.subarray(0, count));
      size += count;
      offset += count;
    }
    const final = fsImpl.fstatSync(fd);
    const pathStat = fsImpl.lstatSync(leafPath(root.fd, leaf));
    if (size !== initial.size || !sameFileState(initial, final) || !validPrivateFile(pathStat, initial.size) ||
        pathStat.dev !== initial.dev || pathStat.ino !== initial.ino) {
      throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
    }
    const identity = fileIdentity(initial);
    const sha256 = hash.digest('hex');
    const closing = fd;
    fd = undefined;
    fsImpl.closeSync(closing);
    assertRootPlacement(fsImpl, root);
    return { identity, sha256 };
  } catch (error) {
    if (error?.code === 'BACKUP_EXPORT_COMPLETION_UNCERTAIN') throw error;
    throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
  } finally {
    buffer.fill(0);
    if (fd !== undefined) {
      const closing = fd;
      fd = undefined;
      try { fsImpl.closeSync(closing); } catch (_) { throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN'); }
    }
  }
}

function exactRecord(value, keys) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)));
}

function validSelection(value) {
  return exactRecord(value, ['mode', 'modelId', 'keyId', 'fingerprint', 'expectedRevision']) &&
    value.mode === 'managed-key' && isCanonicalUuid(value.modelId) && isCanonicalUuid(value.keyId) &&
    typeof value.fingerprint === 'string' && FINGERPRINT.test(value.fingerprint) &&
    Number.isSafeInteger(value.expectedRevision) && value.expectedRevision >= 0;
}

function validIdentity(value, keys) {
  return exactRecord(value, keys) && Number.isSafeInteger(value.dev) && Number.isSafeInteger(value.ino) &&
    Number.isSafeInteger(value.uid) && Number.isSafeInteger(value.mode) &&
    (keys.length === 4 || (Number.isSafeInteger(value.nlink) && Number.isSafeInteger(value.size)));
}

function parseReceipt(bytes, expectedJobId, rootIdentity) {
  let receipt;
  try { receipt = JSON.parse(bytes.toString('utf8')); }
  catch (_) { return null; }
  if (!exactRecord(receipt, ['version', 'jobId', 'selection', 'completedAt', 'root', 'archive']) ||
      receipt.version !== 1 || receipt.jobId !== expectedJobId || !isJobId(receipt.jobId) ||
      !validSelection(receipt.selection) || !Number.isSafeInteger(receipt.completedAt) || receipt.completedAt < 0 ||
      !validIdentity(receipt.root, ['dev', 'ino', 'uid', 'mode']) ||
      !sameDirectoryIdentity(receipt.root, rootIdentity) ||
      !exactRecord(receipt.archive, ['dev', 'ino', 'uid', 'mode', 'nlink', 'size', 'sha256']) ||
      !validIdentity(receipt.archive, ['dev', 'ino', 'uid', 'mode', 'nlink', 'size', 'sha256']) ||
      receipt.archive.uid !== process.getuid() || receipt.archive.mode !== FILE_MODE || receipt.archive.nlink !== 1 ||
      receipt.archive.size < 0 || typeof receipt.archive.sha256 !== 'string' || !FINGERPRINT.test(receipt.archive.sha256)) {
    return null;
  }
  return Object.freeze({ version: 1, jobId: receipt.jobId, selection: Object.freeze({ ...receipt.selection }),
    completedAt: receipt.completedAt, root: Object.freeze({ ...receipt.root }),
    archive: Object.freeze({ ...receipt.archive }) });
}

function lstatAbsentOrThrow(fsImpl, root, leaf) {
  assertRootPlacement(fsImpl, root);
  const stat = lstatLeaf(fsImpl, root.fd, leaf);
  if (stat) throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
  assertRootPlacement(fsImpl, root);
  return true;
}

function validateReceiptArchive(fsImpl, root, paths, receipt) {
  const archiveStat = lstatLeaf(fsImpl, root.fd, paths.archiveLeaf);
  if (!archiveStat) return { archiveAbsent: true };
  if (!sameFileIdentity(fileIdentity(archiveStat), receipt.archive)) {
    throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
  }
  const actual = inspectPrivateFileAtRoot(fsImpl, root, paths.archiveLeaf);
  if (!sameFileIdentity(actual.identity, receipt.archive) || actual.sha256 !== receipt.archive.sha256) {
    throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
  }
  return { archiveAbsent: false, actual };
}

function deleteReceiptLast(fsImpl, root, paths, receiptIdentity, receiptDigest) {
  assertRootPlacement(fsImpl, root);
  const receiptStat = lstatLeaf(fsImpl, root.fd, paths.receiptLeaf);
  if (!receiptStat) { fsImpl.fsyncSync(root.fd); return true; }
  if (!sameFileIdentity(fileIdentity(receiptStat), receiptIdentity)) {
    throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
  }
  const current = readPrivateFileAtRoot(fsImpl, root, paths.receiptLeaf, RECEIPT_LIMIT);
  try {
    if (!sameFileIdentity(current.identity, receiptIdentity) ||
        crypto.createHash('sha256').update(current.bytes).digest('hex') !== receiptDigest) {
      throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
    }
  } finally { current.bytes.fill(0); }
  fsImpl.unlinkSync(leafPath(root.fd, paths.receiptLeaf));
  fsImpl.fsyncSync(root.fd);
  if (lstatLeaf(fsImpl, root.fd, paths.receiptLeaf)) throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
  assertRootPlacement(fsImpl, root);
  return true;
}

function cleanupVerifiedPair(fsImpl, root, paths, receipt, receiptIdentity, receiptDigest, verifyReceiptBinding) {
  const state = validateReceiptArchive(fsImpl, root, paths, receipt);
  if (!state.archiveAbsent) {
    const currentStat = lstatLeaf(fsImpl, root.fd, paths.archiveLeaf);
    if (!currentStat || !sameFileIdentity(fileIdentity(currentStat), receipt.archive)) {
      throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
    }
    const binding = inspectPrivateFileAtRoot(fsImpl, root, paths.archiveLeaf);
    if (!sameFileIdentity(binding.identity, receipt.archive) || binding.sha256 !== receipt.archive.sha256) {
      throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
    }
    verifyReceiptBinding();
    fsImpl.unlinkSync(leafPath(root.fd, paths.archiveLeaf));
    fsImpl.fsyncSync(root.fd);
  }
  lstatAbsentOrThrow(fsImpl, root, paths.archiveLeaf);
  return deleteReceiptLast(fsImpl, root, paths, receiptIdentity, receiptDigest);
}

function familyForName(name) {
  const receiptTemp = /^\.managed-export-([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.receipt\.json\.[0-9a-f]{32}\.tmp$/.exec(name);
  if (receiptTemp) return { jobId: receiptTemp[1], suffix: '.receipt-publish-tmp' };
  const match = new RegExp(`^${PREFIX}(${UUID.source.slice(1, -1)})(.*)$`).exec(name);
  if (!match) return null;
  return { jobId: match[1], suffix: match[2] };
}

function managedNamespaceName(name) {
  return typeof name === 'string' && (name.startsWith(PREFIX) || name.startsWith(`.${PREFIX}`));
}

function isExpired(completedAt, now, ttlMs) {
  return Number.isSafeInteger(now) && now >= completedAt && now - completedAt >= ttlMs;
}


function createBackupManagedExportStaging({ stagingDir, fs: fsImpl = fs, path: pathImpl = path,
  nowFn = Date.now, ttlMs = 15 * 60 * 1000, publishCreateOnlyFn = publishCreateOnly,
  isSourcePreserved = () => false, isIndexedTerminalManagedSource = () => false } = {}) {
  if (typeof stagingDir !== 'string' || !pathImpl.isAbsolute(stagingDir) ||
      typeof nowFn !== 'function' || !Number.isSafeInteger(ttlMs) || ttlMs < 0 ||
      typeof publishCreateOnlyFn !== 'function' || typeof isSourcePreserved !== 'function' ||
      typeof isIndexedTerminalManagedSource !== 'function') {
    throw fixedError('BACKUP_EXPORT_STAGING_UNSAFE');
  }
  const canonicalRoot = pathImpl.resolve(stagingDir);
  let rootIdentity = null;
  let initialized = false;
  let blocked = false;
  let blockCode = null;
  const activeJobs = new Set();
  const downloadHolds = new Map();
  const settled = new Map();

  function block(code = 'BACKUP_EXPORT_COMPLETION_UNCERTAIN') {
    blocked = true;
    blockCode ||= code;
  }

  function sourceIsPreserved(jobId) {
    try {
      const answer = isSourcePreserved(jobId);
      if (answer === false) return false;
      if (answer === true) return true;
    } catch (_) {}
    block();
    return true;
  }

  function withRoot(callback) {
    let root;
    try {
      root = openPrivateStagingRoot(fsImpl, pathImpl, canonicalRoot, false);
      if (!rootIdentity || !sameDirectoryIdentity(root.identity, rootIdentity)) {
        throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
      }
      assertRootPlacement(fsImpl, root);
      return callback(root);
    } catch (error) {
      block(error?.code === 'BACKUP_EXPORT_STAGING_UNSAFE'
        ? 'BACKUP_EXPORT_STAGING_UNSAFE' : 'BACKUP_EXPORT_COMPLETION_UNCERTAIN');
      throw error?.code === 'BACKUP_EXPORT_COMPLETION_UNCERTAIN'
        ? error : fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
    } finally {
      try { closeRoot(fsImpl, root); }
      catch (_) { block('BACKUP_EXPORT_STAGING_UNSAFE'); throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN'); }
    }
  }

  function parseReceiptAtRoot(root, jobId, paths) {
    const receiptStat = lstatLeaf(fsImpl, root.fd, paths.receiptLeaf);
    if (!receiptStat) return null;
    if (!validPrivateFile(receiptStat) || receiptStat.size > RECEIPT_LIMIT) {
      throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
    }
    const loaded = readPrivateFileAtRoot(fsImpl, root, paths.receiptLeaf, RECEIPT_LIMIT);
    try {
      const receipt = parseReceipt(loaded.bytes, jobId, rootIdentity);
      if (!receipt) throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
      return { receipt, receiptIdentity: loaded.identity,
        receiptDigest: crypto.createHash('sha256').update(loaded.bytes).digest('hex') };
    } finally { loaded.bytes.fill(0); }
  }

  function verifyReceiptBinding(root, jobId, paths, expected) {
    const current = parseReceiptAtRoot(root, jobId, paths);
    if (!current || JSON.stringify(current.receipt) !== JSON.stringify(expected.receipt) ||
        !sameFileIdentity(current.receiptIdentity, expected.receiptIdentity) ||
        current.receiptDigest !== expected.receiptDigest) {
      throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
    }
    return true;
  }

  function ensureNoUnsettledEntries(root, paths) {
    if (lstatLeaf(fsImpl, root.fd, paths.tmpLeaf) || lstatLeaf(fsImpl, root.fd, paths.scratchLeaf)) {
      throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
    }
  }

  function inspectManagedFamily(root, jobId, entries) {
    const paths = managedExportJobFilePaths(canonicalRoot, jobId);
    const allowed = new Set([paths.archiveLeaf, paths.receiptLeaf, paths.tmpLeaf, paths.scratchLeaf]);
    const familyNames = entries.filter(name => familyForName(name)?.jobId === jobId);
    if (familyNames.some(name => !allowed.has(name))) throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
    ensureNoUnsettledEntries(root, paths);
    const receiptInfo = parseReceiptAtRoot(root, jobId, paths);
    if (!receiptInfo) throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
    const archived = validateReceiptArchive(fsImpl, root, paths, receiptInfo.receipt);
    if (archived.archiveAbsent) {
      if (sourceIsPreserved(jobId)) {
        let indexedTerminalSource = false;
        try { indexedTerminalSource = isIndexedTerminalManagedSource(jobId, receiptInfo.receipt) === true; }
        catch (_) { indexedTerminalSource = false; }
        if (!indexedTerminalSource) { block(); return; }
        return;
      }
      cleanupVerifiedPair(fsImpl, root, paths, receiptInfo.receipt, receiptInfo.receiptIdentity,
        receiptInfo.receiptDigest, null);
      return;
    }
    if (isExpired(receiptInfo.receipt.completedAt, nowFn(), ttlMs) && !sourceIsPreserved(jobId)) {
      cleanupVerifiedPair(fsImpl, root, paths, receiptInfo.receipt, receiptInfo.receiptIdentity,
        receiptInfo.receiptDigest,
        () => verifyReceiptBinding(root, jobId, paths, receiptInfo));
      return;
    }
    settled.set(jobId, { receipt: receiptInfo.receipt, receiptIdentity: receiptInfo.receiptIdentity,
      receiptDigest: receiptInfo.receiptDigest });
  }

  function initialize() {
    if (initialized) return state();
    const root = openPrivateStagingRoot(fsImpl, pathImpl, canonicalRoot, true);
    rootIdentity = root.identity;
    try {
      const entries = fsImpl.readdirSync(`/proc/self/fd/${root.fd}`);
      const jobIds = new Set();
      for (const name of entries) {
        if (!managedNamespaceName(name)) continue;
        const family = familyForName(name);
        if (!family) { block(); continue; }
        jobIds.add(family.jobId);
      }
      for (const jobId of jobIds) {
        try { inspectManagedFamily(root, jobId, entries); }
        catch (_) { block(); }
      }
      initialized = true;
    } catch (_) {
      block('BACKUP_EXPORT_STAGING_UNSAFE');
      initialized = true;
    } finally { closeRoot(fsImpl, root); }
    return state();
  }

  function state() {
    return Object.freeze({ blocked, code: blockCode, activeJobs: activeJobs.size,
      downloadHolds: downloadHolds.size, settledJobs: settled.size, initialized });
  }

  function getRootIdentity() {
    return rootIdentity ? Object.freeze({ ...rootIdentity }) : null;
  }

  function assertAvailable() {
    if (!initialized) initialize();
    if (blocked) throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
    withRoot(() => true);
    return true;
  }

  function reserve(jobId, selection) {
    if (!isJobId(jobId) || !validSelection(selection)) throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
    assertAvailable();
    if (activeJobs.has(jobId) || settled.has(jobId)) {
      block();
      throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
    }
    const paths = managedExportJobFilePaths(canonicalRoot, jobId);
    try {
      withRoot(root => {
        for (const leaf of [paths.archiveLeaf, paths.tmpLeaf, paths.scratchLeaf, paths.receiptLeaf]) {
          lstatAbsentOrThrow(fsImpl, root, leaf);
        }
      });
    } catch {
      block();
      throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
    }
    activeJobs.add(jobId);
    return paths;
  }

  function publishCompletion({ jobId, selection, archive, completedAt = nowFn() } = {}) {
    if (!activeJobs.has(jobId) || !validSelection(selection) || !Number.isSafeInteger(completedAt) || completedAt < 0) {
      block();
      activeJobs.delete(jobId);
      throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
    }
    const paths = managedExportJobFilePaths(canonicalRoot, jobId);
    try {
      const record = withRoot(root => {
        ensureNoUnsettledEntries(root, paths);
        if (!archive || archive.path !== paths.archivePath || !Number.isSafeInteger(archive.size) || archive.size < 0 ||
            typeof archive.sha256 !== 'string' || !FINGERPRINT.test(archive.sha256)) {
          throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
        }
        const actual = inspectPrivateFileAtRoot(fsImpl, root, paths.archiveLeaf);
        if (actual.identity.size !== archive.size || actual.sha256 !== archive.sha256) {
          throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
        }
        const receipt = Object.freeze({ version: 1, jobId, selection: Object.freeze({ ...selection }), completedAt,
          root: rootIdentity, archive: Object.freeze({ ...actual.identity, sha256: actual.sha256 }) });
        const bytes = Buffer.from(JSON.stringify(receipt), 'utf8');
        try { publishCreateOnlyFn(fsImpl, root.fd, paths.receiptLeaf, bytes, () => {
          assertRootPlacement(fsImpl, root);
          return true;
        }); }
        finally { bytes.fill(0); }
        const published = parseReceiptAtRoot(root, jobId, paths);
        if (!published || JSON.stringify(published.receipt) !== JSON.stringify(receipt)) {
          throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
        }
        return published;
      });
      settled.set(jobId, { receipt: record.receipt, receiptIdentity: record.receiptIdentity,
        receiptDigest: record.receiptDigest });
      activeJobs.delete(jobId);
      return true;
    } catch (_) {
      activeJobs.delete(jobId);
      block();
      throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
    }
  }

  function failJob(jobId, preserve = false) {
    activeJobs.delete(jobId);
    if (preserve) {
      block();
      return false;
    }
    const paths = managedExportJobFilePaths(canonicalRoot, jobId);
    try {
      withRoot(root => {
        for (const leaf of [paths.archiveLeaf, paths.tmpLeaf, paths.scratchLeaf, paths.receiptLeaf]) {
          if (lstatLeaf(fsImpl, root.fd, leaf)) throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
        }
      });
      return true;
    } catch (_) {
      block();
      return false;
    }
  }

  function cleanupJob(jobId) {
    if (sourceIsPreserved(jobId)) return false;
    if (activeJobs.has(jobId) || downloadHolds.has(jobId)) return false;
    const cached = settled.get(jobId);
    if (!cached) {
      block();
      return false;
    }
    const paths = managedExportJobFilePaths(canonicalRoot, jobId);
    try {
      withRoot(root => {
        ensureNoUnsettledEntries(root, paths);
        const receiptInfo = parseReceiptAtRoot(root, jobId, paths);
        if (!receiptInfo || JSON.stringify(receiptInfo.receipt) !== JSON.stringify(cached.receipt) ||
            !sameFileIdentity(receiptInfo.receiptIdentity, cached.receiptIdentity) ||
            receiptInfo.receiptDigest !== cached.receiptDigest) {
          throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
        }
        cleanupVerifiedPair(fsImpl, root, paths, receiptInfo.receipt, receiptInfo.receiptIdentity,
          receiptInfo.receiptDigest,
          () => verifyReceiptBinding(root, jobId, paths, receiptInfo));
      });
      settled.delete(jobId);
      return true;
    } catch (_) {
      block();
      return false;
    }
  }

  // Owner-validated source-release cleanup can run after a restart that deliberately skipped the
  // managed-family startup scan. Re-validate this exact C07 receipt/archive pair before removing it.
  function cleanupSourceForDelivery(jobId, selection, expectedIdentity) {
    const expectedArchive = expectedIdentity && { dev: expectedIdentity.dev, ino: expectedIdentity.ino,
      uid: expectedIdentity.uid, mode: expectedIdentity.mode, nlink: expectedIdentity.nlink, size: expectedIdentity.size };
    if (!isJobId(jobId) || !validSelection(selection) ||
        !validIdentity(expectedArchive, ['dev', 'ino', 'uid', 'mode', 'nlink', 'size']) ||
        blocked || activeJobs.has(jobId) || downloadHolds.has(jobId) || sourceIsPreserved(jobId)) return false;
    const paths = managedExportJobFilePaths(canonicalRoot, jobId);
    try {
      withRoot(root => {
        ensureNoUnsettledEntries(root, paths);
        const receiptInfo = parseReceiptAtRoot(root, jobId, paths);
        if (!receiptInfo || JSON.stringify(receiptInfo.receipt.selection) !== JSON.stringify(selection) ||
            !sameFileIdentity(receiptInfo.receipt.archive, expectedArchive)) {
          throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
        }
        cleanupVerifiedPair(fsImpl, root, paths, receiptInfo.receipt, receiptInfo.receiptIdentity,
          receiptInfo.receiptDigest, () => verifyReceiptBinding(root, jobId, paths, receiptInfo));
      });
      settled.delete(jobId);
      return true;
    } catch (_) {
      block();
      return false;
    }
  }

  function hasCleanupHold(jobId) {
    return !isJobId(jobId) || blocked || activeJobs.has(jobId) || downloadHolds.has(jobId) || sourceIsPreserved(jobId);
  }

  function hasIndependentCleanupHold(jobId) {
    return !isJobId(jobId) || blocked || activeJobs.has(jobId) || downloadHolds.has(jobId);
  }

  function cleanupExpired() {
    if (blocked) return true;
    if (activeJobs.size > 0 || downloadHolds.size > 0) return true;
    for (const [jobId, cached] of [...settled.entries()]) {
      if (sourceIsPreserved(jobId)) continue;
      if (!isExpired(cached.receipt.completedAt, nowFn(), ttlMs)) continue;
      if (!cleanupJob(jobId)) return false;
    }
    return !blocked;
  }

  function acquireConsumer(jobId, selection) {
    if (blocked || activeJobs.has(jobId)) throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
    const cached = settled.get(jobId);
    if (!cached || (selection && JSON.stringify(selection) !== JSON.stringify(cached.receipt.selection))) {
      block();
      throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
    }
    const paths = managedExportJobFilePaths(canonicalRoot, jobId);
    try {
      withRoot(root => {
        ensureNoUnsettledEntries(root, paths);
        const receiptInfo = parseReceiptAtRoot(root, jobId, paths);
        if (!receiptInfo || JSON.stringify(receiptInfo.receipt) !== JSON.stringify(cached.receipt) ||
            !sameFileIdentity(receiptInfo.receiptIdentity, cached.receiptIdentity) ||
            receiptInfo.receiptDigest !== cached.receiptDigest) {
          throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
        }
        const archive = validateReceiptArchive(fsImpl, root, paths, receiptInfo.receipt);
        if (archive.archiveAbsent) throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
      });
      downloadHolds.set(jobId, (downloadHolds.get(jobId) || 0) + 1);
      return true;
    } catch (_) {
      block();
      throw fixedError('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
    }
  }

  function releaseConsumer(jobId) {
    const count = downloadHolds.get(jobId) || 0;
    if (count <= 1) downloadHolds.delete(jobId);
    else downloadHolds.set(jobId, count - 1);
    return true;
  }

  function getSettledArtifact(jobId, selection) {
    if (!initialized || blocked) return null;
    const cached = settled.get(jobId);
    if (!cached || (selection && JSON.stringify(selection) !== JSON.stringify(cached.receipt.selection))) return null;
    return Object.freeze({ jobId, selection: cached.receipt.selection, completedAt: cached.receipt.completedAt,
      identity: cached.receipt.archive, receiptIdentity: cached.receiptIdentity,
      receiptDigest: cached.receiptDigest });
  }

  const acquireDownload = acquireConsumer;
  const releaseDownload = releaseConsumer;

  return Object.freeze({ initialize, state, getRootIdentity, assertAvailable, reserve, publishCompletion,
    failJob, cleanupJob, cleanupSourceForDelivery, hasCleanupHold, hasIndependentCleanupHold, cleanupExpired,
    acquireConsumer, releaseConsumer, acquireDownload, releaseDownload,
    getSettledArtifact,
    filePaths: jobId => managedExportJobFilePaths(canonicalRoot, jobId) });
}

module.exports = Object.freeze({ PREFIX, UUID, RECEIPT_LIMIT, managedExportJobFilePaths,
  openPrivateStagingRoot, assertRootPlacement, readPrivateFileAtRoot, inspectPrivateFileAtRoot,
  parseReceipt, createBackupManagedExportStaging });
