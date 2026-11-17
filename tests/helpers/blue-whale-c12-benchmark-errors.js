'use strict';

const CODES = new Set(['C12_PLAN_INVALID', 'C12_PLAN_PRIVATE_FILE_REQUIRED', 'C12_PLAN_UNREADABLE',
  'C12_FLAGS_INVALID', 'C12_OPTIONS_INVALID', 'C12_PARENT_UNTRUSTED', 'C12_RUN_ROOT_EXISTS',
  'C12_ROOT_CHANGED', 'C12_CLEANUP_UNCERTAIN', 'C12_MEMORY_RESERVE', 'C12_CAPACITY_INSUFFICIENT',
  'C12_CAPACITY_UNKNOWN', 'C12_ALLOCATION_LIMIT', 'C12_OVERALL_DEADLINE', 'C12_IDENTITY_UNKNOWN',
  'C12_IDENTITY_CHANGED', 'C12_REPORT_FAILED', 'C12_SOURCE_ENVELOPE', 'C12_SOURCE_MISMATCH',
  'C12_NATIVE_ID_INVALID', 'C12_MEASUREMENT_INVALID', 'C12_LISTING_FAILED', 'C12_READBACK_MISMATCH',
  'C12_RESTORE_SOURCE_READ', 'C12_CALIBRATION_FAILED', 'C12_EXECUTION_INCOMPLETE', 'C12_PROFILE_FAILED',
  'C12_SOURCE_FAILED', 'C12_MEASUREMENT_FAILED', 'C12_INSPECTION_FAILED', 'C12_TRACE_FAILED']);

function safeCode(error, fallback = 'C12_PROFILE_FAILED') {
  let value;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(Object(error), 'code');
    if (descriptor && Object.hasOwn(descriptor, 'value')) value = descriptor.value;
  } catch (_) { /* A foreign getter or proxy is not diagnostic evidence. */ }
  if (CODES.has(value)) return value;
  if (typeof value === 'string') {
    for (const prefix of ['SOURCE', 'MEASUREMENT', 'INSPECTION', 'TRACE']) {
      if (value.startsWith(`C12_${prefix}_`)) return `C12_${prefix}_FAILED`;
    }
  }
  return fallback;
}
function fail(code) {
  const fixed = CODES.has(code) ? code : 'C12_PROFILE_FAILED';
  return Object.assign(new Error(fixed), { code: fixed });
}
function reconstruct(error, fallback) {
  const result = fail(safeCode(error, fallback));
  try {
    const descriptor = Object.getOwnPropertyDescriptor(Object(error), 'cleanupUncertain');
    if (descriptor && Object.hasOwn(descriptor, 'value') && descriptor.value === true) result.cleanupUncertain = true;
  } catch (_) { /* Unknown cleanup is never projected from an accessor. */ }
  return result;
}

module.exports = { safeCode, fail, reconstruct };
