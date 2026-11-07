'use strict';

const OPERATIONS = new Set([
  'unknown', 'worker_execution', 'scope_validation', 'source_preparation', 'disk_capacity',
  'native_sqlite', 'snapshot_preparation', 'read_session', 'sensor_service',
  'dependency_construction', 'registry_resolution', 'compiler_construction', 'compiler_call',
  'resident_context', 'period_resolution', 'baseline_read', 'config_read', 'context_build',
  'reference_resolution', 'telemetry_acquisition', 'records_preparation', 'changes_compute',
  'collect_weights', 'collect_lengths', 'collect_notes', 'sections_build', 'markdown_assembly',
  'response_construction', 'response_validation', 'serialization', 'compression', 'spool_write'
]);
const NAMES = new Set(['unknown', 'Error', 'TypeError', 'RangeError', 'SyntaxError', 'AggregateError']);
const CATEGORIES = new Set(['unknown', 'programming', 'input', 'parse', 'permission', 'filesystem', 'resource', 'source', 'validation', 'protocol']);
const CODE_CATEGORIES = Object.freeze({
  EACCES: 'permission', EPERM: 'permission', ENOENT: 'filesystem', ENOTDIR: 'filesystem',
  EIO: 'filesystem', ENOSPC: 'resource', ENOMEM: 'resource', EMFILE: 'resource', ENFILE: 'resource',
  SQLITE_ERROR: 'source', SQLITE_CORRUPT: 'source', SQLITE_NOTADB: 'source', SQLITE_BUSY: 'source',
  SQLITE_CANTOPEN: 'source', SQLITE_READONLY: 'source', SQLITE_FULL: 'resource',
  SENSOR_AUTHORITY_UNAVAILABLE: 'source', SENSOR_AUTHORITY_ROOT_UNSAFE: 'source',
  SENSOR_AUTHORITY_STORAGE_INSECURE: 'source', SENSOR_AUTHORITY_SCHEMA_INVALID: 'validation',
  SENSOR_HISTORY_NOT_READY: 'source', SENSOR_HISTORY_SOURCE_INVALID: 'source',
  SENSOR_HISTORY_UNAVAILABLE: 'source', RESIDENT_CONTEXT_UNAVAILABLE: 'source',
  RESIDENT_CONTEXT_AMBIGUOUS: 'source', DATA_REPORT_RANGE_INVALID: 'input',
  REPORT_GENERATION_FAILED: 'unknown', REPORT_VALIDATION_FAILED: 'validation',
  REPORT_RECORD_INVALID: 'validation', REPORT_SAVE_FAILED: 'filesystem',
  REPORT_SAVE_TOO_LARGE: 'resource', REPORT_SAVE_UNCERTAIN: 'filesystem',
  REPORT_TIMEOUT: 'resource', REPORT_PROCESS_CRASHED: 'unknown', REPORT_STREAM_FAILED: 'filesystem',
  REPORT_GENERATION_BUSY: 'resource', REPORT_SCOPE_REQUIRED: 'input',
  REPORT_SCOPE_UNAVAILABLE: 'source', REPORT_RESTORE_BLOCKED: 'source', IPC_PROTOCOL_ERROR: 'protocol'
});
const NAME_CATEGORIES = Object.freeze({ TypeError: 'programming', RangeError: 'input', SyntaxError: 'parse' });

// Inspect data descriptors only. Accessors, proxies and coercion are never diagnostic authority.
function readReportDiagnosticProperty(value, key, inherited = false) {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return undefined;
  try {
    let target = value;
    for (let depth = 0; target && depth < (inherited ? 3 : 1); depth += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(target, key);
      if (descriptor) return Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
      target = inherited ? Object.getPrototypeOf(target) : null;
    }
  } catch (_) {}
  return undefined;
}

function allowed(value, values) {
  return typeof value === 'string' && value.length <= 80 && values.has(value) ? value : 'unknown';
}

function classify(error) {
  const name = allowed(readReportDiagnosticProperty(error, 'name', true), NAMES);
  const rawCode = readReportDiagnosticProperty(error, 'code');
  const code = typeof rawCode === 'string' && rawCode.length <= 80 && Object.hasOwn(CODE_CATEGORIES, rawCode) ? rawCode : 'unknown';
  return { name, code, category: CODE_CATEGORIES[code] || NAME_CATEGORIES[name] || 'unknown' };
}

function sanitizeReportFailureDiagnostic(value) {
  const cause = readReportDiagnosticProperty(value, 'cause');
  const normalize = input => ({
    name: allowed(readReportDiagnosticProperty(input, 'name'), NAMES),
    code: classify({ code: readReportDiagnosticProperty(input, 'code') }).code,
    category: allowed(readReportDiagnosticProperty(input, 'category'), CATEGORIES)
  });
  return {
    operation: allowed(readReportDiagnosticProperty(value, 'operation'), OPERATIONS),
    ...normalize(value),
    cause: cause === undefined || cause === null ? null : normalize(cause)
  };
}

function notifyReportFailure(callback, diagnostic) {
  if (typeof callback !== 'function') return;
  try { Promise.resolve(callback(diagnostic)).catch(() => {}); } catch (_) {}
}

function createReportFailureTracker({ notify } = {}) {
  let operation = 'unknown';
  let first = null;
  const accept = diagnostic => {
    if (first === null) {
      first = sanitizeReportFailureDiagnostic(diagnostic);
      notifyReportFailure(notify, sanitizeReportFailureDiagnostic(first));
    }
    return sanitizeReportFailureDiagnostic(first);
  };
  return {
    mark(value) { operation = allowed(value, OPERATIONS); },
    accept,
    capture(error) {
      const cause = readReportDiagnosticProperty(error, 'cause');
      return accept({ operation, ...classify(error), cause: cause === undefined || cause === null ? null : classify(cause) });
    },
    get() { return first === null ? null : sanitizeReportFailureDiagnostic(first); }
  };
}

module.exports = {
  readReportDiagnosticProperty, sanitizeReportFailureDiagnostic, createReportFailureTracker, notifyReportFailure
};
