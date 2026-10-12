'use strict';

// Per-native-call host IO observer for the care executor. This is an injected,
// operation-local facade around the REAL host fs/crypto; it does not monkeypatch
// process-global fs, copy the native writer, or replace the approved anchored
// adapter. Writes/fsyncs still execute the real host syscalls and their exact
// return counts are passed back unchanged, except for a NODE_ENV=test short-write
// fault which deliberately delegates a shorter real write and then exits.

const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

const METRIC_KEYS = Object.freeze([
  'ledgerReadBytes', 'ledgerHashBytes', 'readSyncBytes', 'writeSyncBytes', 'writeBytes', 'nativeBufferBytes',
  'fileFsyncCount', 'parentFsyncCount', 'postNativeReadBytes', 'writeCalls'
]);

function newMetrics() {
  return Object.fromEntries(METRIC_KEYS.map(key => [key, 0]));
}

let armedFault = null;
function setNativeIoTestFault({ point, onCrash } = {}) {
  if (process.env.NODE_ENV !== 'test') throw new Error('Native care IO fault injection is test-only');
  if (point !== null && point !== undefined && typeof point !== 'string') throw new TypeError('fault point must be a string');
  armedFault = point ? { point, onCrash: typeof onCrash === 'function' ? onCrash : () => process.exit(42) } : null;
}

function maybeFault(point, info = {}) {
  if (!armedFault || armedFault.point !== point) return;
  const fault = armedFault;
  armedFault = null;
  fault.onCrash(point, Object.freeze({ ...info }));
}

function createNativeCareIo({ sourcePath, onMetrics = null } = {}) {
  if (typeof sourcePath !== 'string' || !path.isAbsolute(sourcePath)) {
    throw new TypeError('Native care IO requires an absolute sourcePath');
  }
  const metrics = newMetrics();
  const before = fs.lstatSync(sourcePath, { bigint: true });
  const sourceId = Object.freeze({ dev: before.dev, ino: before.ino });
  const parentPath = path.dirname(sourcePath);
  const parent = fs.statSync(parentPath, { bigint: true });
  const parentId = Object.freeze({ dev: parent.dev, ino: parent.ino });

  function descriptorKind(fd) {
    let stat;
    try { stat = fs.fstatSync(fd, { bigint: true }); } catch (_) { return null; }
    if (stat.dev === sourceId.dev && stat.ino === sourceId.ino && stat.isFile()) return 'source';
    if (stat.dev === parentId.dev && stat.ino === parentId.ino && stat.isDirectory()) return 'parent';
    return null;
  }

  function add(key, value) {
    metrics[key] += value;
    if (typeof onMetrics === 'function') onMetrics(Object.freeze({ ...metrics }));
  }

  function hostFsReadFile(file, ...args) {
    const bytes = fs.readFileSync(file, ...args);
    if (path.resolve(String(file)) === path.resolve(sourcePath)) add('postNativeReadBytes', bytes.length);
    return bytes;
  }

  const ioFs = new Proxy(fs, {
    get(target, property) {
      if (property === 'readFileSync') return hostFsReadFile;
      if (property === 'readSync') return function readSync(fd, buffer, offset, length, position) {
        const count = fs.readSync(fd, buffer, offset, length, position);
        if (descriptorKind(fd) === 'source' && count > 0) {
          add('ledgerReadBytes', count);
          add('readSyncBytes', count);
        }
        return count;
      };
      if (property === 'writeSync') return function writeSync(fd, buffer, offset, length, position) {
        const kind = descriptorKind(fd);
        if (kind !== 'source') return fs.writeSync(fd, buffer, offset, length, position);
        let delegatedLength = length;
        if (armedFault?.point === 'short_write') {
          delegatedLength = Math.max(1, Math.floor(length / 2));
        }
        const count = fs.writeSync(fd, buffer, offset, delegatedLength, position);
        if (count > 0) {
          add('writeSyncBytes', count);
          add('writeBytes', count);
          add('writeCalls', 1);
        }
        if (armedFault?.point === 'short_write') {
          maybeFault('short_write', { bytesWritten: count, requested: length, metrics: { ...metrics } });
        }
        return count;
      };
      if (property === 'fsyncSync') return function fsyncSync(fd) {
        const kind = descriptorKind(fd);
        if (kind === 'source') maybeFault('before_file_sync', { descriptor: 'source', metrics: { ...metrics } });
        if (kind === 'parent') maybeFault('before_parent_sync', { descriptor: 'parent', metrics: { ...metrics } });
        const result = fs.fsyncSync(fd);
        if (kind === 'source') { add('fileFsyncCount', 1); maybeFault('after_file_sync', { descriptor: 'source', metrics: { ...metrics } }); }
        if (kind === 'parent') { add('parentFsyncCount', 1); maybeFault('after_parent_sync', { descriptor: 'parent', metrics: { ...metrics } }); }
        return result;
      };
      if (property === 'constants') return target.constants;
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });

  const observedCrypto = Object.freeze({
    createHash(algorithm) {
      const digest = crypto.createHash(algorithm);
      return Object.freeze({
        update(value, ...args) {
          if (Buffer.isBuffer(value)) add('ledgerHashBytes', value.length);
          digest.update(value, ...args);
          return this;
        },
        digest: (...args) => digest.digest(...args)
      });
    }
  });

  function recordNativeBuffer(length) {
    if (Number.isSafeInteger(length) && length > 0) add('nativeBufferBytes', length);
  }

  function readAppendedBytes(preSize) {
    const full = fs.readFileSync(sourcePath);
    add('postNativeReadBytes', full.length);
    return Buffer.from(full.subarray(preSize));
  }

  function snapshot() { return Object.freeze({ ...metrics }); }

  return Object.freeze({ fs: ioFs, crypto: observedCrypto, recordNativeBuffer, readAppendedBytes, snapshot });
}

module.exports = { createNativeCareIo, setNativeIoTestFault, newMetrics, METRIC_KEYS };
