'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { V7_SCHEMA } = require('../../lib/sensor-authority-schema');
const { migrateV7ToV8 } = require('../../lib/sensor-authority-schema-v8');
const { migrateV8ToV9 } = require('../../lib/sensor-authority-schema-v9');
const { createCurrentSensorAuthoritySchema } = require('../../lib/sensor-authority-current-schema');
const { validateV10 } = require('../../lib/sensor-authority-schema-v10');
const { canonicalStoredNodeMap } = require('../../lib/sensor-assignment-stored-canonical');
const { deterministicSeriesId } = require('../../lib/sensor-logical-series-canonical');

function hash(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function hex(value) {
  return value.repeat(64);
}

function createV10Fixture(overrides = {}) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v10-direct-fixture-'));
  fs.chmodSync(tempDir, 0o700);
  const dbPath = path.join(tempDir, 'sensor-authority.db');
  const db = new Database(dbPath);

  createCurrentSensorAuthoritySchema(db);

  db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('producer-1', 'node-1', 'terra-1', 'temp', 100);
  db.prepare('INSERT INTO sensor_node_credentials VALUES (?,?,?,?,?)').run('cred-1', 'node-1', 'active', 100, null);
  const cfg = Buffer.from('{"channel":0,"terrarium":"terra-1","label":"temp"}');
  const cal = Buffer.from('{"temp_offset_c":0,"humidity_offset_pct":0}');
  db.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run('cfg-1', 'terra-1', 'temp', cfg.toString(), hash(cfg), 100);
  db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run('cal-1', 'terra-1', 'temp', cal.toString(), hash(cal), 100);
  db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run('producer-1', 'gen-1', 'terra-1', 'temp', 1, 'active', 'capture', 100);
  db.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('producer-1', 'gen-1', 'cfg-1', 'cal-1', 100);
  db.prepare('INSERT INTO sensor_provisioning_acknowledgments VALUES (?,?,?,?,?,?,?,?,?)').run('producer-1', 'gen-1', 'node-1', 'terra-1', 'temp', 1, 'cfg-1', 'cal-1', 100);

  db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('producer-retired', 'node-1', 'terra-1', 'humidity', 120);
  db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run('producer-retired', 'gen-ret', 'terra-1', 'humidity', 1, 'retired', 'capture', 120);
  const cfgH = Buffer.from('{"channel":1,"terrarium":"terra-1","label":"humidity"}');
  const calH = Buffer.from('{"temp_offset_c":0,"humidity_offset_pct":0}');
  db.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run('cfg-h', 'terra-1', 'humidity', cfgH.toString(), hash(cfgH), 120);
  db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run('cal-h', 'terra-1', 'humidity', calH.toString(), hash(calH), 120);
  db.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('producer-retired', 'gen-ret', 'cfg-h', 'cal-h', 120);
  db.prepare('INSERT INTO sensor_provisioning_acknowledgments VALUES (?,?,?,?,?,?,?,?,?)').run('producer-retired', 'gen-ret', 'node-1', 'terra-1', 'humidity', 1, 'cfg-h', 'cal-h', 120);

  const cfgD = Buffer.from('{"channel":2,"terrarium":"terra-1","label":"co2"}');
  const calD = Buffer.from('{"temp_offset_c":0,"humidity_offset_pct":0}');
  db.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run('cfg-d', 'terra-1', 'co2', cfgD.toString(), hash(cfgD), 130);
  db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run('cal-d', 'terra-1', 'co2', calD.toString(), hash(calD), 130);

  const probes = [{
    terrarium_id: 'terra-1',
    label: 'temp',
    producer_id: 'producer-1',
    generation_id: 'gen-1',
    fence: 1,
    config_revision: { id: 'cfg-1', sha256: hash(cfg), payload: cfg.toString() },
    calibration_revision: { id: 'cal-1', sha256: hash(cal), payload: cal.toString() }
  }];
  const nodeMap = canonicalStoredNodeMap('node-1', probes);
  db.prepare('INSERT INTO sensor_assignment_node_maps VALUES (?,?,?,?,?)').run('node-1', nodeMap.bytes, nodeMap.sha256, nodeMap.sha256, 0);

  const co2Series = deterministicSeriesId('terra-1', 'co2');
  const humSeries = deterministicSeriesId('terra-1', 'humidity');
  const tempSeries = deterministicSeriesId('terra-1', 'temp');

  db.prepare('INSERT INTO sensor_logical_series VALUES (?,?,?,?,?,?,?,?,?,?)').run(co2Series, 'terra-1', 'co2', 'co2', 'co2', 1, 'detached', 0, 0, 1);
  db.prepare('INSERT INTO sensor_logical_series VALUES (?,?,?,?,?,?,?,?,?,?)').run(humSeries, 'terra-1', 'humidity', 'humidity', 'humidity', 1, 'retired', 120, 120, 1);
  db.prepare('INSERT INTO sensor_logical_series VALUES (?,?,?,?,?,?,?,?,?,?)').run(tempSeries, 'terra-1', 'temp', 'temp', 'temp', 1, 'active', 100, 100, 1);

  db.prepare('INSERT INTO sensor_logical_name_reservations VALUES (?,?,?,?)').run('terra-1', 'co2', co2Series, 0);
  db.prepare('INSERT INTO sensor_logical_name_reservations VALUES (?,?,?,?)').run('terra-1', 'humidity', humSeries, 120);
  db.prepare('INSERT INTO sensor_logical_name_reservations VALUES (?,?,?,?)').run('terra-1', 'temp', tempSeries, 100);

  db.prepare('INSERT INTO sensor_logical_memberships VALUES (?,?,?,?,?,?)').run(humSeries, 'producer-retired', 'terra-1', 'humidity', 'v9_seed', 120);
  db.prepare('INSERT INTO sensor_logical_memberships VALUES (?,?,?,?,?,?)').run(tempSeries, 'producer-1', 'terra-1', 'temp', 'v9_seed', 100);

  if (typeof overrides.customize === 'function') {
    overrides.customize(db);
  }

  validateV10(db);
  db.close();
  fs.chmodSync(dbPath, 0o600);
  return { tempDir, dbPath };
}

