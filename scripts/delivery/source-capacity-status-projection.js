'use strict';

const { NATIVE_LIMIT, JOURNAL_LIMIT, PROTECTED_TAIL, WARNING_FREE, RELEASE_START, STAGE_RUNWAY, requiredSourceCapacity } =
  require('./source-capacity-policy');

const required = Object.freeze({ ...Object.fromEntries(Object.keys(STAGE_RUNWAY).map(stage =>
  [stage, requiredSourceCapacity(stage)])), releaseStart: RELEASE_START });

function ownRecord(value, names) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== names.length) return null;
  const result = {};
  for (const name of names) {
    const descriptor = Object.getOwnPropertyDescriptor(value, name);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) return null;
    result[name] = descriptor.value;
  }
  return result;
}

function counts(value, limit, fields) {
  const record = ownRecord(value, ['limit', ...fields]);
  if (!record || record.limit !== limit || fields.some(field =>
    !Number.isSafeInteger(record[field]) || record[field] < 0 || record[field] > record.limit)) return null;
  return record;
}

// Non-authorizing observation. Do not copy unknown properties, record IDs,
// paths, caller labels, or a possibly stale admission result into status.
function projectSourceCapacity(value) {
  const unknown = { state: 'unknown', protectedTail: PROTECTED_TAIL, required };
  try {
    const record = ownRecord(value, ['state', 'native', 'journal']);
    if (record?.state !== 'known') return unknown;
    const n = counts(record.native, NATIVE_LIMIT, ['live', 'pending']);
    const j = counts(record.journal, JOURNAL_LIMIT, ['operations', 'pending', 'observations', 'recoveryIntents']);
    if (!n || !j) return unknown;
    const nativeFree = Math.max(0, n.limit - n.live - n.pending);
    const journalFree = j.limit - Math.max(j.operations, j.pending);
    const free = Math.min(nativeFree, journalFree);
    return { state: 'known', protectedTail: PROTECTED_TAIL, required,
      native: { ...n, free: nativeFree }, journal: { ...j, free: journalFree },
      canStartRelease: free >= RELEASE_START, nearLimit: free <= WARNING_FREE };
  } catch (_) { return unknown; }
}

module.exports = { projectSourceCapacity };
