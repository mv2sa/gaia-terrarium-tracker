'use strict';

const { createHash } = require('crypto');
const { captureTimestamp } = require('./upload-capture-time');

const DEFAULTS = Object.freeze({ maxRecords: 100000, maxEntries: 100000,
  maxLineBytes: 1024 * 1024, maxLogBytes: 256 * 1024 * 1024,
  maxMapEntries: 100000, maxMapBytes: 64 * 1024 * 1024, maxScanMs: 30000, batchSize: 128 });

function sourceFailure(code) {
  return Object.assign(new Error('Timeline source unavailable.'), { code, status: 503 });
}

function sourceLimits(limits = {}) {
  const result = { ...DEFAULTS, ...limits };
  for (const key of Object.keys(result)) {
    if (!Object.hasOwn(DEFAULTS, key) || !Number.isSafeInteger(result[key]) ||
        result[key] < 1 || result[key] > DEFAULTS[key]) throw sourceFailure('TIMELINE_SOURCE_INVALID_LIMITS');
  }
  return result;
}

function validDate(date) {
  return typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) &&
    captureTimestamp(`${date}T00:00:00Z`) !== null;
}

function assertScope(scope, path) {
  if (!scope || typeof scope.key !== 'string' || !scope.key ||
      !(typeof scope.generation === 'string' || Number.isSafeInteger(scope.generation)) ||
      typeof scope.terrariumId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(scope.terrariumId) ||
      !scope.tPaths || scope.tPaths.terrarium?.id !== scope.terrariumId ||
      !['photosDir', 'observationsDir'].every(key => typeof scope.tPaths[key] === 'string' && path.isAbsolute(scope.tPaths[key]))) {
    throw sourceFailure('TIMELINE_SOURCE_INVALID_SCOPE');
  }
}

function stableId(scope, type, identity, orderingIdentity) {
  // The index's final key is id. Put a stable source-relative discriminator first
  // so tied timestamps do not reshuffle when a workspace is rebuilt. Only hashes
  // are public; the suffix still binds the full identity and trusted generation.
  const order = createHash('sha256').update(JSON.stringify([type, orderingIdentity])).digest('hex');
  const binding = createHash('sha256').update(JSON.stringify([scope.key, scope.generation,
    scope.terrariumId, identity])).digest('hex');
  return `${type}:${order}:${binding}`;
}

function fileIdentity(stat) {
  return Object.fromEntries(['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].map(key => [key, stat[key]]));
}

function storageTime(ms) {
  return typeof ms === 'number' && Number.isFinite(ms) && Math.abs(ms) <= 8640000000000000
    ? { at: new Date(ms).toISOString(), basis: 'filesystem_mtime', precision: 'instant' }
    : { at: null, basis: 'filesystem_mtime', precision: 'unknown' };
}

function instantMetadata(at, basis, timezone) {
  if (!at) return { date: null, sortTime: null, time: { at: null, basis: 'unknown', precision: 'unknown' } };
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(at));
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return { date: `${values.year}-${values.month}-${values.day}`,
    sortTime: Number(values.hour) * 3600 + Number(values.minute) * 60 + Number(values.second),
    time: { at, basis, precision: 'instant' } };
}

function createBudget(limits, now, signal) {
  const started = now();
  const counts = {};
  return async function spend(key, amount = 1) {
    if (signal?.aborted) throw sourceFailure('TIMELINE_SOURCE_CANCELLED');
    counts[key] = (counts[key] || 0) + amount;
    if (counts[key] > limits[key] || now() - started > limits.maxScanMs) throw sourceFailure('TIMELINE_SOURCE_LIMIT');
    if (counts[key] % limits.batchSize === 0) await new Promise(resolve => setImmediate(resolve));
  };
}

module.exports = { sourceFailure, sourceLimits, validDate, assertScope, stableId,
  fileIdentity, storageTime, instantMetadata, createBudget };
