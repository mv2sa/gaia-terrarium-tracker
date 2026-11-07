'use strict';

const STAGES = new Set(['unknown', 'source_operation', 'source_factory', 'supervision_admission', 'supervision_run',
  'hook_verification', 'predecessor_native_proof', 'transferred_native_proof', 'journal_begin',
  'witness_verification', 'verification_persist']);
const CATEGORIES = new Set(['unknown', 'argument', 'local-state', 'remote', 'receipt', 'head', 'base', 'tree', 'review',
  'checks-unknown', 'checks-pending', 'checks-failed', 'protection', 'push', 'pr', 'merge', 'concurrent']);
const NAMES = new Set(['unknown', 'Error', 'TypeError', 'RangeError', 'SyntaxError']);
const CODES = new Set(['unknown', 'HOOK_MODE_UNSAFE', 'HOOK_MISSING', 'HOOK_DISABLED', 'HOOK_WIRING_INVALID',
  'HOOK_ANCESTRY_UNSAFE', 'DELIVERY_OPERATION_REFUSED', 'EACCES', 'EPERM', 'ENOENT', 'ESRCH', 'EIO', 'ENOSPC']);

function data(value, key, inherited = false) {
  if (value === null || !['object', 'function'].includes(typeof value)) return undefined;
  try {
    for (let depth = 0; value && depth < (inherited ? 3 : 1); depth++) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor) return Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
      value = inherited ? Object.getPrototypeOf(value) : null;
    }
  } catch (_) {}
  return undefined;
}
const allow = (value, list) => typeof value === 'string' && value.length <= 64 && list.has(value) ? value : 'unknown';
function projectRecoveryFailure(value) {
  return { stage: allow(data(value, 'stage'), STAGES), category: allow(data(value, 'category'), CATEGORIES),
    name: allow(data(value, 'name'), NAMES), code: allow(data(value, 'code'), CODES) };
}
function sourceResultDiagnostic(value) {
  const error = data(value, 'error');
  return { sourceCategory: allow(data(error, 'category'), CATEGORIES), hookCode: allow(data(error, 'code'), CODES) };
}
function readRecoveryFailure(file, io = require('fs'), uid = process.getuid()) {
  let fd;
  try {
    fd = io.openSync(file, io.constants.O_RDONLY | io.constants.O_NOFOLLOW | io.constants.O_NONBLOCK);
    const stat = io.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || (stat.mode & 0o077) || stat.size > 1024) {
      return projectRecoveryFailure(null);
    }
    const bytes = Buffer.alloc(1025);
    let used = 0;
    while (used < bytes.length) {
      const count = io.readSync(fd, bytes, used, bytes.length - used, used);
      if (count === 0) break;
      used += count;
    }
    if (used > 1024) return projectRecoveryFailure(null);
    return projectRecoveryFailure(JSON.parse(bytes.subarray(0, used).toString('utf8')));
  } catch (_) { return projectRecoveryFailure(null); }
  finally { if (fd !== undefined) { try { io.closeSync(fd); } catch (_) {} } }
}
function createRecoveryFailureRecorder(write = () => {}) {
  let first;
  const capture = (stage, error) => {
    if (!first) {
      first = projectRecoveryFailure({ stage, category: data(error, 'sourceCategory'),
        name: data(error, 'name', true), code: data(error, 'code') });
      try { Promise.resolve(write(projectRecoveryFailure(first))).catch(() => {}); } catch (_) {}
    }
    return projectRecoveryFailure(first);
  };
  return {
    capture,
    get: () => first ? projectRecoveryFailure(first) : null,
    sync(stage, method) { return function (...args) {
      try { return method.apply(this, args); } catch (error) { capture(stage, error); throw error; }
    }; },
    async(stage, method) { return async function (...args) {
      try { return await method.apply(this, args); } catch (error) { capture(stage, error); throw error; }
    }; }
  };
}

module.exports = { projectRecoveryFailure, sourceResultDiagnostic, createRecoveryFailureRecorder, readRecoveryFailure };
