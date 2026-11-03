'use strict';

const MAX_IPC_PAYLOAD_BYTES = 64 * 1024; // 64 KiB cap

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

function validateIpcEnvelope(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    throw Object.assign(new Error('IPC message must be an object'), { code: 'IPC_PROTOCOL_ERROR' });
  }
  if (!Number.isSafeInteger(msg.seq) || msg.seq <= 0) {
    throw Object.assign(new Error('IPC message seq must be a positive integer'), { code: 'IPC_PROTOCOL_ERROR' });
  }
  if (typeof msg.type !== 'string' || !['job', 'progress', 'complete', 'error', 'abort', 'memory'].includes(msg.type)) {
    throw Object.assign(new Error(`Invalid IPC message type: ${msg.type}`), { code: 'IPC_PROTOCOL_ERROR' });
  }
  if (typeof msg.jobId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(msg.jobId)) {
    throw Object.assign(new Error('Invalid IPC jobId'), { code: 'IPC_PROTOCOL_ERROR' });
  }
}

function serializeIpcMessage(msg) {
  validateIpcEnvelope(msg);
  const serialized = JSON.stringify(msg);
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
  if (Buffer.byteLength(JSON.stringify(msg), 'utf8') > MAX_IPC_PAYLOAD_BYTES) {
    throw Object.assign(new Error('IPC object exceeds maximum byte budget'), { code: 'IPC_PROTOCOL_ERROR' });
  }
  return msg;
}

module.exports = {
  MAX_IPC_PAYLOAD_BYTES,
  sanitizeErrorCode,
  sanitizeErrorMessage,
  validateIpcEnvelope,
  serializeIpcMessage,
  parseIpcMessage
};
