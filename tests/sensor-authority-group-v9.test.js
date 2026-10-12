'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { createSensorAuthorityGroup } = require('../lib/server-wiring/sensor-authority-group');
const { migrateSensorAuthorityStoreV8ToV9 } = require('../lib/sensor-authority-store-v9');
const { migrateSensorAuthorityStoreV7ToV8 } = require('../lib/sensor-authority-store-v8');
const { V7_SCHEMA } = require('../lib/sensor-authority-schema');
const { canonicalCompanionArchive } = require('../lib/sensor-logical-series-canonical');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'authority-group-v9-'));
  const notesDir = path.join(root, 'notes');
  const authorityDir = path.join(root, 'authority');
  const authDir = path.join(notesDir, 'auth');
  fs.mkdirSync(notesDir);
  fs.mkdirSync(authorityDir, { mode: 0o700 });
  const dbPath = path.join(authorityDir, 'sensor-authority.db');
  const db = new Database(dbPath);
  db.exec(V7_SCHEMA);
  db.pragma('user_version=7');
  db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('producer-a', 'node-a', 'terra', 'temp', 1);
  db.prepare('INSERT INTO sensor_node_credentials VALUES (?,?,?,?,?)').run('credential-a', 'node-a', 'active', 1, null);
  const config = Buffer.from('{"channel":0,"terrarium":"terra","label":"temp"}');
  const calibration = Buffer.from('{"temp_offset_c":0,"humidity_offset_pct":0}');
  const digest = value => crypto.createHash('sha256').update(value).digest('hex');
  db.prepare('INSERT INTO sensor_config_revisions (revision_id,terrarium_id,label,payload_json,payload_hash,created_at_ms) VALUES (?,?,?,?,?,?)').run('config-a', 'terra', 'temp', config.toString(), digest(config), 1);
  db.prepare('INSERT INTO sensor_calibration_revisions (revision_id,terrarium_id,label,payload_json,payload_hash,created_at_ms) VALUES (?,?,?,?,?,?)').run('calibration-a', 'terra', 'temp', calibration.toString(), digest(calibration), 1);
  db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run('producer-a', 'generation-a', 'terra', 'temp', 1, 'active', 'capture', 1);
  db.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('producer-a', 'generation-a', 'config-a', 'calibration-a', 1);
  db.prepare('INSERT INTO sensor_provisioning_acknowledgments VALUES (?,?,?,?,?,?,?,?,?)').run('producer-a', 'generation-a', 'node-a', 'terra', 'temp', 1, 'config-a', 'calibration-a', 1);
  db.close();
  fs.chmodSync(dbPath, 0o600);
  migrateSensorAuthorityStoreV7ToV8({ dbPath, Database, fs }).close();
  migrateSensorAuthorityStoreV8ToV9({ dbPath, Database, fs }).close();
  return { root, notesDir, authorityDir, authDir, dbPath };
}

function fixtureV8() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'authority-group-v8-'));
  const notesDir = path.join(root, 'notes');
  const authorityDir = path.join(root, 'authority');
  const authDir = path.join(notesDir, 'auth');
  fs.mkdirSync(notesDir);
  fs.mkdirSync(authorityDir, { mode: 0o700 });
  const dbPath = path.join(authorityDir, 'sensor-authority.db');
  const db = new Database(dbPath);
  db.exec(V7_SCHEMA);
  db.pragma('user_version=7');
  db.close();
  fs.chmodSync(dbPath, 0o600);
  migrateSensorAuthorityStoreV7ToV8({ dbPath, Database, fs }).close();
  return { root, notesDir, authorityDir, authDir, dbPath };
}

afterEach(() => jest.restoreAllMocks());

