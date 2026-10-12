'use strict';

function captureObservationRequest(record) {
  const snapshot = JSON.parse(JSON.stringify(record));
  function freeze(value) {
    if (value === null || typeof value !== 'object') return value;
    for (const child of Object.values(value)) freeze(child);
    return Object.freeze(value);
  }
  return freeze(snapshot);
}

function createObservationOperationRegistry() {
  const operations = new WeakMap();
  async function execute({ cohort, transactionId, events }, callback) {
    const operation = Object.freeze({ kind: 'native-observation-operation' });
    operations.set(operation, Object.freeze({ cohort, transactionId, events: captureObservationRequest(events) }));
    try { return await callback(operation); }
    finally { operations.delete(operation); }
  }
  function lookup(operation) {
    const record = operation && operations.get(operation);
    if (!record) throw new Error('Observation operation was not issued by this native cohort');
    return record;
  }
  return Object.freeze({ execute, lookup });
}

function sanitizeObservationLockOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new TypeError('Observation lock options must be an object');
  const approved = new Set(['timeoutMs', 'retryBaseMs', 'retryMaxMs']);
  const safe = {};
  for (const [key, value] of Object.entries(options)) {
    if (!approved.has(key) || !Number.isFinite(value) || value < 0) {
      throw new Error('Unsupported native observation lock override');
    }
    safe[key] = value;
  }
  return Object.freeze(safe);
}

module.exports = { captureObservationRequest, createObservationOperationRegistry, sanitizeObservationLockOptions };
