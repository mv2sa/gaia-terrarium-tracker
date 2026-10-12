'use strict';

const Database = require('better-sqlite3');
const crypto = require('crypto');
const { ensureCurrentSchema, V7_SCHEMA } = require('../../lib/sensor-authority-schema');

const uuid = '11111111-1111-4111-8111-111111111111';
const hex = value => value.repeat(64);
const digest = value => crypto.createHash('sha256').update(value).digest('hex');

function v7Database({ node = 'node-a', producer = 'producer-a', active = true, legacyConfig = false } = {}) {
  const db = new Database(':memory:');
  db.exec(V7_SCHEMA);
  db.pragma('user_version = 7');
  db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run(producer, node, 'terra', 'temp', 1);
  db.prepare('INSERT INTO sensor_node_credentials VALUES (?,?,?,?,?)').run('credential-a', node, 'active', 1, null);
  const config = Buffer.from(legacyConfig ? '{\n  "terrarium": "terra",\n  "label": "temp",\n  "channel": 0\n}\n' : '{"channel":0,"terrarium":"terra","label":"temp"}');
  const calibration = Buffer.from(legacyConfig ? '{\n  "temp_offset_c": 0,\n  "humidity_offset_pct": 0\n}\n' : '{"temp_offset_c":0,"humidity_offset_pct":0}');
  db.prepare('INSERT INTO sensor_config_revisions (revision_id,terrarium_id,label,payload_json,payload_hash,created_at_ms) VALUES (?,?,?,?,?,?)').run('config-a', 'terra', 'temp', config.toString(), digest(config), 1);
  db.prepare('INSERT INTO sensor_calibration_revisions (revision_id,terrarium_id,label,payload_json,payload_hash,created_at_ms) VALUES (?,?,?,?,?,?)').run('calibration-a', 'terra', 'temp', calibration.toString(), digest(calibration), 1);
  db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run(producer, 'generation-a', 'terra', 'temp', 1, active ? 'active' : 'staged', 'capture', 1);
  db.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run(producer, 'generation-a', 'config-a', 'calibration-a', 1);
  if (active) db.prepare('INSERT INTO sensor_provisioning_acknowledgments VALUES (?,?,?,?,?,?,?,?,?)').run(producer, 'generation-a', node, 'terra', 'temp', 1, 'config-a', 'calibration-a', 1);
  return db;
}

function freshV7Database() {
  const db = new Database(':memory:');
  ensureCurrentSchema(db, message => { throw new Error(message); });
  return db;
}

function snapshotV7(db) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name);
  return {
    userVersion: db.pragma('user_version', { simple: true }),
    schema: db.prepare("SELECT type,name,sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type,name").all(),
    rows: tables.map(name => [name, db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()]),
  };
}

function expectSnapshot(db, snapshot) {
  expect(db.pragma('user_version', { simple: true })).toBe(snapshot.userVersion);
  expect(db.prepare("SELECT type,name,sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type,name").all()).toEqual(snapshot.schema);
  for (const [name, rows] of snapshot.rows) expect(db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()).toEqual(rows);
}

module.exports = { expectSnapshot, freshV7Database, hex, snapshotV7, uuid, v7Database };
