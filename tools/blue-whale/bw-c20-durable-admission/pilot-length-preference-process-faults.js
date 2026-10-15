'use strict';

// Test-child fault vocabulary and real-fs observers for the I2 preference process
// proof. This observes the existing native and H writers; it contains no writer,
// recovery, custody issuer, or durable-state repair path.

const path = require('path');

const FAULT_POINTS = Object.freeze([
  'before_reservation', 'after_reservation', 'before_intent', 'after_intent',
  'after_temp_created', 'after_prepared', 'short_write', 'before_temp_sync', 'after_temp_sync',
  'before_temp_close', 'after_temp_close', 'before_rename', 'after_rename',
  'before_parent_sync', 'after_parent_sync', 'after_retained_anchor',
  'after_h_object', 'after_h_manifest', 'after_catalogue', 'after_publication',
  'after_checkpoint', 'after_current', 'after_intent_cleanup', 'complete_preseal'
]);

let armed = null;
let totals = {
  tempCloseCalls: 0, historyFileCloseCalls: 0, historyWriteSyncCalls: 0, historyWriteSyncBytes: 0,
  historyFileFsyncCount: 0, historyDirectoryFsyncCount: 0
};

function snapshot() {
  return Object.freeze({ ...(totals || {
    tempCloseCalls: 0, historyFileCloseCalls: 0, historyWriteSyncCalls: 0, historyWriteSyncBytes: 0,
    historyFileFsyncCount: 0, historyDirectoryFsyncCount: 0
  }) });
}

function arm(point, onCrash) {
  if (process.env.NODE_ENV !== 'test') throw new Error('Preference process fault injection is test-only');
  if (!FAULT_POINTS.includes(point)) throw new TypeError(`Unsupported preference process fault point: ${String(point)}`);
  if (typeof onCrash !== 'function') throw new TypeError('Preference process fault requires a child-exit callback');
  armed = { point, onCrash };
  totals = {
    tempCloseCalls: 0, historyFileCloseCalls: 0, historyWriteSyncCalls: 0, historyWriteSyncBytes: 0,
    historyFileFsyncCount: 0, historyDirectoryFsyncCount: 0
  };
}

function trip(point, details = {}) {
  if (!armed || armed.point !== point) return false;
  const selected = armed;
  armed = null;
  selected.onCrash(point, Object.freeze({ ...details, observer: snapshot() }));
  return true;
}

function crashNativeIo(point, details) {
  return trip(point, details);
}

function descriptorPath(fsImpl, fd) {
  try { return fsImpl.readlinkSync(`/proc/self/fd/${fd}`); }
  catch (_) { return null; }
}

function observeFs(fsImpl, { native = false, history = false } = {}) {
  if (process.env.NODE_ENV !== 'test') return fsImpl;
  const descriptors = new Map();
  let lastHistoryFile = null;
  const C = fsImpl.constants;
  const overrides = {
    openSync(target, flags, mode) {
      const fd = arguments.length >= 3 ? fsImpl.openSync(target, flags, mode) : fsImpl.openSync(target, flags);
      if (native && typeof target === 'string' && typeof flags === 'number' &&
          (flags & C.O_CREAT) !== 0 && (flags & C.O_EXCL) !== 0) {
        const realPath = descriptorPath(fsImpl, fd) || target;
        if (/\/(?:resident-length-preferences|resident-weight-preferences)\.json\.\d+\.\d+\.[0-9a-f]{16}\.tmp$/.test(realPath)) {
          descriptors.set(fd, { kind: 'native-temp', path: realPath });
        }
      }
      if (history && typeof target === 'string' && typeof flags === 'number' &&
          (flags & C.O_CREAT) !== 0 && (flags & C.O_EXCL) !== 0) {
        const realPath = descriptorPath(fsImpl, fd) || target;
        const name = path.basename(realPath);
        if (/^[1-9][0-9]*\.bin$/.test(name)) descriptors.set(fd, { kind: 'history-object', path: realPath, name });
        else if (/^[1-9][0-9]*\.manifest\.json$/.test(name)) {
          descriptors.set(fd, { kind: 'history-manifest', path: realPath, name });
        }
      }
      return fd;
    },
    writeSync(fd, buffer, offset, length, position) {
      const entry = descriptors.get(fd);
      const amount = fsImpl.writeSync(fd, buffer, offset, length, position);
      if (entry?.kind === 'history-object' || entry?.kind === 'history-manifest') {
        totals.historyWriteSyncCalls += 1;
        totals.historyWriteSyncBytes += amount;
        entry.bytesWritten = (entry.bytesWritten || 0) + amount;
      }
      return amount;
    },
    fsyncSync(fd) {
      const entry = descriptors.get(fd);
      const pathAtFd = history ? descriptorPath(fsImpl, fd) : null;
      const result = fsImpl.fsyncSync(fd);
      if (entry?.kind === 'history-object' || entry?.kind === 'history-manifest') {
        entry.fileSynced = true;
        totals.historyFileFsyncCount += 1;
      } else if (history && lastHistoryFile && pathAtFd === path.dirname(lastHistoryFile.path)) {
        totals.historyDirectoryFsyncCount += 1;
        const file = lastHistoryFile;
        lastHistoryFile = null;
        trip(file.kind === 'history-object' ? 'after_h_object' : 'after_h_manifest', {
          fileName: file.name, byteLength: file.bytesWritten || 0,
          fileFsyncCount: totals.historyFileFsyncCount,
          directoryFsyncCount: totals.historyDirectoryFsyncCount
        });
      }
      return result;
    },
    closeSync(fd) {
      const entry = descriptors.get(fd);
      if (native && entry?.kind === 'native-temp') trip('before_temp_close', {
        tempPath: entry.path, descriptor: fd
      });
      const result = fsImpl.closeSync(fd);
      descriptors.delete(fd);
      if (native && entry?.kind === 'native-temp') {
        totals.tempCloseCalls += 1;
        trip('after_temp_close', { tempPath: entry.path, descriptor: fd });
      }
      if (history && (entry?.kind === 'history-object' || entry?.kind === 'history-manifest') && entry.fileSynced) {
        totals.historyFileCloseCalls += 1;
        lastHistoryFile = entry;
      }
      return result;
    }
  };
  return new Proxy(fsImpl, {
    get(target, property) {
      if (Object.prototype.hasOwnProperty.call(overrides, property)) return overrides[property];
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
}

function observeNativeFs(fsImpl) { return observeFs(fsImpl, { native: true }); }
function observeHistoryFs(fsImpl) { return observeFs(fsImpl, { history: true }); }

const api = { FAULT_POINTS, trip, crashNativeIo, observeNativeFs, observeHistoryFs, snapshot };
if (process.env.NODE_ENV === 'test') api.arm = arm;

module.exports = Object.freeze(api);