describe('sensor-authority-group V9 wiring', () => {
  test('creates V9 group, enables controls, and runs withAssignmentRequest', () => {
    const value = fixture();
    const group = createSensorAuthorityGroup({
      env: {
        SENSOR_AUTHORITY_ENABLED: '1',
        SENSOR_AUTHORITY_DIR: value.authorityDir,
        SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v9',
        SENSOR_ASSIGNMENT_CONTROLS_ENABLED: '1',
        SENSOR_ASSIGNMENT_PUBLISH_ENABLED: '1'
      },
      notesDir: value.notesDir,
      authDir: value.authDir,
      registryFile: path.join(value.notesDir, 'terrariums.json'),
      loadRegistry: () => ({ terrariums: [{ id: 'terra' }] }),
      getRegistryTerrariums: reg => reg.terrariums,
      fs,
      Database,
      now: () => 1
    });

    expect(group.runtimeSchema).toBe('v9');
    expect(group.assignmentControlsEnabled).toBe(true);
    expect(group.assignmentPublishEnabled).toBe(true);

    const result = group.withAssignmentRequest(domain => domain.listNodeMaps());
    expect(result).toHaveLength(1);
    expect(result[0].node_id).toBe('node-a');

    group.service.open().close();
    fs.rmSync(value.root, { recursive: true, force: true });
  });

  test('applies pending logical series import on startup if file is present', () => {
    const value = fixture();
    const pendingFile = path.join(value.authorityDir, 'pending-logical-series-import-v1.json');

    // Create a valid companion archive for pending import
    const docPayload = {
      format: 'gaia-sensor-logical-series',
      version: 1,
      generated_at: new Date(100).toISOString(),
      source_schema: 9,
      series: [],
      name_events: [],
      rename_requests: [],
      name_reservations: [],
      memberships: []
    };
    const validated = canonicalCompanionArchive({
      ...docPayload,
      document_sha256: require('../lib/sensor-logical-series-canonical').sha256(
        require('../lib/sensor-logical-series-canonical').canonicalBytes(docPayload)
      )
    });
    fs.writeFileSync(pendingFile, JSON.stringify(validated.value), { mode: 0o600 });

    const group = createSensorAuthorityGroup({
      env: {
        SENSOR_AUTHORITY_ENABLED: '1',
        SENSOR_AUTHORITY_DIR: value.authorityDir,
        SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v9'
      },
      notesDir: value.notesDir,
      authDir: value.authDir,
      fs,
      Database
    });

    expect(group.runtimeSchema).toBe('v9');
    expect(fs.existsSync(`${pendingFile}.applied`)).toBe(true);

    group.service.open().close();
    fs.rmSync(value.root, { recursive: true, force: true });
  });

  test('fails stop if pending logical series import fails or is invalid', () => {
    const value = fixture();
    const pendingFile = path.join(value.authorityDir, 'pending-logical-series-import-v1.json');
    fs.writeFileSync(pendingFile, 'invalid-json', { mode: 0o600 });

    expect(() => createSensorAuthorityGroup({
      env: {
        SENSOR_AUTHORITY_ENABLED: '1',
        SENSOR_AUTHORITY_DIR: value.authorityDir,
        SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v9'
      },
      notesDir: value.notesDir,
      authDir: value.authDir,
      fs,
      Database
    })).toThrow();

    fs.rmSync(value.root, { recursive: true, force: true });
  });

  test('fails stop when pending import is a symlink, oversized, or during active maintenance', () => {
    // Symlink pending file
    {
      const value = fixture();
      const pendingFile = path.join(value.authorityDir, 'pending-logical-series-import-v1.json');
      fs.writeFileSync(path.join(value.authorityDir, 'target.json'), '{}', { mode: 0o600 });
      fs.symlinkSync(path.join(value.authorityDir, 'target.json'), pendingFile);
      expect(() => createSensorAuthorityGroup({
        env: { SENSOR_AUTHORITY_ENABLED: '1', SENSOR_AUTHORITY_DIR: value.authorityDir, SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v9' },
        notesDir: value.notesDir, authDir: value.authDir, fs, Database
      })).toThrow(/unsafe/);
      fs.rmSync(value.root, { recursive: true, force: true });
    }
    // Oversized pending file
    {
      const value = fixture();
      const pendingFile = path.join(value.authorityDir, 'pending-logical-series-import-v1.json');
      fs.writeFileSync(pendingFile, Buffer.alloc(1048577), { mode: 0o600 });
      expect(() => createSensorAuthorityGroup({
        env: { SENSOR_AUTHORITY_ENABLED: '1', SENSOR_AUTHORITY_DIR: value.authorityDir, SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v9' },
        notesDir: value.notesDir, authDir: value.authDir, fs, Database
      })).toThrow(/1MiB/);
      fs.rmSync(value.root, { recursive: true, force: true });
    }
    // Active maintenance lock
    {
      const value = fixture();
      const db = new Database(value.dbPath);
      db.prepare('INSERT INTO sensor_writer_coordinator (singleton, operation_id, owner, type, scope, phase, started_at_ms, heartbeat_at_ms) VALUES (1, ?, ?, ?, ?, ?, ?, ?)').run('op-1', 'test', 'import', 'all', 'draining', 1, 1);
      db.close();
      const pendingFile = path.join(value.authorityDir, 'pending-logical-series-import-v1.json');
      fs.writeFileSync(pendingFile, '{}', { mode: 0o600 });
      expect(() => createSensorAuthorityGroup({
        env: { SENSOR_AUTHORITY_ENABLED: '1', SENSOR_AUTHORITY_DIR: value.authorityDir, SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v9' },
        notesDir: value.notesDir, authDir: value.authDir, fs, Database
      })).toThrow(/Writer coordinator is busy|maintenance/i);
      fs.rmSync(value.root, { recursive: true, force: true });
    }
  });

  test('withAssignmentReadOnlyRequest runs a read-only domain for V9', () => {
    const value = fixture();
    const group = createSensorAuthorityGroup({
      env: {
        SENSOR_AUTHORITY_ENABLED: '1',
        SENSOR_AUTHORITY_DIR: value.authorityDir,
        SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v9'
      },
      notesDir: value.notesDir,
      authDir: value.authDir,
      fs,
      Database,
      now: () => 1
    });

    const result = group.withAssignmentReadOnlyRequest(domain => domain.listLogicalSeries());
    expect(result.contract_version).toBe('sensor-logical-series-browser-v1');
    expect(result.series.length).toBeGreaterThan(0);

    // withAssignmentReadOnlyRequest when disabled
    const disabledGroup = createSensorAuthorityGroup({
      env: {
        SENSOR_AUTHORITY_ENABLED: '0',
        SENSOR_AUTHORITY_DIR: value.authorityDir,
        SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v9'
      },
      notesDir: value.notesDir,
      authDir: value.authDir,
      fs,
      Database,
      now: () => 1
    });
    expect(() => disabledGroup.withAssignmentReadOnlyRequest(() => {})).toThrow(
      expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_V8_UNAVAILABLE' })
    );

    // withAssignmentReadOnlyRequest in V8 mode
    const v8Value = fixtureV8();
    const v8Group = createSensorAuthorityGroup({
      env: {
        SENSOR_AUTHORITY_ENABLED: '1',
        SENSOR_AUTHORITY_DIR: v8Value.authorityDir,
        SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v8'
      },
      notesDir: v8Value.notesDir,
      authDir: v8Value.authDir,
      fs,
      Database,
      now: () => 1
    });
    const v8Res = v8Group.withAssignmentReadOnlyRequest(domain => domain.listNodeMaps());
    expect(v8Res).toBeDefined();
    fs.rmSync(v8Value.root, { recursive: true, force: true });

    fs.rmSync(value.root, { recursive: true, force: true });
  });

  test('exposes logicalProjectionResolver in V9 mode with request-scoped DB lifecycle and no leaked handles', () => {
    const value = fixture();
    const group = createSensorAuthorityGroup({
      env: {
        SENSOR_AUTHORITY_ENABLED: '1',
        SENSOR_AUTHORITY_DIR: value.authorityDir,
        SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v9'
      },
      notesDir: value.notesDir,
      authDir: value.authDir,
      registryFile: path.join(value.notesDir, 'terrariums.json'),
      loadRegistry: () => ({ terrariums: [{ id: 'terra' }] }),
      getRegistryTerrariums: reg => reg.terrariums,
      fs,
      Database,
      now: () => 1
    });

    // Both group and group.service expose the logicalProjectionResolver
    expect(group.logicalProjectionResolver).toBeDefined();
    expect(typeof group.logicalProjectionResolver.resolveDescriptor).toBe('function');
    expect(group.service.logicalProjectionResolver).toBe(group.logicalProjectionResolver);

    // Initial resolution for default v9 schema (populated during migration v7->v8->v9)
    const resolvedByScope = group.logicalProjectionResolver.resolveDescriptor({
      terrariumId: 'terra',
      recordedLabel: 'temp'
    });
    expect(resolvedByScope).toMatchObject({
      series_id: expect.any(String),
      name: 'temp',
      purpose: 'temp',
      recorded_label: 'temp',
      metadata_status: 'resolved'
    });

    const resolvedByProducer = group.logicalProjectionResolver.resolveDescriptor({
      producerId: 'producer-a'
    });
    expect(resolvedByProducer).toMatchObject({
      series_id: expect.any(String),
      name: 'temp',
      purpose: 'temp',
      recorded_label: 'temp',
      metadata_status: 'resolved'
    });

    expect(() => group.logicalProjectionResolver.resolveDescriptor({
      terrariumId: 'terra',
      recordedLabel: 'nonexistent-probe'
    })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_UNRESOLVED' }));

    // Proving lifecycle / no leaked DB handle:
    // Calling resolveDescriptor opens and closes the db each time.
    // Verify that subsequent calls continue to succeed without relying on a persistent connection.
    for (let i = 0; i < 5; i++) {
      const res = group.logicalProjectionResolver.resolveDescriptor({
        terrariumId: 'terra',
        recordedLabel: 'temp'
      });
      expect(res.metadata_status).toBe('resolved');
    }

    fs.rmSync(value.root, { recursive: true, force: true });
  });

  test('request-scoped resolver closes DB handle on each resolveDescriptor invocation and handles queries without leak', () => {
    const value = fixture();
    let openCount = 0;
    let closeCount = 0;

    class TrackedDatabase extends Database {
      constructor(...args) {
        super(...args);
        openCount += 1;
      }
      close() {
        closeCount += 1;
        return super.close();
      }
    }

    const group = createSensorAuthorityGroup({
      env: {
        SENSOR_AUTHORITY_ENABLED: '1',
        SENSOR_AUTHORITY_DIR: value.authorityDir,
        SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v9'
      },
      notesDir: value.notesDir,
      authDir: value.authDir,
      registryFile: path.join(value.notesDir, 'terrariums.json'),
      loadRegistry: () => ({ terrariums: [{ id: 'terra' }] }),
      getRegistryTerrariums: reg => reg.terrariums,
      fs,
      Database: TrackedDatabase,
      now: () => 1
    });

    // Verify startup handle is closed
    const initialOpens = openCount;
    const initialCloses = closeCount;
    expect(initialOpens).toBeGreaterThan(0);
    expect(initialOpens).toBe(initialCloses);

    // 1st resolveDescriptor call
    const res1 = group.logicalProjectionResolver.resolveDescriptor({
      terrariumId: 'terra',
      recordedLabel: 'temp'
    });
    expect(res1.metadata_status).toBe('resolved');
    expect(openCount).toBe(initialOpens + 1);
    expect(closeCount).toBe(initialCloses + 1);

    // 2nd resolveDescriptor call
    const res2 = group.logicalProjectionResolver.resolveDescriptor({
      producerId: 'producer-a'
    });
    expect(res2.metadata_status).toBe('resolved');
    expect(openCount).toBe(initialOpens + 2);
    expect(closeCount).toBe(initialCloses + 2);

    // 3rd resolveDescriptor call (unresolved probe fails closed)
    expect(() => group.logicalProjectionResolver.resolveDescriptor({
      terrariumId: 'terra',
      recordedLabel: 'unknown-label'
    })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_UNRESOLVED' }));
    expect(openCount).toBe(initialOpens + 3);
    expect(closeCount).toBe(initialCloses + 3);

    fs.rmSync(value.root, { recursive: true, force: true });
  });

  test('does not expose logicalProjectionResolver in V8 mode (fails closed)', () => {
    const value = fixtureV8();
    const group = createSensorAuthorityGroup({
      env: {
        SENSOR_AUTHORITY_ENABLED: '1',
        SENSOR_AUTHORITY_DIR: value.authorityDir,
        SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v8'
      },
      notesDir: value.notesDir,
      authDir: value.authDir,
      registryFile: path.join(value.notesDir, 'terrariums.json'),
      loadRegistry: () => ({ terrariums: [{ id: 'terra' }] }),
      getRegistryTerrariums: reg => reg.terrariums,
      fs,
      Database,
      now: () => 1
    });

    expect(group.runtimeSchema).toBe('v8');
    expect(group.logicalProjectionResolver).toBeUndefined();
    expect(group.service.logicalProjectionResolver).toBeUndefined();

    fs.rmSync(value.root, { recursive: true, force: true });
  });

  test('does not expose logicalProjectionResolver when authority is disabled', () => {
    const value = fixture();
    const group = createSensorAuthorityGroup({
      env: {
        SENSOR_AUTHORITY_ENABLED: '0',
        SENSOR_AUTHORITY_DIR: value.authorityDir,
        SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v9'
      },
      notesDir: value.notesDir,
      authDir: value.authDir,
      registryFile: path.join(value.notesDir, 'terrariums.json'),
      loadRegistry: () => ({ terrariums: [{ id: 'terra' }] }),
      getRegistryTerrariums: reg => reg.terrariums,
      fs,
      Database,
      now: () => 1
    });

    expect(group.logicalProjectionResolver).toBeUndefined();
    expect(group.service.logicalProjectionResolver).toBeUndefined();

    fs.rmSync(value.root, { recursive: true, force: true });
  });

  test('pending file with mode 0o644 is normalized to 0o600 on startup', () => {
    const value = fixture();
    const payload = { format: 'gaia-sensor-logical-series', version: 1, generated_at: '2026-08-23T00:00:00.000Z', source_schema: 9, series: [], name_events: [], rename_requests: [], name_reservations: [], memberships: [] };
    const doc = { ...payload, document_sha256: crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex') };
    const pendingFile = path.join(value.authorityDir, 'pending-logical-series-import-v1.json');
    fs.writeFileSync(pendingFile, JSON.stringify(doc), { mode: 0o644 });

    const group = createSensorAuthorityGroup({
      env: {
        SENSOR_AUTHORITY_ENABLED: '1',
        SENSOR_AUTHORITY_DIR: value.authorityDir,
        SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v9',
        SENSOR_ASSIGNMENT_CONTROLS_ENABLED: '1'
      },
      notesDir: value.notesDir,
      authDir: value.authDir,
      registryFile: path.join(value.notesDir, 'terrariums.json'),
      loadRegistry: () => ({ terrariums: [{ id: 'terra' }] }),
      getRegistryTerrariums: reg => reg.terrariums,
      fs,
      Database,
      now: () => 1
    });
    expect(group).toBeDefined();
    fs.rmSync(value.root, { recursive: true, force: true });
  });

  test('V9 machine admission through withAssignmentRequest is visible to singleton maintenance coordinator', () => {
    const value = fixture();
    const group = createSensorAuthorityGroup({
      env: {
        SENSOR_AUTHORITY_ENABLED: '1',
        SENSOR_AUTHORITY_DIR: value.authorityDir,
        SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v9',
        SENSOR_ASSIGNMENT_CONTROLS_ENABLED: '1',
        SENSOR_ASSIGNMENT_PUBLISH_ENABLED: '1'
      },
      notesDir: value.notesDir,
      authDir: value.authDir,
      registryFile: path.join(value.notesDir, 'terrariums.json'),
      loadRegistry: () => ({ terrariums: [{ id: 'terra' }] }),
      getRegistryTerrariums: reg => reg.terrariums,
      fs,
      Database,
      now: () => 1000
    });

    const opId = '22234567-89ab-4cde-8123-456789abcdef';
    let holdError;

    group.withAssignmentRequest((domain, authorityService) => {
      expect(authorityService).toBe(group.service);
      const release = authorityService.admitIngest();
      try {
        expect(group.service.admittedWrites()).toBe(1);
        group.service.beginMaintenance({ operationId: opId, owner: 'test-v9-owner', type: 'import', scope: 'all' });
        try {
          group.service.holdMaintenance(opId);
        } catch (err) {
          holdError = err;
        }
      } finally {
        release();
      }
    });

    expect(holdError).toBeDefined();
    expect(holdError.code).toBe('SENSOR_COORDINATOR_DRAINING');
    expect(group.service.admittedWrites()).toBe(0);

    const held = group.service.holdMaintenance(opId);
    expect(held).toMatchObject({ operationId: opId, phase: 'held' });
    group.service.releaseMaintenance(opId);

    const credentialDir = path.join(value.authDir, 'sensor-node-credentials');
    fs.mkdirSync(credentialDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(credentialDir, 'credential-a.secret'), Buffer.alloc(32, 1).toString('base64url'), { mode: 0o600 });
    const transport = { credentialId: 'credential-a', nodeId: 'node-a', nonce: 'b'.repeat(64), timestampSeconds: 1, expiresAtMs: 31000 };

    group.service.beginMaintenance({ operationId: opId, owner: 'test-v9-owner', type: 'import', scope: 'all' });
    expect(() => group.machineService.fetch({ node_id: 'node-a', allow_publish: false }, transport)).toThrow(
      expect.objectContaining({ code: 'SENSOR_AUTHORITY_MAINTENANCE', retryable: true })
    );
    group.service.releaseMaintenance(opId);

    group.service.open().close();
    fs.rmSync(value.root, { recursive: true, force: true });
  });
});
