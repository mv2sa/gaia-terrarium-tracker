'use strict';

// Derive operation ownership only from byte buffers returned by the verified
// protected care-history chain and the native family readers. This is deliberately
// an uncached index: every admission rebuilds it from the currently verified tip.

const { readWeightEvents } = require('../../../lib/resident-weight-ledger');
const { readLengthEvents } = require('../../../lib/resident-length-ledger');

function conflict(operationId) {
  const error = new Error(`CARE_AUTHORITY: CARE_OPERATION_ID_CONFLICT (${operationId})`);
  error.code = 'CARE_AUTHORITY_REFUSED';
  error.reason = 'CARE_OPERATION_ID_CONFLICT';
  return error;
}

function parsedEvents(family, bytes) {
  if (!Buffer.isBuffer(bytes)) throw new TypeError('Verified care history bytes are required');
  return family === 'weight' ? readWeightEvents(bytes).events : readLengthEvents(bytes).events;
}

function collectOwners(familyBytes, onRead = null) {
  const owners = new Map();
  for (const family of ['weight', 'length']) {
    const bytes = familyBytes[family];
    if (!Buffer.isBuffer(bytes)) continue;
    if (onRead) onRead(family, bytes.length);
    for (const event of parsedEvents(family, bytes)) {
      const existing = owners.get(event.record_id);
      if (existing && existing !== family) throw conflict(event.record_id);
      owners.set(event.record_id, family);
    }
  }
  return owners;
}

function assertDistinctSeedIds(familyBytes, onRead = null) {
  collectOwners(familyBytes, onRead);
  return true;
}

function recordReadCost(costs, family, bytes) {
  const ledger = costs?.ledgers?.[family];
  if (!ledger) return;
  ledger.operationIdReads ||= { count: 0, bytes: 0 };
  ledger.operationIdReads.count += 1;
  ledger.operationIdReads.bytes += bytes;
}

function assertDistinctCareSeedProjections({ projections, terrariumId, costs = null, onRead = null } = {}) {
  if (!Array.isArray(projections) || typeof terrariumId !== 'string') {
    throw Object.assign(new Error('Verified native care seed projections are required'), {
      code: 'SOURCE_CONTRACT_MISMATCH'
    });
  }
  const families = {};
  for (const [family, filename] of [['weight', 'resident-weights.jsonl'], ['length', 'resident-lengths.jsonl']]) {
    const relativePath = `${terrariumId}/care/${filename}`;
    const projection = projections.find(item => item.root === 'N' && item.path === relativePath && item.category === 'care');
    if (!projection || typeof projection.bytes !== 'string') {
      throw Object.assign(new Error(`Verified seed lacks native ${family} ledger bytes`), {
        code: 'SOURCE_CONTRACT_MISMATCH'
      });
    }
    families[family] = Buffer.from(projection.bytes, 'base64');
    if (families[family].toString('base64') !== projection.bytes) {
      throw Object.assign(new Error(`Verified seed has noncanonical native ${family} ledger bytes`), {
        code: 'SOURCE_CONTRACT_MISMATCH'
      });
    }
  }
  return assertDistinctSeedIds(families, onRead || ((family, bytes) => recordReadCost(costs, family, bytes)));
}

function ownersFromVerifiedHistories(histories, onRead = null) {
  const familyBytes = {};
  for (const family of ['weight', 'length']) {
    const chain = histories[family]?.chain;
    if (chain) familyBytes[family] = chain.bytes;
  }
  return collectOwners(familyBytes, onRead);
}

function assertVerifiedHistoriesOperationAvailable({ histories, operationId, family = null, costs } = {}) {
  const owners = ownersFromVerifiedHistories(histories, (ledgerFamily, bytes) => {
    const ledger = costs?.ledgers?.[ledgerFamily];
    if (!ledger) return;
    ledger.operationIdReads ||= { count: 0, bytes: 0 };
    ledger.operationIdReads.count += 1;
    ledger.operationIdReads.bytes += bytes;
  });
  return assertOperationAvailable(owners, operationId, family);
}

function assertOperationAvailable(owners, operationId, family = null) {
  if (typeof operationId !== 'string' || !operationId) throw new TypeError('Operation ID is required');
  const owner = owners.get(operationId);
  if (owner && (family === null || owner !== family)) throw conflict(operationId);
  return true;
}

function createAuthorityApi({ isBound, protocol, requiresBinding } = {}) {
  if (typeof isBound !== 'function' || typeof protocol !== 'function' || typeof requiresBinding !== 'function') {
    throw new TypeError('Private care operation-ID authority bindings are required');
  }
  return Object.freeze({
    assertCareAppendSourceTransactionsClear: cohort => isBound(cohort)
      ? protocol().assertSourcePair(cohort) : true,
    assertCareOperationIdAvailable: (cohort, operationId, ticket = null) => (isBound(cohort) || requiresBinding(cohort))
      ? protocol().assertOperationIdAvailable(cohort, operationId, ticket) : Promise.resolve(true)
  });
}

module.exports = {
  assertDistinctSeedIds, assertDistinctCareSeedProjections, ownersFromVerifiedHistories,
  assertVerifiedHistoriesOperationAvailable, recordReadCost,
  assertOperationAvailable, createAuthorityApi, conflict
};
