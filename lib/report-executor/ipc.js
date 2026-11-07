'use strict';

const { readReportDiagnosticProperty, sanitizeReportFailureDiagnostic } = require('../report-failure-diagnostic');

const MAX_IPC_PAYLOAD_BYTES = 64 * 1024; // 64 KiB cap
const ERROR_SHAPES = Object.freeze({
  envelope: { type: 'scalar', seq: 'scalar', jobId: 'scalar', error: 'error' },
  error: { code: 'scalar', message: 'scalar', diagnostic: 'diagnostic' },
  diagnostic: { operation: 'scalar', name: 'scalar', code: 'scalar', category: 'scalar', cause: 'cause' },
  cause: { name: 'scalar', code: 'scalar', category: 'scalar' }
});

// Reconstruct a bounded received JSON shape before discarding any fields. Never invoke accessors
// or toJSON, and never stringify an Error. Unknown fields fail closed rather than hiding overflow.
function inspectReceivedError(msg) {
  let remaining = MAX_IPC_PAYLOAD_BYTES;
  const reject = () => { throw Object.assign(new Error('Invalid or oversized received error IPC.'), { code: 'IPC_PROTOCOL_ERROR' }); };
  const charge = bytes => { remaining -= bytes; if (remaining < 0) reject(); };
  const scalar = value => {
    if (!(value === null || typeof value === 'string' || typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value)))) reject();
    if (typeof value === 'string' && value.length > MAX_IPC_PAYLOAD_BYTES) reject();
    charge(Buffer.byteLength(JSON.stringify(value), 'utf8'));
    return value;
  };
  const object = (value, shape) => {
    if (value === null && shape === 'cause') return scalar(null);
    if (shape === 'diagnostic' && (value === null || typeof value !== 'object')) return scalar(value);
    if (!value || typeof value !== 'object' || Array.isArray(value)) reject();
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      // Native IPC can produce a plain Object in a different VM realm. Accept its inert root
      // prototype, not arbitrary class instances or inherited data; still inspect own descriptors.
      const constructor = readReportDiagnosticProperty(proto, 'constructor');
      if (Object.getPrototypeOf(proto) !== null || typeof constructor !== 'function' ||
        readReportDiagnosticProperty(constructor, 'name') !== 'Object') reject();
    }
    const keys = Reflect.ownKeys(value), allowed = ERROR_SHAPES[shape];
    if (keys.length > Object.keys(allowed).length) reject();
    charge(2);
    const copy = Object.create(null);
    for (const [index, key] of keys.entries()) {
      if (typeof key !== 'string' || !Object.hasOwn(allowed, key)) reject();
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) reject();
      if (index > 0) charge(1);
      charge(Buffer.byteLength(JSON.stringify(key), 'utf8') + 1);
      copy[key] = allowed[key] === 'scalar' ? scalar(descriptor.value) : object(descriptor.value, allowed[key]);
    }
    return copy;
  };
  try { return object(msg, 'envelope'); } catch (_) { reject(); }
}

const ALLOWED_ERROR_CODES = new Set([
  'REPORT_GENERATION_FAILED',
  'REPORT_VALIDATION_FAILED',
  'REPORT_SAVE_FAILED',
  'REPORT_SAVE_TOO_LARGE',
  'REPORT_SAVE_UNCERTAIN',
  'REPORT_DESTINATION_CHANGED',
  'REPORT_PATH_UNSAFE',
  'REPORT_SCOPE_REQUIRED',
  'REPORT_SCOPE_UNAVAILABLE',
  'REPORT_RESTORE_BLOCKED',
  'REPORT_GENERATION_IN_PROGRESS',
  'REPORT_LATEST_UNAVAILABLE',
  'REPORT_LATEST_CORRUPT',
  'REPORT_DEMO_UNAVAILABLE',
  'RESIDENT_CONTEXT_UNAVAILABLE',
  'RESIDENT_CONTEXT_AMBIGUOUS',
  'DATA_REPORT_RANGE_INVALID',
  'REPORT_TIMEOUT',
  'REPORT_PROCESS_CRASHED',
  'REPORT_STREAM_FAILED',
  'REPORT_GENERATION_BUSY',
  'IPC_PROTOCOL_ERROR'
]);

