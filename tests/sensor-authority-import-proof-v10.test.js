'use strict';

const { v7Database, hex } = require('./helpers/sensor-authority-v8-fixture');
const { migrateV7ToV8 } = require('../lib/sensor-authority-schema-v8');
const { migrateV8ToV9 } = require('../lib/sensor-authority-schema-v9');
const {
  validateV10,
  canonicalImportApplicationResult
} = require('../lib/sensor-authority-schema-v10');
const { migrateV9ToV10 } = require('../scripts/sensor-authority-v10-offline-migration');
const { sha256 } = require('../lib/sensor-logical-series-canonical');

function v9Database(options) {
  const db = v7Database(options);
  migrateV7ToV8(db);
  migrateV8ToV9(db);
  return db;
}

function makeV10Db() {
  const db = v9Database();
  migrateV9ToV10(db);
  return db;
}

describe('sensor-authority-import-proof-v10 canonical proof and recovery tests', () => {
  describe('canonicalImportApplicationResult', () => {
    const validOp = '11111111-1111-4111-8111-111111111111';
    const validHash = hex('a');
    const validBase = {
      contract_version: 'sensor-logical-series-import-application-v1',
      operation_id: validOp,
      document_sha256: validHash,
      archive_version: 2,
      result: 'applied',
      series_added: 5,
      name_events_added: 2,
      rename_requests_added: 2,
      purpose_events_added: 3,
      purpose_requests_added: 3,
      reservations_added: 5,
      memberships_added: 4,
      detached_memberships: 1,
      applied_at_ms: 1000
    };

    test('valid v2 and v1 applied and no_change input creates exact canonical structure, UTF-8 bytes, and sha256', () => {
      const doc = canonicalImportApplicationResult(validBase);
      expect(doc.value).toEqual(validBase);
      expect(doc.bytes.toString('utf8')).toBe(
        `{"contract_version":"sensor-logical-series-import-application-v1","operation_id":"${validOp}","document_sha256":"${validHash}","archive_version":2,"result":"applied","series_added":5,"name_events_added":2,"rename_requests_added":2,"purpose_events_added":3,"purpose_requests_added":3,"reservations_added":5,"memberships_added":4,"detached_memberships":1,"applied_at_ms":1000}`
      );
      expect(doc.sha256).toMatch(/^[0-9a-f]{64}$/);

      // Valid v1 applied
      const v1Applied = canonicalImportApplicationResult({
        ...validBase,
        archive_version: 1,
        purpose_events_added: 0,
        purpose_requests_added: 0
      });
      expect(v1Applied.value.archive_version).toBe(1);

      // Valid v2 no_change
      const v2Nc = canonicalImportApplicationResult({
        ...validBase,
        result: 'no_change',
        series_added: 0,
        name_events_added: 0,
        rename_requests_added: 0,
        purpose_events_added: 0,
        purpose_requests_added: 0,
        reservations_added: 0,
        memberships_added: 0,
        detached_memberships: 0
      });
      expect(v2Nc.value.result).toBe('no_change');

      // Valid v1 no_change
      const v1Nc = canonicalImportApplicationResult({
        ...validBase,
        archive_version: 1,
        result: 'no_change',
        series_added: 0,
        name_events_added: 0,
        rename_requests_added: 0,
        purpose_events_added: 0,
        purpose_requests_added: 0,
        reservations_added: 0,
        memberships_added: 0,
        detached_memberships: 0
      });
      expect(v1Nc.value.result).toBe('no_change');
    });

    test('rejects non-object, array, missing keys, and unexpected keys', () => {
      for (const bad of [null, undefined, 'str', 123, []]) {
        expect(() => canonicalImportApplicationResult(bad)).toThrow(/Invalid import application result input/);
      }
      expect(() => canonicalImportApplicationResult({ ...validBase, extra_key: 1 })).toThrow(/unexpected keys/);
      expect(() => canonicalImportApplicationResult({ ...validBase, purpose: 'raw purpose leak' })).toThrow(/unexpected keys/);
      const missing = { ...validBase };
      delete missing.applied_at_ms;
      expect(() => canonicalImportApplicationResult(missing)).toThrow(/unexpected keys/);
    });

    test('rejects bad contract_version, operation_id, document_sha256, archive_version, result', () => {
      const alphaOp = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
      expect(() => canonicalImportApplicationResult({ ...validBase, contract_version: 'wrong-v1' })).toThrow(/Invalid contract version/);
      expect(() => canonicalImportApplicationResult({ ...validBase, operation_id: 'not-a-uuid' })).toThrow();
      expect(() => canonicalImportApplicationResult({ ...validBase, operation_id: alphaOp.toUpperCase() })).toThrow();
      expect(() => canonicalImportApplicationResult({ ...validBase, document_sha256: validHash.toUpperCase() })).toThrow(/lowercase 64-character hex string/);
      expect(() => canonicalImportApplicationResult({ ...validBase, document_sha256: 'short' })).toThrow(/lowercase 64-character hex string/);
      expect(() => canonicalImportApplicationResult({ ...validBase, document_sha256: 123 })).toThrow(/lowercase 64-character hex string/);

      for (const badVer of [0, 3, -0, 1.5, '2', null, undefined]) {
        expect(() => canonicalImportApplicationResult({ ...validBase, archive_version: badVer })).toThrow(/archive_version must be 1 or 2/);
      }

      for (const badRes of ['other', 'applied ', 'APPLIED', null]) {
        expect(() => canonicalImportApplicationResult({ ...validBase, result: badRes })).toThrow(/result must be applied or no_change/);
      }
    });

    test('rejects count bounds, negative numbers, -0, floats, and count relationships', () => {
      for (const badCount of [-1, -0, 1.5, '0', null]) {
        expect(() => canonicalImportApplicationResult({ ...validBase, series_added: badCount })).toThrow(/series_added must be a safe integer/);
      }
      expect(() => canonicalImportApplicationResult({ ...validBase, series_added: 4097 })).toThrow(/series_added must be a safe integer between 0 and 4096/);
      expect(() => canonicalImportApplicationResult({ ...validBase, name_events_added: 16385 })).toThrow(/name_events_added must be a safe integer between 0 and 16384/);

      // detached_memberships cannot exceed memberships_added
      expect(() => canonicalImportApplicationResult({ ...validBase, memberships_added: 2, detached_memberships: 3 })).toThrow(/detached_memberships cannot exceed memberships_added/);

      // archive_version 1 forbids purpose events or requests added
      expect(() => canonicalImportApplicationResult({ ...validBase, archive_version: 1, purpose_events_added: 1, purpose_requests_added: 0 })).toThrow(/archive_version 1 cannot add purpose events/);
      expect(() => canonicalImportApplicationResult({ ...validBase, archive_version: 1, purpose_events_added: 0, purpose_requests_added: 1 })).toThrow(/archive_version 1 cannot add purpose events/);

      // result no_change requires all added counts to be 0
      expect(() => canonicalImportApplicationResult({ ...validBase, result: 'no_change', series_added: 1 })).toThrow(/no_change result requires all added counts to be 0/);
      expect(() => canonicalImportApplicationResult({ ...validBase, result: 'no_change', series_added: 0, name_events_added: 1 })).toThrow(/no_change result requires all added counts to be 0/);

      // applied_at_ms validation
      for (const badTime of [-1, -0, 1.5, '100', null]) {
        expect(() => canonicalImportApplicationResult({ ...validBase, applied_at_ms: badTime })).toThrow(/applied_at_ms must be a safe integer >= 0/);
      }
    });
  });

  describe('validateV10ImportApplications recovery proof and tampering', () => {
    const validApp = canonicalImportApplicationResult({
      contract_version: 'sensor-logical-series-import-application-v1',
      operation_id: '11111111-1111-4111-8111-111111111111',
      document_sha256: hex('a'),
      archive_version: 2,
      result: 'applied',
      series_added: 1,
      name_events_added: 0,
      rename_requests_added: 0,
      purpose_events_added: 0,
      purpose_requests_added: 0,
      reservations_added: 0,
      memberships_added: 0,
      detached_memberships: 0,
      applied_at_ms: 100
    });

    test('valid import applications pass validation', () => {
      const db = makeV10Db();
      db.prepare('INSERT INTO sensor_logical_import_applications VALUES (?,?,?,?,?,?)').run(
        hex('a'), '11111111-1111-4111-8111-111111111111', 2, validApp.bytes, validApp.sha256, 100
      );
      expect(() => validateV10(db)).not.toThrow();
      db.close();
    });

    test('rejects import application tampering (invalid hash, bad JSON, non-canonical, field mismatch)', () => {
      // 1. Invalid blob hash
      {
        const db = makeV10Db();
        db.prepare('INSERT INTO sensor_logical_import_applications VALUES (?,?,?,?,?,?)').run(
          hex('a'), '11111111-1111-4111-8111-111111111111', 2, validApp.bytes, hex('b'), 100
        );
        expect(() => validateV10(db)).toThrow(/Invalid sensor_logical_import_applications BLOB hash/);
        db.close();
      }

      // 2. Non-JSON result_blob
      {
        const db = makeV10Db();
        const b = Buffer.from('invalid json');
        db.prepare('INSERT INTO sensor_logical_import_applications VALUES (?,?,?,?,?,?)').run(
          hex('c'), '22222222-2222-4222-8222-222222222222', 2, b, sha256(b), 100
        );
        expect(() => validateV10(db)).toThrow(/result_blob is not valid JSON/);
        db.close();
      }

      // 3. Non-canonical result_blob (unformatted/different keys)
      {
        const db = makeV10Db();
        const b = Buffer.from(JSON.stringify(validApp.value, null, 2));
        db.prepare('INSERT INTO sensor_logical_import_applications VALUES (?,?,?,?,?,?)').run(
          hex('a'), '11111111-1111-4111-8111-111111111111', 2, b, sha256(b), 100
        );
        expect(() => validateV10(db)).toThrow(/bytes mismatch canonical format/);
        db.close();
      }

      // 4. Invalid canonical structure in result_blob
      {
        const db = makeV10Db();
        const b = Buffer.from('{"invalid_structure":true}');
        db.prepare('INSERT INTO sensor_logical_import_applications VALUES (?,?,?,?,?,?)').run(
          hex('a'), '11111111-1111-4111-8111-111111111111', 2, b, sha256(b), 100
        );
        expect(() => validateV10(db)).toThrow(/Import application result_blob is not canonical/);
        db.close();
      }

      // 5. operation_id mismatch
      {
        const db = makeV10Db();
        db.prepare('INSERT INTO sensor_logical_import_applications VALUES (?,?,?,?,?,?)').run(
          hex('a'), '33333333-3333-4333-8333-333333333333', 2, validApp.bytes, validApp.sha256, 100
        );
        expect(() => validateV10(db)).toThrow(/operation_id mismatch/);
        db.close();
      }

      // 6. document_sha256 mismatch
      {
        const db = makeV10Db();
        db.prepare('INSERT INTO sensor_logical_import_applications VALUES (?,?,?,?,?,?)').run(
          hex('b'), '11111111-1111-4111-8111-111111111111', 2, validApp.bytes, validApp.sha256, 100
        );
        expect(() => validateV10(db)).toThrow(/document_sha256 mismatch/);
        db.close();
      }

      // 7. archive_version mismatch
      {
        const db = makeV10Db();
        db.prepare('INSERT INTO sensor_logical_import_applications VALUES (?,?,?,?,?,?)').run(
          hex('a'), '11111111-1111-4111-8111-111111111111', 1, validApp.bytes, validApp.sha256, 100
        );
        expect(() => validateV10(db)).toThrow(/archive_version mismatch/);
        db.close();
      }

      // 8. applied_at_ms mismatch
      {
        const db = makeV10Db();
        db.prepare('INSERT INTO sensor_logical_import_applications VALUES (?,?,?,?,?,?)').run(
          hex('a'), '11111111-1111-4111-8111-111111111111', 2, validApp.bytes, validApp.sha256, 999
        );
        expect(() => validateV10(db)).toThrow(/applied_at_ms mismatch/);
        db.close();
      }
    });
  });
});
