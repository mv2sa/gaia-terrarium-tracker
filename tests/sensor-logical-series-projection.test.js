'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSensorLogicalProjectionResolver } = require('../lib/sensor-logical-series-projection');
const { v7Database } = require('./helpers/sensor-authority-v8-fixture');
const { migrateV7ToV8 } = require('../lib/sensor-authority-schema-v8');
const { migrateV8ToV9 } = require('../lib/sensor-authority-schema-v9');
const {
  validateV10,
  canonicalPurposeRequest
} = require('../lib/sensor-authority-schema-v10');
const { migrateV9ToV10 } = require('../scripts/sensor-authority-v10-offline-migration');
const { canonicalBytes, sha256 } = require('../lib/sensor-logical-series-canonical');
const Database = require('better-sqlite3');
const { createDlaSchema, DLA_APPLICATION_ID, DLA_USER_VERSION } = require('../lib/sensor-authority-dla/schema');
const { createPositiveClosureFixture, copyV10ToDla } = require('./helpers/dla-closure-fixture');

function createV9Db() {
  const db = v7Database();
  migrateV7ToV8(db);
  migrateV8ToV9(db);
  return db;
}

function createV10Db() {
  const db = createV9Db();
  migrateV9ToV10(db);
  return db;
}

function makePurposeRequestDoc(operationId, seriesId, basePurposeVersion, purpose) {
  return canonicalPurposeRequest({
    contract_version: 'sensor-logical-purpose-update-v1',
    operation_id: operationId,
    series_id: seriesId,
    base_purpose_version: basePurposeVersion,
    purpose
  });
}

function makePurposeEvent(e) {
  const payload = {
    event_id: e.event_id,
    operation_id: e.operation_id,
    series_id: e.series_id,
    prior_purpose: e.prior_purpose,
    new_purpose: e.new_purpose,
    prior_version: e.prior_version,
    new_version: e.new_version,
    request_sha256: e.request_sha256,
    created_at_ms: e.created_at_ms
  };
  const entry_sha256 = sha256(canonicalBytes(payload));
  return { ...payload, entry_sha256 };
}

