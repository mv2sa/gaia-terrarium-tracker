'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { createSensorAuthorityGroup } = require('../lib/server-wiring/sensor-authority-group');
const { canonicalImportApplicationResult, validateV10 } = require('../lib/sensor-authority-schema-v10');
const { migrateV9ToV10 } = require('../scripts/sensor-authority-v10-offline-migration');
const { createV9Fixture } = require('./helpers/sensor-authority-v10-fixture');
const {
  canonicalImportRecoveryMetadata,
  importOperationId
} = require('../lib/sensor-logical-series-v2-canonical');

function fixture() {
  const value = createV9Fixture();
  const db = new Database(value.dbPath);
  migrateV9ToV10(db);
  db.close();
  fs.chmodSync(value.dbPath, 0o600);
  const root = fs.mkdtempSync(path.join(path.dirname(value.tempDir), 'authority-group-v10-'));
  const authorityDir = path.join(root, 'authority');
  fs.renameSync(value.tempDir, authorityDir);
  return {
    tempDir: root,
    authorityDir,
    dbPath: path.join(authorityDir, path.basename(value.dbPath)),
    notesDir: path.join(root, 'notes'),
    authDir: path.join(root, 'notes', 'auth')
  };
}

function createGroup(value, env = {}, extra = {}) {
  fs.mkdirSync(value.notesDir, { recursive: true });
  return createSensorAuthorityGroup({
    env: {
      SENSOR_AUTHORITY_ENABLED: '1',
      SENSOR_AUTHORITY_DIR: value.authorityDir,
      SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v10',
      ...env
    },
    notesDir: value.notesDir,
    authDir: value.authDir,
    loadRegistry: () => ({ terrariums: [{ id: 'terra-1' }, { id: 'terra-2' }] }),
    getRegistryTerrariums: registry => registry.terrariums,
    fs,
    Database,
    now: () => 100,
    ...extra
  });
}

function metadata(documentSha256, archiveVersion = 2) {
  const operationId = importOperationId(documentSha256);
  const canonical = canonicalImportRecoveryMetadata({
    contract_version: 'sensor-logical-series-companion-import-coordinator-v1',
    operation_id: operationId,
    document_sha256: documentSha256,
    archive_version: archiveVersion
  });
  return { operationId, canonical };
}

