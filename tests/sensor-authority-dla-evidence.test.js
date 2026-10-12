'use strict';

const crypto = require('crypto');
const {
  ROW_DOMAIN,
  TABLE_DOMAIN,
  ROOT_DOMAIN,
  sha256,
  hashRow,
  createTableHasher,
  hashTable,
  hashTableFromIterable,
  hashOverallRoot,
  verifyRecomputableContentHash,
  isOpaqueDigest
} = require('../lib/sensor-authority-dla/evidence');
const { encodeCell } = require('../lib/sensor-authority-dla/codec');
const { DIGEST_CLASSES, INCLUDED_TABLES, SPEC_DATA_SHA256 } = require('../lib/sensor-authority-dla/source-spec');
const { hashSensorPayload } = require('../lib/sensor-authority-canonical');
const { canonicalBytes } = require('../lib/sensor-logical-series-canonical');

describe('sensor-authority-dla-evidence', () => {
  const sampleColumns = [
    { name: 'id', type: 'TEXT', notnull: true },
    { name: 'val', type: 'INTEGER', notnull: true },
    { name: 'temp', type: 'REAL', notnull: false },
    { name: 'data', type: 'BLOB', notnull: false }
  ];

  describe('domain-separated framed row hashing', () => {
    test('produces deterministic 64-char hex SHA-256', () => {
      const row = {
        id: 'test-1',
        val: 42n,
        temp: 23.5,
        data: Buffer.from([1, 2, 3])
      };

      const h1 = hashRow(row, sampleColumns);
      const h2 = hashRow(row, sampleColumns);
      expect(typeof h1).toBe('string');
      expect(h1.length).toBe(64);
      expect(h1).toBe(h2);
    });

    test('hash from decoded row matches hash from encoded cells', () => {
      const row = {
        id: 'test-2',
        val: 100,
        temp: 1.0,
        data: Buffer.from('hello', 'utf8')
      };

      const cells = sampleColumns.map(col => encodeCell(row[col.name], col.type));
      const hashFromRow = hashRow(row, sampleColumns);
      const hashFromCells = hashRow(cells, sampleColumns);
      expect(hashFromRow).toBe(hashFromCells);
    });

    test('strictly validates cell arrays in hashRow', () => {
      // Unknown property in row object
      expect(() => hashRow({ id: '1', val: 1, temp: null, data: null, extra: 'bad' }, sampleColumns)).toThrow(/Row contains unknown property: extra/);

      // Missing column in row object
      expect(() => hashRow({ id: '1' }, sampleColumns)).toThrow(/missing required property: val/);

      // Null for notnull column in row object
      expect(() => hashRow({ id: null, val: 1, temp: null, data: null }, sampleColumns)).toThrow(/Column id cannot be null/);

      // Cell array with null for notnull column
      const cellsNullPk = [['N'], ['I', '1'], ['N'], ['N']];
      expect(() => hashRow(cellsNullPk, sampleColumns)).toThrow(/Column id cannot be null/);

      // Cell array with wrong cell shape or non-canonical cell
      const cellsInvalidB64 = [['T', 'QR=='], ['I', '1'], ['N'], ['N']];
      expect(() => hashRow(cellsInvalidB64, sampleColumns)).toThrow(/Non-canonical base64/);

      // Cell array with wrong type
      const cellsWrongType = [['I', '123'], ['I', '1'], ['N'], ['N']];
      expect(() => hashRow(cellsWrongType, sampleColumns)).toThrow(/Expected type TEXT/);

      // Cell array length mismatch
      expect(() => hashRow([['T', '1']], sampleColumns)).toThrow(/Cell count mismatch/);

      // Invalid input types
      expect(() => hashRow('not-object', sampleColumns)).toThrow(/Row data must be an object/);
      expect(() => hashRow({}, 'not-array')).toThrow(/Column definitions must be an array/);
    });

    test('field names and type markers are framed into the hash', () => {
      const row1 = { id: 'a', val: 1n, temp: 1.0, data: null };
      const baseHash = hashRow(row1, sampleColumns);

      const columnsAlteredName = [
        { name: 'id_alt', type: 'TEXT', notnull: true },
        { name: 'val', type: 'INTEGER', notnull: true },
        { name: 'temp', type: 'REAL', notnull: false },
        { name: 'data', type: 'BLOB', notnull: false }
      ];
      const alteredRow = { id_alt: 'a', val: 1n, temp: 1.0, data: null };
      expect(hashRow(alteredRow, columnsAlteredName)).not.toBe(baseHash);

      const intColumns = [{ name: 'num', type: 'INTEGER', notnull: true }];
      const realColumns = [{ name: 'num', type: 'REAL', notnull: true }];
      const hashInt = hashRow({ num: 1n }, intColumns);
      const hashReal = hashRow({ num: 1.0 }, realColumns);
      expect(hashInt).not.toBe(hashReal);

      const optIntCol = [{ name: 'num', type: 'INTEGER', notnull: false }];
      const hashNull = hashRow({ num: null }, optIntCol);
      const hashZero = hashRow({ num: 0n }, optIntCol);
      expect(hashNull).not.toBe(hashZero);
    });

    test('byte-exact text fidelity and BOM affect row hash', () => {
      const col = [{ name: 't', type: 'TEXT', notnull: true }];
      const hNorm = hashRow({ t: '{"a":1}' }, col);
      const hBom = hashRow({ t: '\ufeff{"a":1}' }, col);
      expect(hNorm).not.toBe(hBom);

      const hDecomp = hashRow({ t: 'cafe\u0301' }, col);
      const hPrecomp = hashRow({ t: 'café' }, col);
      expect(hDecomp).not.toBe(hPrecomp);
    });

    test('IEEE-754 binary64 distinctions: -0.0 vs +0.0', () => {
      const col = [{ name: 'r', type: 'REAL', notnull: true }];
      const hPosZero = hashRow({ r: 0.0 }, col);
      const hNegZero = hashRow({ r: -0.0 }, col);
      expect(hPosZero).not.toBe(hNegZero);
    });
  });

  describe('streaming and incremental table hasher', () => {
    test('computes deterministic table root incorporating domain, table name, count and row hashes', () => {
      const rowHashes = [
        crypto.createHash('sha256').update('row1').digest('hex'),
        crypto.createHash('sha256').update('row2').digest('hex')
      ];

      const t1 = hashTable('sensor_events', rowHashes);
      const t2 = hashTable('sensor_events', rowHashes);
      expect(t1).toBe(t2);
      expect(t1.length).toBe(64);

      const tOther = hashTable('sensor_producers', rowHashes);
      expect(t1).not.toBe(tOther);

      const tReversed = hashTable('sensor_events', [rowHashes[1], rowHashes[0]]);
      expect(t1).not.toBe(tReversed);

      const tEmpty = hashTable('sensor_events', []);
      expect(tEmpty.length).toBe(64);
      expect(tEmpty).not.toBe(t1);
    });

    test('streaming iterator hasher matches batch array hasher', () => {
      const rowHashes = [
        crypto.createHash('sha256').update('rowA').digest('hex'),
        crypto.createHash('sha256').update('rowB').digest('hex'),
        crypto.createHash('sha256').update('rowC').digest('hex')
      ];

      function* rowGenerator() {
        for (const h of rowHashes) {
          yield h;
        }
      }

      const streamingRoot = hashTableFromIterable('sensor_events', 3, rowGenerator());
      const batchRoot = hashTable('sensor_events', rowHashes);
      expect(streamingRoot).toBe(batchRoot);
    });

    test('table hasher enforces exact row count bounds', () => {
      const hasherUnder = createTableHasher('sensor_events', 2);
      hasherUnder.update('aa'.repeat(32));
      expect(() => hasherUnder.digest()).toThrow(/expected 2 rows, but saw 1/);

      const hasherOver = createTableHasher('sensor_events', 1);
      hasherOver.update('aa'.repeat(32));
      expect(() => hasherOver.update('bb'.repeat(32))).toThrow(/saw more rows than declared count/);

      const hasherClosed = createTableHasher('sensor_events', 1);
      hasherClosed.update('aa'.repeat(32));
      hasherClosed.digest();
      expect(() => hasherClosed.digest()).toThrow(/already finalized/);
      expect(() => hasherClosed.update('cc'.repeat(32))).toThrow(/Cannot update finalized/);
    });

    test('table hasher validates inputs strictly', () => {
      expect(() => createTableHasher('', 1)).toThrow(/Table name must be a non-empty string/);
      expect(() => createTableHasher('t', -1)).toThrow(/Invalid expectedRowCount/);
      expect(() => createTableHasher('t', 'not-number')).toThrow(/Invalid expectedRowCount/);
      expect(() => createTableHasher('t', 1.5)).toThrow(/Invalid expectedRowCount/);
      expect(() => createTableHasher('t', -1n)).toThrow(/expectedRowCount out of 64-bit bounds/);
      expect(() => createTableHasher('t', 0x10000000000000000n)).toThrow(/expectedRowCount out of 64-bit bounds/);

      const hasher = createTableHasher('t', 1n);
      expect(() => hasher.update('short-hex')).toThrow(/Invalid row hash/);
      expect(() => hashTable('t', 'not-array')).toThrow(/Row hashes must be an array/);
    });
  });

  describe('overall root hashing', () => {
    test('computes overall DLA root sorted by unsigned UTF-8 bytes', () => {
      const tables = [
        { tableName: 'sensor_producers', rowCount: 1, tableRoot: 'aa'.repeat(32) },
        { tableName: 'sensor_events', rowCount: 5, tableRoot: 'bb'.repeat(32) },
        { tableName: 'sensor_generations', rowCount: 2, tableRoot: 'cc'.repeat(32) }
      ];

      const r1 = hashOverallRoot(tables);
      const r2 = hashOverallRoot([tables[2], tables[0], tables[1]]);
      expect(r1).toBe(r2);
      expect(r1.length).toBe(64);

      const altered = [
        { tableName: 'sensor_producers', rowCount: 1, tableRoot: 'aa'.repeat(32) },
        { tableName: 'sensor_events', rowCount: 5, tableRoot: 'dd'.repeat(32) },
        { tableName: 'sensor_generations', rowCount: 2, tableRoot: 'cc'.repeat(32) }
      ];
      expect(hashOverallRoot(altered)).not.toBe(r1);

      const alteredCount = [
        { tableName: 'sensor_producers', rowCount: 1, tableRoot: 'aa'.repeat(32) },
        { tableName: 'sensor_events', rowCount: 6, tableRoot: 'bb'.repeat(32) },
        { tableName: 'sensor_generations', rowCount: 2, tableRoot: 'cc'.repeat(32) }
      ];
      expect(hashOverallRoot(alteredCount)).not.toBe(r1);

      // Test rowCount as BigInt
      const bigIntTables = [
        { tableName: 'sensor_producers', rowCount: 1n, tableRoot: 'aa'.repeat(32) },
        { tableName: 'sensor_events', rowCount: 5, tableRoot: 'bb'.repeat(32) }
      ];
      expect(typeof hashOverallRoot(bigIntTables)).toBe('string');

      // Test missing rowCount throws
      const missingRowCountTables = [
        { tableName: 'sensor_producers', rowCount: 1n, tableRoot: 'aa'.repeat(32) },
        { tableName: 'sensor_events', rowCount: undefined, tableRoot: 'bb'.repeat(32) }
      ];
      expect(() => hashOverallRoot(missingRowCountTables)).toThrow(/Missing explicit rowCount/);
    });

    test('hashOverallRoot rejects invalid inputs and duplicate tables', () => {
      expect(() => hashOverallRoot('not-array')).toThrow(/Tables must be an array/);
      expect(() => hashOverallRoot([null])).toThrow(/Invalid table descriptor/);
      expect(() => hashOverallRoot([{ tableName: 123 }])).toThrow(/Invalid table descriptor/);
      expect(() => hashOverallRoot([{ tableName: 't', tableRoot: 'bad-hex' }])).toThrow(/Invalid table root hex/);

      // Invalid specSha256
      expect(() => hashOverallRoot([], { specSha256: 'short-hex' })).toThrow(/Invalid specSha256/);
      expect(() => hashOverallRoot([], { specSha256: 123 })).toThrow(/Invalid specSha256/);

      // Invalid rowCount
      expect(() => hashOverallRoot([{ tableName: 't', tableRoot: 'aa'.repeat(32), rowCount: -1 }])).toThrow(/Invalid rowCount/);
      expect(() => hashOverallRoot([{ tableName: 't', tableRoot: 'aa'.repeat(32), rowCount: 1.5 }])).toThrow(/Invalid rowCount/);
      expect(() => hashOverallRoot([{ tableName: 't', tableRoot: 'aa'.repeat(32), rowCount: -1n }])).toThrow(/Invalid rowCount/);
      expect(() => hashOverallRoot([{ tableName: 't', tableRoot: 'aa'.repeat(32), rowCount: 0x10000000000000000n }])).toThrow(/Invalid rowCount/);

      // Valid specSha256 override
      const customSha = '33'.repeat(32);
      const rootCustom = hashOverallRoot([{ tableName: 't', tableRoot: 'aa'.repeat(32), rowCount: 1 }], { specSha256: customSha });
      expect(typeof rootCustom).toBe('string');
      expect(rootCustom).toMatch(/^[0-9a-f]{64}$/);

      const duplicates = [
        { tableName: 'sensor_producers', rowCount: 1, tableRoot: 'aa'.repeat(32) },
        { tableName: 'sensor_producers', rowCount: 1, tableRoot: 'aa'.repeat(32) }
      ];
      expect(() => hashOverallRoot(duplicates)).toThrow(/Duplicate table name/);
    });
  });

  describe('recomputable content hashes', () => {
    test('verifies config and calibration revisions payload_hash', () => {
      const payload = '{"channel":0,"label":"temp"}';
      const validHash = sha256(payload);

      const rowValid = { payload_json: payload, payload_hash: validHash };
      expect(verifyRecomputableContentHash('sensor_config_revisions', rowValid).valid).toBe(true);
      expect(verifyRecomputableContentHash('sensor_calibration_revisions', rowValid).valid).toBe(true);

      const rowInvalid = { payload_json: payload, payload_hash: '00'.repeat(32) };
      const checkInvalid = verifyRecomputableContentHash('sensor_config_revisions', rowInvalid);
      expect(checkInvalid.valid).toBe(false);
      expect(checkInvalid.reason).toContain('Hash mismatch');

      expect(verifyRecomputableContentHash('sensor_calibration_revisions', rowInvalid).valid).toBe(false);
      expect(verifyRecomputableContentHash('sensor_calibration_revisions', {}).valid).toBe(false);
      expect(verifyRecomputableContentHash('sensor_config_revisions', {}).valid).toBe(false);
      expect(() => verifyRecomputableContentHash('sensor_config_revisions', null)).toThrow(/Row must be an object/);
    });

    test('verifies logical intents intent_hash', () => {
      const blob = Buffer.from('{"intent":"data"}', 'utf8');
      const validHash = sha256(blob);

      expect(verifyRecomputableContentHash('sensor_logical_intents', {
        intent_blob: blob,
        intent_hash: validHash
      }).valid).toBe(true);

      expect(verifyRecomputableContentHash('sensor_logical_intents', {
        intent_blob: blob,
        intent_hash: '11'.repeat(32)
      }).valid).toBe(false);

      expect(verifyRecomputableContentHash('sensor_logical_intents', {}).valid).toBe(false);
    });

    test('verifies logical import applications result_hash', () => {
      const blob = Buffer.from('{"imported":true}', 'utf8');
      const validHash = sha256(blob);

      expect(verifyRecomputableContentHash('sensor_logical_import_applications', {
        result_blob: blob,
        result_hash: validHash
      }).valid).toBe(true);

      expect(verifyRecomputableContentHash('sensor_logical_import_applications', {
        result_blob: blob,
        result_hash: '22'.repeat(32)
      }).valid).toBe(false);

      expect(verifyRecomputableContentHash('sensor_logical_import_applications', {}).valid).toBe(false);
    });

    test('verifies sensor_events payload_hash with and without gap markers', () => {
      const validEvt = {
        event_type: 'reading',
        producer_id: 'p1',
        generation_id: 'g1',
        sequence: 1n,
        terrarium_id: 't1',
        label: 'temp',
        config_revision_id: 'c1',
        calibration_revision_id: 'ca1',
        observed_at_utc: '2026-10-01T00:00:00Z',
        original_timestamp: '2026-10-01T00:00:00Z',
        source_timezone: 'UTC',
        raw_value: 20.0,
        raw_unit: 'C',
        calibrated_value: 20.0,
        calibrated_unit: 'C',
        heater_state: null,
        heater_reason: null,
        payload_hash: '1932e4b19309cc11f98993e088cf3729c458b6a61bfad525ef1470b73c2046f5'
      };
      expect(verifyRecomputableContentHash('sensor_events', validEvt).valid).toBe(true);

      const invalidEvt = { ...validEvt, payload_hash: '00'.repeat(32) };
      const checkInvalid = verifyRecomputableContentHash('sensor_events', invalidEvt);
      expect(checkInvalid.valid).toBe(false);
      expect(checkInvalid.reason).toContain('Event payload_hash mismatch');

      expect(verifyRecomputableContentHash('sensor_events', {}).valid).toBe(false);
      expect(verifyRecomputableContentHash('sensor_events', { payload_hash: 'a'.repeat(64), raw_value: NaN }).valid).toBe(false);

      // Event with gap info in options
      const gapPayload = {
        version: 'sensor-event-payload-v1',
        event_type: 'gap_marker',
        producer_id: 'p1',
        generation_id: 'g1',
        sequence: 2,
        terrarium_id: 't1',
        label: 'temp',
        config_revision_id: 'c1',
        calibration_revision_id: 'ca1',
        observed_at_utc: '2026-10-01T00:00:00Z',
        original_timestamp: '2026-10-01T00:00:00Z',
        source_timezone: 'UTC',
        raw_value: null,
        raw_unit: null,
        calibrated_value: null,
        calibrated_unit: null,
        heater_state: null,
        heater_reason: null,
        gap_range_end: 5,
        gap_reason: 'timeout'
      };
      const gapHash = hashSensorPayload(gapPayload);
      const gapRow = {
        event_type: 'gap_marker',
        producer_id: 'p1',
        generation_id: 'g1',
        sequence: 2n,
        terrarium_id: 't1',
        label: 'temp',
        config_revision_id: 'c1',
        calibration_revision_id: 'ca1',
        observed_at_utc: '2026-10-01T00:00:00Z',
        original_timestamp: '2026-10-01T00:00:00Z',
        source_timezone: 'UTC',
        payload_hash: gapHash,
        gap_range_end: 5,
        gap_reason: 'timeout'
      };
      expect(verifyRecomputableContentHash('sensor_events', gapRow).valid).toBe(true);
      expect(verifyRecomputableContentHash('sensor_events', gapRow, { gap_range_end: 5n, gap_reason: 'timeout' }).valid).toBe(true);
    });

    test('verifies sensor_logical_purpose_requests and events', () => {
      const reqBlob = Buffer.from('{"purpose":"Basking area"}', 'utf8');
      const reqHash = sha256(reqBlob);
      const validReq = { request_blob: reqBlob, request_sha256: reqHash };
      expect(verifyRecomputableContentHash('sensor_logical_purpose_requests', validReq).valid).toBe(true);

      const invalidReq = { request_blob: reqBlob, request_sha256: 'ff'.repeat(32) };
      expect(verifyRecomputableContentHash('sensor_logical_purpose_requests', invalidReq).valid).toBe(false);
      expect(verifyRecomputableContentHash('sensor_logical_purpose_requests', {}).valid).toBe(false);

      // Purpose event
      const pEvt = {
        event_id: 'pe1',
        operation_id: 'op1',
        series_id: 's1',
        prior_purpose: 'Purpose 1',
        new_purpose: 'Purpose 2',
        prior_version: 1,
        new_version: 2,
        request_sha256: 'a'.repeat(64),
        created_at_ms: 100,
        entry_sha256: '86097395337f43446bc97bea90ad7acd1446f547f87d6c4b332fcee427616706'
      };
      expect(verifyRecomputableContentHash('sensor_logical_purpose_events', pEvt).valid).toBe(true);
      expect(verifyRecomputableContentHash('sensor_logical_purpose_events', { ...pEvt, prior_version: 1n, new_version: 2n, created_at_ms: 100n }).valid).toBe(true);
      expect(verifyRecomputableContentHash('sensor_logical_purpose_events', { ...pEvt, entry_sha256: '00'.repeat(32) }).valid).toBe(false);
      expect(verifyRecomputableContentHash('sensor_logical_purpose_events', {}).valid).toBe(false);
    });

    test('verifies sensor_logical_name_events', () => {
      const nEvt = {
        event_id: 'e1',
        operation_id: 'op1',
        series_id: 's1',
        prior_name: 'Name 1',
        new_name: 'Name 2',
        prior_version: 1,
        new_version: 2,
        request_sha256: 'a'.repeat(64),
        created_at_ms: 100,
        entry_sha256: '646c06a3ca5efb93903b0e03515cadebd5a59cbdc0a068bb25c3e8aa82da1c8d'
      };
      expect(verifyRecomputableContentHash('sensor_logical_name_events', nEvt).valid).toBe(true);
      expect(verifyRecomputableContentHash('sensor_logical_name_events', { ...nEvt, prior_version: 1n, new_version: 2n, created_at_ms: 100n }).valid).toBe(true);
      expect(verifyRecomputableContentHash('sensor_logical_name_events', { ...nEvt, entry_sha256: '00'.repeat(32) }).valid).toBe(false);
      expect(verifyRecomputableContentHash('sensor_logical_name_events', {}).valid).toBe(false);
    });

    test('verifies migration payload_hash format tables', () => {
      const validH = { payload_hash: 'a'.repeat(64) };
      const invalidH = { payload_hash: 'short-hex' };

      expect(verifyRecomputableContentHash('sensor_migration_premap_exclusions', validH).valid).toBe(true);
      expect(verifyRecomputableContentHash('sensor_migration_premap_exclusions', invalidH).valid).toBe(false);

      expect(verifyRecomputableContentHash('sensor_migration_lineage', validH).valid).toBe(true);
      expect(verifyRecomputableContentHash('sensor_migration_lineage', invalidH).valid).toBe(false);

      expect(verifyRecomputableContentHash('sensor_migration_mapped_baseline', validH).valid).toBe(true);
      expect(verifyRecomputableContentHash('sensor_migration_mapped_baseline', invalidH).valid).toBe(false);
    });

    test('verifies all 41 retained tables are registered and unknown tables throw', () => {
      const dummyRow = {
        event_type: 'reading',
        producer_id: 'p1',
        generation_id: 'g1',
        sequence: 1,
        terrarium_id: 't1',
        label: 'temp',
        config_revision_id: 'c1',
        calibration_revision_id: 'ca1',
        observed_at_utc: '2026-10-01T00:00:00Z',
        original_timestamp: '2026-10-01T00:00:00Z',
        source_timezone: 'UTC',
        raw_value: 20.0,
        raw_unit: 'C',
        calibrated_value: 20.0,
        calibrated_unit: 'C',
        heater_state: null,
        heater_reason: null,
        payload_hash: '1932e4b19309cc11f98993e088cf3729c458b6a61bfad525ef1470b73c2046f5',
        payload_json: '{}',
        request_blob: Buffer.from('req'),
        request_sha256: sha256(Buffer.from('req')),
        event_id: 'e1',
        operation_id: 'op1',
        series_id: 's1',
        prior_name: 'n1',
        new_name: 'n2',
        prior_purpose: 'p1',
        new_purpose: 'p2',
        prior_version: 1,
        new_version: 2,
        created_at_ms: 100,
        entry_sha256: '646c06a3ca5efb93903b0e03515cadebd5a59cbdc0a068bb25c3e8aa82da1c8d',
        intent_blob: Buffer.from('blob'),
        intent_hash: sha256(Buffer.from('blob')),
        result_blob: Buffer.from('blob'),
        result_hash: sha256(Buffer.from('blob'))
      };

      for (const table of INCLUDED_TABLES) {
        const res = verifyRecomputableContentHash(table, dummyRow);
        expect(typeof res.valid).toBe('boolean');
      }

      expect(() => verifyRecomputableContentHash('unknown_table_xyz', {})).toThrow(/Unknown table in verifyRecomputableContentHash/);
    });
  });

  describe('opaque digest opacity semantics', () => {
    test('identifies opaque digest class', () => {
      expect(isOpaqueDigest(DIGEST_CLASSES.OPAQUE_SOURCE)).toBe(true);
      expect(isOpaqueDigest(DIGEST_CLASSES.RECOMPUTABLE_CONTENT)).toBe(false);
      expect(isOpaqueDigest(DIGEST_CLASSES.RECOMPUTABLE_ROOT)).toBe(false);
      expect(isOpaqueDigest(DIGEST_CLASSES.NONE)).toBe(false);
    });

    test('opaque digest field changes do not authorize or authenticate', () => {
      const cols = [
        { name: 'operation_id', type: 'TEXT', notnull: true },
        { name: 'desired_hash', type: 'TEXT', notnull: true }
      ];
      const rowOrig = { operation_id: 'op-1', desired_hash: 'aa'.repeat(32) };
      const rowMod = { operation_id: 'op-1', desired_hash: 'bb'.repeat(32) };

      const hOrig = hashRow(rowOrig, cols);
      const hMod = hashRow(rowMod, cols);
      expect(hOrig).not.toBe(hMod);

      expect(verifyRecomputableContentHash('sensor_assignment_operations', rowOrig).valid).toBe(true);
      expect(verifyRecomputableContentHash('sensor_assignment_operations', rowMod).valid).toBe(true);
    });
  });
});
