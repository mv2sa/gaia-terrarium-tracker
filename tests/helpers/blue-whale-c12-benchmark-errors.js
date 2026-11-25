'use strict';

const CODES = new Set(['C12_PLAN_INVALID', 'C12_PLAN_PRIVATE_FILE_REQUIRED', 'C12_PLAN_UNREADABLE',
  'C12_FLAGS_INVALID', 'C12_OPTIONS_INVALID', 'C12_PARENT_UNTRUSTED', 'C12_RUN_ROOT_EXISTS',
  'C12_ROOT_CHANGED', 'C12_CLEANUP_UNCERTAIN', 'C12_MEMORY_RESERVE', 'C12_CAPACITY_INSUFFICIENT',
  'C12_CAPACITY_UNKNOWN', 'C12_ALLOCATION_LIMIT', 'C12_OVERALL_DEADLINE', 'C12_IDENTITY_UNKNOWN',
  'C12_IDENTITY_CHANGED', 'C12_REPORT_FAILED', 'C12_SOURCE_ENVELOPE', 'C12_SOURCE_MISMATCH',
  'C12_NATIVE_ID_INVALID', 'C12_MEASUREMENT_INVALID', 'C12_LISTING_FAILED', 'C12_READBACK_MISMATCH',
  'C12_RESTORE_SOURCE_READ', 'C12_CALIBRATION_FAILED', 'C12_EXECUTION_INCOMPLETE', 'C12_PROFILE_FAILED',
  'C12_SOURCE_FAILED', 'C12_MEASUREMENT_FAILED', 'C12_INSPECTION_FAILED', 'C12_TRACE_FAILED']);

const capacityReasons = new WeakMap();
function ownData(value, key) {
  if ((typeof value !== 'object' || value === null) && typeof value !== 'function') return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
}
function boundedItems(value) {
  if (!Array.isArray(value)) return null;
  const count = ownData(value, 'length');
  if (!Number.isInteger(count) || count < 0 || count > 2) return null;
  return Array.from({ length: count }, (_, index) => ownData(value, String(index)));
}
function validReading(value) {
  return typeof value === 'string' && value.length <= 40 && /^(0|[1-9][0-9]*)$/.test(value);
}
function verifiedReading(member, poolId) {
  if (!(ownData(member, 'pool_id') === poolId &&
    ownData(member, 'status') === 'sufficient' && ownData(member, 'process_identity') === 'non_root' &&
    ownData(member, 'filesystem_grouping') === 'pooled' &&
    ownData(member, 'filesystem_identity') === 'verified_directory' &&
    ownData(member, 'measurement_state') === 'verified' && ownData(member, 'target_state') === 'ready' &&
    ownData(member, 'destination_ready') === true && ownData(member, 'provisional') === false &&
    ownData(member, 'demand_complete') === true)) return null;
  const reading = ownData(member, 'available_bytes');
  return validReading(reading) ? reading : null;
}
function verifiedDivergence(assessment, status, pools, members) {
  if (status !== 'advisory' || ownData(assessment, 'status') !== 'advisory' ||
      ownData(assessment, 'process_identity') !== 'non_root' || !pools || pools.length !== 1 ||
      !members || members.length !== 2) return false;
  const pool = pools[0];
  const id = ownData(pool, 'id');
  const roles = boundedItems(ownData(pool, 'members'));
  if (id !== 'pool-1' || ownData(pool, 'status') !== 'advisory' ||
      ownData(pool, 'filesystem_identity') !== 'verified_common_device' ||
      ownData(pool, 'process_identity') !== 'non_root' ||
      ownData(pool, 'capacity_readings') !== 'divergent' || ownData(pool, 'available_bytes') !== null ||
      ownData(pool, 'provisional_members_excluded') !== false || ownData(pool, 'demand_complete') !== true ||
      !roles || roles.length !== 2 ||
      !((roles[0] === 'ssd' && roles[1] === 'archive') || (roles[0] === 'archive' && roles[1] === 'ssd'))) return false;
  const firstId = ownData(members[0], 'id'), secondId = ownData(members[1], 'id');
  if (!((firstId === 'ssd' && secondId === 'archive') || (firstId === 'archive' && secondId === 'ssd'))) return false;
  const first = verifiedReading(members[0], id), second = verifiedReading(members[1], id);
  return first !== null && second !== null && first !== second;
}
function capacityFailure(assessment, status) {
  const code = status === 'insufficient' ? 'C12_CAPACITY_INSUFFICIENT' : 'C12_CAPACITY_UNKNOWN';
  const error = fail(code);
  let reason = status === 'insufficient' ? 'INSUFFICIENT_CAPACITY' : 'INCONCLUSIVE';
  if (status !== 'insufficient') {
    try {
      const pools = boundedItems(ownData(assessment, 'pools'));
      const members = boundedItems(ownData(assessment, 'members'));
      const advertised = pools && pools.some(pool => ownData(pool, 'capacity_readings') === 'divergent');
      if (advertised) {
        if (verifiedDivergence(assessment, status, pools, members)) reason = 'DIVERGENT_POOL_READS';
      } else if (pools && members) {
        for (const member of members) {
          if (['changed', 'unverified', 'unavailable'].includes(ownData(member, 'measurement_state')) ||
              ownData(member, 'filesystem_identity') === 'unverified' ||
              ownData(member, 'available_bytes') === null) {
            reason = 'UNVERIFIED_OBSERVATION';
          }
        }
      }
    } catch (_) { reason = 'INCONCLUSIVE'; }
  }
  capacityReasons.set(error, { code, reason });
  return error;
}
function takeCapacityReason(error, code) {
  if ((typeof error !== 'object' || error === null) && typeof error !== 'function') return undefined;
  const entry = capacityReasons.get(error);
  capacityReasons.delete(error);
  return entry && code === entry.code ? entry.reason : undefined;
}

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

module.exports = { safeCode, fail, reconstruct, capacityFailure, takeCapacityReason };
