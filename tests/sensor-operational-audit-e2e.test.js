'use strict';

const http = require('http');
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { migrateV7ToV8 } = require('../lib/sensor-authority-schema-v8');
const { migrateV8ToV9 } = require('../lib/sensor-authority-schema-v9');
const { migrateV9ToV10 } = require('../scripts/sensor-authority-v10-offline-migration');
const { v7Database, hex } = require('./helpers/sensor-authority-v8-fixture');
const {
  parseArgs, collectDocker, requestJson, parseNodeMaps, classifyParity,
  collectAuthority, sanitizePi, finalize, audit, TABLES, RUNTIME_KEYS
} = require('../scripts/sensor-operational-audit-lib');
const { main, runIfMain } = require('../scripts/audit-sensor-operations');

const now = Date.parse('2026-01-01T00:00:00.000Z');
const identity = { node_id: 'node-1', channel: 2, terrarium_id: 't1', label: 'temp' };
const stateCounts = { fetched: 0, staged: 0, acknowledged: 0, switched: 0, committed: 1, blocked: 0 };
const piBody = (overrides = {}) => ({
  node_id: 'node-1',
  config_source: 'server',
  config_sync_enabled: true,
  sender_enabled: true,
  active_scopes: [{ channel: 2, terrarium_id: 't1', label: 'temp', latest_sample_timestamp: '2025-12-31T23:59:00.000Z' }],
  transition: { state_counts: stateCounts, unresolved_count: 0 },
  ...overrides
});

function expectCode(fn, code) { expect(fn).toThrow(expect.objectContaining({ code })); }

function seedFreshReading(db, { producer = 'producer-a', generation = 'generation-a', time = '2025-12-31T23:59:00.000Z' } = {}) {
  const hash = hex('a');
  db.prepare(`
    INSERT INTO sensor_events(producer_id,generation_id,sequence,payload_hash,event_type,terrarium_id,label,config_revision_id,calibration_revision_id,observed_at_utc,original_timestamp,source_timezone,received_at_utc)
    VALUES (?,?,1,?,?,?,?,?,?,?,?,?,?)
  `).run(producer, generation, hash, 'reading', 'terra', 'temp', 'config-a', 'calibration-a', time, time, 'UTC', time);
}

