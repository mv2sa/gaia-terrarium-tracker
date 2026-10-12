'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { V7_SCHEMA } = require('../../lib/sensor-authority-schema');
const { migrateV7ToV8 } = require('../../lib/sensor-authority-schema-v8');
const { migrateV8ToV9 } = require('../../lib/sensor-authority-schema-v9');

function hash(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function hex(value) {
  return value.repeat(64);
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
  createV9Fixture,
  createSeparateBackupDir
};
