'use strict';

const TYPES = ['camera', 'upload', 'note'];
const DEFAULTS = Object.freeze({
  maxRecords: 100000, maxBytes: 256 * 1024 * 1024, maxItemBytes: 1024 * 1024,
  maxSnapshots: 16, concurrency: 2, ttlMs: 15 * 60 * 1000,
});

function fault(code, status = 503) {
  return Object.assign(new Error(code), { code, status, timelineFault: true });
}

function response(error) {
  const known = error && error.timelineFault === true;
  return { status: known ? error.status : 503,
    body: { state: 'unavailable', code: known ? error.code : 'TIMELINE_CACHE_UNAVAILABLE' } };
}

function boundedText(value) {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 1024 &&
    !/[\u0000-\u001f\u007f]/u.test(value);
}

function dateNumber(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return NaN;
  const stamp = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0, 10) === value ? stamp / 86400000 : NaN;
}

function normalize(scope, query) {
  if (!scope || !boundedText(scope.key) || !boundedText(scope.terrariumId) ||
      !(boundedText(scope.generation) || Number.isSafeInteger(scope.generation))) {
    throw fault('TIMELINE_INVALID_SCOPE', 400);
  }
  if (!query || !Array.isArray(query.types) || query.types.length > 3 ||
      query.types.some(type => !TYPES.includes(type)) || new Set(query.types).size !== query.types.length ||
      typeof query.undated !== 'boolean' || !Number.isInteger(query.limit) || query.limit < 1 || query.limit > 100) {
    throw fault('TIMELINE_INVALID_QUERY', 400);
  }
  const start = dateNumber(query.start), end = dateNumber(query.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start || end - start > 30) {
    throw fault('TIMELINE_INVALID_QUERY', 400);
  }
  const trusted = Object.freeze({ key: scope.key, generation: scope.generation, terrariumId: scope.terrariumId });
  const normalized = Object.freeze({ start: query.start, end: query.end,
    types: Object.freeze(TYPES.filter(type => query.types.includes(type))), undated: query.undated, limit: query.limit });
  return { scope: trusted, query: normalized, scopeId: JSON.stringify(trusted),
    family: JSON.stringify([trusted.key, trusted.terrariumId]), queryId: JSON.stringify(normalized) };
}

function normalizeLimits(limits = {}) {
  if (!limits || Object.keys(limits).some(key => !Object.hasOwn(DEFAULTS, key))) throw fault('TIMELINE_INVALID_LIMITS', 400);
  const result = { ...DEFAULTS, ...limits };
  for (const key of Object.keys(DEFAULTS)) {
    if (!Number.isSafeInteger(result[key]) || result[key] < 1 || result[key] > DEFAULTS[key]) {
      throw fault('TIMELINE_INVALID_LIMITS', 400);
    }
  }
  return result;
}

function serializeItem(item, type, query, maxItemBytes) {
  const json = JSON.stringify(item);
  if (typeof json !== 'string') throw fault('TIMELINE_INVALID_ITEM');
  if (Buffer.byteLength(json) > maxItemBytes) throw fault('TIMELINE_CAPACITY');
  // Validate the serialized representation too: a custom toJSON must not change identity.
  const value = JSON.parse(json);
  if (!value || !boundedText(value.id) || value.type !== type ||
      !(value.date === null || Number.isFinite(dateNumber(value.date))) ||
      !(value.sortTime === null || (typeof value.sortTime === 'number' && Number.isFinite(value.sortTime)))) {
    throw fault('TIMELINE_INVALID_ITEM');
  }
  if (value.date === null) {
    if (type !== 'upload' || !query.undated) return null;
    return [1, 0, 0, 0, 1, value.id, json];
  }
  if (value.date < query.start || value.date > query.end) return null;
  return [0, -dateNumber(value.date), value.sortTime === null ? 1 : 0,
    value.sortTime === null ? 0 : -value.sortTime, TYPES.indexOf(type), value.id, json];
}

module.exports = { TYPES, fault, response, normalize, normalizeLimits, serializeItem };