describe('sensor authority group V10 integration', () => {
  test('export facade forwards only explicit isolated paths and all media fallbacks', () => {
    jest.resetModules();
    const snapshot = jest.fn(value => value);
    const factory = jest.fn(() => ({ snapshotLogicalAuthorityForExport: snapshot }));
    jest.doMock('../lib/sensor-logical-authority-export-maintenance', () => ({ createSensorLogicalAuthorityExportMaintenance: factory }));
    try {
      jest.isolateModules(() => {
        const { createSensorAuthorityGroup: create } = require('../lib/server-wiring/sensor-authority-group');
        for (const [env, mediaDir, options, expected] of [
          [{}, undefined, undefined, undefined],
          [{}, undefined, { mediaDir: '/explicit', snapshotParent: '/private' }, '/explicit'],
          [{}, '/group', {}, '/group'],
          [{ MEDIA_DIR: '/media' }, undefined, {}, '/media'],
          [{ SENSOR_MEDIA_DIR: '/sensor-media' }, undefined, {}, '/sensor-media']
        ]) {
          const group = create({ env, mediaDir, notesDir: '/notes', fs: {}, Database });
          const result = group.snapshotLogicalAuthorityForExport(options);
          expect(result.mediaDir).toBe(expected);
          expect(result.snapshotParent).toBe(options?.snapshotParent);
          expect(factory.mock.calls.at(-1)[0].mediaDir).toBe(expected);
        }
      });
    } finally {
      jest.dontMock('../lib/sensor-logical-authority-export-maintenance');
      jest.resetModules();
    }
  });
  test('initializes fresh V10 database on startup when file does not exist', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v10-fresh-init-'));
    const notesDir = path.join(root, 'notes');
    const authorityDir = path.join(root, 'authority');
    const authDir = path.join(notesDir, 'auth');
    fs.mkdirSync(notesDir);
    fs.mkdirSync(authorityDir, { mode: 0o700 });
    const freshDbPath = path.join(authorityDir, 'sensor-authority.db');
    expect(fs.existsSync(freshDbPath)).toBe(false);

    const group = createSensorAuthorityGroup({
      env: { SENSOR_AUTHORITY_ENABLED: '1', SENSOR_AUTHORITY_DIR: authorityDir },
      notesDir,
      authDir,
      registryFile: path.join(notesDir, 'terrariums.json'),
      loadRegistry: () => ({ terrariums: [] }),
      getRegistryTerrariums: () => [],
      fs,
      Database
    });

    expect(fs.existsSync(freshDbPath)).toBe(true);
    expect(group.runtimeSchema).toBe('v10');
    const opened = group.service.open();
    expect(opened.pragma('user_version', { simple: true })).toBe(10);
    opened.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('default environment remains dormant', () => {
    const original = process.env.SENSOR_AUTHORITY_ENABLED;
    process.env.SENSOR_AUTHORITY_ENABLED = '0';
    try {
      const disabled = createSensorAuthorityGroup({
        notesDir: '/notes', authDir: '/notes/auth', fs: {}, Database
      });
      expect(disabled.config.enabled).toBe(false);
    } finally {
      if (original === undefined) delete process.env.SENSOR_AUTHORITY_ENABLED;
      else process.env.SENSOR_AUTHORITY_ENABLED = original;
    }
  });
  test('disabled request scopes and missing registry dependencies fail closed', () => {
    const group = createSensorAuthorityGroup({ env: {}, notesDir: '/notes', fs: {}, Database });
    expect(() => group.withAssignmentReadOnlyRequest(() => {})).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_V8_UNAVAILABLE' }));
    expect(group.validateTerrarium(null)).toBe(false);
    expect(() => group.validateTerrarium('terra')).toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_VALIDATOR_UNAVAILABLE' }));
    const partial = createSensorAuthorityGroup({ env: {}, notesDir: '/notes', fs: {}, Database, loadRegistry: () => ({}) });
    expect(() => partial.validateTerrarium('terra')).toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_VALIDATOR_UNAVAILABLE' }));
  });
  test('opens exact V10 request scopes, exposes projection v2, and keeps Purpose independently disabled by default', () => {
    const value = fixture();
    const group = createGroup(value, { SENSOR_ASSIGNMENT_CONTROLS_ENABLED: '1' });
    expect(group).toMatchObject({
      runtimeSchema: 'v10',
      assignmentControlsEnabled: true,
      purposeEditEnabled: false
    });
    expect(group.service.open().pragma('user_version', { simple: true })).toBe(10);
    const projected = group.logicalProjectionResolver.listLogicalSeries({ version: 2 });
    expect(projected.contract_version).toBe('sensor-logical-series-browser-v2');
    expect(projected.series).not.toHaveLength(0);
    expect(projected.series.every(series => series.purpose_version === 1)).toBe(true);
    const requestResult = group.withAssignmentRequest(domain => ({
      list: domain.listLogicalSeries({ version: 2 }),
      hasPurpose: typeof domain.updatePurpose === 'function',
      hasV2Export: typeof domain.exportLogicalSeriesMetadataV2 === 'function'
    }));
    expect(requestResult.list.contract_version).toBe('sensor-logical-series-browser-v2');
    expect(requestResult.hasPurpose).toBe(true);
    expect(requestResult.hasV2Export).toBe(true);
    expect(typeof group.snapshotLogicalAuthorityForExport).toBe('function');
    const readOnly = group.withAssignmentReadOnlyRequest(domain => domain.listLogicalSeries());
    expect(readOnly.contract_version).toBe('sensor-logical-series-browser-v1');
    group.service.open().close();
    fs.rmSync(value.tempDir, { recursive: true, force: true });
  });

  test('enabled Purpose request updates only through the V10 facade and validates authority', () => {
    const value = fixture();
    const group = createGroup(value, { SENSOR_PURPOSE_EDIT_ENABLED: '1' });
    expect(group.purposeEditEnabled).toBe(true);
    const result = group.withAssignmentRequest(domain => {
      const series = domain.listLogicalSeries({ version: 2 }).series[0];
      return domain.updatePurpose({
        contract_version: 'sensor-logical-purpose-update-v1',
        operation_id: '11111111-1111-4111-8111-111111111111',
        series_id: series.series_id,
        base_purpose_version: series.purpose_version,
        purpose: 'Basking zone'
      });
    });
    expect(result).toMatchObject({ result: 'updated', purpose: 'Basking zone', purpose_version: 2 });
    const db = group.service.open();
    validateV10(db);
    expect(db.prepare('SELECT COUNT(*) count FROM sensor_logical_purpose_events').get().count).toBe(1);
    db.close();
    fs.rmSync(value.tempDir, { recursive: true, force: true });
  });

  test('ordinary Assign and Reassign create staged series on the ten-column V10 schema', () => {
    for (const kind of ['assign', 'reassign']) {
      const value = fixture();
      const group = createGroup(value, { SENSOR_ASSIGNMENT_CONTROLS_ENABLED: '1' });
      const result = group.withAssignmentRequest(domain => {
        const map = domain.getNodeMap('node-1');
        const operationId = kind === 'assign'
          ? '22222222-2222-4222-8222-222222222222'
          : '33333333-3333-4333-8333-333333333333';
        if (kind === 'assign') {
          return domain.assign({
            operation_id: operationId,
            node_id: 'node-1',
            base_version: map.node_version,
            destination: { channel: 5, terrarium: 'terra-2', name: 'New probe', purpose: 'Ambient monitoring' }
          });
        }
        return domain.reassign({
          operation_id: operationId,
          node_id: 'node-1',
          base_version: map.node_version,
          source: { terrarium: 'terra-1', label: 'temp' },
          destination: { channel: 5, terrarium: 'terra-2', name: 'Moved probe', purpose: 'Ambient monitoring' },
          confirm_remove_all: false
        });
      });
      expect(result).toMatchObject({ result: 'transition', phase: 'requested' });
      const db = group.service.open();
      const series = db.prepare('SELECT status,purpose_version FROM sensor_logical_series WHERE series_id=?').get(result.series_id);
      expect(series).toEqual({ status: 'staged', purpose_version: 1 });
      validateV10(db);
      db.close();
      fs.rmSync(value.tempDir, { recursive: true, force: true });
    }
  });

  test('V10 logical import maintenance binds canonical metadata and releases on success or callback failure', () => {
    const value = fixture();
    const group = createGroup(value);
    for (const shouldThrow of [false, true]) {
      const documentSha256 = shouldThrow ? 'b'.repeat(64) : 'a'.repeat(64);
      const operationId = importOperationId(documentSha256);
      const callback = jest.fn(() => {
        const row = group.service.open().prepare('SELECT * FROM sensor_writer_coordinator').get();
        expect(row).toMatchObject({ operation_id: operationId, owner: 'v10-logical-series-companion-import', type: 'import', scope: 'all', phase: 'held' });
        expect(JSON.parse(row.recovery_metadata)).toMatchObject({ operation_id: operationId, document_sha256: documentSha256, archive_version: 2 });
        if (shouldThrow) throw new Error('callback failed');
        return 'ok';
      });
      if (shouldThrow) {
        expect(() => group.withLogicalImportMaintenance({ operationId, documentSha256, archiveVersion: 2 }, callback)).toThrow('callback failed');
      } else {
        expect(group.withLogicalImportMaintenance({ operationId, documentSha256, archiveVersion: 2 }, callback)).toBe('ok');
      }
      expect(group.service.open().prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(0);
    }
    group.service.open().close();
    fs.rmSync(value.tempDir, { recursive: true, force: true });
  });

  test('pre-hold drain failure cleans only its exact coordinator and leaves no orphan', () => {
    const value = fixture();
    const group = createGroup(value);
    const release = group.service.admitIngest();
    const documentSha256 = 'c'.repeat(64);
    const operationId = importOperationId(documentSha256);
    expect(() => group.withLogicalImportMaintenance({ operationId, documentSha256, archiveVersion: 2 }, () => {})).toThrow(
      expect.objectContaining({ code: 'SENSOR_COORDINATOR_DRAINING' })
    );
    expect(group.service.open().prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(0);
    release();
    group.service.open().close();
    fs.rmSync(value.tempDir, { recursive: true, force: true });
  });

  test('disabled maintenance rejects before storage and exact release races remain blocked', () => {
    const disabled = createSensorAuthorityGroup({
      env: { SENSOR_AUTHORITY_ENABLED: '0' },
      notesDir: '/notes', authDir: '/notes/auth', fs: {}, Database
    });
    expect(() => disabled.withLogicalImportMaintenance({
      operationId: '11111111-1111-4111-8111-111111111111', documentSha256: 'a'.repeat(64), archiveVersion: 2
    }, () => {})).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_V10_REQUIRED' }));

    const value = fixture();
    const group = createGroup(value);
    const documentSha256 = 'f'.repeat(64);
    const operationId = importOperationId(documentSha256);
    expect(() => group.withLogicalImportMaintenance({ operationId, documentSha256, archiveVersion: 2 }, () => {
      group.service.open().prepare('DELETE FROM sensor_writer_coordinator').run();
    })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_RECOVERY_BLOCKED' }));
    expect(group.service.open().prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(0);
    group.service.open().close();
    fs.rmSync(value.tempDir, { recursive: true, force: true });
  });

  test('metadata binding failure removes the exact draining coordinator', () => {
    const value = fixture();
    function MetadataFailDatabase(...args) {
      const db = new Database(...args);
      const prepare = db.prepare.bind(db);
      db.prepare = sql => {
        if (String(sql).includes('UPDATE sensor_writer_coordinator SET recovery_metadata=')) {
          return { run: () => ({ changes: 0 }) };
        }
        return prepare(sql);
      };
      return db;
    }
    const group = createGroup(value, {}, { Database: MetadataFailDatabase });
    const documentSha256 = 'a'.repeat(64);
    const operationId = importOperationId(documentSha256);
    expect(() => group.withLogicalImportMaintenance({ operationId, documentSha256, archiveVersion: 2 }, () => {})).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_RECOVERY_BLOCKED' })
    );
    expect(group.service.open().prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(0);
    group.service.open().close();
    fs.rmSync(value.tempDir, { recursive: true, force: true });
  });

  test.each(['unbound', 'bound'])('pre-hold %s metadata mutation is retained and recovery blocks cleanup', phase => {
    const value = fixture();
    function RacingDatabase(...args) {
      const db = new Database(...args);
      const prepare = db.prepare.bind(db);
      db.prepare = sql => {
        if (String(sql).includes('UPDATE sensor_writer_coordinator SET recovery_metadata=')) {
          if (phase === 'unbound') {
            return { run: () => {
              prepare("UPDATE sensor_writer_coordinator SET recovery_metadata='changed' WHERE singleton=1").run();
              return { changes: 0 };
            } };
          }
          const statement = prepare(sql);
          return { run: (...values) => {
            const result = statement.run(...values);
            prepare("UPDATE sensor_writer_coordinator SET recovery_metadata='changed' WHERE singleton=1").run();
            return result;
          } };
        }
        return prepare(sql);
      };
      return db;
    }
    const group = createGroup(value, {}, { Database: RacingDatabase });
    if (phase === 'bound') group.service.holdMaintenance = () => { throw Object.assign(new Error('hold failed'), { code: 'SENSOR_COORDINATOR_DRAINING' }); };
    const documentSha256 = phase === 'bound' ? 'b'.repeat(64) : 'a'.repeat(64);
    const operationId = importOperationId(documentSha256);
    expect(() => group.withLogicalImportMaintenance({ operationId, documentSha256, archiveVersion: 2 }, () => {})).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_RECOVERY_BLOCKED' })
    );
    const coordinator = group.service.open().prepare('SELECT recovery_metadata,phase FROM sensor_writer_coordinator').get();
    expect(coordinator).toEqual({ recovery_metadata: 'changed', phase: 'draining' });
    group.service.open().close();
    fs.rmSync(value.tempDir, { recursive: true, force: true });
  });

  test('startup releases exact held rolled-back import and exact committed proof, but blocks malformed state', () => {
    for (const committed of [false, true]) {
      const value = fixture();
      const db = new Database(value.dbPath);
      const documentSha256 = committed ? 'e'.repeat(64) : 'd'.repeat(64);
      const { operationId, canonical } = metadata(documentSha256);
      db.prepare("INSERT INTO sensor_writer_coordinator VALUES (1,?,?,?,?,?,?,?,?)").run(
        operationId, 'v10-logical-series-companion-import', 'import', 'all', 'held', 1, 1, canonical.bytes.toString('utf8')
      );
      if (committed) {
        const proof = canonicalImportApplicationResult({
          contract_version: 'sensor-logical-series-import-application-v1', operation_id: operationId,
          document_sha256: documentSha256, archive_version: 2, result: 'no_change',
          series_added: 0, name_events_added: 0, rename_requests_added: 0,
          purpose_events_added: 0, purpose_requests_added: 0, reservations_added: 0,
          memberships_added: 0, detached_memberships: 0, applied_at_ms: 100
        });
        db.prepare('INSERT INTO sensor_logical_import_applications VALUES (?,?,?,?,?,?)').run(
          documentSha256, operationId, 2, proof.bytes, proof.sha256, 100
        );
      }
      db.close();
      const group = createGroup(value);
      expect(group.service.open().prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(0);
      group.service.open().close();
      fs.rmSync(value.tempDir, { recursive: true, force: true });
    }

    const malformed = fixture();
    const db = new Database(malformed.dbPath);
    const { operationId } = metadata('f'.repeat(64));
    db.prepare("INSERT INTO sensor_writer_coordinator VALUES (1,?,?,?,?,?,?,?,?)").run(
      operationId, 'v10-logical-series-companion-import', 'import', 'all', 'held', 1, 1, '{}'
    );
    db.close();
    expect(() => createGroup(malformed)).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_RECOVERY_BLOCKED' }));
    fs.rmSync(malformed.tempDir, { recursive: true, force: true });
  });
});
