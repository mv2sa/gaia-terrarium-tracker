'use strict';

const Database = require('better-sqlite3');
const { expectedV10Objects } = require('../lib/sensor-authority-schema-v10');
const {
  SPEC,
  SPEC_DATA_SHA256,
  canonicalJson,
  getCanonicalSpecDataSha256,
  DIGEST_CLASSES,
  INCLUDED_TABLES,
  DROPPED_TABLES,
  getTableSpec,
  buildTableDescriptors,
  getSourceProjectDescriptors,
  readSourceRows,
  validateSourceInventory,
  normalizeTypeName
} = require('../lib/sensor-authority-dla/source-spec');
const {
  DlaError,
  ERROR_CODES,
  createDlaError,
  dlaSpecError,
  dlaCodecError,
  dlaSchemaError,
  dlaEvidenceError,
  isDlaError
} = require('../lib/sensor-authority-dla/errors');
const { createRealV10Database } = require('./helpers/dla-fixture');

describe('sensor-authority-dla-spec', () => {
  let v10Db;

  beforeAll(() => {
    v10Db = createRealV10Database();
  });

  afterAll(() => {
    if (v10Db && v10Db.open) {
      v10Db.close();
    }
  });

  test('spec version is 10 and format is gaia-sensor-authority-dla-spec', () => {
    expect(SPEC.version).toBe(10);
    expect(SPEC.format).toBe('gaia-sensor-authority-dla-spec');
  });

  test('positive whitelist is deeply immutable and source validation cannot be bypassed', () => {
    const definition = SPEC.tables.sensor_config_revisions.columns.payload_json;
    expect(Object.isFrozen(SPEC.tables)).toBe(true);
    expect(Object.isFrozen(definition)).toBe(true);
    expect(() => { definition.action = 'drop'; }).toThrow(TypeError);
    const testDb = createRealV10Database();
    try {
      testDb.exec('DROP TRIGGER sensor_logical_series_no_delete');
      expect(() => validateSourceInventory(testDb, { skipV10Validation: true }))
        .toThrow(/Missing V10 object|V10 schema validation failed/i);
    } finally {
      testDb.close();
    }
  });

  test('exhaustive enumeration of all 47 V10 tables matching expectedV10Objects', () => {
    const tableRows = v10Db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    ).all();
    expect(tableRows.length).toBe(47);
    expect(Object.keys(SPEC.tables).length).toBe(47);

    for (const { name } of tableRows) {
      expect(Object.hasOwn(SPEC.tables, name)).toBe(true);
    }
  });

  test('partitions exactly into 41 included and 6 dropped tables', () => {
    expect(INCLUDED_TABLES.length).toBe(41);
    expect(DROPPED_TABLES.length).toBe(6);
    expect(INCLUDED_TABLES.length + DROPPED_TABLES.length).toBe(47);

    const expectedDropped = new Set([
      'sensor_node_credentials',
      'sensor_credential_terrariums',
      'sensor_credential_nonces',
      'sensor_credential_proofs',
      'sensor_assignment_credential_finalizations',
      'sensor_writer_coordinator'
    ]);

    for (const droppedTable of DROPPED_TABLES) {
      expect(expectedDropped.has(droppedTable)).toBe(true);
      const tableSpec = getTableSpec(droppedTable);
      expect(tableSpec.action).toBe('drop');
      expect(tableSpec.dla_table).toBeNull();
      for (const col of Object.values(tableSpec.columns)) {
        expect(col.action).toBe('drop');
        expect(col.dla_type).toBeNull();
      }
    }
  });

  test('every single column of every table in V10 schema is classified', () => {
    for (const tableName of Object.keys(SPEC.tables)) {
      const tableSpec = getTableSpec(tableName);
      const cols = v10Db.prepare(`PRAGMA table_info(${tableName})`).all();
      expect(Object.keys(tableSpec.columns).length).toBe(cols.length);

      for (const col of cols) {
        expect(Object.hasOwn(tableSpec.columns, col.name)).toBe(true);
        const colDef = tableSpec.columns[col.name];
        expect(['codec', 'opaque_digest', 'drop']).toContain(colDef.action);
        expect(['recomputable_content', 'opaque_source', 'none']).toContain(colDef.digest_class);
      }
    }
  });

  test('V8 and activation blobs and credentials/signatures are dropped', () => {
    const droppedChecks = [
      ['sensor_activation_authorizations', 'artifact'],
      ['sensor_activation_authorizations', 'signature'],
      ['sensor_activation_authorizations', 'signing_credential_id'],
      ['sensor_activation_transitions', 'receipt'],
      ['sensor_activation_transitions', 'signature'],
      ['sensor_activation_transitions', 'signing_credential_id'],
      ['sensor_assignment_node_maps', 'map_blob'],
      ['sensor_assignment_requests', 'request_blob'],
      ['sensor_assignment_operations', 'desired_blob'],
      ['sensor_assignment_operations', 'operation_set_blob'],
      ['sensor_assignment_operations', 'pinned_credential_id'],
      ['sensor_assignment_publications', 'publication_blob'],
      ['sensor_assignment_publications', 'signature'],
      ['sensor_assignment_publications', 'signing_credential_id'],
      ['sensor_assignment_artifacts', 'authorization_blob'],
      ['sensor_assignment_artifacts', 'authorization_signature'],
      ['sensor_assignment_artifacts', 'grant_blob'],
      ['sensor_assignment_artifacts', 'grant_signature'],
      ['sensor_assignment_artifacts', 'signing_credential_id'],
      ['sensor_assignment_receipts', 'receipt_blob'],
      ['sensor_assignment_receipts', 'accepted_transport_signer'],
      ['sensor_assignment_receipts', 'signature']
    ];

    for (const [table, col] of droppedChecks) {
      const colDef = SPEC.tables[table].columns[col];
      expect(colDef.action).toBe('drop');
      expect(colDef.dla_type).toBeNull();
    }
  });

  test('preserves non-auth logical metadata blobs', () => {
    const logicalBlobs = [
      ['sensor_logical_intents', 'intent_blob'],
      ['sensor_logical_purpose_requests', 'request_blob'],
      ['sensor_logical_import_applications', 'result_blob']
    ];

    for (const [table, col] of logicalBlobs) {
      const colDef = SPEC.tables[table].columns[col];
      expect(colDef.action).toBe('codec');
      expect(colDef.source_type).toBe('BLOB');
      expect(colDef.dla_type).toBe('BLOB');
    }
  });

  test('digest classes are properly assigned to content vs opaque hashes', () => {
    expect(SPEC.tables.sensor_config_revisions.columns.payload_hash.digest_class)
      .toBe(DIGEST_CLASSES.RECOMPUTABLE_CONTENT);
    expect(SPEC.tables.sensor_calibration_revisions.columns.payload_hash.digest_class)
      .toBe(DIGEST_CLASSES.RECOMPUTABLE_CONTENT);
    expect(SPEC.tables.sensor_events.columns.payload_hash.digest_class)
      .toBe(DIGEST_CLASSES.RECOMPUTABLE_CONTENT);
    expect(SPEC.tables.sensor_logical_name_events.columns.request_sha256.digest_class)
      .toBe(DIGEST_CLASSES.RECOMPUTABLE_CONTENT);
    expect(SPEC.tables.sensor_logical_intents.columns.intent_hash.digest_class)
      .toBe(DIGEST_CLASSES.RECOMPUTABLE_CONTENT);

    expect(SPEC.tables.sensor_activation_authorizations.columns.artifact_sha256.digest_class)
      .toBe(DIGEST_CLASSES.OPAQUE_SOURCE);
    expect(SPEC.tables.sensor_activation_transitions.columns.authorization_sha256.digest_class)
      .toBe(DIGEST_CLASSES.OPAQUE_SOURCE);
    expect(SPEC.tables.sensor_assignment_node_maps.columns.map_hash.digest_class)
      .toBe(DIGEST_CLASSES.OPAQUE_SOURCE);
    expect(SPEC.tables.sensor_assignment_requests.columns.request_hash.digest_class)
      .toBe(DIGEST_CLASSES.OPAQUE_SOURCE);
    expect(SPEC.tables.sensor_assignment_operations.columns.desired_hash.digest_class)
      .toBe(DIGEST_CLASSES.OPAQUE_SOURCE);
    expect(SPEC.tables.sensor_assignment_publications.columns.publication_hash.digest_class)
      .toBe(DIGEST_CLASSES.OPAQUE_SOURCE);
    expect(SPEC.tables.sensor_assignment_artifacts.columns.authorization_hash.digest_class)
      .toBe(DIGEST_CLASSES.OPAQUE_SOURCE);
    expect(SPEC.tables.sensor_assignment_receipts.columns.receipt_hash.digest_class)
      .toBe(DIGEST_CLASSES.OPAQUE_SOURCE);
  });

  test('rowid projections for sensor_events and sensor_migration_checkpoints', () => {
    expect(SPEC.tables.sensor_events.source_rowid_column).toBe('event_rowid');
    expect(SPEC.tables.sensor_migration_checkpoints.source_rowid_column).toBe('checkpoint_rowid');
    expect(SPEC.tables.sensor_producers.source_rowid_column).toBeNull();
  });

  test('project descriptors build static SELECT without SELECT * and with CAST AS BLOB for TEXT', () => {
    const descriptors = getSourceProjectDescriptors();
    expect(Object.keys(descriptors).length).toBe(41);

    for (const [tableName, desc] of Object.entries(descriptors)) {
      expect(desc.sourceSelectSql).not.toContain('SELECT *');
      expect(desc.sourceSelectSql).toContain(`FROM ${tableName}`);
      expect(desc.sourceSelectSql).toContain(`ORDER BY ${desc.orderBy}`);
      expect(desc.dlaInsertSql).toContain(`INSERT INTO ${desc.dlaTable}`);
      expect(desc.projectedColumns.length).toBe(desc.dlaColumns.length);

      for (const col of desc.projectedColumns) {
        if (col.type === 'TEXT') {
          expect(desc.sourceSelectSql).toContain(`CAST(${col.name} AS BLOB) AS ${col.name}`);
        }
      }
    }

    const eventDesc = descriptors.sensor_events;
    expect(eventDesc.sourceSelectSql).toContain('rowid AS event_rowid');
    expect(eventDesc.dlaColumns).toContain('event_rowid');

    const checkpointDesc = descriptors.sensor_migration_checkpoints;
    expect(checkpointDesc.sourceSelectSql).toContain('rowid AS checkpoint_rowid');
    expect(checkpointDesc.dlaColumns).toContain('checkpoint_rowid');
  });

  test('buildTableDescriptors returns null for dropped tables and handles fallback defaults', () => {
    expect(buildTableDescriptors('sensor_writer_coordinator', SPEC.tables.sensor_writer_coordinator)).toBeNull();

    // Fallback dla_table and dla_type
    const fallbackDesc = buildTableDescriptors('custom_table', {
      action: 'include',
      pk: ['id'],
      orderBy: 'rowid ASC',
      source_rowid_column: null,
      columns: {
        id: { source_type: 'TEXT', action: 'codec', notnull: true, pk: 1, digest_class: 'none' }
      }
    });
    expect(fallbackDesc.dlaTable).toBe('custom_table');
    expect(fallbackDesc.projectedColumns[0].type).toBe('TEXT');
  });

  test('normalizeTypeName normalizes SQLite data types correctly', () => {
    expect(normalizeTypeName('INTEGER')).toBe('INTEGER');
    expect(normalizeTypeName('INT')).toBe('INTEGER');
    expect(normalizeTypeName('BIGINT')).toBe('INTEGER');
    expect(normalizeTypeName('REAL')).toBe('REAL');
    expect(normalizeTypeName('FLOAT')).toBe('REAL');
    expect(normalizeTypeName('DOUBLE')).toBe('REAL');
    expect(normalizeTypeName('BLOB')).toBe('BLOB');
    expect(normalizeTypeName('TEXT')).toBe('TEXT');
    expect(normalizeTypeName('VARCHAR(255)')).toBe('TEXT');
    expect(normalizeTypeName('')).toBe('TEXT');
  });

  test('validateSourceInventory succeeds on clean real V10 database', () => {
    expect(validateSourceInventory(v10Db)).toBe(true);
  });

  test('validateSourceInventory rejects invalid db handle or wrong user_version', () => {
    expect(() => validateSourceInventory(null)).toThrow(/Database handle must be provided/);
    expect(() => validateSourceInventory({})).toThrow(/Database handle must be provided/);

    const testDb = createRealV10Database();
    testDb.pragma('user_version = 9');
    expect(() => validateSourceInventory(testDb)).toThrow(/user_version 10/);
    testDb.close();
  });

  test('validateSourceInventory rejects when V10 schema is invalid', () => {
    const testDb = createRealV10Database();
    testDb.exec('DROP TRIGGER sensor_logical_series_no_delete');
    expect(() => validateSourceInventory(testDb)).toThrow(/Missing V10 object|V10 schema validation failed/i);
    testDb.close();
  });

  test('validateSourceInventory rejects invalid inventories before validating their V10 state', () => {
    // 1. Missing table
    const dbMissingTable = new Database(':memory:');
    dbMissingTable.pragma('user_version = 10');
    expect(() => validateSourceInventory(dbMissingTable))
      .toThrow(/missing expected table/i);
    dbMissingTable.close();

    // 2. Unclassified table
    const dbUnclassifiedTable = new Database(':memory:');
    dbUnclassifiedTable.pragma('user_version = 10');
    for (const [name, sql] of expectedV10Objects()) {
      if (sql.startsWith('CREATE TABLE')) dbUnclassifiedTable.exec(sql);
    }
    dbUnclassifiedTable.exec('CREATE TABLE unclassified_extra (id TEXT PRIMARY KEY)');
    expect(() => validateSourceInventory(dbUnclassifiedTable))
      .toThrow(/unclassified table: unclassified_extra/i);
    dbUnclassifiedTable.close();

    // 3. Unclassified column
    const dbUnclassifiedCol = new Database(':memory:');
    dbUnclassifiedCol.pragma('user_version = 10');
    for (const [name, sql] of expectedV10Objects()) {
      if (sql.startsWith('CREATE TABLE')) {
        if (name === 'sensor_producers') {
          dbUnclassifiedCol.exec('CREATE TABLE sensor_producers (producer_id TEXT PRIMARY KEY, node_id TEXT NOT NULL, terrarium_id TEXT NOT NULL, label TEXT NOT NULL, created_at_ms INTEGER NOT NULL, rogue_col TEXT)');
        } else {
          dbUnclassifiedCol.exec(sql);
        }
      }
    }
    expect(() => validateSourceInventory(dbUnclassifiedCol))
      .toThrow(/unclassified column: rogue_col/i);
    dbUnclassifiedCol.close();

    // 4. Missing column
    const dbMissingCol = new Database(':memory:');
    dbMissingCol.pragma('user_version = 10');
    for (const [name, sql] of expectedV10Objects()) {
      if (sql.startsWith('CREATE TABLE')) {
        if (name === 'sensor_producers') {
          dbMissingCol.exec('CREATE TABLE sensor_producers (producer_id TEXT PRIMARY KEY, node_id TEXT NOT NULL, terrarium_id TEXT NOT NULL, label TEXT NOT NULL)');
        } else {
          dbMissingCol.exec(sql);
        }
      }
    }
    expect(() => validateSourceInventory(dbMissingCol))
      .toThrow(/missing expected column: created_at_ms/i);
    dbMissingCol.close();

    // 5. Type mismatch
    const dbTypeMismatch = new Database(':memory:');
    dbTypeMismatch.pragma('user_version = 10');
    for (const [name, sql] of expectedV10Objects()) {
      if (sql.startsWith('CREATE TABLE')) {
        if (name === 'sensor_producers') {
          dbTypeMismatch.exec('CREATE TABLE sensor_producers (producer_id TEXT PRIMARY KEY, node_id TEXT NOT NULL, terrarium_id TEXT NOT NULL, label TEXT NOT NULL, created_at_ms BLOB NOT NULL)');
        } else {
          dbTypeMismatch.exec(sql);
        }
      }
    }
    expect(() => validateSourceInventory(dbTypeMismatch))
      .toThrow(/Type mismatch for sensor_producers.created_at_ms: expected INTEGER, got BLOB/);
    dbTypeMismatch.close();
  });

  test('getTableSpec throws for unknown table name or non-string', () => {
    expect(() => getTableSpec('non_existent_table')).toThrow(/Unknown table: non_existent_table/);
    expect(() => getTableSpec(123)).toThrow(/Unknown table: 123/);
  });

  test('errors module exports and functions work correctly', () => {
    const errWithoutDetails = new DlaError(ERROR_CODES.DLA_SPEC_INVALID, 'test error');
    expect(errWithoutDetails.name).toBe('DlaError');
    expect(errWithoutDetails.code).toBe(ERROR_CODES.DLA_SPEC_INVALID);
    expect(errWithoutDetails.details).toEqual({});

    const errWithDetails = new DlaError(ERROR_CODES.DLA_SPEC_INVALID, 'test error', { foo: 'bar' });
    expect(errWithDetails.details).toEqual({ foo: 'bar' });

    const e1 = createDlaError(ERROR_CODES.DLA_SPEC_INVALID, 'msg1');
    expect(isDlaError(e1)).toBe(true);
    expect(isDlaError(e1, ERROR_CODES.DLA_SPEC_INVALID)).toBe(true);
    expect(isDlaError(e1, ERROR_CODES.DLA_CODEC_INVALID)).toBe(false);

    expect(isDlaError(new Error('plain'))).toBe(false);
    expect(isDlaError(null)).toBe(false);
    expect(isDlaError(undefined)).toBe(false);

    const specErr = dlaSpecError('spec error');
    expect(specErr.code).toBe(ERROR_CODES.DLA_SPEC_INVALID);
    const specErrWithDetails = dlaSpecError('spec error', { a: 1 });
    expect(specErrWithDetails.details).toEqual({ a: 1 });

    const codecErr = dlaCodecError('codec error');
    expect(codecErr.code).toBe(ERROR_CODES.DLA_CODEC_INVALID);
    const codecErrWithDetails = dlaCodecError('codec error', { b: 2 });
    expect(codecErrWithDetails.details).toEqual({ b: 2 });

    const schemaErr = dlaSchemaError('schema error');
    expect(schemaErr.code).toBe(ERROR_CODES.DLA_SCHEMA_INVALID);
    const schemaErrWithDetails = dlaSchemaError('schema error', { c: 3 });
    expect(schemaErrWithDetails.details).toEqual({ c: 3 });

    const evidenceErr = dlaEvidenceError('evidence error');
    expect(evidenceErr.code).toBe(ERROR_CODES.DLA_EVIDENCE_MISMATCH);
    const evidenceErrWithDetails = dlaEvidenceError('evidence error', { d: 4 });
    expect(evidenceErrWithDetails.details).toEqual({ d: 4 });
  });

  test('canonicalJson and spec data SHA256 helper', () => {
    expect(canonicalJson(null)).toBe('null');
    expect(canonicalJson(123)).toBe('123');
    expect(canonicalJson('hello')).toBe('"hello"');
    expect(canonicalJson(true)).toBe('true');
    expect(canonicalJson([1, 'a', false])).toBe('[1,"a",false]');
    expect(canonicalJson({ z: 1, a: 2, m: { y: 3, b: 4 } })).toBe('{"a":2,"m":{"b":4,"y":3},"z":1}');

    const specSha = getCanonicalSpecDataSha256();
    expect(specSha).toBe(SPEC_DATA_SHA256);
    expect(typeof specSha).toBe('string');
    expect(specSha).toMatch(/^[0-9a-f]{64}$/);
  });

  test('readSourceRows streaming and storage class validation', () => {
    expect(() => [...readSourceRows(null, {})]).toThrow(/Database handle must be provided/);
    expect(() => [...readSourceRows(v10Db, null)]).toThrow(/Valid tableDescriptor must be provided/);
    expect(() => [...readSourceRows(v10Db, {})]).toThrow(/Valid tableDescriptor must be provided/);

    const testDb = new Database(':memory:');
    testDb.exec(`
      CREATE TABLE test_sample (
        id TEXT NOT NULL,
        num INTEGER NOT NULL,
        val REAL,
        raw BLOB
      );
    `);

    // Insert valid data: including integral REAL 1.0
    testDb.prepare('INSERT INTO test_sample VALUES (?, ?, ?, ?)').run('text-1', 42, 1.0, Buffer.from('blobby'));
    testDb.prepare('INSERT INTO test_sample VALUES (?, ?, ?, ?)').run('text-2', 99, 2.5, null);

    const descriptor = {
      tableName: 'test_sample',
      dlaTable: 'test_sample',
      orderBy: 'id ASC',
      sourceRowidColumn: null,
      sourceSelectSql: 'SELECT typeof(id) AS __typeof_id, CAST(id AS BLOB) AS id, typeof(num) AS __typeof_num, num, typeof(val) AS __typeof_val, val, typeof(raw) AS __typeof_raw, raw FROM test_sample ORDER BY id ASC',
      projectedColumns: [
        { name: 'id', type: 'TEXT', notnull: true },
        { name: 'num', type: 'INTEGER', notnull: true },
        { name: 'val', type: 'REAL', notnull: false },
        { name: 'raw', type: 'BLOB', notnull: false }
      ]
    };

    const rows = [...readSourceRows(testDb, descriptor)];
    expect(rows.length).toBe(2);

    // Verify row 1
    const r1 = rows[0];
    expect(r1.__typeof_id).toBeUndefined();
    expect(r1.__typeof_num).toBeUndefined();
    expect(r1.__typeof_val).toBeUndefined();
    expect(r1.__typeof_raw).toBeUndefined();
    expect(Buffer.isBuffer(r1.id)).toBe(true);
    expect(r1.id.toString('utf8')).toBe('text-1');
    expect(typeof r1.num).toBe('bigint');
    expect(r1.num).toBe(42n);
    expect(typeof r1.val).toBe('number');
    expect(r1.val).toBe(1.0);
    expect(Buffer.isBuffer(r1.raw)).toBe(true);
    expect(r1.raw.toString('utf8')).toBe('blobby');

    // Verify row 2 with nulls
    const r2 = rows[1];
    expect(r2.val).toBe(2.5);
    expect(r2.raw).toBeNull();

    // Test storage class mismatch: BLOB stored in TEXT column
    const corruptDb1 = new Database(':memory:');
    corruptDb1.exec('CREATE TABLE test_sample (id TEXT NOT NULL, num INTEGER, val REAL, raw BLOB);');
    corruptDb1.prepare('INSERT INTO test_sample VALUES (?, ?, ?, ?)').run(Buffer.from('corrupt'), 1, 1.0, null);
    expect(() => [...readSourceRows(corruptDb1, descriptor)]).toThrow(/Storage class mismatch for id: expected text, got blob/);
    corruptDb1.close();

    // Test storage class mismatch: TEXT stored in INTEGER column
    const corruptDb2 = new Database(':memory:');
    corruptDb2.exec('CREATE TABLE test_sample (id TEXT NOT NULL, num INTEGER, val REAL, raw BLOB);');
    corruptDb2.prepare('INSERT INTO test_sample VALUES (?, ?, ?, ?)').run('text', 'not-an-int', 1.0, null);
    expect(() => [...readSourceRows(corruptDb2, descriptor)]).toThrow(/Storage class mismatch for num: expected integer, got text/);
    corruptDb2.close();

    // Test storage class mismatch: TEXT stored in REAL column
    const corruptDb3 = new Database(':memory:');
    corruptDb3.exec('CREATE TABLE test_sample (id TEXT NOT NULL, num INTEGER, val REAL, raw BLOB);');
    corruptDb3.prepare('INSERT INTO test_sample VALUES (?, ?, ?, ?)').run('text', 1, 'bad-text-in-real', null);
    expect(() => [...readSourceRows(corruptDb3, descriptor)]).toThrow(/Storage class mismatch for val: expected real, got text/);
    corruptDb3.close();

    // Test storage class mismatch: TEXT stored in BLOB column
    const corruptDb4 = new Database(':memory:');
    corruptDb4.exec('CREATE TABLE test_sample (id TEXT NOT NULL, num INTEGER, val REAL, raw BLOB);');
    corruptDb4.prepare('INSERT INTO test_sample VALUES (?, ?, ?, ?)').run('text', 1, 1.5, 'text-not-blob');
    expect(() => [...readSourceRows(corruptDb4, descriptor)]).toThrow(/Storage class mismatch for raw: expected blob, got text/);
    corruptDb4.close();

    // Test null in notnull column
    const corruptDb5 = new Database(':memory:');
    corruptDb5.exec('CREATE TABLE test_sample (id TEXT, num INTEGER, val REAL, raw BLOB);');
    corruptDb5.prepare('INSERT INTO test_sample VALUES (?, ?, ?, ?)').run(null, 1, 1.5, null);
    expect(() => [...readSourceRows(corruptDb5, descriptor)]).toThrow(/Column id cannot be null/);
    corruptDb5.close();

    testDb.close();
  });
});
