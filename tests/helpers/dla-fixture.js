'use strict';

const crypto = require('crypto');
const Database = require('better-sqlite3');
const { v7Database } = require('./sensor-authority-v8-fixture');
const { migrateV7ToV8 } = require('../../lib/sensor-authority-schema-v8');
const { migrateV8ToV9 } = require('../../lib/sensor-authority-schema-v9');
const { migrateV9ToV10, validateV10 } = require('../../lib/sensor-authority-schema-v10');
const { createDlaSchema } = require('../../lib/sensor-authority-dla/schema');

function sha256Hex(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function hexPattern(char, len = 64) {
  return char.repeat(len);
}

function createRealV10Database({ terrariumId = 'terra' } = {}) {
  let db;
  if (terrariumId === 'terra') {
    db = v7Database();
  } else {
    db = new Database(':memory:');
    const { V7_SCHEMA } = require('../../lib/sensor-authority-schema');
    db.exec(V7_SCHEMA);
    db.pragma('user_version = 7');
    db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('producer-a', 'node-a', terrariumId, 'temp', 1);
    db.prepare('INSERT INTO sensor_node_credentials VALUES (?,?,?,?,?)').run('credential-a', 'node-a', 'active', 1, null);
    const config = Buffer.from(JSON.stringify({ channel: 0, terrarium: terrariumId, label: 'temp' }));
    const calibration = Buffer.from(JSON.stringify({ temp_offset_c: 0, humidity_offset_pct: 0 }));
    db.prepare('INSERT INTO sensor_config_revisions (revision_id,terrarium_id,label,payload_json,payload_hash,created_at_ms) VALUES (?,?,?,?,?,?)').run('config-a', terrariumId, 'temp', config.toString(), sha256Hex(config), 1);
    db.prepare('INSERT INTO sensor_calibration_revisions (revision_id,terrarium_id,label,payload_json,payload_hash,created_at_ms) VALUES (?,?,?,?,?,?)').run('calibration-a', terrariumId, 'temp', calibration.toString(), sha256Hex(calibration), 1);
    db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run('producer-a', 'generation-a', terrariumId, 'temp', 1, 'active', 'capture', 1);
    db.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('producer-a', 'generation-a', 'config-a', 'calibration-a', 1);
    db.prepare('INSERT INTO sensor_provisioning_acknowledgments VALUES (?,?,?,?,?,?,?,?,?)').run('producer-a', 'generation-a', 'node-a', terrariumId, 'temp', 1, 'config-a', 'calibration-a', 1);
  }
  migrateV7ToV8(db);
  migrateV8ToV9(db);
  migrateV9ToV10(db);
  validateV10(db);
  return db;
}

function createSyntheticDlaDatabase() {
  const db = new Database(':memory:');
  createDlaSchema(db);
  return db;
}

const SAMPLE_CELLS = Object.freeze({
  validIntegers: [
    { input: 0, cell: ['I', '0'], bigint: 0n },
    { input: 1, cell: ['I', '1'], bigint: 1n },
    { input: -1, cell: ['I', '-1'], bigint: -1n },
    { input: 42, cell: ['I', '42'], bigint: 42n },
    { input: 9007199254740991n, cell: ['I', '9007199254740991'], bigint: 9007199254740991n },
    { input: -9007199254740991n, cell: ['I', '-9007199254740991'], bigint: -9007199254740991n },
    { input: 9223372036854775807n, cell: ['I', '9223372036854775807'], bigint: 9223372036854775807n },
    { input: -9223372036854775808n, cell: ['I', '-9223372036854775808'], bigint: -9223372036854775808n }
  ],
  invalidIntegers: [
    -0,
    1.5,
    NaN,
    Infinity,
    -Infinity,
    '01',
    '+5',
    '-0',
    'abc',
    9223372036854775808n,
    -9223372036854775809n
  ],
  validReals: [
    { input: 0.0, hex: '0000000000000000' },
    { input: -0.0, hex: '8000000000000000' },
    { input: 1.0, hex: '3ff0000000000000' },
    { input: -1.0, hex: 'bff0000000000000' },
    { input: 3.141592653589793, hex: '400921fb54442d18' }
  ],
  invalidReals: [
    NaN,
    Infinity,
    -Infinity,
    'not-a-number',
    100n
  ],
  validTexts: [
    '',
    'hello',
    'Gaia Terrarium 🦎',
    'Temperature & Humidity: 25.5°C / 60%',
    '{"key":"value","count":1}',
    '\ufeff{"bom":true}'
  ],
  invalidTexts: [
    '\uD800',
    '\uDC00',
    'prefix\uD800suffix',
    '\uDC00\uD800'
  ],
  validBlobs: [
    Buffer.alloc(0),
    Buffer.from([0x00, 0x01, 0x02, 0xff]),
    Buffer.from('binary-data-test', 'utf8')
  ]
});

module.exports = {
  createRealV10Database,
  SAMPLE_CELLS
};
