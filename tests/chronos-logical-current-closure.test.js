'use strict';

const { execFileSync } = require('child_process');
const path = require('path');
const Database = require('better-sqlite3');
const { createCurrentSensorAuthoritySchema } = require('../lib/sensor-authority-current-schema');
const { createSensorAssignmentDomain } = require('../lib/sensor-assignment-domain');
const { createSensorLogicalSeriesDomain } = require('../lib/sensor-logical-series-domain');
const { canonicalCompanionArchive, canonicalBytes, sha256 } = require('../lib/sensor-logical-series-canonical');
const { importConfirmationCodeV2 } = require('../lib/sensor-logical-series-v2-canonical');
const { heldCoordinator } = require('./helpers/sensor-logical-v2-domain-fixture');

test('fresh production assignment/shared/browser closure excludes old databases and offline tooling', () => {
  const loaded = JSON.parse(execFileSync(process.execPath, ['-e', `
    require('./lib/sensor-logical-series-domain');
    require('./lib/sensor-assignment-domain');
    require('./lib/services/sensor-assignment-browser');
    console.log(JSON.stringify(Object.keys(require.cache)));
  `], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8' }));
  expect(loaded.filter(file => /sensor-authority-schema(?:-v[89])?\.js$|sensor-authority-store(?:-v[789])?\.js$|\/scripts\/.*offline/.test(file))).toEqual([]);
});

function database() {
  const db = new Database(':memory:');
  createCurrentSensorAuthoritySchema(db);
  return db;
}

function v1Document() {
  const entry = value => ({ ...value, entry_sha256: sha256(canonicalBytes(value)) });
  const payload = {
    format: 'gaia-sensor-logical-series', version: 1,
    generated_at: '2026-10-25T00:00:00.000Z', source_schema: 9,
    series: [entry({ series_id: 'series-11111111-1111-4111-8111-111111111111', terrarium_id: 'terra', recorded_label: 'temp', name: 'Warm zone', purpose: 'temperature', name_version: 1, status: 'detached', created_at_ms: 1 })],
    name_events: [], rename_requests: [],
    name_reservations: [entry({ terrarium_id: 'terra', name: 'Warm zone', series_id: 'series-11111111-1111-4111-8111-111111111111', reserved_at_ms: 1 })], memberships: []
  };
  return canonicalCompanionArchive({ ...payload, document_sha256: sha256(canonicalBytes(payload)) });
}

test('generic aliases are the existing current functions and preserve V1-document admission, held coordinator, and replay', () => {
  const db = database();
  try {
    const domain = createSensorAssignmentDomain({ database: db, now: () => 100 });
    expect(domain.exportLogicalSeriesMetadata).toBe(domain.exportLogicalSeriesMetadataV2);
    expect(domain.previewLogicalSeriesMetadata).toBe(domain.previewLogicalSeriesMetadataV10);
    expect(domain.applyLogicalSeriesMetadata).toBe(domain.applyLogicalSeriesMetadataV10);
    expect(domain.exportLogicalSeriesMetadata()).toMatchObject({ version: 2, source_schema: 10 });
    const doc = v1Document();
    expect(domain.previewLogicalSeriesMetadata(doc.bytes, () => true)).toMatchObject({ series_add: 1 });
    const input = { document: doc.value, document_sha256: doc.sha256, confirmation_code: importConfirmationCodeV2(doc.sha256) };
    expect(() => domain.applyLogicalSeriesMetadata(input, () => true)).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_RECOVERY_BLOCKED', status: 503 }));
    heldCoordinator(db, doc.value, 1);
    db.prepare("UPDATE sensor_writer_coordinator SET owner='wrong'").run();
    expect(() => domain.applyLogicalSeriesMetadata(input, () => true)).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_RECOVERY_BLOCKED' }));
    heldCoordinator(db, doc.value, 1);
    expect(domain.applyLogicalSeriesMetadata(input, () => true)).toMatchObject({ result: 'applied', series_added: 1 });
    expect(domain.applyLogicalSeriesMetadata(input, () => true)).toMatchObject({ result: 'applied', replayed: true });
    expect(db.prepare('SELECT purpose_version FROM sensor_logical_series').get()).toEqual({ purpose_version: 1 });
    expect(db.prepare('SELECT count(*) n FROM sensor_logical_purpose_events').get().n).toBe(0);
  } finally { db.close(); }
});

test('shared constructor exposes only list/get/rename and preserves injected and default dependencies', () => {
  expect(() => createSensorLogicalSeriesDomain({})).toThrow('database is required');
  expect(() => createSensorLogicalSeriesDomain({ database: { prepare() {} } })).toThrow('database is required');
  const db = database();
  try {
    const domain = createSensorLogicalSeriesDomain({ database: db });
    expect(Object.keys(domain)).toEqual(['listLogicalSeries', 'getLogicalSeries', 'renameLogicalSeries']);
    expect(domain.listLogicalSeries()).toEqual({ contract_version: 'sensor-logical-series-browser-v1', series: [] });
    expect(domain.getLogicalSeries('series-11111111-1111-4111-8111-111111111111')).toBeNull();
    db.prepare('INSERT INTO sensor_logical_series VALUES (?,?,?,?,?,?,?,?,?,?)').run('series-11111111-1111-4111-8111-111111111111', 'terra', 'temp', 'Warm zone', 'temperature', 1, 'detached', 1, 1, 1);
    db.prepare('INSERT INTO sensor_logical_name_reservations VALUES (?,?,?,?)').run('terra', 'Warm zone', 'series-11111111-1111-4111-8111-111111111111', 1);
    const input = { operation_id: '11111111-1111-4111-8111-111111111111', series_id: 'series-11111111-1111-4111-8111-111111111111', base_name_version: 1, name: 'Basking zone' };
    expect(() => domain.renameLogicalSeries({ ...input, series_id: 'series-44444444-4444-4444-8444-444444444444' })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_NOT_FOUND', status: 404 }));
    expect(domain.renameLogicalSeries(input)).toMatchObject({ name_version: 2, result: 'renamed' });
    expect(domain.renameLogicalSeries(input)).toMatchObject({ name_version: 2, result: 'replay' });
    expect(() => domain.renameLogicalSeries({ ...input, operation_id: '22222222-2222-4222-8222-222222222222' })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_STALE_VERSION', status: 409 }));
    const stagedId = 'series-33333333-3333-4333-8333-333333333333';
    db.prepare('INSERT INTO sensor_logical_series VALUES (?,?,?,?,?,?,?,?,?,?)').run(stagedId, 'terra', 'humidity', 'Pending', 'humidity', 1, 'staged', 1, 1, 1);
    expect(() => domain.renameLogicalSeries({ ...input, operation_id: '33333333-3333-4333-8333-333333333333', series_id: stagedId })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_STAGED', status: 409 }));
    const event = db.prepare('SELECT * FROM sensor_logical_name_events').get();
    const { entry_sha256, ...payload } = event;
    expect(entry_sha256).toBe(sha256(canonicalBytes(payload)));
    expect(domain.getLogicalSeries(input.series_id)).toMatchObject({ name: 'Basking zone' });
  } finally { db.close(); }
});