function seedOperation(db, opId = '11111111-1111-4111-8111-111111111111') {
  const map = db.prepare('SELECT map_blob,node_version FROM sensor_assignment_node_maps WHERE node_id=?').get('node-a');
  const pointer = JSON.parse(map.map_blob).probes[0];
  const h = pointer;
  db.exec('BEGIN');
  db.prepare('INSERT INTO sensor_assignment_requests VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(opId, 'node-a', map.node_version, 'start_fresh', 'preserve', 0, Buffer.from('{}'), hex('1'), 'transition', null, opId, 10);
  db.prepare('INSERT INTO sensor_assignment_request_probes VALUES (?,?,?,?)').run(opId, 0, 'terra', 'temp');
  db.prepare('INSERT INTO sensor_assignment_request_resets VALUES (?,?,?)').run(opId, 'terra', 'temp');
  db.prepare('INSERT INTO sensor_assignment_entries VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
    opId, 0, 'retained', 'terra', 'temp',
    h.producer_id, h.generation_id, h.fence, 'capture', h.config_revision.id, h.config_revision.sha256, h.calibration_revision.id, h.calibration_revision.sha256,
    h.producer_id, h.generation_id, h.fence, 'capture', h.config_revision.id, h.config_revision.sha256, h.calibration_revision.id, h.calibration_revision.sha256
  );
  db.prepare('INSERT INTO sensor_assignment_operations(operation_id,node_id,desired_blob,desired_hash,operation_set_blob,operation_set_hash,phase,requested_at_ms,state_changed_at_ms) VALUES (?,?,?,?,?,?,?,?,?)').run(
    opId, 'node-a', map.map_blob, map.node_version, Buffer.from('{}'), hex('3'), 'requested', 10, 10
  );
  db.exec('COMMIT');
}

function v8Db({ fresh = true } = {}) {
  const db = v7Database();
  migrateV7ToV8(db);
  if (fresh) seedFreshReading(db);
  return db;
}

function v9Db({ fresh = true } = {}) {
  const db = v7Database();
  migrateV7ToV8(db);
  migrateV8ToV9(db);
  if (fresh) seedFreshReading(db);
  return db;
}

function v10Db(options) {
  const db = v9Db(options);
  migrateV9ToV10(db);
  return db;
}

function createV8File(dbPath, options) {
  const db = v8Db(options);
  fs.writeFileSync(dbPath, db.serialize());
  db.close();
  fs.chmodSync(dbPath, 0o600);
}

function createV9File(dbPath, options) {
  const db = v9Db(options);
  fs.writeFileSync(dbPath, db.serialize());
  db.close();
  fs.chmodSync(dbPath, 0o600);
}

function createV10File(dbPath, options) {
  const db = v10Db(options);
  fs.writeFileSync(dbPath, db.serialize());
  db.close();
  fs.chmodSync(dbPath, 0o600);
}

describe('sensor operational audit e2e', () => {
  test('audit performs end-to-end audit for V8, V9, and V10 with real SQLite stores', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-audit-e2e-'));
    fs.chmodSync(root, 0o700);
    const fileV8 = path.join(root, 'authority_v8.db');
    const fileV9 = path.join(root, 'authority_v9.db');
    const fileV10 = path.join(root, 'authority_v10.db');
    createV8File(fileV8);
    createV9File(fileV9);
    createV10File(fileV10);

    try {
      // V8 end-to-end
      const resultV8 = await audit({
        container: 'v8-container',
        authority_db: fileV8,
        pi_url: 'http://pi.local',
        freshness_seconds: 1200,
        expect_phase_e: true
      }, {
        now: () => now,
        collectDocker: () => ({
          runtime: {
            SENSOR_AUTHORITY_ENABLED: '1',
            SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v8',
            SENSOR_ASSIGNMENT_CONTROLS_ENABLED: '1',
            SENSOR_ASSIGNMENT_PUBLISH_ENABLED: '1',
            SENSOR_HISTORY_SOURCE: 'server'
          },
          container: { running: true, health: 'healthy', restart_count: 0 },
          networks: [{ mtu: 1280 }]
        }),
        requestJson: async () => ({
          status: 200,
          body: piBody({
            node_id: 'node-a',
            active_scopes: [{ channel: 0, terrarium_id: 'terra', label: 'temp', latest_sample_timestamp: '2025-12-31T23:59:00.000Z' }]
          })
        })
      });
      expect(resultV8.exitCode).toBe(0);
      expect(resultV8.report.overall_status).toBe('ok');
      expect(resultV8.report.authority.schema.user_version).toBe(8);

      // V9 end-to-end Phase E
      const resultV9 = await audit({
        container: 'v9-container',
        authority_db: fileV9,
        pi_url: 'http://pi.local',
        freshness_seconds: 1200,
        expect_phase_e: true
      }, {
        now: () => now,
        collectDocker: () => ({
          runtime: {
            SENSOR_AUTHORITY_ENABLED: '1',
            SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v9',
            SENSOR_ASSIGNMENT_CONTROLS_ENABLED: '1',
            SENSOR_ASSIGNMENT_PUBLISH_ENABLED: '1',
            SENSOR_HISTORY_SOURCE: 'server'
          },
          container: { running: true, health: 'healthy', restart_count: 0 },
          networks: [{ mtu: 1280 }]
        }),
        requestJson: async () => ({
          status: 200,
          body: piBody({
            node_id: 'node-a',
            active_scopes: [{ channel: 0, terrarium_id: 'terra', label: 'temp', latest_sample_timestamp: '2025-12-31T23:59:00.000Z' }]
          })
        })
      });
      expect(resultV9.exitCode).toBe(0);
      expect(resultV9.report.overall_status).toBe('ok');
      expect(resultV9.report.authority.schema.user_version).toBe(9);
      expect(resultV9.report.authority.logical_series).toMatchObject({
        total: 1,
        active: 1,
        staged: 0,
        active_non_heater_memberships_complete: true,
        zero_unresolved_operations: true
      });

      // V9 controls-off posture audit
      const resultV9Off = await audit({
        container: 'v9-container',
        authority_db: fileV9,
        pi_url: 'http://pi.local',
        freshness_seconds: 1200,
        expect_v9_controls_off: true
      }, {
        now: () => now,
        collectDocker: () => ({
          runtime: {
            SENSOR_AUTHORITY_ENABLED: '1',
            SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v9',
            SENSOR_ASSIGNMENT_CONTROLS_ENABLED: '0',
            SENSOR_ASSIGNMENT_PUBLISH_ENABLED: '0',
            SENSOR_HISTORY_SOURCE: 'server'
          },
          container: { running: true, health: 'healthy', restart_count: 0 },
          networks: [{ mtu: 1280 }]
        }),
        requestJson: async () => ({
          status: 200,
          body: piBody({
            node_id: 'node-a',
            sender_enabled: false,
            active_scopes: [{ channel: 0, terrarium_id: 'terra', label: 'temp', latest_sample_timestamp: '2025-12-31T23:59:00.000Z' }]
          })
        })
      });
      expect(resultV9Off.exitCode).toBe(0);
      expect(resultV9Off.report.overall_status).toBe('ok');

      // Standalone DB audit with expected_schema v9
      const resultStandalone = await audit({
        authority_db: fileV9,
        expected_schema: 'v9',
        freshness_seconds: 1200
      }, { now: () => now });
      expect(resultStandalone.report.authority.status).toBe('ok');
      expect(resultStandalone.report.authority.schema.user_version).toBe(9);

      const resultV10 = await audit({
        container: 'v10-container',
        authority_db: fileV10,
        expected_schema: 'v10',
        freshness_seconds: 1200
      }, {
        now: () => now,
        collectDocker: () => ({
          runtime: {
            SENSOR_AUTHORITY_ENABLED: '1',
            SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v10',
            SENSOR_ASSIGNMENT_CONTROLS_ENABLED: '1',
            SENSOR_ASSIGNMENT_PUBLISH_ENABLED: '1',
            SENSOR_PURPOSE_EDIT_ENABLED: '0',
            SENSOR_HISTORY_SOURCE: 'server'
          },
          container: { running: true, health: 'healthy', restart_count: 0 },
          networks: [{ mtu: 1280 }]
        })
      });
      expect(resultV10.report.authority).toMatchObject({
        status: 'ok',
        schema: { user_version: 10, fingerprint_valid: true },
        purpose_authority: {
          requests_total: 0,
          events_total: 0,
          import_applications_total: 0,
          series_advanced: 0
        }
      });
      expect(resultV10.report.app.runtime.purpose_edit_enabled).toBe(false);
      expect(JSON.stringify(resultV10.report)).not.toMatch(/Basking|purpose\s*:/i);

      // V10 controls-off posture audit
      const resultV10Off = await audit({
        container: 'v10-container',
        authority_db: fileV10,
        pi_url: 'http://pi.local',
        freshness_seconds: 1200,
        expect_v10_controls_off: true
      }, {
        now: () => now,
        collectDocker: () => ({
          runtime: {
            SENSOR_AUTHORITY_ENABLED: '1',
            SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v10',
            SENSOR_ASSIGNMENT_CONTROLS_ENABLED: '0',
            SENSOR_ASSIGNMENT_PUBLISH_ENABLED: '0',
            SENSOR_PURPOSE_EDIT_ENABLED: '0',
            SENSOR_HISTORY_SOURCE: 'server'
          },
          container: { running: true, health: 'healthy', restart_count: 0 },
          networks: [{ mtu: 1280 }]
        }),
        requestJson: async () => ({
          status: 200,
          body: piBody({
            node_id: 'node-a',
            sender_enabled: false,
            active_scopes: [{ channel: 0, terrarium_id: 'terra', label: 'temp', latest_sample_timestamp: '2025-12-31T23:59:00.000Z' }]
          })
        })
      });
      expect(resultV10Off.exitCode).toBe(0);
      expect(resultV10Off.report.overall_status).toBe('ok');
      expect(resultV10Off.report.authority.schema.user_version).toBe(10);
      expect(resultV10Off.report.authority.purpose_authority).toEqual({
        requests_total: 0,
        events_total: 0,
        import_applications_total: 0,
        series_advanced: 0,
        series_not_version_one: 0
      });

      // V10 controls-off fails when Purpose is accidentally enabled
      const resultV10OffBadPurpose = await audit({
        container: 'v10-container',
        authority_db: fileV10,
        pi_url: 'http://pi.local',
        freshness_seconds: 1200,
        expect_v10_controls_off: true
      }, {
        now: () => now,
        collectDocker: () => ({
          runtime: {
            SENSOR_AUTHORITY_ENABLED: '1',
            SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v10',
            SENSOR_ASSIGNMENT_CONTROLS_ENABLED: '0',
            SENSOR_ASSIGNMENT_PUBLISH_ENABLED: '0',
            SENSOR_PURPOSE_EDIT_ENABLED: '1',
            SENSOR_HISTORY_SOURCE: 'server'
          },
          container: { running: true, health: 'healthy', restart_count: 0 },
          networks: [{ mtu: 1280 }]
        }),
        requestJson: async () => ({
          status: 200,
          body: piBody({
            node_id: 'node-a',
            sender_enabled: false,
            active_scopes: [{ channel: 0, terrarium_id: 'terra', label: 'temp', latest_sample_timestamp: '2025-12-31T23:59:00.000Z' }]
          })
        })
      });
      expect(resultV10OffBadPurpose.exitCode).toBe(1);
      expect(resultV10OffBadPurpose.report.findings.map(x => x.code)).toContain('V10_CONTROLS_OFF_NOT_READY');

      // V10 with purpose_version 0 row fails V10-off audit without corrupting schema
      const { V10_OBJECTS } = require('../lib/sensor-authority-schema-v10');
      const fileV10BadVersion = path.join(root, 'authority_v10_bad_version.db');
      const dbBad = v10Db();
      dbBad.exec('DROP TRIGGER sensor_logical_series_immutable_fields');
      dbBad.exec('PRAGMA ignore_check_constraints = ON');
      dbBad.prepare('UPDATE sensor_logical_series SET purpose_version = 0').run();
      dbBad.exec('PRAGMA ignore_check_constraints = OFF');
      dbBad.exec(V10_OBJECTS.sensor_logical_series_immutable_fields);
      fs.writeFileSync(fileV10BadVersion, dbBad.serialize());
      dbBad.close();
      fs.chmodSync(fileV10BadVersion, 0o600);

      const resultV10OffBadVersion = await audit({
        container: 'v10-container',
        authority_db: fileV10BadVersion,
        pi_url: 'http://pi.local',
        freshness_seconds: 1200,
        expect_v10_controls_off: true
      }, {
        now: () => now,
        openAuthority: async ({ dbPath, Database: Db }) => new Db(dbPath, { readonly: true }),
        collectDocker: () => ({
          runtime: {
            SENSOR_AUTHORITY_ENABLED: '1',
            SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v10',
            SENSOR_ASSIGNMENT_CONTROLS_ENABLED: '0',
            SENSOR_ASSIGNMENT_PUBLISH_ENABLED: '0',
            SENSOR_PURPOSE_EDIT_ENABLED: '0',
            SENSOR_HISTORY_SOURCE: 'server'
          },
          container: { running: true, health: 'healthy', restart_count: 0 },
          networks: [{ mtu: 1280 }]
        }),
        requestJson: async () => ({
          status: 200,
          body: piBody({
            node_id: 'node-a',
            sender_enabled: false,
            active_scopes: [{ channel: 0, terrarium_id: 'terra', label: 'temp', latest_sample_timestamp: '2025-12-31T23:59:00.000Z' }]
          })
        })
      });
      expect(resultV10OffBadVersion.exitCode).toBe(1);
      expect(resultV10OffBadVersion.report.authority.status).toBe('ok');
      expect(resultV10OffBadVersion.report.authority.purpose_authority.series_not_version_one).toBe(1);
      expect(resultV10OffBadVersion.report.authority.purpose_authority.series_advanced).toBe(0);
      expect(resultV10OffBadVersion.report.findings.map(x => x.code)).toContain('V10_CONTROLS_OFF_NOT_READY');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('audit fails closed on schema/runtime mismatch and unknown schema', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-audit-mismatch-'));
    fs.chmodSync(root, 0o700);
    const fileV8 = path.join(root, 'authority_v8.db');
    const fileV9 = path.join(root, 'authority_v9.db');
    createV8File(fileV8);
    createV9File(fileV9);

    try {
      // Runtime claims v8, but DB is V9 -> fails closed
      const r1 = await audit({ container: 'c', authority_db: fileV9 }, {
        now: () => now,
        collectDocker: () => ({ runtime: { SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v8' }, container: { running: true, health: 'healthy' }, networks: [{ mtu: 1280 }] })
      });
      expect(r1.report.authority.status).toBe('failed');

      // Runtime claims v9, but DB is V8 -> fails closed
      const r2 = await audit({ container: 'c', authority_db: fileV8 }, {
        now: () => now,
        collectDocker: () => ({ runtime: { SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v9' }, container: { running: true, health: 'healthy' }, networks: [{ mtu: 1280 }] })
      });
      expect(r2.report.authority.status).toBe('failed');

      // Runtime claims V10, but DB is V8 -> fails closed
      const r3 = await audit({ container: 'c', authority_db: fileV8 }, {
        now: () => now,
        collectDocker: () => ({ runtime: { SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v10' }, container: { running: true, health: 'healthy' }, networks: [{ mtu: 1280 }] })
      });
      expect(r3.report.authority.status).toBe('failed');

      // Container claims v8, but caller expects v9 -> fails closed
      const r4 = await audit({ container: 'c', authority_db: fileV8, expected_schema: 'v9' }, {
        now: () => now,
        collectDocker: () => ({ runtime: { SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v8' }, container: { running: true, health: 'healthy' }, networks: [{ mtu: 1280 }] })
      });
      expect(r4.report.authority.status).toBe('failed');

      // No container and no expected_schema provided -> fails closed
      const r5 = await audit({ authority_db: fileV8 }, { now: () => now });
      expect(r5.report.authority.status).toBe('failed');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('audit handles invalid authority paths, symlinks, opener failures, and exceptions', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-audit-errors-'));
    fs.chmodSync(root, 0o700);
    const file = path.join(root, 'authority.db');
    createV8File(file);
    const link = path.join(root, 'link.db');
    fs.symlinkSync(file, link);

    try {
      // Symlink authority DB -> fails
      const rSymlink = await audit({ authority_db: link, expected_schema: 'v8' }, { now: () => now });
      expect(rSymlink.report.authority.status).toBe('failed');

      // Directory authority DB -> fails
      const rDir = await audit({ authority_db: root, expected_schema: 'v8' }, { now: () => now });
      expect(rDir.report.authority.status).toBe('failed');

      // Opener throws -> fails
      const rOpenerFail = await audit({ authority_db: file, expected_schema: 'v8' }, {
        now: () => now,
        openAuthorityV8: async () => { throw new Error('open boom'); }
      });
      expect(rOpenerFail.report.authority.status).toBe('failed');

      // Opener db.close throws in finally block -> swallowed safely
      const rCloseFail = await audit({ authority_db: file, expected_schema: 'v8' }, {
        now: () => now,
        openAuthorityV8: async ({ dbPath }) => {
          const db = new Database(dbPath, { readonly: true });
          db.close = () => { throw new Error('close error'); };
          return db;
        }
      });
      expect(rCloseFail.report.authority.status).toBe('ok');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('audit handles absent dependencies, docker exceptions, and degraded Pi states', async () => {
    const incomplete = await audit();
    expect(incomplete.report.overall_status).toBe('incomplete');

    const incompleteEmpty = await audit({});
    expect(incompleteEmpty.report.overall_status).toBe('incomplete');

    // Test injected single openAuthority override
    const customDb = v8Db();
    const originalCustomClose = customDb.close.bind(customDb);
    const customClose = jest.fn(() => originalCustomClose());
    customDb.close = customClose;
    const customOpenerResult = await audit({
      authority_db: '/virtual.db',
      expected_schema: 'v8'
    }, {
      now: () => now,
      fs: { lstatSync: () => ({ isSymbolicLink: () => false, isFile: () => true }) },
      openAuthority: async () => customDb
    });
    expect(customOpenerResult.report.authority.status).toBe('ok');
    expect(customClose).toHaveBeenCalled();

    const failed = await audit({ container: 'x', authority_db: '/x', pi_url: 'http://x' }, {
      collectDocker: () => { throw new Error('raw secret'); },
      fs: { lstatSync: () => ({ isSymbolicLink: () => true, isFile: () => false }) },
      requestJson: async () => { throw new Error('payload secret'); }
    });
    expect(JSON.stringify(failed)).not.toMatch(/secret|raw/);

    const degraded = await audit({ container: 'x', authority_db: '/x', pi_url: 'http://x', timeout_ms: 1, freshness_seconds: 1 }, {
      now: () => now,
      collectDocker: () => ({ runtime: {}, container: { running: false, health: 'unhealthy', restart_count: 1 }, networks: [{ mtu: null }] }),
      fs: { lstatSync: () => ({ isSymbolicLink: () => false, isFile: () => true }) },
      openAuthority: async () => { throw new Error('no'); },
      requestJson: async () => ({ status: 503, body: {} })
    });
    expect(degraded.report.app.status).toBe('failed');
    expect(degraded.report.pi.status).toBe('unavailable');
  });

  test('CLI main emits stable plain/pretty output and status 2 for invalid input or forbidden apply', async () => {
    const logs = []; const logger = { log: value => logs.push(value) };
    expect(await main({ argv: ['--pretty'], env: {}, logger, dependencies: { now: () => now } })).toBe(1);
    expect(logs[0]).toContain('\n'); expect(JSON.parse(logs[0]).mode).toBe('read_only');
    logs.length = 0; expect(await main({ argv: [], env: {}, logger, dependencies: { now: () => now } })).toBe(1); expect(logs[0]).not.toContain('\n  ');
    logs.length = 0; expect(await main({ argv: ['--apply'], env: {}, logger })).toBe(2);
    expect(logs[0]).toBe(JSON.stringify({ audit_schema_version: 1, mode: 'read_only', applied: false, overall_status: 'invalid', findings: [{ severity: 'critical', code: 'APPLY_FORBIDDEN', component: 'cli' }] }));
    expect(runIfMain(false)).toBeNull();
    const invoke = jest.fn(async () => 7); const setExitCode = jest.fn(); expect(await runIfMain(true, invoke, setExitCode)).toBe(7); expect(invoke).toHaveBeenCalled(); expect(setExitCode).toHaveBeenCalledWith(7);
    const priorExitCode = process.exitCode; expect(await runIfMain(true, async () => 0)).toBe(0); process.exitCode = priorExitCode;
    logs.length = 0; expect(await main({ argv: [], env: {}, logger, dependencies: { now: () => { throw new Error('uncoded'); } } })).toBe(2);
    expect(JSON.parse(logs[0]).findings[0].code).toBe('INVALID_CONFIG');
  });
});