function sanitizeErrorCode(code) {
  if (typeof code === 'string' && ALLOWED_ERROR_CODES.has(code)) {
    return code;
  }
  return 'REPORT_GENERATION_FAILED';
}

function sanitizeErrorMessage(msg, code) {
  return `Report operation failed: ${sanitizeErrorCode(code)}`;
}

function normalizeErrorEnvelope(msg) {
  if (readReportDiagnosticProperty(msg, 'type') !== 'error') return msg;
  const error = readReportDiagnosticProperty(msg, 'error');
  const code = sanitizeErrorCode(readReportDiagnosticProperty(error, 'code'));
  const diagnostic = readReportDiagnosticProperty(error, 'diagnostic');
  return {
    type: 'error', seq: readReportDiagnosticProperty(msg, 'seq'), jobId: readReportDiagnosticProperty(msg, 'jobId'),
    error: {
      code, message: sanitizeErrorMessage(undefined, code),
      ...(diagnostic === undefined ? {} : { diagnostic: sanitizeReportFailureDiagnostic(diagnostic) })
    }
  };
}

function validateIpcEnvelope(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    throw Object.assign(new Error('IPC message must be an object'), { code: 'IPC_PROTOCOL_ERROR' });
  }
  const seq = readReportDiagnosticProperty(msg, 'seq');
  const type = readReportDiagnosticProperty(msg, 'type');
  const jobId = readReportDiagnosticProperty(msg, 'jobId');
  if (!Number.isSafeInteger(seq) || seq <= 0) {
    throw Object.assign(new Error('IPC message seq must be a positive integer'), { code: 'IPC_PROTOCOL_ERROR' });
  }
  if (typeof type !== 'string' || !['job', 'progress', 'complete', 'error', 'abort', 'memory'].includes(type)) {
    throw Object.assign(new Error('Invalid IPC message type'), { code: 'IPC_PROTOCOL_ERROR' });
  }
  if (typeof jobId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(jobId)) {
    throw Object.assign(new Error('Invalid IPC jobId'), { code: 'IPC_PROTOCOL_ERROR' });
  }
}

function serializeIpcMessage(msg) {
  validateIpcEnvelope(msg);
  const serialized = JSON.stringify(normalizeErrorEnvelope(msg));
  if (Buffer.byteLength(serialized, 'utf8') > MAX_IPC_PAYLOAD_BYTES) {
    throw Object.assign(new Error('IPC message exceeds maximum byte budget'), { code: 'IPC_PROTOCOL_ERROR' });
  }
  return JSON.parse(serialized);
}

function parseIpcMessage(raw) {
  let msg = raw;
  if (typeof raw === 'string') {
    if (Buffer.byteLength(raw, 'utf8') > MAX_IPC_PAYLOAD_BYTES) {
      throw Object.assign(new Error('Raw IPC string exceeds maximum byte budget'), { code: 'IPC_PROTOCOL_ERROR' });
    }
    try {
      msg = JSON.parse(raw);
    } catch (err) {
      throw Object.assign(new Error('Failed to parse IPC JSON'), { code: 'IPC_PROTOCOL_ERROR', cause: err });
    }
  }
  validateIpcEnvelope(msg);
  if (readReportDiagnosticProperty(msg, 'type') === 'error') msg = inspectReceivedError(msg);
  if (Buffer.byteLength(JSON.stringify(msg), 'utf8') > MAX_IPC_PAYLOAD_BYTES) {
    throw Object.assign(new Error('IPC object exceeds maximum byte budget'), { code: 'IPC_PROTOCOL_ERROR' });
  }
  return normalizeErrorEnvelope(msg);
}

module.exports = {
  MAX_IPC_PAYLOAD_BYTES,
  sanitizeErrorCode,
  sanitizeErrorMessage,
  validateIpcEnvelope,
  serializeIpcMessage,
  parseIpcMessage
};
