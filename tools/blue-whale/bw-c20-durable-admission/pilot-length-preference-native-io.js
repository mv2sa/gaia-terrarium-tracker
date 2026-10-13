'use strict';

// Per-native-call host IO observer for one native length-preference replacement. It wraps the
// REAL host fs/crypto (never process-global fs, never a copied native writer) and counts only
// work it actually delegates: source reads, delegated `writeFileSync` buffer bytes/calls,
// temp/parent fsync, rename and post-native readback/hash. The builtin `writeFileSync`
// internals are unobservable: no internal writeSync syscall counts are claimed.
//
// Chain: realFs -> observer.fs -> createLengthPreferenceFsAdapter({ fsImpl: observer.fs }).
// The replacement TEMP inode is tracked from its exclusive create through rename by actual
// fstat/handoff scalars. A NODE_ENV=test-only armed fault may delegate a genuine partial host
// write, then invoke the crash callback at a named boundary; it is never a live caller option.

const nodeFs = require('fs');
const nodeCrypto = require('crypto');
const path = require('path');

const METRIC_KEYS = Object.freeze([
  'sourceReadCalls', 'sourceReadBytes', 'hashBytes', 'writeFileCalls', 'writeFileBytes', 'nativeBufferBytes',
  'tempCreateCalls', 'tempFsyncCount', 'parentFsyncCount', 'renameCalls', 'postNativeReadBytes'
]);
const FAULT_POINTS = Object.freeze([
  'short_write', 'before_temp_sync', 'after_temp_sync', 'before_rename', 'after_rename',
  'before_parent_sync', 'after_parent_sync'
]);

function newMetrics() {
  return Object.fromEntries(METRIC_KEYS.map(key => [key, 0]));
}

let armedFault = null;
function setNativePreferenceIoTestFault({ point, onCrash } = {}) {
  if (process.env.NODE_ENV !== 'test') throw new Error('Native preference IO fault injection is test-only');
  if (point === null || point === undefined) { armedFault = null; return; }
  if (!FAULT_POINTS.includes(point)) throw new TypeError('fault point is not supported');
  armedFault = { point, onCrash: typeof onCrash === 'function' ? onCrash : () => process.exit(42) };
}

function maybeFault(point, info) {
  if (!armedFault || armedFault.point !== point) return;
  const fault = armedFault;
  armedFault = null;
  try {
    fault.onCrash(point, Object.freeze({ ...info }));
  } catch (err) {
    if (point === 'after_rename' && err && typeof err === 'object') err.replacementVisible = true;
    throw err;
  }
}

const sameId = (stat, id) => id !== null && stat.dev === id.dev && stat.ino === id.ino;

