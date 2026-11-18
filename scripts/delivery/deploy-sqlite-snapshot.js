'use strict';

const { types } = require('node:util');

const METADATA_MISMATCH_REASONS = Object.freeze({
  dev: 'metadata-dev-mismatch',
  ino: 'metadata-ino-mismatch',
  size: 'metadata-size-mismatch',
  mtimeNs: 'metadata-mtime-mismatch',
  ctimeNs: 'metadata-ctime-mismatch',
  mode: 'metadata-mode-mismatch',
  uid: 'metadata-uid-mismatch',
  gid: 'metadata-gid-mismatch',
  nlink: 'metadata-nlink-mismatch',
  type: 'type-mismatch'
});

function attachSnapshotTag(error, key, value) {
  if (!error || (typeof error !== 'object' && typeof error !== 'function') || types.isProxy(error)) return;
  try { Object.defineProperty(error, key, { value, configurable: true, enumerable: false }); }
  catch (_) { /* Diagnostic tagging never replaces the snapshot refusal. */ }
}

function ownDataValue(value, key) {
  try {
    if (!value || (typeof value !== 'object' && typeof value !== 'function') || types.isProxy(value)) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
  } catch (_) {
    return undefined;
  }
}

function beginCommonSnapshot({ config, fsImpl = require('fs'), pathImpl = require('path'), osImpl = require('os'),
  hooks = {}, limits = {}, clock = () => process.hrtime.bigint() } = {}) {
  const refuse = () => { throw new Error('SQLite snapshot refused.'); };
  const refuseWithDiagnostic = (onFailure, reason, role) => {
    if (onFailure) onFailure(reason, role);
    refuse();
  };
  const observe = (read, onFailure, role, reason = 'observation-failed') => {
    if (!onFailure) return read();
    try { return read(); }
    catch (error) { onFailure(reason, role); throw error; }
  };
  const metadataRecord = (read, onFailure, role) => observe(read, onFailure, role, 'metadata-invalid');
  const constants = fsImpl.constants || {};
  const requiredFlags = ['O_NOFOLLOW', 'O_DIRECTORY', 'O_NONBLOCK'];
  if (requiredFlags.some(name => !Number.isInteger(constants[name]) || constants[name] === 0) ||
      !config || !['enabled', 'disabled'].includes(config.authorityState) ||
      typeof config.notesDir !== 'string' || typeof config.sensorAuthorityDb !== 'string') refuse();

  const maxInputBytes = limits.maxInputBytes ?? 480 * 1024 * 1024;
  const maxDatabaseBytes = limits.maxDatabaseBytes ?? 240 * 1024 * 1024;
  const maxInputFiles = limits.maxInputFiles ?? 4;
  const maxElapsedMs = limits.maxElapsedMs ?? 110000;
  const chunkBytes = limits.chunkBytes ?? 64 * 1024;
  if (![maxInputBytes, maxDatabaseBytes, maxElapsedMs, chunkBytes, maxInputFiles].every(Number.isSafeInteger) ||
      maxInputBytes < 1 || maxDatabaseBytes < 1 || maxDatabaseBytes > maxInputBytes ||
      maxInputFiles < 1 || maxInputFiles > 4 || maxElapsedMs < 1 || chunkBytes < 1 || chunkBytes > 1024 * 1024 ||
      typeof clock !== 'function' || typeof hooks !== 'object' || hooks === null) refuse();

  const uid = typeof process.getuid === 'function' ? BigInt(process.getuid()) : null;
  if (uid === null) refuse();
  const opened = new Set();
  const descriptors = [];
  const parents = new Map();
  const tempDirs = new Map();
  const inputs = new Map();
  const sidecars = new Map();
  const startedAt = clock();
  let copiedBytes = 0;
  let copiedFiles = 0;
  let closed = false;
  let sealed = false;
  let acquisitionFailed = false;
  const groupPlans = new Map();

  const bigint = value => typeof value === 'bigint';
  const canonicalAbsolute = value => typeof value === 'string' && pathImpl.isAbsolute(value) && pathImpl.resolve(value) === value;
  const modeType = stat => String(stat.mode & BigInt(constants.S_IFMT));
  const fullRecord = stat => {
    if (![stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.mode, stat.uid, stat.gid, stat.nlink].every(bigint)) refuse();
    return { dev: String(stat.dev), ino: String(stat.ino), size: String(stat.size), mtimeNs: String(stat.mtimeNs),
      ctimeNs: String(stat.ctimeNs), type: modeType(stat), mode: String(stat.mode), uid: String(stat.uid),
      gid: String(stat.gid), nlink: String(stat.nlink) };
  };
  const dirRecord = stat => ({ dev: String(stat.dev), ino: String(stat.ino), type: modeType(stat), mode: String(stat.mode),
    uid: String(stat.uid), gid: String(stat.gid) });
  const namespaceRecord = stat => {
    if (![stat.size, stat.mtimeNs, stat.ctimeNs, stat.nlink].every(bigint)) refuse();
    return { ...dirRecord(stat), size: String(stat.size), mtimeNs: String(stat.mtimeNs),
      ctimeNs: String(stat.ctimeNs), nlink: String(stat.nlink) };
  };
  const shmRecord = stat => ({ dev: String(stat.dev), ino: String(stat.ino), type: modeType(stat), mode: String(stat.mode),
    uid: String(stat.uid), gid: String(stat.gid), nlink: String(stat.nlink) });
  const equalRecord = (left, right, onMismatch) => {
    for (const key of Object.keys(right)) {
      if (left[key] !== right[key]) {
        if (onMismatch) onMismatch(key);
        return false;
      }
    }
    return true;
  };
  const regular = stat => bigint(stat.dev) && stat.isFile() && !stat.isSymbolicLink();
  const directory = stat => bigint(stat.dev) && stat.isDirectory() && !stat.isSymbolicLink();

  function elapsed(onFailure) {
    const now = observe(() => clock(), onFailure, 'unknown');
    if (typeof now !== 'bigint' || typeof startedAt !== 'bigint') {
      refuseWithDiagnostic(onFailure, 'clock-invalid', 'unknown');
    }
    if (now < startedAt) refuseWithDiagnostic(onFailure, 'clock-backwards', 'unknown');
    if (now - startedAt > BigInt(maxElapsedMs) * 1000000n) {
      refuseWithDiagnostic(onFailure, 'elapsed-limit', 'unknown');
    }
  }
  function lstat(file, onFailure, role = 'unknown') {
    try { return fsImpl.lstatSync(file, { bigint: true }); }
    catch (error) {
      if (ownDataValue(error, 'code') === 'ENOENT') return null;
      if (onFailure) onFailure('observation-failed', role);
      refuse();
    }
  }
  function openTracked(file, flags, mode) {
    const fd = fsImpl.openSync(file, flags, mode);
    opened.add(fd);
    descriptors.push(fd);
    return fd;
  }
  function closeDescriptors() {
    let failure = null;
    for (const fd of descriptors.splice(0).reverse()) {
      if (!opened.has(fd)) continue;
      opened.delete(fd);
      try { fsImpl.closeSync(fd); } catch (error) { failure ||= error; }
    }
    if (failure) throw failure;
  }
  function pinParent(directoryPath, { namespace = true, role = 'unknown' } = {}) {
    if (parents.has(directoryPath)) {
      const existing = parents.get(directoryPath);
      existing.role = 'shared-parent';
      if (namespace && !existing.namespace) {
        if (tempDirs.size) refuse();
        const current = lstat(existing.anchor), byFd = fsImpl.fstatSync(existing.fd, { bigint: true });
        if (!current || !directory(current) || !directory(byFd) ||
            !equalRecord(dirRecord(current), existing.baseline) || !equalRecord(dirRecord(byFd), existing.baseline)) refuse();
        existing.baseline = namespaceRecord(current);
        existing.namespace = true;
        assertParent(existing);
      }
      return existing;
    }
    if (!canonicalAbsolute(directoryPath)) refuse();
    const missing = [];
    let anchor = directoryPath;
    let stat = lstat(anchor);
    while (!stat) {
      const up = pathImpl.dirname(anchor);
      if (up === anchor) refuse();
      missing.push(anchor);
      anchor = up;
      stat = lstat(anchor);
    }
    if (!directory(stat) || fsImpl.realpathSync(anchor) !== anchor) refuse();
    const fd = openTracked(anchor, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW, undefined);
    const openedStat = fsImpl.fstatSync(fd, { bigint: true });
    const baseline = namespace ? namespaceRecord(stat) : dirRecord(stat);
    const openedRecord = namespace ? namespaceRecord(openedStat) : dirRecord(openedStat);
    if (!directory(openedStat) || !equalRecord(openedRecord, baseline)) refuse();
    const pinned = { path: directoryPath, anchor, missing: missing.reverse(), fd, baseline, namespace, role };
    parents.set(directoryPath, pinned);
    assertParent(pinned);
    return pinned;
  }
  function assertDirectory(stat, onFailure, role) {
    if (!observe(() => directory(stat), onFailure, role)) {
      if (onFailure) refuseWithDiagnostic(onFailure, bigint(stat.dev) ? 'type-mismatch' : 'metadata-invalid', role);
      refuse();
    }
  }
  function assertRegular(stat, onFailure, role) {
    if (!observe(() => regular(stat), onFailure, role)) {
      if (onFailure) refuseWithDiagnostic(onFailure, bigint(stat.dev) ? 'type-mismatch' : 'metadata-invalid', role);
      refuse();
    }
  }
  function assertRecordMatches(left, right, onFailure, role) {
    let mismatch;
    if (!equalRecord(left, right, onFailure ? field => { mismatch = field; } : undefined)) {
      refuseWithDiagnostic(onFailure, METADATA_MISMATCH_REASONS[mismatch] || 'metadata-invalid', role);
    }
  }
  function assertParent(parent, onFailure) {
    const role = parent.role || 'unknown';
    const current = lstat(parent.anchor, onFailure, role);
    if (!current) refuseWithDiagnostic(onFailure, 'presence-mismatch', role);
    assertDirectory(current, onFailure, role);
    const canonical = observe(() => fsImpl.realpathSync(parent.anchor), onFailure, role);
    if (canonical !== parent.anchor) refuseWithDiagnostic(onFailure, 'canonical-path-mismatch', role);
    const currentRecord = metadataRecord(() => parent.namespace ? namespaceRecord(current) : dirRecord(current), onFailure, role);
    assertRecordMatches(currentRecord, parent.baseline, onFailure, role);
    const byFd = observe(() => fsImpl.fstatSync(parent.fd, { bigint: true }), onFailure, role);
    assertDirectory(byFd, onFailure, role);
    const fdRecord = metadataRecord(() => parent.namespace ? namespaceRecord(byFd) : dirRecord(byFd), onFailure, role);
    assertRecordMatches(fdRecord, parent.baseline, onFailure, role);
    for (const missingPath of parent.missing) {
      if (lstat(missingPath, onFailure, role)) refuseWithDiagnostic(onFailure, 'presence-mismatch', role);
    }
  }
  function pinFile(file, parent, group, kind, role) {
    if (!canonicalAbsolute(file) || pathImpl.dirname(file) !== parent.path) refuse();
    const stat = lstat(file);
    const entry = { path: file, parent, group, kind, role, stat, fd: null, baseline: null, present: Boolean(stat) };
    inputs.set(file, entry);
    if (!stat) return entry;
    if (!regular(stat) || parent.missing.length || parent.anchor !== parent.path) refuse();
    const baseline = fullRecord(stat);
    const procPath = `/proc/self/fd/${parent.fd}/${pathImpl.basename(file)}`;
    const fd = openTracked(procPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK |
      (constants.O_CLOEXEC || 0), undefined);
    const openedStat = fsImpl.fstatSync(fd, { bigint: true });
    const afterOpen = lstat(file);
    if (!regular(openedStat) || !equalRecord(fullRecord(openedStat), baseline) || !afterOpen ||
        !regular(afterOpen) || !equalRecord(fullRecord(afterOpen), baseline)) refuse();
    entry.fd = fd;
    entry.baseline = baseline;
    return entry;
  }
  function pinSidecar(file, parent, group, kind, role) {
    if (!canonicalAbsolute(file) || pathImpl.dirname(file) !== parent.path) refuse();
    const stat = lstat(file);
    const sidecar = { path: file, parent, group, kind, role, present: Boolean(stat), baseline: null };
    sidecars.set(file, sidecar);
    if (!stat) return sidecar;
    if (!regular(stat) || parent.missing.length || parent.anchor !== parent.path) refuse();
    if (kind === 'journal') refuse();
    sidecar.baseline = shmRecord(stat);
    return sidecar;
  }
  function assertFile(entry, onFailure, { sealedSnapshot = false } = {}) {
    const role = entry.role || 'unknown';
    assertParent(parents.get(pathImpl.dirname(entry.path)), onFailure);
    const pathStat = lstat(entry.path, onFailure, role);
    if (!entry.present) {
      if (pathStat) refuseWithDiagnostic(onFailure, 'presence-mismatch', role);
      return;
    }
    const fdStat = observe(() => fsImpl.fstatSync(entry.fd, { bigint: true }), onFailure, role);
    if (!pathStat) refuseWithDiagnostic(onFailure, 'presence-mismatch', role);
    assertRegular(pathStat, onFailure, role);
    assertRegular(fdStat, onFailure, role);
    const pathRecord = metadataRecord(() => fullRecord(pathStat), onFailure, role);
    const fdRecord = metadataRecord(() => fullRecord(fdStat), onFailure, role);
    if (sealedSnapshot) {
      const structural = record => ({ dev: record.dev, ino: record.ino, type: record.type, mode: record.mode,
        uid: record.uid, gid: record.gid, nlink: record.nlink });
      assertRecordMatches(structural(pathRecord), structural(entry.baseline), onFailure, role);
      assertRecordMatches(structural(fdRecord), structural(entry.baseline), onFailure, role);
    } else {
      assertRecordMatches(pathRecord, entry.baseline, onFailure, role);
      assertRecordMatches(fdRecord, entry.baseline, onFailure, role);
    }
  }
  function assertSidecar(sidecar, onFailure) {
    const role = sidecar.role || 'unknown';
    assertParent(sidecar.parent, onFailure);
    const current = lstat(sidecar.path, onFailure, role);
    if (!sidecar.present) {
      if (current) refuseWithDiagnostic(onFailure, 'presence-mismatch', role);
      return;
    }
    if (!current) refuseWithDiagnostic(onFailure, 'presence-mismatch', role);
    assertRegular(current, onFailure, role);
    const currentRecord = metadataRecord(() => shmRecord(current), onFailure, role);
    assertRecordMatches(currentRecord, sidecar.baseline, onFailure, role);
  }
  function verifyAll(onFailure, options) {
    elapsed(onFailure);
    for (const parent of parents.values()) assertParent(parent, onFailure);
    for (const entry of inputs.values()) assertFile(entry, onFailure, options);
    for (const sidecar of sidecars.values()) assertSidecar(sidecar, onFailure);
    elapsed(onFailure);
  }
  function verifyWithDiagnostic(options) {
    let failureDetails = null;
    const rememberFailure = (reason, role) => { if (!failureDetails) failureDetails = { reason, role }; };
    try { verifyAll(rememberFailure, options); }
    catch (error) {
      const details = failureDetails || { reason: 'observation-failed', role: 'unknown' };
      attachSnapshotTag(error, 'deliverySnapshotFailureReason', details.reason);
      attachSnapshotTag(error, 'deliverySnapshotInputRole', details.role);
      attachSnapshotTag(error, 'deliverySnapshotFailureStage', 'final-verification');
      throw error;
    }
  }
  function allCopiesComplete() {
    return [...groupPlans.values()].every(plan => plan.copied.size === plan.expected.size);
  }
  function sealAcquisition() {
    if (sealed) return;
    if (acquisitionFailed || !allCopiesComplete()) refuse();
    try { verifyWithDiagnostic(); }
    catch (error) { acquisitionFailed = true; throw error; }
    sealed = true;
  }

  function safeTempRoot() {
    const root = osImpl.tmpdir();
    if (root !== '/tmp' || !canonicalAbsolute(root)) refuse();
    const parent = pinParent(root, { namespace: false, role: 'scratch-parent' });
    if (parent.missing.length || parent.anchor !== root) refuse();
    const mode = BigInt(fsImpl.fstatSync(parent.fd, { bigint: true }).mode) & 0o7777n;
    const rootStat = fsImpl.fstatSync(parent.fd, { bigint: true });
    if ((mode & 0o022n) && !(rootStat.uid === 0n && (mode & 0o1000n))) refuse();
    return root;
  }
  const tempRoot = safeTempRoot();

  function assertPrivateDirectory(temp) {
    const current = lstat(temp.path);
    if (!temp.fd || !current || !directory(current) || fsImpl.realpathSync(temp.path) !== temp.path ||
        current.uid !== uid || (current.mode & 0o777n) !== 0o700n) refuse();
    const currentRecord = dirRecord(current), fdStat = fsImpl.fstatSync(temp.fd, { bigint: true });
    if (!directory(fdStat) || fdStat.uid !== uid || (fdStat.mode & 0o777n) !== 0o700n ||
        !equalRecord(currentRecord, temp.baseline) || !equalRecord(dirRecord(fdStat), temp.baseline)) refuse();
  }
  function removePrivateDirectory(temp, options) {
    if (!options || options.recursive !== true || options.force !== true) refuse();
    if (temp.removed) return;
    assertPrivateDirectory(temp);
    fsImpl.rmSync(temp.path, options);
    if (lstat(temp.path)) refuse();
    temp.removed = true;
  }
  function cleanupPrivateDirectories() {
    let failure = null;
    for (const temp of tempDirs.values()) {
      if (temp.removed) continue;
      try {
        const current = lstat(temp.path);
        if (!current) { temp.removed = true; continue; }
        if (!temp.fd || !temp.baseline) refuse();
        removePrivateDirectory(temp, { recursive: true, force: true });
      } catch (error) { failure ||= error; }
    }
    if (failure) throw failure;
  }
  function registerPrivateDirectory(directoryPath) {
    if (!canonicalAbsolute(directoryPath) || pathImpl.dirname(directoryPath) !== tempRoot ||
        !pathImpl.basename(directoryPath).startsWith('evergreen-sqlite-probe-') || tempDirs.has(directoryPath)) refuse();
    const temp = { path: directoryPath, fd: null, baseline: null, group: null, copiedMain: false, copiedWal: false, removed: false };
    tempDirs.set(directoryPath, temp);
    const stat = lstat(directoryPath);
    if (!stat || !directory(stat) || fsImpl.realpathSync(directoryPath) !== directoryPath || stat.uid !== uid ||
        (stat.mode & 0o777n) !== 0o700n) refuse();
    const baseline = dirRecord(stat);
    const fd = openTracked(directoryPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW, undefined);
    const openedStat = fsImpl.fstatSync(fd, { bigint: true });
    if (!directory(openedStat) || openedStat.uid !== uid || (openedStat.mode & 0o777n) !== 0o700n ||
        !equalRecord(dirRecord(openedStat), baseline)) refuse();
    temp.fd = fd;
    temp.baseline = baseline;
    return temp;
  }
  function copyPinned(entry, destination, temp) {
    const name = pathImpl.basename(destination);
    const plan = groupPlans.get(entry.group);
    if (sealed || acquisitionFailed || !plan || !entry.present || !plan.expected.has(entry.path) ||
        plan.copied.has(entry.path) || (plan.directory && plan.directory !== temp)) refuse();
    if (entry.kind === 'main') {
      if (name !== 'authority.db' || temp.copiedMain || temp.copiedWal) refuse();
    } else if (name !== 'authority.db-wal' || !temp.copiedMain || temp.copiedWal) refuse();
    if (temp.group && temp.group !== entry.group) refuse();
    temp.group = entry.group;
    plan.directory = temp;
    assertPrivateDirectory(temp);
    if (lstat(destination)) refuse();
    const size = Number(entry.baseline.size);
    if (!Number.isSafeInteger(size) || size < 0 || copiedBytes + size > maxInputBytes || ++copiedFiles > maxInputFiles) refuse();
    let outputFd;
    try {
      outputFd = fsImpl.openSync(destination,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW | (constants.O_CLOEXEC || 0), 0o600);
      const created = fsImpl.fstatSync(outputFd, { bigint: true });
      if (!regular(created) || created.uid !== uid || (created.mode & 0o777n) !== 0o600n || created.nlink !== 1n || created.size !== 0n) refuse();
      if (typeof hooks.onCopyStart === 'function') hooks.onCopyStart({ source: entry.path, group: entry.group, kind: entry.kind });
      const buffer = Buffer.alloc(chunkBytes);
      for (let offset = 0; offset < size;) {
        elapsed();
        const requested = Math.min(buffer.length, size - offset);
        let read = 0;
        while (read < requested) {
          const count = fsImpl.readSync(entry.fd, buffer, read, requested - read, offset + read);
          if (!Number.isInteger(count) || count <= 0) refuse();
          read += count;
        }
        let written = 0;
        while (written < read) {
          const count = fsImpl.writeSync(outputFd, buffer, written, read - written, offset + written);
          if (!Number.isInteger(count) || count <= 0) refuse();
          written += count;
        }
        offset += read;
        if (typeof hooks.onCopyChunk === 'function') hooks.onCopyChunk({ source: entry.path, group: entry.group, kind: entry.kind, offset });
      }
      fsImpl.fsyncSync(outputFd);
      const writtenStat = fsImpl.fstatSync(outputFd, { bigint: true });
      const pathStat = lstat(destination);
      if (!regular(writtenStat) || !pathStat || !regular(pathStat) || writtenStat.uid !== uid || pathStat.uid !== uid ||
          (writtenStat.mode & 0o777n) !== 0o600n || (pathStat.mode & 0o777n) !== 0o600n || writtenStat.nlink !== 1n ||
          pathStat.nlink !== 1n || writtenStat.size !== BigInt(size) || pathStat.size !== BigInt(size) ||
          writtenStat.ino !== pathStat.ino || writtenStat.dev !== pathStat.dev) refuse();
      copiedBytes += size;
      if (entry.kind === 'main') temp.copiedMain = true;
      else temp.copiedWal = true;
    } finally {
      if (outputFd !== undefined) fsImpl.closeSync(outputFd);
    }
    assertPrivateDirectory(temp);
    plan.copied.add(entry.path);
    if (allCopiesComplete()) sealAcquisition();
  }

  function canonicalLookup(file) {
    if (typeof file !== 'string') return null;
    try { return pathImpl.resolve(file); } catch (_) { return null; }
  }
  function isLivePath(file) {
    const resolved = canonicalLookup(file);
    if (!resolved) return false;
    if (inputs.has(resolved) || sidecars.has(resolved)) return true;
    return [...inputs.values()].some(entry => entry.fd === file ||
      (typeof file === 'string' && (file === `/proc/self/fd/${entry.parent.fd}/${pathImpl.basename(entry.path)}` ||
        file === `/proc/self/fd/${entry.fd}`)));
  }
  function isPrivateDatabase(file) {
    if (!canonicalAbsolute(file) || pathImpl.basename(file) !== 'authority.db') return false;
    const temp = tempDirs.get(pathImpl.dirname(file));
    return Boolean(temp && !temp.removed && temp.copiedMain);
  }
  function createProxy() {
    const blockedWrites = new Set(['appendFileSync', 'chmodSync', 'chownSync', 'fchmodSync', 'fchownSync',
      'ftruncateSync', 'linkSync', 'mkdirSync', 'renameSync', 'rmdirSync', 'symlinkSync', 'truncateSync',
      'unlinkSync', 'utimesSync', 'writeFileSync', 'writeSync']);
    return new Proxy(fsImpl, { get(target, key) {
      if (key === 'lstatSync') return (file, ...args) => {
        const resolved = canonicalLookup(file);
        if (resolved && inputs.has(resolved)) return inputs.get(resolved).stat;
        if (resolved && sidecars.has(resolved)) return null;
        return Reflect.apply(target.lstatSync, target, [file, ...args]);
      };
      if (key === 'copyFileSync') return (source, destination) => {
        try {
          const entry = inputs.get(source);
          if (!entry || !entry.present || !entry.fd || !canonicalAbsolute(destination)) refuse();
          const temp = tempDirs.get(pathImpl.dirname(destination));
          if (!temp || temp.removed || !['main', 'wal'].includes(entry.kind)) refuse();
          return copyPinned(entry, destination, temp);
        } catch (error) {
          acquisitionFailed = true;
          throw error;
        }
      };
      if (key === 'mkdtempSync') return (prefix, ...args) => {
        const expected = pathImpl.join(tempRoot, 'evergreen-sqlite-probe-');
        if (sealed || acquisitionFailed || prefix !== expected || parents.get(tempRoot)?.namespace) {
          acquisitionFailed = true;
          refuse();
        }
        const directoryPath = Reflect.apply(target.mkdtempSync, target, [prefix, ...args]);
        return registerPrivateDirectory(directoryPath).path;
      };
      if (key === 'rmSync') return (file, options) => {
        const temp = tempDirs.get(file);
        if (!temp) refuse();
        return removePrivateDirectory(temp, options);
      };
      if (key === 'openSync') return (file, flags, ...args) => {
        if (isLivePath(file) || typeof flags === 'string' ||
            (Number(flags) & (constants.O_WRONLY | constants.O_RDWR | constants.O_CREAT | constants.O_TRUNC | constants.O_APPEND))) refuse();
        return Reflect.apply(target.openSync, target, [file, flags, ...args]);
      };
      if (key === 'readFileSync') return (file, ...args) => {
        if (isLivePath(file) || (typeof file === 'number' && [...inputs.values()].some(entry => entry.fd === file))) refuse();
        return Reflect.apply(target.readFileSync, target, [file, ...args]);
      };
      if (blockedWrites.has(String(key))) return refuse;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
  }

  function close() {
    if (closed) return;
    let failure = null;
    try { cleanupPrivateDirectories(); } catch (error) { failure ||= error; }
    try { closeDescriptors(); } catch (error) { failure ||= error; }
    closed = true;
    if (failure) throw failure;
  }

  try {
    if (!canonicalAbsolute(config.notesDir) || !canonicalAbsolute(config.sensorAuthorityDb)) refuse();
    const authDb = pathImpl.join(config.notesDir, 'auth', 'auth.db');
    if (!canonicalAbsolute(authDb) || authDb === config.sensorAuthorityDb) refuse();
    const specifications = [
      { group: 'auth', parentRole: 'auth-parent', mainRole: 'auth-main', walRole: 'auth-wal', shmRole: 'auth-shm',
        journalRole: 'auth-journal', file: authDb, required: false },
      { group: 'authority', parentRole: 'authority-parent', mainRole: 'authority-main', walRole: 'authority-wal',
        shmRole: 'authority-shm', journalRole: 'authority-journal', file: config.sensorAuthorityDb,
        required: config.authorityState === 'enabled' }
    ];
    for (const specification of specifications) {
      const parent = pinParent(pathImpl.dirname(specification.file), { role: specification.parentRole });
      const main = pinFile(specification.file, parent, specification.group, 'main', specification.mainRole);
      const wal = pinFile(`${specification.file}-wal`, parent, specification.group, 'wal', specification.walRole);
      const shm = pinSidecar(`${specification.file}-shm`, parent, specification.group, 'shm', specification.shmRole);
      const journal = pinSidecar(`${specification.file}-journal`, parent, specification.group, 'journal', specification.journalRole);
      if ((specification.required && !main.present) || (!main.present && (wal.present || shm.present || journal.present)) ||
          (wal.present && !main.present)) refuse();
      const groupBytes = (main.present ? BigInt(main.baseline.size) : 0n) + (wal.present ? BigInt(wal.baseline.size) : 0n);
      if (groupBytes > BigInt(maxDatabaseBytes)) refuse();
    }
    const presentFiles = [...inputs.values()].filter(entry => entry.present);
    const total = presentFiles.reduce((sum, entry) => sum + BigInt(entry.baseline.size), 0n);
    if (presentFiles.length > maxInputFiles || total > BigInt(maxInputBytes) ||
        [...parents.values()].some(parent => parent.namespace && parent.anchor === tempRoot)) refuse();
    verifyAll();
    for (const group of ['auth', 'authority']) {
      const expected = new Set([...inputs.values()].filter(entry => entry.group === group && entry.present)
        .map(entry => entry.path));
      groupPlans.set(group, { expected, copied: new Set(), directory: null });
    }
    if (allCopiesComplete()) sealAcquisition();
    const fsProxy = createProxy();
    return {
      fsImpl: fsProxy,
      isPrivateDatabase(file) {
        if (!isPrivateDatabase(file)) return false;
        const temp = tempDirs.get(pathImpl.dirname(file));
        const plan = groupPlans.get(temp?.group);
        return Boolean(plan && plan.directory === temp && plan.copied.size === plan.expected.size);
      },
      finish() {
        if (closed || acquisitionFailed) refuse();
        try {
          if (!sealed && allCopiesComplete()) sealAcquisition();
          if (!sealed) refuse();
          cleanupPrivateDirectories();
          verifyWithDiagnostic({ sealedSnapshot: true });
          closeDescriptors();
          closed = true;
        } catch (error) {
          acquisitionFailed = true;
          throw error;
        }
      },
      close() {
        try { close(); }
        catch (error) { acquisitionFailed = true; throw error; }
      }
    };
  } catch (error) {
    try { close(); } catch (_) { /* No proof can escape a failed snapshot. */ }
    throw error;
  }
}

module.exports = { beginCommonSnapshot };
