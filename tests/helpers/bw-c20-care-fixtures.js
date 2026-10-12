'use strict';

// Bounded Phase 2A care test helper. It re-exports the genuine enrollment
// fixture (real authority, real DB fixture, care-enabled file fixture with a
// pre-enrollment native ledger, genuine trusted seed and public enrollment) and
// small read helpers. It never fabricates owners, witnesses, receipts or a
// native writer.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createEnrolledCareFixture } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-care-fixtures');
const { createCareHistoryStore } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-care-history');

const UUID = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const sha256Hex = buf => crypto.createHash('sha256').update(buf).digest('hex');

function scopeKeyFor(terrariumId, ledgerPath) {
  return `${terrariumId}__${sha256Hex(Buffer.from(ledgerPath, 'utf8'))}`;
}

function careBody({ operationId, contextEpoch, value = '520', unit = 'g', date = '2026-10-02', note }) {
  return {
    operation_id: operationId,
    context_epoch: contextEpoch,
    source_value: value,
    source_unit: unit,
    measured_date: date,
    ...(note === undefined ? {} : { note })
  };
}

function historyStoreFor(fixture) {
  return createCareHistoryStore({ root: path.join(fixture.authorityRoot, 'care-history') });
}

module.exports = {
  createEnrolledCareFixture,
  createCareHistoryStore,
  historyStoreFor,
  scopeKeyFor,
  careBody,
  UUID,
  sha256Hex
};