function createLengthPreferenceNativeIo({ sourcePath, operation = 'length_preference', fsImpl = nodeFs, cryptoImpl = nodeCrypto, onMetrics = null } = {}) {
  if (typeof sourcePath !== 'string' || !path.isAbsolute(sourcePath)) {
    throw new TypeError('Native preference IO requires an absolute sourcePath');
  }
  if (typeof operation !== 'string' || !operation) throw new TypeError('Native preference IO requires an operation label');
  const metrics = newMetrics();
  const C = fsImpl.constants;
  const original = fsImpl.lstatSync(sourcePath, { bigint: true });
  const parent = fsImpl.lstatSync(path.dirname(sourcePath), { bigint: true });
  const sourceId = Object.freeze({ dev: original.dev, ino: original.ino });
  const parentId = Object.freeze({ dev: parent.dev, ino: parent.ino });
  let tempId = null;
  let replacementId = null;

  const snapshot = () => Object.freeze({ operation, ...metrics });
  function add(key, value) {
    metrics[key] += value;
    if (typeof onMetrics === 'function') onMetrics(snapshot());
  }

  function kind(fd) {
    let stat;
    try { stat = fsImpl.fstatSync(fd, { bigint: true }); } catch (_) { return null; }
    if (stat.isDirectory() && sameId(stat, parentId)) return 'parent';
    if (!stat.isFile()) return null;
    if (sameId(stat, sourceId) || sameId(stat, replacementId)) return 'source';
    if (sameId(stat, tempId)) return 'temp';
    return null;
  }

  // Explicit handoff by actual scalars (e.g. adapter hook descriptors).
  function trackTemp({ dev, ino }) { tempId = Object.freeze({ dev: BigInt(dev), ino: BigInt(ino) }); }
  function trackReplacement({ dev, ino }) { replacementId = Object.freeze({ dev: BigInt(dev), ino: BigInt(ino) }); }

  function openSync(target, flags, mode) {
    const created = typeof flags === 'number' && (flags & C.O_EXCL) !== 0 && (flags & C.O_CREAT) !== 0;
    if (created) add('tempCreateCalls', 1);
    const fd = arguments.length >= 3 ? fsImpl.openSync(target, flags, mode) : fsImpl.openSync(target, flags);
    if (created) {
      const stat = fsImpl.fstatSync(fd, { bigint: true });
      tempId = Object.freeze({ dev: stat.dev, ino: stat.ino });
    }
    return fd;
  }

  function readSync(fd, buffer, offset, length, position) {
    const count = fsImpl.readSync(fd, buffer, offset, length, position);
    if (kind(fd) === 'source') { add('sourceReadCalls', 1); if (count > 0) add('sourceReadBytes', count); }
    return count;
  }

  function writeFileSync(file, data, ...args) {
    if (typeof file !== 'number' || kind(file) !== 'temp') return fsImpl.writeFileSync(file, data, ...args);
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    add('nativeBufferBytes', bytes.length);
    add('writeFileCalls', 1);
    if (armedFault && armedFault.point === 'short_write' && bytes.length > 1) {
      // Genuine partial host bytes through the real descriptor, then the boundary callback.
      const partial = Math.floor(bytes.length / 2);
      const written = fsImpl.writeSync(file, bytes, 0, partial, null);
      add('writeFileBytes', written);
      maybeFault('short_write', { bytesWritten: written, requested: bytes.length, metrics: snapshot() });
      throw Object.assign(new Error('EIO: short write fault returned'), { code: 'EIO' });
    }
    fsImpl.writeFileSync(file, data, ...args);
    add('writeFileBytes', bytes.length);
    return undefined;
  }

  function fsyncSync(fd) {
    const which = kind(fd);
    const prefix = which === 'temp' ? 'temp' : which === 'parent' ? 'parent' : null;
    if (prefix) maybeFault(`before_${prefix}_sync`, { descriptor: which, metrics: snapshot() });
    const result = fsImpl.fsyncSync(fd);
    if (prefix) {
      add(`${prefix}FsyncCount`, 1);
      maybeFault(`after_${prefix}_sync`, { descriptor: which, metrics: snapshot() });
    }
    return result;
  }

  function renameSync(from, to) {
    maybeFault('before_rename', { metrics: snapshot() });
    add('renameCalls', 1);
    const result = fsImpl.renameSync(from, to);
    if (tempId !== null) replacementId = tempId;
    maybeFault('after_rename', { metrics: snapshot() });
    return result;
  }

  const overrides = { openSync, readSync, writeFileSync, fsyncSync, renameSync };
  const ioFs = new Proxy(fsImpl, {
    get(target, property) {
      if (Object.prototype.hasOwnProperty.call(overrides, property)) return overrides[property];
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });

  const observedCrypto = Object.freeze({
    createHash(algorithm) {
      const digest = cryptoImpl.createHash(algorithm);
      return Object.freeze({
        update(value, ...args) {
          if (Buffer.isBuffer(value)) add('hashBytes', value.length);
          digest.update(value, ...args);
          return this;
        },
        digest: (...args) => digest.digest(...args)
      });
    }
  });

  // Post-native independent readback of the replaced source; the caller owns the comparison.
  function readSourceBytes() {
    const bytes = fsImpl.readFileSync(sourcePath);
    add('postNativeReadBytes', bytes.length);
    return Buffer.from(bytes);
  }

  return Object.freeze({
    fs: ioFs, crypto: observedCrypto, snapshot, trackTemp, trackReplacement, readSourceBytes
  });
}

module.exports = { createLengthPreferenceNativeIo, setNativePreferenceIoTestFault, newMetrics, METRIC_KEYS, FAULT_POINTS };
