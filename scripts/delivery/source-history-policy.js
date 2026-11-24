'use strict';

const DEFAULT_SOURCE_HISTORY_DAYS = 90;
const DAY_MS = 86400000;
const HEX16 = /^[0-9a-f]{16}$/;
const ORDINARY_ACCEPTANCE_KEYS = Object.freeze(['candidateTree', 'comparisonBase', 'fingerprint', 'runId']);

function isOrdinarySourceHistoryAcceptance(value) {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value) ||
        Object.getPrototypeOf(value) !== Object.prototype) return false;
    const keys = Reflect.ownKeys(value);
    if (keys.length !== ORDINARY_ACCEPTANCE_KEYS.length ||
        keys.some(key => typeof key !== 'string' || !ORDINARY_ACCEPTANCE_KEYS.includes(key))) return false;
    return ORDINARY_ACCEPTANCE_KEYS.every(key => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return descriptor?.enumerable === true && Object.hasOwn(descriptor, 'value') &&
        typeof descriptor.value === 'string' && descriptor.value.length > 0;
    });
  } catch (_) { return false; }
}

function exactKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).length === keys.length &&
    Object.keys(value).every(key => keys.includes(key));
}

function safeTime(value) { return Number.isSafeInteger(value) && value >= 0; }

function historyExpiry(evidence = {}, nowMs, retentionDays = DEFAULT_SOURCE_HISTORY_DAYS) {
  const unknown = () => Object.freeze({ state: 'unknown', expiresAtMs: null });
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return unknown();
  const { settledAtMs, adoptedAtMs } = evidence;
  if (!safeTime(nowMs) || !Number.isSafeInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) return unknown();
  const settledProvided = settledAtMs !== null && settledAtMs !== undefined;
  const adoptedProvided = adoptedAtMs !== null && adoptedAtMs !== undefined;
  if (settledProvided && !safeTime(settledAtMs) || adoptedProvided && !safeTime(adoptedAtMs)) return unknown();
  if (adoptedProvided && (adoptedAtMs > nowMs || settledProvided && adoptedAtMs < settledAtMs)) return unknown();
  const start = settledProvided ? settledAtMs : adoptedProvided ? adoptedAtMs : null;
  if (start === null || start > nowMs) return unknown();
  const expiresAtMs = start + retentionDays * DAY_MS;
  if (!Number.isSafeInteger(expiresAtMs)) return unknown();
  return Object.freeze({ state: nowMs >= expiresAtMs ? 'due' : 'retained', expiresAtMs });
}

function nextSourceHistoryId(cursor) {
  if (!exactKeys(cursor, ['prefix', 'highWater']) || typeof cursor.prefix !== 'string' || typeof cursor.highWater !== 'string' ||
      !HEX16.test(cursor.prefix) || !HEX16.test(cursor.highWater)) {
    throw new Error('Invalid source history cursor.');
  }
  const { prefix, highWater } = cursor;
  const next = BigInt(`0x${highWater}`) + 1n;
  if (next > 0xffffffffffffffffn) throw new Error('Source history ID space exhausted.');
  const nextHex = next.toString(16).padStart(16, '0');
  return Object.freeze({ id: prefix + nextHex, cursor: Object.freeze({ prefix, highWater: nextHex }) });
}

function claimSourceHistoryId(cursor, id) {
  try {
    const next = nextSourceHistoryId(cursor);
    if (id !== next.id) throw new Error();
    return next.cursor;
  } catch (_) {
    throw new Error('Invalid source history ID claim.');
  }
}

function nextSourceHistoryGeneration({ liveMaximum, archivedFloor, predecessorGeneration } = {}) {
  const values = [liveMaximum, archivedFloor];
  if (predecessorGeneration !== undefined) values.push(predecessorGeneration);
  if (!values.every(value => Number.isSafeInteger(value) && value >= 0)) {
    throw new Error('Invalid source history generation.');
  }
  const maximum = Math.max(...values);
  if (predecessorGeneration !== undefined && (predecessorGeneration < 1 || predecessorGeneration !== maximum)) {
    throw new Error('Invalid source history generation.');
  }
  if (maximum >= Number.MAX_SAFE_INTEGER) throw new Error('Source history generation exhausted.');
  return maximum + 1;
}

module.exports = { DEFAULT_SOURCE_HISTORY_DAYS, historyExpiry, nextSourceHistoryId, claimSourceHistoryId,
  nextSourceHistoryGeneration, isOrdinarySourceHistoryAcceptance };
