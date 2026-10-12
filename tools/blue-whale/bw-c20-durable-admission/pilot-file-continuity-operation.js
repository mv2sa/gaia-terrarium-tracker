'use strict';

const { deepCloneAndFreeze } = require('./pilot-component-cut');

function validateTransactionId(transactionId) {
  if (typeof transactionId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(transactionId)) {
    throw new TypeError(`Invalid transactionId: must match ^[a-zA-Z0-9_-]{1,128}$`);
  }
}

function createContinuityOperationRegistry() {
  const operations = new WeakMap();
  async function execute({ cohort, transactionId, events }, callback) {
    const operation = Object.freeze({ kind: 'native-continuity-operation' });
    operations.set(operation, Object.freeze({ cohort, transactionId, events: deepCloneAndFreeze(events) }));
    try { return await callback(operation); }
    finally { operations.delete(operation); }
  }
  function lookup(operation) {
    const record = operation && operations.get(operation);
    if (!record) throw new Error('Continuity operation was not issued by the genuine cohort');
    return record;
  }
  return Object.freeze({ execute, lookup });
}

module.exports = { createContinuityOperationRegistry, validateTransactionId };
