'use strict';

// Tools-fixture composition of the real native resident-length service. This
// provides native generated history only; it does not bind authority or claim v8.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { withFileMutationLock } = require('../../../lib/fs-mutation-lock');
const { createResidentLengthsService } = require('../../../lib/services/resident-lengths');
const { createCareScope } = require('./pilot-component-bootstrap-care');

function lengthLedgerPath({ roots, terrariumId } = {}) {
  if (!roots?.N || typeof terrariumId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(terrariumId)) {
    throw new TypeError('Exact native length ledger scope is required');
  }
  return path.join(roots.N, terrariumId, 'care', 'resident-lengths.jsonl');
}

function createLengthService({
  fs: fsImpl = fs,
  lock,
  scope,
  now = () => new Date(),
  crypto: cryptoImpl = crypto,
  path: pathImpl = path
} = {}) {
  if (!scope || typeof scope.loadAuthority !== 'function' || typeof scope.assertRepairClearLocked !== 'function') {
    throw new TypeError('Real lifecycle care scope is required for native length service');
  }
  return createResidentLengthsService({
    fs: fsImpl,
    path: pathImpl,
    crypto: cryptoImpl,
    now,
    lock,
    loadAuthority: scope.loadAuthority,
    assertRepairClearLocked: scope.assertRepairClearLocked,
    resolveScope: scope.resolveScope,
    authorize: scope.authorize,
    restoreBlocked: scope.restoreBlocked,
    withDemoFence: scope.withDemoFence,
    installationTimezone: scope.installationTimezone
  });
}

async function generateInitialLengthLedger({
  roots, terrariumId, residentId, events,
  timezone = 'Etc/UTC', now = () => new Date()
} = {}) {
  if (!Array.isArray(events) || !events.length) {
    throw new TypeError('generateInitialLengthLedger requires at least one native event');
  }
  const ledgerPath = lengthLedgerPath({ roots, terrariumId });
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true, mode: 0o700 });
  const scope = createCareScope({ roots, terrariumId, timezone });
  const lockPath = `${path.join(roots.N, terrariumId, 'enclosure_baseline.json')}.mutation-lock`;
  const lock = (requestedLock, work) => {
    if (requestedLock !== lockPath) throw new Error('Initial native length generation requested an unexpected baseline lock');
    return work();
  };
  const service = createLengthService({ fs, lock, scope, now });
  for (const event of events) {
    await withFileMutationLock(lockPath, () => service.record({
      recordId: event.corrects ?? null,
      body: {
        operation_id: event.operation_id,
        context_epoch: event.context_epoch,
        measurement_type: event.measurement_type,
        measurement_label: event.measurement_label ?? null,
        source_value: event.source_value,
        source_unit: event.source_unit,
        measured_date: event.measured_date,
        ...(event.note === undefined ? {} : { note: event.note })
      },
      query: { terrarium: terrariumId, resident_id: residentId },
      request: Object.freeze({ generated: 'pilot-fixture' })
    }), { fsImpl: fs });
  }
  return fs.readFileSync(ledgerPath);
}

module.exports = { lengthLedgerPath, createLengthService, generateInitialLengthLedger };
