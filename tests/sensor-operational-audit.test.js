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

describe('sensor operational audit', () => {
  test('parses defaults, environment, flags, and rejects unsafe configuration', () => {
    const env = {
      SENSOR_AUDIT_CONTAINER: 'env-container',
      SENSOR_AUDIT_AUTHORITY_DB: '/env.db',
      SENSOR_AUDIT_PI_URL: 'http://env.example',
      SENSOR_AUDIT_EXPECTED_SCHEMA: 'v9',
      SENSOR_AUDIT_FRESHNESS_SECONDS: '99'
    };
    expect(parseArgs([], env)).toEqual({
      pretty: false,
      expect_phase_e: false,
      expect_v9_controls_off: false,
      expect_v10_controls_off: false,
      freshness_seconds: 1200,
      timeout_ms: 2000,
      container: 'env-container',
      authority_db: '/env.db',
      pi_url: 'http://env.example',
      expected_schema: 'v9'
    });
    expect(parseArgs(['--container', ''], {})).toMatchObject({ container: '' });
    expect(parseArgs([], {})).toMatchObject({ pretty: false, freshness_seconds: 1200, timeout_ms: 2000 });
    expect(parseArgs(['--pretty', '--expect-phase-e', '--expect-v9-controls-off', '--expect-v10-controls-off', '--expected-schema', 'v8', '--container', 'cli', '--authority-db', '/cli', '--pi-url', 'https://pi', '--freshness-seconds', '1', '--timeout-ms', '2147483647'], env)).toMatchObject({
      pretty: true,
      expect_phase_e: true,
      expect_v9_controls_off: true,
      expect_v10_controls_off: true,
      expected_schema: 'v8',
      container: 'cli',
      authority_db: '/cli',
      pi_url: 'https://pi',
      freshness_seconds: 1,
      timeout_ms: 2147483647
    });

    for (const args of [
      ['--apply'],
      ['--unknown'],
      ['--container'],
      ['--container', '--pretty'],
      ['--expected-schema', 'v7'],
      ['--expected-schema', 'invalid'],
      ['--freshness-seconds', '0'],
      ['--timeout-ms', '2147483648'],
      ['--timeout-ms', '1.2'],
      ['--authority-db', 'relative'],
      ['--pi-url', 'ftp://bad'],
      ['--pi-url', '%%%']
    ]) {
      expectCode(() => parseArgs(args, {}), args[0] === '--apply' ? 'APPLY_FORBIDDEN' : args[0] === '--unknown' ? 'UNKNOWN_ARGUMENT' : 'INVALID_CONFIG');
    }
    expect(RUNTIME_KEYS).toHaveLength(6);
    expect(parseArgs(['--expected-schema', 'v10'], {})).toMatchObject({ expected_schema: 'v10' });
  });

  test('collects only allowlisted docker environment and network/container state', () => {
    const calls = [];
    const values = [
      { Config: { Env: ['SENSOR_AUTHORITY_ENABLED=1', 'SECRET=do-not-leak', 'SENSOR_HISTORY_SOURCE', 'SENSOR_RUNTIME_UNUSED=x'] }, State: { Running: true, Health: { Status: 'healthy' }, StartedAt: 'time' }, RestartCount: 3, NetworkSettings: { Networks: { z: {}, a: {} } } },
      { Options: { 'com.docker.network.driver.mtu': '1280' } },
      [{ Options: {} }]
    ];
    const result = collectDocker('sentinel-container', (...args) => { calls.push(args); return JSON.stringify(values.shift()); });
    expect(result).toEqual({ runtime: { SENSOR_AUTHORITY_ENABLED: '1', SENSOR_HISTORY_SOURCE: '' }, container: { running: true, health: 'healthy', restart_count: 3, started_at: 'time' }, networks: [{ name: 'a', mtu: 1280 }, { name: 'z', mtu: null }] });
    expect(calls[0].slice(0, 2)).toEqual(['docker', ['inspect', '--type', 'container', '--format', '{{json .}}', 'sentinel-container']]);
    expect(calls[1][1][0]).toBe('network');
    expect(collectDocker('x', (...args) => args[0] === 'inspect' ? JSON.stringify({ State: {}, NetworkSettings: {} }) : JSON.stringify({ Options: { 'com.docker.network.driver.mtu': '1400' } }))).toMatchObject({ container: { health: 'unavailable', restart_count: 0, started_at: null }, networks: [] });
    expect(collectDocker('x', (...args) => args[1][0] === 'inspect'
      ? JSON.stringify({ Config: { Env: ['SENSOR_AUTHORITY_RUNTIME_SCHEMA=v8'] }, State: { Running: false }, NetworkSettings: { Networks: { n: {} } } })
      : JSON.stringify([{ Options: { 'com.docker.network.driver.mtu': 'bad' } }]))).toMatchObject({ networks: [{ name: 'n', mtu: null }] });
  });

  test('requestJson handles success, malformed/error/bad URL/timeout', async () => {
    const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true })); });
    await new Promise(resolve => server.listen(0, resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const transports = { 'http:': http, 'https:': http };
    expect(await requestJson(base, 1000, transports)).toEqual({ status: 200, body: { ok: true } });
    await new Promise(resolve => server.close(resolve));
    for (const malformed of [true, false]) {
      const one = http.createServer((req, res) => { res.writeHead(malformed ? 500 : 200); res.end(malformed ? 'bad' : JSON.stringify({ ok: true })); }); await new Promise(resolve => one.listen(0, resolve));
      const response = await requestJson(`http://127.0.0.1:${one.address().port}`, 1000, transports); if (malformed) expect(response).toBeNull(); else expect(response).toEqual({ status: 200, body: { ok: true } }); await new Promise(resolve => one.close(resolve));
    }
    expect(await requestJson('http://[bad', 10, transports)).toBeNull();
    expect(await requestJson('gopher://example.test', 10, transports)).toBeNull();
    const httpsTransport = { get: (_target, _options, callback) => {
      const response = new EventEmitter(); response.statusCode = 200; response.setEncoding = jest.fn();
      const request = new EventEmitter(); request.destroy = jest.fn();
      process.nextTick(() => { callback(response); response.emit('data', '{"secure":true}'); response.emit('end'); }); return request;
    } };
    expect(await requestJson('https://example.test', 10, { ...transports, 'https:': httpsTransport })).toEqual({ status: 200, body: { secure: true } });
    const slow = http.createServer(() => {}); await new Promise(resolve => slow.listen(0, resolve));
    expect(await requestJson(`http://127.0.0.1:${slow.address().port}`, 5, transports)).toBeNull();
    slow.closeAllConnections(); await new Promise(resolve => slow.close(resolve));
  });

  test('parses node maps, rejects malformed maps, and classifies parity', () => {
    const row = { node_id: 'node-1', map_blob: JSON.stringify({ node_id: 'node-1', probes: [{ terrarium_id: 't1', label: 'temp', config_revision: { payload: JSON.stringify({ channel: 2 }) } }] }) };
    expect(parseNodeMaps([row])).toEqual([identity]);
    expect(parseNodeMaps([])).toEqual([]);
    for (const bad of [{ node_id: 'node-2', probes: [] }, { node_id: 'node-1', probes: {} }]) expect(parseNodeMaps([{ ...row, map_blob: JSON.stringify(bad) }])).toBeNull();
    expect(parseNodeMaps([{ ...row, map_blob: 'bad' }])).toBeNull();
    expect(parseNodeMaps([{ ...row, map_blob: Buffer.from(row.map_blob) }])).toEqual([identity]);
    expect(parseNodeMaps([{ ...row, map_blob: JSON.stringify({ node_id: 'node-1', probes: [{ ...JSON.parse(row.map_blob).probes[0], config_revision: { payload: 'bad' } }] }) }])).toBeNull();
    expect(parseNodeMaps([{ ...row, map_blob: JSON.stringify({ node_id: 'node-1', probes: [{ ...JSON.parse(row.map_blob).probes[0], config_revision: { payload: JSON.stringify({ channel: 'x' }) } }] }) }])).toBeNull();
    const second = { ...identity, channel: 3, terrarium_id: 't2', label: 'humidity' };
    expect(classifyParity([identity, second], [identity, second])).toMatchObject({ status: 'ok', match: true });
    expect(classifyParity([identity], [])).toMatchObject({ status: 'failed', match: false, missing_on_pi: [expect.any(String)] });
    expect(classifyParity([], [identity])).toMatchObject({ status: 'failed', extra_on_pi: [expect.any(String)] });
    expect(classifyParity([identity], [{ ...identity, terrarium_id: 'other' }])).toMatchObject({ status: 'failed', changed: [expect.any(String)] });
    expect(classifyParity([identity, identity], [identity])).toMatchObject({ status: 'failed', changed: ['duplicate_identity'] });
    expect(classifyParity(null, [])).toMatchObject({ status: 'unavailable', match: false });
    expect(classifyParity([], null).status).toBe('unavailable');
  });

  test('collectAuthority inventories V8 authority, reports phases, unresolved, and freshness', () => {
    const db = v8Db();
    try {
      seedOperation(db);
      const result = collectAuthority(db, now, 1200);
      expect(result).toMatchObject({
        status: 'ok',
        schema: { user_version: 8, fingerprint_valid: true, integrity: 'ok', foreign_keys: 'ok' },
        ledger: { requests_total: 1, operations_total: 1, operations_by_phase: { requested: 1 }, unresolved_count: 1 },
        inventory: { nodes_total: 1, active_capture_producers: 1 },
        node_maps: [{ node_id: 'node-a', channel: 0, terrarium_id: 'terra', label: 'temp' }],
        freshness: [{ status: 'fresh' }]
      });
      expect(result.logical_series).toBeUndefined();
    } finally { db.close(); }
  });

  test('collectAuthority inventories V9 authority and provides sanitized logical series invariants', () => {
    const db = v9Db();
    try {
      const result = collectAuthority(db, now, 1200, 'v9');
      expect(result).toMatchObject({
        status: 'ok',
        schema: { user_version: 9, fingerprint_valid: true, integrity: 'ok', foreign_keys: 'ok' },
        ledger: { requests_total: 0, operations_total: 0, unresolved_count: 0 },
        inventory: { nodes_total: 1, active_capture_producers: 1 },
        logical_series: {
          total: 1,
          active: 1,
          retired: 0,
          detached: 0,
          staged: 0,
          reservations_total: 1,
          memberships_total: 1,
          active_non_heater_memberships_complete: true,
          zero_unresolved_operations: true
        },
        node_maps: [{ node_id: 'node-a', channel: 0, terrarium_id: 'terra', label: 'temp' }]
      });
      expect(JSON.stringify(result.logical_series)).not.toMatch(/name|payload|path|terra|temp/i);
    } finally { db.close(); }
  });

  test('collectAuthority inventories V10 authority and provides sanitized purpose authority invariants', () => {
    const db = v10Db();
    try {
      const result = collectAuthority(db, now, 1200, 'v10');
      expect(result).toMatchObject({
        status: 'ok',
        schema: { user_version: 10, fingerprint_valid: true, integrity: 'ok', foreign_keys: 'ok' },
        purpose_authority: {
          requests_total: 0,
          events_total: 0,
          import_applications_total: 0,
          series_advanced: 0,
          series_not_version_one: 0
        }
      });
      expect(JSON.stringify(result.purpose_authority)).not.toMatch(/name|payload|path|terra|temp/i);
    } finally { db.close(); }
  });

  test('collectAuthority detects logical series invariant violations in V9', () => {
    // Unmapped active non-heater producer
    const db1 = v9Db();
    try {
      db1.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('producer-b', 'node-a', 'terra', 'temp2', 1);
      db1.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run('producer-b', 'generation-b', 'terra', 'temp2', 1, 'active', 'capture', 1);
      const r1 = collectAuthority(db1, now, 1200, 'v9');
      expect(r1.logical_series.active_non_heater_memberships_complete).toBe(false);
    } finally { db1.close(); }

    // Active series without active capture generation
    const db2 = v9Db();
    try {
      db2.prepare("UPDATE sensor_generations SET state='retired' WHERE producer_id='producer-a'").run();
      db2.prepare("UPDATE sensor_logical_series SET status='active'").run();
      const r2 = collectAuthority(db2, now, 1200, 'v9');
      expect(r2.logical_series.active_non_heater_memberships_complete).toBe(false);
    } finally { db2.close(); }

    // Staged logical series
    const db3 = v9Db();
    try {
      db3.prepare("INSERT INTO sensor_logical_series VALUES ('series-staged', 'terra', 'other', 'other', 'other', 1, 'staged', 100, 100)").run();
      const r3 = collectAuthority(db3, now, 1200, 'v9');
      expect(r3.logical_series.staged).toBe(1);
      expect(r3.logical_series.zero_unresolved_operations).toBe(false);
    } finally { db3.close(); }
  });

  test('collectAuthority rejects invalid schema targets, fingerprints, versions, and integrity', () => {
    const v8 = v8Db();
    const v9 = v9Db();
    try {
      expectCode(() => collectAuthority(v8, now, 1200, 'v7'), 'AUTHORITY_SCHEMA_INVALID');
      expectCode(() => collectAuthority(v8, now, 1200, 'v9'), 'AUTHORITY_SCHEMA_INVALID');
      expectCode(() => collectAuthority(v9, now, 1200, 'v8'), 'AUTHORITY_SCHEMA_INVALID');

      // V8 fingerprint mismatch
      const tamperedV8 = v8Db();
      tamperedV8.exec('CREATE TABLE extra_table (id INTEGER PRIMARY KEY)');
      expectCode(() => collectAuthority(tamperedV8, now, 1200, 'v8'), 'AUTHORITY_FINGERPRINT_INVALID');
      tamperedV8.close();

      // V9 fingerprint mismatch
      const tamperedV9 = v9Db();
      tamperedV9.exec('CREATE TABLE extra_table_v9 (id INTEGER PRIMARY KEY)');
      expectCode(() => collectAuthority(tamperedV9, now, 1200, 'v9'), 'AUTHORITY_FINGERPRINT_INVALID');
      tamperedV9.close();

      // Corrupt node map
      const badMapDb = v8Db();
      const badHash = hex('b');
      badMapDb.prepare('INSERT INTO sensor_assignment_node_maps(node_id,map_blob,map_hash,node_version,updated_at_ms) VALUES(?,?,?,?,?)').run('node-b', Buffer.from('bad'), badHash, badHash, 1);
      expectCode(() => collectAuthority(badMapDb, now, 1200, 'v8'), 'AUTHORITY_MAP_INVALID');
      badMapDb.close();
    } finally {
      v8.close();
      v9.close();
    }
  });

  test('collectAuthority handles fresh, stale, and invalid reading timestamps', () => {
    const db = v8Db({ fresh: false });
    try {
      // Future timestamp -> stale
      seedFreshReading(db, { time: '2026-01-01T00:01:00.000Z' });
      expect(collectAuthority(db, now, 1200, 'v8').freshness[0].status).toBe('stale');

      // Stale timestamp (older than freshness window)
      db.prepare("UPDATE sensor_events SET observed_at_utc='2025-12-31T00:00:00.000Z' WHERE sequence=1").run();
      expect(collectAuthority(db, now, 1200, 'v8').freshness[0].status).toBe('stale');

      // Fresh timestamp
      db.prepare("UPDATE sensor_events SET observed_at_utc='2025-12-31T23:55:00.000Z' WHERE sequence=1").run();
      expect(collectAuthority(db, now, 1200, 'v8').freshness[0].status).toBe('fresh');

      // Invalid date timestamp -> stale
      db.prepare("UPDATE sensor_events SET observed_at_utc='not-a-date' WHERE sequence=1").run();
      expect(collectAuthority(db, now, 1200, 'v8').freshness[0].status).toBe('stale');

      // Null timestamp
      db.prepare("DELETE FROM sensor_events").run();
      expect(collectAuthority(db, now, 1200, 'v8').freshness[0].status).toBe('stale');
    } finally { db.close(); }
  });

  test('collectAuthority rejects databases failing integrity or foreign key checks', () => {
    const db = v8Db();
    const originalPragma = db.pragma.bind(db);
    try {
      db.pragma = (sql, opts) => {
        if (sql === 'integrity_check') return [{ integrity_check: 'corrupt' }];
        return originalPragma(sql, opts);
      };
      expectCode(() => collectAuthority(db, now, 1200, 'v8'), 'AUTHORITY_INTEGRITY_FAILED');

      db.pragma = (sql, opts) => {
        if (sql === 'foreign_key_check') return [{ table: 'sensor_generations', rowid: 1, parent: 'sensor_producers', fkid: 0 }];
        return originalPragma(sql, opts);
      };
      expectCode(() => collectAuthority(db, now, 1200, 'v8'), 'AUTHORITY_FOREIGN_KEY_FAILED');
    } finally {
      db.pragma = originalPragma;
      db.close();
    }
  });

  test('sanitizes Pi payload and rejects unsafe shapes', () => {
    const value = piBody({ sender_enabled: false, secret: 'payload' });
    expect(sanitizePi({ ...value, active_scopes: [...value.active_scopes, { channel: 1, terrarium_id: 't2', label: 'humidity', latest_sample_timestamp: '2025-12-31T23:59:00.000Z' }] }, now, 1200)).toMatchObject({ status: 'ok', runtime: { node_id: 'node-1', sender_enabled: false }, active_map: expect.arrayContaining([identity]), freshness: [{ status: 'fresh' }, { status: 'fresh' }] });
    const invalidStates = { ...stateCounts, secret: 1 };
    for (const bad of [
      null, {}, { active_scopes: [], transition: {} },
      piBody({ node_id: null }), piBody({ node_id: 'bad node' }),
      piBody({ config_source: 'secret' }), piBody({ config_sync_enabled: 'yes' }),
      piBody({ transition: { state_counts: invalidStates, unresolved_count: 0 } }),
      piBody({ transition: { state_counts: { ...stateCounts, blocked: -1 }, unresolved_count: 0 } }),
      piBody({ transition: { state_counts: stateCounts, unresolved_count: -1 } }),
      piBody({ active_scopes: [{ channel: 'bad', terrarium_id: 't1', label: 'x' }] }),
      piBody({ active_scopes: [{ channel: 8, terrarium_id: 't1', label: 'x' }] }),
      piBody({ active_scopes: [{ channel: 1, terrarium_id: null, label: 'x' }] }),
      piBody({ active_scopes: [{ channel: 1, terrarium_id: 'UPPER', label: 'x', latest_sample_timestamp: null }] }),
      piBody({ active_scopes: [{ channel: 1, terrarium_id: 't', label: 'x', latest_sample_timestamp: 1 }] }),
      piBody({ active_scopes: [{ channel: 1, terrarium_id: '/private/db', label: 'x', latest_sample_timestamp: null }] }),
      piBody({ active_scopes: [{ channel: 1, terrarium_id: 'safe', label: 'https://user:secret@example', latest_sample_timestamp: null }] }),
      piBody({ active_scopes: [{ channel: 1, terrarium_id: 'safe', label: 'x', latest_sample_timestamp: '2026-01-01' }] }),
      piBody({ active_scopes: [value.active_scopes[0], value.active_scopes[0]] })
    ]) expect(sanitizePi(bad, now, 1200)).toBeNull();
    expect(sanitizePi(piBody({ active_scopes: [{ ...value.active_scopes[0], latest_sample_timestamp: '2026-01-01T00:01:00.000Z' }] }), now, 1200).freshness[0].status).toBe('stale');
  });

  test('finalize produces all findings and handles Phase E and V9-controls-off modes', () => {
    const baseV8 = {
      app: { status: 'ok', runtime: { authority_enabled: true, runtime_schema: 'v8', assignment_controls_enabled: true, assignment_publish_enabled: true, history_source: 'server' }, container: { running: true, health: 'healthy', restart_count: 0 } },
      authority: { status: 'ok', schema: { user_version: 8 }, ledger: { unresolved_count: 0 }, freshness: [{ status: 'fresh' }] },
      pi: { status: 'ok', runtime: { config_source: 'server', config_sync_enabled: true, sender_enabled: true }, transition: { unresolved_count: 0 }, freshness: [{ status: 'fresh' }] },
      parity: { status: 'ok', match: true },
      docker_mtu: { status: 'ok' }
    };
    // V8 Phase E passes
    expect(finalize(JSON.parse(JSON.stringify(baseV8)), true).exitCode).toBe(0);
    expect(finalize(JSON.parse(JSON.stringify(baseV8)), { expect_phase_e: true, expected_schema: 'v8' }).exitCode).toBe(0);

    // V9 Phase E passes
    const baseV9PhaseE = JSON.parse(JSON.stringify(baseV8));
    baseV9PhaseE.app.runtime.runtime_schema = 'v9';
    baseV9PhaseE.authority.schema.user_version = 9;
    baseV9PhaseE.authority.logical_series = { staged: 0, active_non_heater_memberships_complete: true, zero_unresolved_operations: true };
    expect(finalize(JSON.parse(JSON.stringify(baseV9PhaseE)), { expect_phase_e: true }).exitCode).toBe(0);

    // V9 controls-off posture passes
    const baseV9ControlsOff = {
      app: { status: 'ok', runtime: { authority_enabled: true, runtime_schema: 'v9', assignment_controls_enabled: false, assignment_publish_enabled: false, history_source: 'server' }, container: { running: true, health: 'healthy', restart_count: 0 } },
      authority: {
        status: 'ok',
        schema: { user_version: 9, fingerprint_valid: true, integrity: 'ok', foreign_keys: 'ok' },
        ledger: { unresolved_count: 0 },
        inventory: { staged_capture_generations: 0 },
        logical_series: { staged: 0, active_non_heater_memberships_complete: true, zero_unresolved_operations: true },
        freshness: [{ terrarium_id: 'terra', label: 'temp', latest: '2025-12-31T23:30:00.000Z', status: 'stale' }]
      },
      pi: { status: 'ok', runtime: { config_source: 'server', config_sync_enabled: true, sender_enabled: false }, transition: { unresolved_count: 0 }, freshness: [{ terrarium_id: 'terra', label: 'temp', latest: '2025-12-31T23:59:00.000Z', status: 'fresh' }] },
      parity: { status: 'ok', match: true },
      docker_mtu: { status: 'ok' }
    };
    expect(finalize(JSON.parse(JSON.stringify(baseV9ControlsOff)), { expect_v9_controls_off: true }).exitCode).toBe(0);
    expect(finalize(JSON.parse(JSON.stringify(baseV9ControlsOff)), { expect_v9_controls_off: true, expected_schema: 'v9' }).exitCode).toBe(0);
    const impossibleTimeline = JSON.parse(JSON.stringify(baseV9ControlsOff));
    impossibleTimeline.authority.freshness[0].latest = '2026-01-01T00:00:00.000Z';
    expect(finalize(impossibleTimeline, { expect_v9_controls_off: true }).report.findings.map(x => x.code)).toContain('V9_CONTROLS_OFF_NOT_READY');

    // V9 controls-off fails if controls are enabled or sender is enabled or restart > 0 or running false or health unhealthy
    const badControlsOff = JSON.parse(JSON.stringify(baseV9ControlsOff));
    badControlsOff.app.runtime.assignment_controls_enabled = true;
    badControlsOff.pi.runtime.sender_enabled = true;
    expect(finalize(badControlsOff, { expect_v9_controls_off: true }).report.findings.map(x => x.code)).toContain('V9_CONTROLS_OFF_NOT_READY');

    const badV9Running = JSON.parse(JSON.stringify(baseV9ControlsOff));
    badV9Running.app.container.running = false;
    expect(finalize(badV9Running, { expect_v9_controls_off: true }).report.findings.map(x => x.code)).toContain('V9_CONTROLS_OFF_NOT_READY');

    const badV9Health = JSON.parse(JSON.stringify(baseV9ControlsOff));
    badV9Health.app.container.health = 'unhealthy';
    expect(finalize(badV9Health, { expect_v9_controls_off: true }).report.findings.map(x => x.code)).toContain('V9_CONTROLS_OFF_NOT_READY');

    // V10 controls-off posture passes
    const baseV10ControlsOff = {
      app: { status: 'ok', runtime: { authority_enabled: true, runtime_schema: 'v10', assignment_controls_enabled: false, assignment_publish_enabled: false, purpose_edit_enabled: false, history_source: 'server' }, container: { running: true, health: 'healthy', restart_count: 0 } },
      authority: {
        status: 'ok',
        schema: { user_version: 10, fingerprint_valid: true, integrity: 'ok', foreign_keys: 'ok' },
        ledger: { unresolved_count: 0 },
        inventory: { staged_capture_generations: 0 },
        logical_series: { staged: 0, active_non_heater_memberships_complete: true, zero_unresolved_operations: true },
        purpose_authority: { requests_total: 0, events_total: 0, import_applications_total: 0, series_advanced: 0, series_not_version_one: 0 },
        freshness: [{ terrarium_id: 'terra', label: 'temp', latest: '2025-12-31T23:30:00.000Z', status: 'stale' }]
      },
      pi: { status: 'ok', runtime: { config_source: 'server', config_sync_enabled: true, sender_enabled: false }, transition: { unresolved_count: 0 }, freshness: [{ terrarium_id: 'terra', label: 'temp', latest: '2025-12-31T23:59:00.000Z', status: 'fresh' }] },
      parity: { status: 'ok', match: true },
      docker_mtu: { status: 'ok' }
    };
    expect(finalize(JSON.parse(JSON.stringify(baseV10ControlsOff)), { expect_v10_controls_off: true }).exitCode).toBe(0);
    expect(finalize(JSON.parse(JSON.stringify(baseV10ControlsOff)), { expect_v10_controls_off: true, expected_schema: 'v10' }).exitCode).toBe(0);

    // V10 controls-off fails if Purpose is accidentally enabled
    const badV10PurposeEdit = JSON.parse(JSON.stringify(baseV10ControlsOff));
    badV10PurposeEdit.app.runtime.purpose_edit_enabled = true;
    expect(finalize(badV10PurposeEdit, { expect_v10_controls_off: true }).report.findings.map(x => x.code)).toContain('V10_CONTROLS_OFF_NOT_READY');

    // V10 controls-off fails if purpose requests/events/imports/series_advanced/series_not_version_one > 0
    for (const key of ['requests_total', 'events_total', 'import_applications_total', 'series_advanced', 'series_not_version_one']) {
      const badPurposeLedger = JSON.parse(JSON.stringify(baseV10ControlsOff));
      badPurposeLedger.authority.purpose_authority[key] = 1;
      expect(finalize(badPurposeLedger, { expect_v10_controls_off: true }).report.findings.map(x => x.code)).toContain('V10_CONTROLS_OFF_NOT_READY');
    }

    // V10 controls-off fails if controls/publication/sender enabled or wrong schema
    const badV10Controls = JSON.parse(JSON.stringify(baseV10ControlsOff));
    badV10Controls.app.runtime.assignment_controls_enabled = true;
    expect(finalize(badV10Controls, { expect_v10_controls_off: true }).report.findings.map(x => x.code)).toContain('V10_CONTROLS_OFF_NOT_READY');

    const badV10Publish = JSON.parse(JSON.stringify(baseV10ControlsOff));
    badV10Publish.app.runtime.assignment_publish_enabled = true;
    expect(finalize(badV10Publish, { expect_v10_controls_off: true }).report.findings.map(x => x.code)).toContain('V10_CONTROLS_OFF_NOT_READY');

    const badV10PiSender = JSON.parse(JSON.stringify(baseV10ControlsOff));
    badV10PiSender.pi.runtime.sender_enabled = true;
    expect(finalize(badV10PiSender, { expect_v10_controls_off: true }).report.findings.map(x => x.code)).toContain('V10_CONTROLS_OFF_NOT_READY');

    const badV10ExpectedSchema = JSON.parse(JSON.stringify(baseV10ControlsOff));
    expect(finalize(badV10ExpectedSchema, { expect_v10_controls_off: true, expected_schema: 'v9' }).report.findings.map(x => x.code)).toContain('V10_CONTROLS_OFF_NOT_READY');

    const badV10Running = JSON.parse(JSON.stringify(baseV10ControlsOff));
    badV10Running.app.container.running = false;
    expect(finalize(badV10Running, { expect_v10_controls_off: true }).report.findings.map(x => x.code)).toContain('V10_CONTROLS_OFF_NOT_READY');

    const badV10Health = JSON.parse(JSON.stringify(baseV10ControlsOff));
    badV10Health.app.container.health = 'unhealthy';
    expect(finalize(badV10Health, { expect_v10_controls_off: true }).report.findings.map(x => x.code)).toContain('V10_CONTROLS_OFF_NOT_READY');

    // Migration validation mode with expected schema v9
    expect(finalize(JSON.parse(JSON.stringify(baseV9PhaseE)), { expect_phase_e: true, expected_schema: 'v9' }).exitCode).toBe(0);
    // Migration validation mode with expected schema v9 on v8 runtime fails Phase E
    expect(finalize(JSON.parse(JSON.stringify(baseV8)), { expect_phase_e: true, expected_schema: 'v9' }).report.findings.map(x => x.code)).toContain('PHASE_E_NOT_READY');

    // Phase E fails if app status is not ok
    const appNotOk = JSON.parse(JSON.stringify(baseV8));
    appNotOk.app.status = 'failed';
    expect(finalize(appNotOk, { expect_phase_e: true }).report.findings.map(x => x.code)).toContain('PHASE_E_NOT_READY');

    const bad = { ...baseV8, app: { status: 'failed' }, authority: { status: 'failed' }, pi: { status: 'failed' }, parity: { status: 'failed' }, docker_mtu: { status: 'failed' } };
    expect(finalize(bad, true).report.findings.map(x => x.code)).toEqual(expect.arrayContaining(['APP_UNAVAILABLE', 'AUTHORITY_UNAVAILABLE', 'PI_UNAVAILABLE', 'ASSIGNMENT_PARITY_UNVERIFIED', 'DOCKER_MTU_INVALID']));

    const phase = JSON.parse(JSON.stringify(baseV8)); phase.app.runtime.history_source = 'file'; phase.authority.ledger.unresolved_count = 1; phase.authority.freshness = [{ status: 'stale' }];
    expect(finalize(phase, true).report.findings.map(x => x.code)).toEqual(expect.arrayContaining(['AUTHORITY_NOT_IDLE_OR_FRESH', 'PHASE_E_NOT_READY']));

    const warning = JSON.parse(JSON.stringify(baseV8)); warning.docker_mtu.status = 'failed';
    expect(finalize(warning, false).report.overall_status).toBe('failed');

    const missingPiRuntime = JSON.parse(JSON.stringify(baseV8)); delete missingPiRuntime.pi.runtime;
    expect(finalize(missingPiRuntime, true).report.findings.map(x => x.code)).toContain('PHASE_E_NOT_READY');

    const piStale = JSON.parse(JSON.stringify(baseV8)); piStale.pi.transition = { unresolved_count: 1 }; piStale.pi.freshness = [{ status: 'stale' }];
    expect(finalize(piStale, false).report.findings.map(x => x.code)).toContain('PI_NOT_IDLE_OR_FRESH');

    // Incomplete logical membership or zero unresolved operations are blocking findings in every audit
    const brokenLogical = JSON.parse(JSON.stringify(baseV9PhaseE));
    brokenLogical.authority.logical_series = {
      staged: 0,
      active_non_heater_memberships_complete: false,
      zero_unresolved_operations: false
    };
    const brokenRes = finalize(brokenLogical, false);
    expect(brokenRes.exitCode).toBe(1);
    expect(brokenRes.report.findings.map(x => x.code)).toEqual(expect.arrayContaining([
      'LOGICAL_MEMBERSHIP_INCOMPLETE',
      'LOGICAL_UNRESOLVED_OPERATIONS'
    ]));

    // Finalize with no options
    expect(finalize(JSON.parse(JSON.stringify(baseV8))).exitCode).toBe(0);
  });

});
