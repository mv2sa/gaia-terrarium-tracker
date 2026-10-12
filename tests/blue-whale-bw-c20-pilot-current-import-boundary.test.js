'use strict';

// BW-C20:F current V2 companion-metadata import boundary.
//
// Two SEPARATE evidence paths for the current (V10) logical-series companion
// import API:
//
//   1. POSITIVE — a native rehearsal OUTSIDE the pilot recorder witness. A
//      genuine pristine V10 database (built through the real migration chain)
//      is driven through the actual public `previewLogicalSeriesMetadataV10` /
//      `applyLogicalSeriesMetadataV10` API. This is a native REHEARSAL: it is
//      NOT a recorder transaction and is NOT an F-complete qualification.
//
//   2. REFUSAL — the exact recorder boundary INSIDE the pilot witness. The same
//      canonically valid V2 candidate is handed to the same V10 API while the
//      pilot V11 recorder is active; the API refuses on its schema-version
//      precondition before any transaction, journal or row advance.
//
// The V10 API statically imports `validateV10` and asserts
// `PRAGMA user_version === 10` as its very first step. These tests record that
// observed guard exactly; they do not relax it, proxy PRAGMA/sqlite_master,
// toggle user_version, or add any DML fake-positive.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  canonicalCompanionArchiveV2,
  parseBoundedCompanionDocumentV10,
  importConfirmationCodeV2,
  sha256
} = require('../lib/sensor-logical-series-v2-canonical');
const {
  validateV10,
  canonicalImportApplicationResult
} = require('../lib/sensor-authority-schema-v10');
const { createSensorLogicalSeriesV2Domain } = require('../lib/sensor-logical-series-v2-domain');
const {
  createV10Db,
  buildV2Document,
  heldCoordinator,
  opUuid
} = require('./helpers/sensor-logical-v2-domain-fixture');
const { createPilotDbFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-db-fixtures');

const POSITIVE_TERRARIUM = 'quarantine-9';
const POSITIVE_LABEL = 'ambient-co2';
const PILOT_TERRARIUM = 'archive-wing-3';

// Non-trivial Unicode history: two names and two purposes so the import carries
// real name/purpose event chains, not just a definition row.
const NAME_V1 = '温度センサー';
const NAME_V2 = '温度センサー (校正済)';
const PURPOSE_V1 = 'アンビエント温度';
const PURPOSE_V2 = '相対湿度';

function newSeriesId(seed) {
  return `series-${opUuid(seed)}`;
}

function applyArgs(document) {
  return {
    document: document.value,
    document_sha256: document.sha256,
    confirmation_code: importConfirmationCodeV2(document.sha256)
  };
}

function buildCandidate({ seed, terrariumId, recordedLabel, createdAtMs, withDetachedMembership }) {
  const seriesId = newSeriesId(seed);
  return buildV2Document({
    seriesSpecs: [{
      series_id: seriesId,
      terrarium_id: terrariumId,
      recorded_label: recordedLabel,
      created_at_ms: createdAtMs,
      status: 'detached',
      names: [NAME_V1, NAME_V2],
      purposes: [PURPOSE_V1, PURPOSE_V2]
    }],
    memberships: withDetachedMembership
      ? [{
          series_id: seriesId,
          producer_id: 'ghost-producer-bw-c20',
          terrarium_id: terrariumId,
          recorded_label: recordedLabel,
          reason: 'restore',
          linked_at_ms: createdAtMs
        }]
      : []
  });
}

function schemaFingerprint(db) {
  return db.prepare(
    "SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name"
  ).all();
}

const IMPORT_TABLES = [
  'sensor_logical_series',
  'sensor_logical_name_events',
  'sensor_logical_rename_requests',
  'sensor_logical_purpose_events',
  'sensor_logical_purpose_requests',
  'sensor_logical_name_reservations',
  'sensor_logical_memberships',
  'sensor_logical_import_applications'
];

function importRowCounts(db) {
  const counts = {};
  for (const table of IMPORT_TABLES) {
    counts[table] = db.prepare(`SELECT COUNT(*) c FROM ${table}`).get().c;
  }
  return counts;
}

describe('BW-C20:F current V2 companion metadata import boundary', () => {
  test('positive outside witness: pristine V10 native rehearsal applies a detached Unicode series, proves it, and replays', () => {
    const db = createV10Db();
    try {
      const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 424242 });
      const document = buildCandidate({
        seed: 'bw-c20-current-import-positive',
        terrariumId: POSITIVE_TERRARIUM,
        recordedLabel: POSITIVE_LABEL,
        createdAtMs: 1000,
        withDetachedMembership: true
      });
      const seriesId = document.value.series[0].series_id;

      // Fixture precondition: install the native held maintenance coordinator
      // with canonical recovery metadata. This is the documented fixture
      // precondition, NOT a claim of a full service lease.
      const operationId = heldCoordinator(db, document.value, 2);

      const userVersionBefore = db.pragma('user_version', { simple: true });
      const schemaBefore = schemaFingerprint(db);
      expect(userVersionBefore).toBe(10);

      // Actual native preview through the current public V2 domain API.
      const preview = domain.previewLogicalSeriesMetadataV10(document.value, () => true);
      expect(preview.contract_version).toBe('sensor-logical-series-import-preview-v2');
      expect(preview.result).toBe('changes');
      expect(preview.operation_id).toBe(operationId);
      expect(preview.document_sha256).toBe(document.sha256);
      expect(preview.archive_version).toBe(2);
      expect(preview.confirmation_code).toBe(importConfirmationCodeV2(document.sha256));
      expect(preview.series_add).toBe(1);
      expect(preview.name_events_add).toBe(1);
      expect(preview.rename_requests_add).toBe(1);
      expect(preview.purpose_events_add).toBe(1);
      expect(preview.purpose_requests_add).toBe(1);
      expect(preview.reservations_add).toBe(2);
      expect(preview.memberships_add).toBe(1);
      expect(preview.detached_memberships).toBe(1);

      // Actual native apply. Assertions mirror the observed return fields.
      const applied = domain.applyLogicalSeriesMetadataV10(applyArgs(document), () => true);
      expect(applied.contract_version).toBe('sensor-logical-series-import-v2');
      expect(applied.operation_id).toBe(operationId);
      expect(applied.document_sha256).toBe(document.sha256);
      expect(applied.archive_version).toBe(2);
      expect(applied.result).toBe('applied');
      expect(applied.replayed).toBe(false);
      expect(applied.series_added).toBe(1);
      expect(applied.name_events_added).toBe(1);
      expect(applied.rename_requests_added).toBe(1);
      expect(applied.purpose_events_added).toBe(1);
      expect(applied.purpose_requests_added).toBe(1);
      expect(applied.reservations_added).toBe(2);
      expect(applied.memberships_added).toBe(1);
      expect(applied.detached_memberships).toBe(1);

      // Typed rows: the detached series carries the Unicode history tips.
      const seriesRow = db.prepare('SELECT * FROM sensor_logical_series WHERE series_id=?').get(seriesId);
      expect(seriesRow).toMatchObject({
        terrarium_id: POSITIVE_TERRARIUM,
        recorded_label: POSITIVE_LABEL,
        name: NAME_V2,
        purpose: PURPOSE_V2,
        name_version: 2,
        purpose_version: 2,
        status: 'detached',
        created_at_ms: 1000
      });

      const nameEvent = db.prepare('SELECT * FROM sensor_logical_name_events WHERE series_id=?').get(seriesId);
      expect(nameEvent).toMatchObject({ prior_name: NAME_V1, new_name: NAME_V2, prior_version: 1, new_version: 2 });
      const renameRequest = db.prepare('SELECT * FROM sensor_logical_rename_requests WHERE series_id=?').get(seriesId);
      expect(renameRequest).toMatchObject({ result: 'renamed', name: NAME_V2, name_version: 2 });

      // Field bytes: the purpose request blob is canonical and hash-consistent.
      const purposeRequest = db.prepare('SELECT * FROM sensor_logical_purpose_requests WHERE series_id=?').get(seriesId);
      expect(purposeRequest).toMatchObject({ base_purpose_version: 1, purpose: PURPOSE_V2, result: 'updated', purpose_version: 2 });
      expect(sha256(purposeRequest.request_blob)).toBe(purposeRequest.request_sha256);
      const purposeEvent = db.prepare('SELECT * FROM sensor_logical_purpose_events WHERE series_id=?').get(seriesId);
      expect(purposeEvent).toMatchObject({ prior_purpose: PURPOSE_V1, new_purpose: PURPOSE_V2, prior_version: 1, new_version: 2 });

      expect(db.prepare('SELECT COUNT(*) c FROM sensor_logical_name_reservations WHERE series_id=?').get(seriesId).c).toBe(2);
      const membership = db.prepare('SELECT * FROM sensor_logical_memberships WHERE series_id=?').get(seriesId);
      expect(membership).toMatchObject({ producer_id: 'ghost-producer-bw-c20', reason: 'restore' });

      // History proof row in sensor_logical_import_applications, explicit result.
      const proof = db.prepare('SELECT * FROM sensor_logical_import_applications WHERE document_sha256=?').get(document.sha256);
      expect(proof).toMatchObject({ operation_id: operationId, archive_version: 2, applied_at_ms: 424242 });
      expect(sha256(proof.result_blob)).toBe(proof.result_hash);
      const parsedProof = canonicalImportApplicationResult(JSON.parse(proof.result_blob.toString('utf8')));
      expect(parsedProof.sha256).toBe(proof.result_hash);
      expect(parsedProof.bytes.equals(proof.result_blob)).toBe(true);
      expect(parsedProof.value).toMatchObject({
        result: 'applied',
        series_added: 1,
        name_events_added: 1,
        rename_requests_added: 1,
        purpose_events_added: 1,
        purpose_requests_added: 1,
        reservations_added: 2,
        memberships_added: 1,
        detached_memberships: 1
      });

      // V10 remains valid and unchanged: no schema toggles, no extra objects.
      validateV10(db);
      expect(db.pragma('user_version', { simple: true })).toBe(10);
      expect(schemaFingerprint(db)).toEqual(schemaBefore);

      const countsAfterApply = importRowCounts(db);

      // Exact replay: preview reports already_applied; apply reports the stored
      // original result with no additional rows or changes.
      const replayPreview = domain.previewLogicalSeriesMetadataV10(document.value, () => true);
      expect(replayPreview.result).toBe('already_applied');
      expect(replayPreview.series_add).toBe(0);
      expect(replayPreview.name_events_add).toBe(0);
      expect(replayPreview.purpose_events_add).toBe(0);
      expect(replayPreview.memberships_add).toBe(0);

      const replay = domain.applyLogicalSeriesMetadataV10(applyArgs(document), () => true);
      expect(replay.replayed).toBe(true);
      expect(replay.result).toBe('applied');
      expect(replay.series_added).toBe(applied.series_added);
      expect(replay.purpose_events_added).toBe(applied.purpose_events_added);
      expect(importRowCounts(db)).toEqual(countsAfterApply);

      validateV10(db);
    } finally {
      db.close();
    }
  });

  test('refusal inside witness: the V11 recorder boundary refuses the same valid V2 candidate before tx or journal advance', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-current-import-boundary-'));
    const fixture = createPilotDbFixture({ scratchRoot: tmpDir, scale: 8, terrariumId: PILOT_TERRARIUM });
    try {
      expect(fixture.db.pragma('user_version', { simple: true })).toBe(11);

      const document = buildCandidate({
        seed: 'bw-c20-current-import-positive',
        terrariumId: POSITIVE_TERRARIUM,
        recordedLabel: POSITIVE_LABEL,
        createdAtMs: 1000,
        withDetachedMembership: true
      });

      // The candidate document is canonically valid independently of any DB.
      expect(canonicalCompanionArchiveV2(document.value).sha256).toBe(document.sha256);
      expect(parseBoundedCompanionDocumentV10(document.value).sha256).toBe(document.sha256);

      const domain = createSensorLogicalSeriesV2Domain({ database: fixture.db });
      const validateTerrarium = () => true;

      const cursorBefore = fixture.ledger.cursor();
      const journalBefore = fixture.db.prepare('SELECT COUNT(*) c FROM _bw_journal').get().c;
      const touchesBefore = fixture.db.prepare('SELECT COUNT(*) c FROM _bw_tx_touches').get().c;
      const rowsBefore = importRowCounts(fixture.db);
      const userVersionBefore = fixture.db.pragma('user_version', { simple: true });
      const schemaBefore = schemaFingerprint(fixture.db);
      expect(userVersionBefore).toBe(11);

      const runInRecorder = (label, run) => fixture.ledger.transact({
        transactionId: `tx-bw-c20-current-import-${label}-${crypto.randomUUID()}`,
        writerId: 'test-writer',
        requestDigest: sha256(Buffer.from(`req-bw-c20-current-import-${label}`))
      }, () => run());

      // A proper apply_request candidate (not a garbage `{}`) so the observed
      // refusal is provably the schema-version guard, not an input-shape guard.
      const candidate = applyArgs(document);

      let previewRefusal = null;
      try {
        runInRecorder('preview', () => domain.previewLogicalSeriesMetadataV10(document.value, validateTerrarium));
      } catch (error) { previewRefusal = error; }
      expect(previewRefusal).not.toBeNull();
      expect(previewRefusal.code).toBe('SENSOR_AUTHORITY_SCHEMA_VERSION_INVALID');
      expect(previewRefusal.status).toBe(500);

      let applyRefusal = null;
      try {
        runInRecorder('apply', () => domain.applyLogicalSeriesMetadataV10(candidate, validateTerrarium));
      } catch (error) { applyRefusal = error; }
      expect(applyRefusal).not.toBeNull();
      expect(applyRefusal.code).toBe('SENSOR_AUTHORITY_SCHEMA_VERSION_INVALID');
      expect(applyRefusal.status).toBe(500);

      // No transaction or journal advance, no touches, no import rows, and the
      // database schema is still the research V11 — the guard never wrote.
      expect(fixture.ledger.cursor()).toEqual(cursorBefore);
      expect(fixture.db.prepare('SELECT COUNT(*) c FROM _bw_journal').get().c).toBe(journalBefore);
      expect(fixture.db.prepare('SELECT COUNT(*) c FROM _bw_tx_touches').get().c).toBe(touchesBefore);
      expect(importRowCounts(fixture.db)).toEqual(rowsBefore);
      expect(fixture.db.pragma('user_version', { simple: true })).toBe(11);
      expect(schemaFingerprint(fixture.db)).toEqual(schemaBefore);
    } finally {
      fixture.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