describe('sensor-logical-series-projection', () => {
  test('resolves descriptor from database by producerId or terrarium/recordedLabel scope', () => {
    const db = createV9Db();
    const resolver = createSensorLogicalProjectionResolver({ database: db });

    // Resolve by producerId
    const resByProducer = resolver.resolveDescriptor({ producerId: 'producer-a' });
    expect(resByProducer).toEqual({
      series_id: expect.any(String),
      name: 'temp',
      purpose: 'temp',
      recorded_label: 'temp',
      metadata_status: 'resolved'
    });
    expect(Object.keys(resByProducer)).toEqual(['series_id', 'name', 'purpose', 'recorded_label', 'metadata_status']);

    // Resolve by scope
    const resByScope = resolver.resolveDescriptor({ terrariumId: 'terra', recordedLabel: 'temp' });
    expect(resByScope).toEqual({
      series_id: expect.any(String),
      name: 'temp',
      purpose: 'temp',
      recorded_label: 'temp',
      metadata_status: 'resolved'
    });
    expect(Object.keys(resByScope)).toEqual(['series_id', 'name', 'purpose', 'recorded_label', 'metadata_status']);

    db.close();
  });

  test('throws typed errors when database is missing, parameters are empty, or lookup misses', () => {
    const resolverWithoutDb = createSensorLogicalProjectionResolver({});
    expect(() => resolverWithoutDb.resolveDescriptor({ terrariumId: 'terra', recordedLabel: 'unknown_label' })).toThrow(
      expect.objectContaining({ code: 'SENSOR_AUTHORITY_DISABLED', status: 503, retryable: true })
    );

    // Handle empty params
    expect(() => resolverWithoutDb.resolveDescriptor()).toThrow(
      expect.objectContaining({ code: 'SENSOR_AUTHORITY_DISABLED', status: 503, retryable: true })
    );

    const defaultResolver = createSensorLogicalProjectionResolver();
    expect(() => defaultResolver.resolveDescriptor({ terrariumId: 'terra', recordedLabel: 'temp' })).toThrow(
      expect.objectContaining({ code: 'SENSOR_AUTHORITY_DISABLED', status: 503, retryable: true })
    );

    // resolver without prepare method
    const invalidDbResolver = createSensorLogicalProjectionResolver({ database: {} });
    expect(() => invalidDbResolver.resolveDescriptor({ terrariumId: 'terra', recordedLabel: 'temp' })).toThrow(
      expect.objectContaining({ code: 'SENSOR_AUTHORITY_DISABLED', status: 503, retryable: true })
    );
  });

  test('request-scoped openDatabase safely opens and closes db per resolveDescriptor call and fails closed on query error', () => {
    const db = createV9Db();
    let openCount = 0;
    let closeCount = 0;

    const fakeDb = {
      prepare: jest.fn((...args) => db.prepare(...args)),
      pragma: jest.fn((...args) => db.pragma(...args)),
      close: jest.fn(() => {
        closeCount += 1;
      })
    };

    const resolver = createSensorLogicalProjectionResolver({
      openDatabase: () => {
        openCount += 1;
        return fakeDb;
      }
    });

    const res1 = resolver.resolveDescriptor({ producerId: 'producer-a' });
    expect(res1.metadata_status).toBe('resolved');
    expect(openCount).toBe(1);
    expect(closeCount).toBe(1);

    const res2 = resolver.resolveDescriptor({ terrariumId: 'terra', recordedLabel: 'temp' });
    expect(res2.metadata_status).toBe('resolved');
    expect(openCount).toBe(2);
    expect(closeCount).toBe(2);

    // listLogicalSeries also safely opens and closes
    const listRes = resolver.listLogicalSeries();
    expect(listRes.contract_version).toBe('sensor-logical-series-browser-v1');
    expect(openCount).toBe(3);
    expect(closeCount).toBe(3);

    // If query fails, db is still closed and error is rethrown
    fakeDb.prepare = jest.fn(() => { throw new Error('query failed'); });
    expect(() => resolver.resolveDescriptor({ terrariumId: 'terra', recordedLabel: 'temp' })).toThrow(/query failed/);
    expect(openCount).toBe(4);
    expect(closeCount).toBe(4);

    expect(() => resolver.listLogicalSeries()).toThrow(/query failed/);
    expect(openCount).toBe(5);
    expect(closeCount).toBe(5);

    // OpenDatabase returning null
    const nullDbResolver = createSensorLogicalProjectionResolver({ openDatabase: () => null });
    expect(() => nullDbResolver.resolveDescriptor({ terrariumId: 'terra', recordedLabel: 'temp' })).toThrow(
      expect.objectContaining({ code: 'SENSOR_AUTHORITY_DISABLED' })
    );

    // DB handle without close method handles gracefully
    const noCloseDbResolver = createSensorLogicalProjectionResolver({
      openDatabase: () => ({ prepare: (...args) => db.prepare(...args), pragma: (...args) => db.pragma(...args) })
    });
    expect(noCloseDbResolver.resolveDescriptor({ producerId: 'producer-a' }).metadata_status).toBe('resolved');

    db.close();
  });

  test('producer-based lookup fails closed with typed error when producerId is unknown', () => {
    const db = createV9Db();
    const resolver = createSensorLogicalProjectionResolver({ database: db });

    // Known scope 'temp' exists for 'producer-a', but we query with unknown producerId 'producer-unknown' -> throws 404
    expect(() => resolver.resolveDescriptor({
      producerId: 'producer-unknown',
      terrariumId: 'terra',
      recordedLabel: 'temp'
    })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_UNRESOLVED', status: 404 }));

    // Producer provided without scope throws
    expect(() => resolver.resolveDescriptor({ producerId: 'producer-unknown' })).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_UNRESOLVED', status: 404 })
    );

    // Scope lookup for unknown label throws 404
    expect(() => resolver.resolveDescriptor({ terrariumId: 'terra', recordedLabel: 'unknown_label' })).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_UNRESOLVED', status: 404 })
    );

    // Empty parameters when DB is present throws 400
    expect(() => resolver.resolveDescriptor({})).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_UNRESOLVED', status: 400 })
    );

    // Missing terrariumId with recordedLabel throws 400
    expect(() => resolver.resolveDescriptor({ recordedLabel: 'temp' })).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_UNRESOLVED', status: 400 })
    );

    // Missing recordedLabel with terrariumId throws 400
    expect(() => resolver.resolveDescriptor({ terrariumId: 'terra' })).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_UNRESOLVED', status: 400 })
    );

    // listLogicalSeries on projection resolver
    const list = resolver.listLogicalSeries();
    expect(list).toMatchObject({
      contract_version: 'sensor-logical-series-browser-v1',
      series: expect.any(Array)
    });
    expect(list.series.length).toBeGreaterThan(0);

    // openDatabase where close() throws is silently swallowed
    const closeErrorDb = {
      prepare: jest.fn((...args) => db.prepare(...args)),
      pragma: jest.fn((...args) => db.pragma(...args)),
      close: jest.fn(() => { throw new Error('close error'); })
    };
    const swallowCloseResolver = createSensorLogicalProjectionResolver({
      openDatabase: () => closeErrorDb
    });
    const resSwallow = swallowCloseResolver.resolveDescriptor({ producerId: 'producer-a' });
    expect(resSwallow.metadata_status).toBe('resolved');

    db.close();
  });

  test('validates projection version and rejects invalid version inputs with 400 SENSOR_LOGICAL_PROJECTION_VERSION_INVALID', () => {
    const db = createV10Db();
    const resolver = createSensorLogicalProjectionResolver({ database: db });

    const invalidInputs = [
      { version: 0 },
      { version: 3 },
      { version: -1 },
      { version: 1.5 },
      { version: NaN },
      { version: Infinity },
      { version: -Infinity },
      { version: -0 },
      { version: '1' },
      { version: '2' },
      { version: 'v2' },
      { version: null },
      { version: true },
      { version: false },
      { version: {} },
      { version: [] }
    ];

    for (const invalid of invalidInputs) {
      expect(() => resolver.resolveDescriptor({ producerId: 'producer-a', ...invalid })).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_PROJECTION_VERSION_INVALID', status: 400, retryable: false })
      );
      expect(() => resolver.listLogicalSeries(invalid)).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_PROJECTION_VERSION_INVALID', status: 400, retryable: false })
      );
    }

    // Non-object inputs
    const nonObjectInputs = [null, 'invalid', 123, true, false, []];
    for (const nonObj of nonObjectInputs) {
      expect(() => resolver.resolveDescriptor(nonObj)).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_PROJECTION_VERSION_INVALID', status: 400, retryable: false })
      );
      expect(() => resolver.listLogicalSeries(nonObj)).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_PROJECTION_VERSION_INVALID', status: 400, retryable: false })
      );
    }

    db.close();
  });

  test('V2 against V9 schema fails closed with SENSOR_LOGICAL_PROJECTION_V2_UNAVAILABLE', () => {
    const db = createV9Db();
    const resolver = createSensorLogicalProjectionResolver({ database: db });

    // resolveDescriptor with version: 2 on V9
    expect(() => resolver.resolveDescriptor({ producerId: 'producer-a', version: 2 })).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_PROJECTION_V2_UNAVAILABLE', status: 400, retryable: false })
    );
    expect(() => resolver.resolveDescriptor({ terrariumId: 'terra', recordedLabel: 'temp', version: 2 })).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_PROJECTION_V2_UNAVAILABLE', status: 400, retryable: false })
    );

    // listLogicalSeries with version: 2 on V9
    expect(() => resolver.listLogicalSeries({ version: 2 })).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_PROJECTION_V2_UNAVAILABLE', status: 400, retryable: false })
    );

    // Fallback path when db.pragma is missing and fallback to prepare returns version < 10 or undefined
    const mockV9PrepareOnly = {
      prepare: jest.fn(sql => {
        if (sql.includes('PRAGMA user_version')) return { get: () => ({ user_version: 9 }) };
        return db.prepare(sql);
      })
    };
    const resolverV9Fallback = createSensorLogicalProjectionResolver({ database: mockV9PrepareOnly });
    expect(() => resolverV9Fallback.listLogicalSeries({ version: 2 })).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_PROJECTION_V2_UNAVAILABLE' })
    );

    const mockUndefinedVersionDb = {
      prepare: jest.fn(sql => {
        if (sql.includes('PRAGMA user_version')) return { get: () => undefined };
        return db.prepare(sql);
      })
    };
    const resolverUndef = createSensorLogicalProjectionResolver({ database: mockUndefinedVersionDb });
    expect(() => resolverUndef.listLogicalSeries({ version: 2 })).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_PROJECTION_V2_UNAVAILABLE' })
    );

    db.close();
  });

  test('golden shape and JSON byte assertions show V9 v1 unchanged, V10 v1 byte-identical, and V10 v2 with only purpose_version', () => {
    const v9Db = createV9Db();
    const v10Db = createV10Db();

    const v9Resolver = createSensorLogicalProjectionResolver({ database: v9Db });
    const v10Resolver = createSensorLogicalProjectionResolver({ database: v10Db });

    // 1. Resolve descriptor by producer
    const v9DescProd = v9Resolver.resolveDescriptor({ producerId: 'producer-a' });
    const v9DescProdExplicit1 = v9Resolver.resolveDescriptor({ producerId: 'producer-a', version: 1 });
    const v10DescProdDefault = v10Resolver.resolveDescriptor({ producerId: 'producer-a' });
    const v10DescProdExplicit1 = v10Resolver.resolveDescriptor({ producerId: 'producer-a', version: 1 });
    const v10DescProdExplicit2 = v10Resolver.resolveDescriptor({ producerId: 'producer-a', version: 2 });

    const expectedV1DescKeys = ['series_id', 'name', 'purpose', 'recorded_label', 'metadata_status'];
    const expectedV2DescKeys = ['series_id', 'name', 'purpose', 'purpose_version', 'recorded_label', 'metadata_status'];

    expect(Object.keys(v9DescProd)).toEqual(expectedV1DescKeys);
    expect(Object.keys(v9DescProdExplicit1)).toEqual(expectedV1DescKeys);
    expect(Object.keys(v10DescProdDefault)).toEqual(expectedV1DescKeys);
    expect(Object.keys(v10DescProdExplicit1)).toEqual(expectedV1DescKeys);
    expect(Object.keys(v10DescProdExplicit2)).toEqual(expectedV2DescKeys);

    // Exact byte equality between default v10 and explicit version:1 v10
    const bytesDefault = Buffer.from(JSON.stringify(v10DescProdDefault));
    const bytesExplicit1 = Buffer.from(JSON.stringify(v10DescProdExplicit1));
    expect(bytesDefault.equals(bytesExplicit1)).toBe(true);

    // Values match between V9 and V10 V1
    expect(v10DescProdDefault).toEqual(v9DescProd);
    expect('purpose_version' in v9DescProd).toBe(false);
    expect('purpose_version' in v10DescProdDefault).toBe(false);
    expect('purpose_version' in v10DescProdExplicit1).toBe(false);

    // V2 descriptor has persisted purpose_version = 1
    expect(v10DescProdExplicit2.purpose_version).toBe(1);
    expect(v10DescProdExplicit2).toEqual({
      ...v10DescProdDefault,
      purpose_version: 1
    });

    // 2. Resolve descriptor by scope
    const v9DescScope = v9Resolver.resolveDescriptor({ terrariumId: 'terra', recordedLabel: 'temp' });
    const v10DescScopeDefault = v10Resolver.resolveDescriptor({ terrariumId: 'terra', recordedLabel: 'temp' });
    const v10DescScopeExplicit1 = v10Resolver.resolveDescriptor({ terrariumId: 'terra', recordedLabel: 'temp', version: 1 });
    const v10DescScopeExplicit2 = v10Resolver.resolveDescriptor({ terrariumId: 'terra', recordedLabel: 'temp', version: 2 });

    expect(Object.keys(v9DescScope)).toEqual(expectedV1DescKeys);
    expect(Object.keys(v10DescScopeDefault)).toEqual(expectedV1DescKeys);
    expect(Object.keys(v10DescScopeExplicit1)).toEqual(expectedV1DescKeys);
    expect(Object.keys(v10DescScopeExplicit2)).toEqual(expectedV2DescKeys);

    expect(Buffer.from(JSON.stringify(v10DescScopeDefault)).equals(Buffer.from(JSON.stringify(v10DescScopeExplicit1)))).toBe(true);
    expect(v10DescScopeDefault).toEqual(v9DescScope);
    expect(v10DescScopeExplicit2).toEqual({
      ...v10DescScopeDefault,
      purpose_version: 1
    });

    // 3. listLogicalSeries
    const v9List = v9Resolver.listLogicalSeries();
    const v9ListExplicit1 = v9Resolver.listLogicalSeries({ version: 1 });
    const v10ListDefault = v10Resolver.listLogicalSeries();
    const v10ListExplicit1 = v10Resolver.listLogicalSeries({ version: 1 });
    const v10ListExplicit2 = v10Resolver.listLogicalSeries({ version: 2 });

    expect(v9List.contract_version).toBe('sensor-logical-series-browser-v1');
    expect(v9ListExplicit1.contract_version).toBe('sensor-logical-series-browser-v1');
    expect(v10ListDefault.contract_version).toBe('sensor-logical-series-browser-v1');
    expect(v10ListExplicit1.contract_version).toBe('sensor-logical-series-browser-v1');
    expect(v10ListExplicit2.contract_version).toBe('sensor-logical-series-browser-v2');

    const expectedV1SeriesKeys = ['series_id', 'terrarium_id', 'recorded_label', 'name', 'purpose', 'name_version', 'status'];
    const expectedV2SeriesKeys = ['series_id', 'terrarium_id', 'recorded_label', 'name', 'purpose', 'name_version', 'status', 'purpose_version'];

    for (const s of v9List.series) expect(Object.keys(s)).toEqual(expectedV1SeriesKeys);
    for (const s of v10ListDefault.series) expect(Object.keys(s)).toEqual(expectedV1SeriesKeys);
    for (const s of v10ListExplicit1.series) expect(Object.keys(s)).toEqual(expectedV1SeriesKeys);
    for (const s of v10ListExplicit2.series) expect(Object.keys(s)).toEqual(expectedV2SeriesKeys);

    expect(Buffer.from(JSON.stringify(v10ListDefault)).equals(Buffer.from(JSON.stringify(v10ListExplicit1)))).toBe(true);
    expect(v10ListDefault).toEqual(v9List);

    for (let i = 0; i < v10ListDefault.series.length; i += 1) {
      const v1Row = v10ListDefault.series[i];
      const v2Row = v10ListExplicit2.series[i];
      expect(v2Row).toEqual({
        ...v1Row,
        purpose_version: 1
      });
    }

    // Support fallback prepare-based user_version check for V10
    const mockV10PrepareOnly = {
      prepare: jest.fn(sql => {
        if (sql.includes('PRAGMA user_version')) return { get: () => ({ user_version: 10 }) };
        return v10Db.prepare(sql);
      })
    };
    const resolverV10Fallback = createSensorLogicalProjectionResolver({ database: mockV10PrepareOnly });
    const fallbackV2List = resolverV10Fallback.listLogicalSeries({ version: 2 });
    expect(fallbackV2List.contract_version).toBe('sensor-logical-series-browser-v2');

    // Scope / producer lookup misses on V2 return 404
    expect(() => v10Resolver.resolveDescriptor({ producerId: 'unknown-prod', version: 2 })).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_UNRESOLVED', status: 404 })
    );
    expect(() => v10Resolver.resolveDescriptor({ terrariumId: 'terra', recordedLabel: 'unknown-scope', version: 2 })).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_UNRESOLVED', status: 404 })
    );
    expect(() => v10Resolver.resolveDescriptor({ version: 2 })).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_UNRESOLVED', status: 400 })
    );

    v9Db.close();
    v10Db.close();
  });

  test('listLogicalSeries excludes staged series and maintains deterministic terrarium_id, name, series_id order', () => {
    const db = createV10Db();

    // Insert additional series in various states and orders
    db.prepare(`
      INSERT INTO sensor_logical_series (series_id, terrarium_id, recorded_label, name, purpose, name_version, status, created_at_ms, updated_at_ms, purpose_version)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('s-staged', 'terra', 'staged-lbl', 'A Staged Series', 'Staged purpose', 1, 'staged', 100, 100, 1);

    db.prepare(`
      INSERT INTO sensor_logical_series (series_id, terrarium_id, recorded_label, name, purpose, name_version, status, created_at_ms, updated_at_ms, purpose_version)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('s-retired', 'terra', 'retired-lbl', 'Alpha Name', 'Retired purpose', 1, 'retired', 100, 100, 1);

    db.prepare(`
      INSERT INTO sensor_logical_series (series_id, terrarium_id, recorded_label, name, purpose, name_version, status, created_at_ms, updated_at_ms, purpose_version)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('s-alpha-2', 'terra', 'alpha-2-lbl', 'Alpha Name', 'Alpha 2 purpose', 1, 'active', 100, 100, 1);

    db.prepare(`
      INSERT INTO sensor_logical_series (series_id, terrarium_id, recorded_label, name, purpose, name_version, status, created_at_ms, updated_at_ms, purpose_version)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('s-z-terra', 'z-terra', 'z-lbl', 'Beta Name', 'Beta purpose', 1, 'active', 100, 100, 1);

    const resolver = createSensorLogicalProjectionResolver({ database: db });

    const listV1 = resolver.listLogicalSeries();
    const listV2 = resolver.listLogicalSeries({ version: 2 });

    // Assert staged series is excluded from both
    expect(listV1.series.some(s => s.series_id === 's-staged')).toBe(false);
    expect(listV2.series.some(s => s.series_id === 's-staged')).toBe(false);

    // Assert retired and active series are present
    expect(listV1.series.some(s => s.series_id === 's-retired')).toBe(true);
    expect(listV2.series.some(s => s.series_id === 's-retired')).toBe(true);

    // Assert deterministic sort order: terrarium_id ASC, name ASC, series_id ASC
    const idsV1 = listV1.series.map(s => `${s.terrarium_id}:${s.name}:${s.series_id}`);
    const sortedIdsV1 = [...idsV1].sort();
    expect(idsV1).toEqual(sortedIdsV1);

    const idsV2 = listV2.series.map(s => `${s.terrarium_id}:${s.name}:${s.series_id}`);
    const sortedIdsV2 = [...idsV2].sort();
    expect(idsV2).toEqual(sortedIdsV2);

    db.close();
  });

  test('regression: advancing Purpose via valid Stage A ledger transactions reflects current Purpose in V1 and exact advanced purpose_version in V2', () => {
    const db = createV10Db();
    const resolver = createSensorLogicalProjectionResolver({ database: db });

    const initialSeries = db.prepare("SELECT series_id, purpose, purpose_version FROM sensor_logical_series WHERE terrarium_id='terra' AND recorded_label='temp'").get();
    expect(initialSeries.purpose_version).toBe(1);

    // Initial check (v1 and v2)
    const initV1Scope = resolver.resolveDescriptor({ terrariumId: 'terra', recordedLabel: 'temp' });
    const initV2Scope = resolver.resolveDescriptor({ terrariumId: 'terra', recordedLabel: 'temp', version: 2 });
    expect(initV1Scope.purpose).toBe('temp');
    expect('purpose_version' in initV1Scope).toBe(false);
    expect(initV2Scope.purpose).toBe('temp');
    expect(initV2Scope.purpose_version).toBe(1);

    // Advance purpose 1 -> 2 ('Basking temperature')
    const op1 = '11111111-1111-4111-8111-111111111111';
    const req1 = makePurposeRequestDoc(op1, initialSeries.series_id, 1, 'Basking temperature');
    db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(
      req1.value.operation_id, initialSeries.series_id, 1, 'Basking temperature', req1.bytes, req1.sha256, 'updated', 2, 200
    );
    const evt1 = makePurposeEvent({
      event_id: 'evt-1',
      operation_id: req1.value.operation_id,
      series_id: initialSeries.series_id,
      prior_purpose: initialSeries.purpose,
      new_purpose: 'Basking temperature',
      prior_version: 1,
      new_version: 2,
      request_sha256: req1.sha256,
      created_at_ms: 200
    });
    db.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(
      evt1.event_id, evt1.operation_id, evt1.series_id, evt1.prior_purpose, evt1.new_purpose, evt1.prior_version, evt1.new_version, evt1.request_sha256, evt1.created_at_ms, evt1.entry_sha256
    );
    db.prepare('UPDATE sensor_logical_series SET purpose=?, purpose_version=2, updated_at_ms=200 WHERE series_id=?').run(
      'Basking temperature', initialSeries.series_id
    );
    validateV10(db);

    // Verify after 1st advance
    const adv1V1Scope = resolver.resolveDescriptor({ terrariumId: 'terra', recordedLabel: 'temp' });
    const adv1V2Scope = resolver.resolveDescriptor({ terrariumId: 'terra', recordedLabel: 'temp', version: 2 });
    const adv1V1Prod = resolver.resolveDescriptor({ producerId: 'producer-a' });
    const adv1V2Prod = resolver.resolveDescriptor({ producerId: 'producer-a', version: 2 });

    expect(adv1V1Scope.purpose).toBe('Basking temperature');
    expect('purpose_version' in adv1V1Scope).toBe(false);
    expect(adv1V2Scope.purpose).toBe('Basking temperature');
    expect(adv1V2Scope.purpose_version).toBe(2);

    expect(adv1V1Prod.purpose).toBe('Basking temperature');
    expect('purpose_version' in adv1V1Prod).toBe(false);
    expect(adv1V2Prod.purpose).toBe('Basking temperature');
    expect(adv1V2Prod.purpose_version).toBe(2);

    const adv1ListV1 = resolver.listLogicalSeries();
    const adv1ListV2 = resolver.listLogicalSeries({ version: 2 });
    const seriesRowV1 = adv1ListV1.series.find(s => s.series_id === initialSeries.series_id);
    const seriesRowV2 = adv1ListV2.series.find(s => s.series_id === initialSeries.series_id);
    expect(seriesRowV1.purpose).toBe('Basking temperature');
    expect('purpose_version' in seriesRowV1).toBe(false);
    expect(seriesRowV2.purpose).toBe('Basking temperature');
    expect(seriesRowV2.purpose_version).toBe(2);

    // Advance purpose 2 -> 3 ('Primary warm basking spot')
    const op2 = '22222222-2222-4222-8222-222222222222';
    const req2 = makePurposeRequestDoc(op2, initialSeries.series_id, 2, 'Primary warm basking spot');
    db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(
      req2.value.operation_id, initialSeries.series_id, 2, 'Primary warm basking spot', req2.bytes, req2.sha256, 'updated', 3, 300
    );
    const evt2 = makePurposeEvent({
      event_id: 'evt-2',
      operation_id: req2.value.operation_id,
      series_id: initialSeries.series_id,
      prior_purpose: 'Basking temperature',
      new_purpose: 'Primary warm basking spot',
      prior_version: 2,
      new_version: 3,
      request_sha256: req2.sha256,
      created_at_ms: 300
    });
    db.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(
      evt2.event_id, evt2.operation_id, evt2.series_id, evt2.prior_purpose, evt2.new_purpose, evt2.prior_version, evt2.new_version, evt2.request_sha256, evt2.created_at_ms, evt2.entry_sha256
    );
    db.prepare('UPDATE sensor_logical_series SET purpose=?, purpose_version=3, updated_at_ms=300 WHERE series_id=?').run(
      'Primary warm basking spot', initialSeries.series_id
    );
    validateV10(db);

    // Verify after 2nd advance
    const adv2V1Scope = resolver.resolveDescriptor({ terrariumId: 'terra', recordedLabel: 'temp' });
    const adv2V2Scope = resolver.resolveDescriptor({ terrariumId: 'terra', recordedLabel: 'temp', version: 2 });
    expect(adv2V1Scope.purpose).toBe('Primary warm basking spot');
    expect('purpose_version' in adv2V1Scope).toBe(false);
    expect(adv2V2Scope.purpose).toBe('Primary warm basking spot');
    expect(adv2V2Scope.purpose_version).toBe(3);

    const adv2ListV1 = resolver.listLogicalSeries();
    const adv2ListV2 = resolver.listLogicalSeries({ version: 2 });
    const seriesRowV1Adv2 = adv2ListV1.series.find(s => s.series_id === initialSeries.series_id);
    const seriesRowV2Adv2 = adv2ListV2.series.find(s => s.series_id === initialSeries.series_id);
    expect(seriesRowV1Adv2.purpose).toBe('Primary warm basking spot');
    expect('purpose_version' in seriesRowV1Adv2).toBe(false);
    expect(seriesRowV2Adv2.purpose).toBe('Primary warm basking spot');
    expect(seriesRowV2Adv2.purpose_version).toBe(3);

    db.close();
  });

  test('sourceKind: "backup-dla" explicitly enables V2 projection on verified readonly DLA file while plain DBs and flags fail closed', () => {
    // 1. Genuine DLA file on disk opened readonly with query_only = ON
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dla-proj-disk-'));
    fs.chmodSync(tmpDir, 0o700);
    const dbPath = path.join(tmpDir, 'dla.sqlite');

    const fix = createPositiveClosureFixture();
    const initDb = new Database(dbPath);
    createDlaSchema(initDb);
    copyV10ToDla(fix.v10Db, initDb);
    initDb.close();
    fix.v10Db.close();
    fs.chmodSync(dbPath, 0o600);

    const dlaDb = new Database(dbPath, { readonly: true });
    dlaDb.pragma('query_only = ON');

    // Genuine DLA with sourceKind: 'backup-dla' resolves V1 and V2
    const dlaResolver = createSensorLogicalProjectionResolver({
      database: dlaDb,
      sourceKind: 'backup-dla'
    });
    const descV1 = dlaResolver.resolveDescriptor({ producerId: 'producer-a', version: 1 });
    expect(descV1.metadata_status).toBe('resolved');
    expect('purpose_version' in descV1).toBe(false);

    const descV2 = dlaResolver.resolveDescriptor({ producerId: 'producer-a', version: 2 });
    expect(descV2.metadata_status).toBe('resolved');
    expect(descV2.purpose_version).toBe(2);

    const listV1 = dlaResolver.listLogicalSeries({ version: 1 });
    expect(listV1.contract_version).toBe('sensor-logical-series-browser-v1');

    const listV2 = dlaResolver.listLogicalSeries({ version: 2 });
    expect(listV2.contract_version).toBe('sensor-logical-series-browser-v2');
    expect(listV2.series[0].purpose_version).toBe(2);

    // 2. In-memory DLA database with sourceKind: 'backup-dla' fails closed (not a readonly file handle)
    const inMemDla = new Database(':memory:');
    createDlaSchema(inMemDla);
    inMemDla.pragma('query_only = ON');
    const inMemResolver = createSensorLogicalProjectionResolver({
      database: inMemDla,
      sourceKind: 'backup-dla'
    });
    expect(() => inMemResolver.resolveDescriptor({ producerId: 'producer-a', version: 2 })).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_PROJECTION_V2_UNAVAILABLE', status: 400 })
    );
    inMemDla.close();

    // 3. Plain V1 DB with sourceKind: 'backup-dla' fails closed with SENSOR_LOGICAL_PROJECTION_V2_UNAVAILABLE
    const plainPath = path.join(tmpDir, 'plain.sqlite');
    const plainDbInit = new Database(plainPath);
    plainDbInit.prepare('CREATE TABLE sensor_logical_series (x INT)').run();
    plainDbInit.pragma('user_version = 1');
    plainDbInit.close();
    fs.chmodSync(plainPath, 0o600);

    const plainDb = new Database(plainPath, { readonly: true });
    plainDb.pragma('query_only = ON');
    const plainResolver = createSensorLogicalProjectionResolver({
      database: plainDb,
      sourceKind: 'backup-dla'
    });
    expect(() => plainResolver.resolveDescriptor({ producerId: 'producer-a', version: 2 })).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_PROJECTION_V2_UNAVAILABLE', status: 400 })
    );
    expect(() => plainResolver.listLogicalSeries({ version: 2 })).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_PROJECTION_V2_UNAVAILABLE', status: 400 })
    );
    plainDb.close();

    // 4. Writable DLA database on disk with sourceKind: 'backup-dla' fails closed (readonly !== true)
    const writableDlaDb = new Database(dbPath);
    writableDlaDb.pragma('query_only = OFF');
    const writableResolver = createSensorLogicalProjectionResolver({
      database: writableDlaDb,
      sourceKind: 'backup-dla'
    });
    expect(() => writableResolver.resolveDescriptor({ producerId: 'producer-a', version: 2 })).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_PROJECTION_V2_UNAVAILABLE', status: 400 })
    );
    writableDlaDb.close();

    // 5. Boolean flag or invalid string sourceKind does NOT bypass live V10 check on V9 database
    const v9Db = createV9Db();
    const boolResolver = createSensorLogicalProjectionResolver({
      database: v9Db,
      sourceKind: true
    });
    expect(() => boolResolver.resolveDescriptor({ producerId: 'producer-a', version: 2 })).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_PROJECTION_V2_UNAVAILABLE' })
    );

    const r1Resolver = createSensorLogicalProjectionResolver({
      database: v9Db,
      sourceKind: 'r1'
    });
    expect(() => r1Resolver.resolveDescriptor({ producerId: 'producer-a', version: 2 })).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_PROJECTION_V2_UNAVAILABLE' })
    );

    // 6. Non-conforming database handles for backup-dla branch (no pragma, empty name, memory flag, not query_only)
    const noPragmaResolver = createSensorLogicalProjectionResolver({
      database: { readonly: true, name: '/a/b.db', prepare: () => ({ get: () => null }) },
      sourceKind: 'backup-dla'
    });
    expect(() => noPragmaResolver.resolveDescriptor({ producerId: 'producer-a', version: 2 })).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_PROJECTION_V2_UNAVAILABLE' })
    );

    const noNameResolver = createSensorLogicalProjectionResolver({
      database: { readonly: true, name: '', pragma: () => 1, prepare: () => ({ get: () => null }) },
      sourceKind: 'backup-dla'
    });
    expect(() => noNameResolver.resolveDescriptor({ producerId: 'producer-a', version: 2 })).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_PROJECTION_V2_UNAVAILABLE' })
    );

    const memFlagResolver = createSensorLogicalProjectionResolver({
      database: { readonly: true, name: '/a/b.db', memory: true, pragma: () => 1, prepare: () => ({ get: () => null }) },
      sourceKind: 'backup-dla'
    });
    expect(() => memFlagResolver.resolveDescriptor({ producerId: 'producer-a', version: 2 })).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_PROJECTION_V2_UNAVAILABLE' })
    );

    const notQueryOnlyResolver = createSensorLogicalProjectionResolver({
      database: { readonly: true, name: '/a/b.db', pragma: () => 0, prepare: () => ({ get: () => null }) },
      sourceKind: 'backup-dla'
    });
    expect(() => notQueryOnlyResolver.resolveDescriptor({ producerId: 'producer-a', version: 2 })).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_PROJECTION_V2_UNAVAILABLE' })
    );

    v9Db.close();
    dlaDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('defaultVersion defaults to 2 when configured on resolver', () => {
    const v10Db = createV10Db();
    const v2Resolver = createSensorLogicalProjectionResolver({ database: v10Db, defaultVersion: 2 });
    expect(v2Resolver.listLogicalSeries().contract_version).toBe('sensor-logical-series-browser-v2');
    expect(v2Resolver.listLogicalSeries({}).contract_version).toBe('sensor-logical-series-browser-v2');
    expect(v2Resolver.resolveDescriptor({ producerId: 'producer-a' }).purpose_version).toBe(1);
    expect(v2Resolver.resolveDescriptor({ producerId: 'producer-a', version: undefined }).purpose_version).toBe(1);
    v10Db.close();
  });
});
