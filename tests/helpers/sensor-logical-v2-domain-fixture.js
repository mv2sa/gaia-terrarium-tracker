'use strict';

const Database = require('better-sqlite3');
const crypto = require('crypto');
const { v7Database } = require('./sensor-authority-v8-fixture');
const { migrateV7ToV8 } = require('../../lib/sensor-authority-schema-v8');
const { migrateV8ToV9 } = require('../../lib/sensor-authority-schema-v9');
const { migrateV9ToV10 } = require('../../scripts/sensor-authority-v10-offline-migration');
const {
  canonicalCompanionArchiveV2,
  canonicalBytes,
  sha256,
  importOperationId,
  canonicalImportRecoveryMetadata
} = require('../../lib/sensor-logical-series-v2-canonical');
const { canonicalPurposeRequest } = require('../../lib/sensor-authority-schema-v10');

function createV10Db({ active = true } = {}) {
  const db = v7Database({ active });
  migrateV7ToV8(db);
  migrateV8ToV9(db);
  migrateV9ToV10(db);
  return db;
}

function entry(payload) {
  return { ...payload, entry_sha256: sha256(canonicalBytes(payload)) };
}

function opUuid(seed) {
  const hex = crypto.createHash('sha256').update(String(seed)).digest('hex').slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

// Build a canonical V2 companion document from a compact series specification.
//
// seriesSpecs: array of:
//   { series_id, terrarium_id, recorded_label, created_at_ms, status,
//     names: [name@v1, name@v2, ...], purposes: [purpose@v1, ...],
//     name_no_change: [operation_id seeds], purpose_no_change: [{seed, version, purpose}] }
//
// memberships: array of { series_id, producer_id, terrarium_id, recorded_label, reason, linked_at_ms }
function buildV2Document({ seriesSpecs = [], memberships = [], generatedAt = 1700000000000 } = {}) {
  const series = [];
  const nameEvents = [];
  const renameRequests = [];
  const nameReservations = [];
  const purposeEvents = [];
  const purposeRequests = [];

  for (const spec of seriesSpecs) {
    const names = spec.names || [spec.name];
    const purposes = spec.purposes || [spec.purpose];
    const nameVersion = names.length;
    const purposeVersion = purposes.length;
    const sid = spec.series_id;

    series.push(entry({
      series_id: sid,
      terrarium_id: spec.terrarium_id,
      recorded_label: spec.recorded_label,
      name: names[names.length - 1],
      purpose: purposes[purposes.length - 1],
      name_version: nameVersion,
      purpose_version: purposeVersion,
      status: spec.status,
      created_at_ms: spec.created_at_ms
    }));

    // Name reservations close the name history exactly.
    for (const name of names) {
      nameReservations.push(entry({
        terrarium_id: spec.terrarium_id,
        name,
        series_id: sid,
        reserved_at_ms: spec.created_at_ms
      }));
    }

    // Name events and rename requests.
    for (let i = 0; i < names.length - 1; i += 1) {
      const operationId = opUuid(`${sid}:name:${i}`);
      const requestSha = sha256(canonicalBytes({
        operation_id: operationId,
        series_id: sid,
        base_name_version: i + 1,
        name: names[i + 1]
      }));
      nameEvents.push(entry({
        event_id: opUuid(`${sid}:name-event:${i}`),
        operation_id: operationId,
        series_id: sid,
        prior_name: names[i],
        new_name: names[i + 1],
        prior_version: i + 1,
        new_version: i + 2,
        request_sha256: requestSha,
        created_at_ms: spec.created_at_ms + i + 1
      }));
      renameRequests.push(entry({
        operation_id: operationId,
        series_id: sid,
        request_sha256: requestSha,
        result: 'renamed',
        name: names[i + 1],
        name_version: i + 2,
        created_at_ms: spec.created_at_ms + i + 1
      }));
    }

    for (const seed of (spec.name_no_change || [])) {
      const operationId = opUuid(seed);
      const name = names[names.length - 1];
      renameRequests.push(entry({
        operation_id: operationId,
        series_id: sid,
        request_sha256: sha256(canonicalBytes({ operation_id: operationId, series_id: sid, base_name_version: nameVersion, name })),
        result: 'no_change',
        name,
        name_version: nameVersion,
        created_at_ms: spec.created_at_ms + 100
      }));
    }

    // Purpose events and requests.
    for (let i = 0; i < purposes.length - 1; i += 1) {
      const operationId = opUuid(`${sid}:purpose:${i}`);
      const req = canonicalPurposeRequest({
        contract_version: 'sensor-logical-purpose-update-v1',
        operation_id: operationId,
        series_id: sid,
        base_purpose_version: i + 1,
        purpose: purposes[i + 1]
      }, { allowWhitespaceOnly: true });
      purposeRequests.push(entry({
        operation_id: operationId,
        series_id: sid,
        base_purpose_version: i + 1,
        purpose: purposes[i + 1],
        request_sha256: req.sha256,
        result: 'updated',
        purpose_version: i + 2,
        created_at_ms: spec.created_at_ms + 200 + i
      }));
      purposeEvents.push(entry({
        event_id: opUuid(`${sid}:purpose-event:${i}`),
        operation_id: operationId,
        series_id: sid,
        prior_purpose: purposes[i],
        new_purpose: purposes[i + 1],
        prior_version: i + 1,
        new_version: i + 2,
        request_sha256: req.sha256,
        created_at_ms: spec.created_at_ms + 200 + i
      }));
    }

    for (const nc of (spec.purpose_no_change || [])) {
      const operationId = opUuid(nc.seed);
      const req = canonicalPurposeRequest({
        contract_version: 'sensor-logical-purpose-update-v1',
        operation_id: operationId,
        series_id: sid,
        base_purpose_version: nc.version,
        purpose: nc.purpose
      }, { allowWhitespaceOnly: true });
      purposeRequests.push(entry({
        operation_id: operationId,
        series_id: sid,
        base_purpose_version: nc.version,
        purpose: nc.purpose,
        request_sha256: req.sha256,
        result: 'no_change',
        purpose_version: nc.version,
        created_at_ms: spec.created_at_ms + 300
      }));
    }
  }

  const memberEntries = memberships.map(m => entry({
    series_id: m.series_id,
    producer_id: m.producer_id,
    terrarium_id: m.terrarium_id,
    recorded_label: m.recorded_label,
    reason: m.reason,
    linked_at_ms: m.linked_at_ms
  }));

  series.sort((a, b) => Buffer.compare(Buffer.from(a.series_id), Buffer.from(b.series_id)));
  nameEvents.sort((a, b) => Buffer.compare(Buffer.from(a.series_id), Buffer.from(b.series_id)) || (a.new_version - b.new_version) || Buffer.compare(Buffer.from(a.event_id), Buffer.from(b.event_id)));
  renameRequests.sort((a, b) => Buffer.compare(Buffer.from(a.operation_id), Buffer.from(b.operation_id)));
  purposeEvents.sort((a, b) => Buffer.compare(Buffer.from(a.series_id), Buffer.from(b.series_id)) || (a.new_version - b.new_version) || Buffer.compare(Buffer.from(a.event_id), Buffer.from(b.event_id)));
  purposeRequests.sort((a, b) => Buffer.compare(Buffer.from(a.operation_id), Buffer.from(b.operation_id)));
  nameReservations.sort((a, b) => Buffer.compare(Buffer.from(a.terrarium_id), Buffer.from(b.terrarium_id)) || Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
  memberEntries.sort((a, b) => Buffer.compare(Buffer.from(a.series_id), Buffer.from(b.series_id)) || Buffer.compare(Buffer.from(a.producer_id), Buffer.from(b.producer_id)));

  const payload = {
    format: 'gaia-sensor-logical-series',
    version: 2,
    generated_at: new Date(generatedAt).toISOString(),
    source_schema: 10,
    series,
    name_events: nameEvents,
    rename_requests: renameRequests,
    purpose_events: purposeEvents,
    purpose_requests: purposeRequests,
    name_reservations: nameReservations,
    memberships: memberEntries
  };
  const docSha = sha256(canonicalBytes(payload));
  return canonicalCompanionArchiveV2({ ...payload, document_sha256: docSha });
}

function heldCoordinator(db, document, archiveVersion = 2) {
  const operationId = importOperationId(document.document_sha256);
  const meta = canonicalImportRecoveryMetadata({
    contract_version: 'sensor-logical-series-companion-import-coordinator-v1',
    operation_id: operationId,
    document_sha256: document.document_sha256,
    archive_version: archiveVersion
  });
  db.prepare('DELETE FROM sensor_writer_coordinator WHERE singleton=1').run();
  db.prepare('INSERT INTO sensor_writer_coordinator (singleton, operation_id, owner, type, scope, phase, started_at_ms, heartbeat_at_ms, recovery_metadata) VALUES (1,?,?,?,?,?,?,?,?)').run(
    operationId,
    'v10-logical-series-companion-import',
    'import',
    'all',
    'held',
    1,
    1,
    meta.bytes.toString('utf8')
  );
  return operationId;
}

module.exports = {
  createV10Db,
  buildV2Document,
  heldCoordinator,
  opUuid,
  entry
};