function createV9Fixture(overrides = {}) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v10-migration-test-'));
  fs.chmodSync(tempDir, 0o700);
  const dbPath = path.join(tempDir, 'sensor-authority.db');
  const db = new Database(dbPath);
  db.exec(V7_SCHEMA);
  db.pragma('user_version = 7');

  db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('producer-1', 'node-1', 'terra-1', 'temp', 100);
  db.prepare('INSERT INTO sensor_node_credentials VALUES (?,?,?,?,?)').run('cred-1', 'node-1', 'active', 100, null);
  const cfg = Buffer.from('{"channel":0,"terrarium":"terra-1","label":"temp"}');
  const cal = Buffer.from('{"temp_offset_c":0,"humidity_offset_pct":0}');
  db.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run('cfg-1', 'terra-1', 'temp', cfg.toString(), hash(cfg), 100);
  db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run('cal-1', 'terra-1', 'temp', cal.toString(), hash(cal), 100);
  db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run('producer-1', 'gen-1', 'terra-1', 'temp', 1, 'active', 'capture', 100);
  db.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('producer-1', 'gen-1', 'cfg-1', 'cal-1', 100);
  db.prepare('INSERT INTO sensor_provisioning_acknowledgments VALUES (?,?,?,?,?,?,?,?,?)').run('producer-1', 'gen-1', 'node-1', 'terra-1', 'temp', 1, 'cfg-1', 'cal-1', 100);

  db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('producer-retired', 'node-1', 'terra-1', 'humidity', 120);
  db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run('producer-retired', 'gen-ret', 'terra-1', 'humidity', 1, 'retired', 'capture', 120);
  const cfgH = Buffer.from('{"channel":1,"terrarium":"terra-1","label":"humidity"}');
  const calH = Buffer.from('{"temp_offset_c":0,"humidity_offset_pct":0}');
  db.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run('cfg-h', 'terra-1', 'humidity', cfgH.toString(), hash(cfgH), 120);
  db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run('cal-h', 'terra-1', 'humidity', calH.toString(), hash(calH), 120);
  db.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('producer-retired', 'gen-ret', 'cfg-h', 'cal-h', 120);
  db.prepare('INSERT INTO sensor_provisioning_acknowledgments VALUES (?,?,?,?,?,?,?,?,?)').run('producer-retired', 'gen-ret', 'node-1', 'terra-1', 'humidity', 1, 'cfg-h', 'cal-h', 120);

  const cfgD = Buffer.from('{"channel":2,"terrarium":"terra-1","label":"co2"}');
  const calD = Buffer.from('{"temp_offset_c":0,"humidity_offset_pct":0}');
  db.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run('cfg-d', 'terra-1', 'co2', cfgD.toString(), hash(cfgD), 130);
  db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run('cal-d', 'terra-1', 'co2', calD.toString(), hash(calD), 130);

  if (overrides.beforeV8) overrides.beforeV8(db);
  migrateV7ToV8(db);
  if (overrides.beforeV9) overrides.beforeV9(db);
  migrateV8ToV9(db);
  if (overrides.afterV9) overrides.afterV9(db);

  db.close();
  fs.chmodSync(dbPath, 0o600);
  return { tempDir, dbPath };
}

function createSeparateBackupDir(prefix = 'v10-backup-store-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  return dir;
}

module.exports = {
  hash,
  hex,
  createV10Fixture,
  createV9Fixture,
  createSeparateBackupDir
};
