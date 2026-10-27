'use strict';

// BW-C20:F native calibration-carry fixture helper.
//
// A cohesive five-step fixture that mirrors the approved pilot DB fixture but seeds the
// calibration revision with a NONDEFAULT canonical payload BEFORE the recorder is installed.
//
// Why the nondefault calibration must be written before the V8 node-map derivation: the V8
// migration derives `sensor_assignment_node_maps` from the calibration revision and bakes its
// payload/hash into the node map. Rewriting the calibration revision afterwards would leave the
// node map's calibration hash stale, which breaks the `sensor_assignment_entries` FK on any
// later public reassign and breaks the node-map/calibration consistency invariant. So the
// rewrite happens while the database is still pristine V7, i.e. strictly before recorder
// installation/enrollment. It is genuine seed content, never a post-recorder mutation used to
// fake a carry. The rest of the fixture (migrations, schema install, ledger, secret canaries)
// is the same genuine machinery the approved pilot fixture uses.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');

const { createCurrentSensorAuthoritySchema } = require('../../lib/sensor-authority-current-schema');
const { validateV10 } = require('../../lib/sensor-authority-schema-v10');
const { canonicalStoredNodeMap } = require('../../lib/sensor-assignment-stored-canonical');
const { deterministicSeriesId } = require('../../lib/sensor-logical-series-canonical');
const {
  seedPilotAuthorityEvents,
  validateCompleteSeed,
  countAllRows,
  sha256Hex
} = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-db-fixtures');
const { insertSecretCanaries } = require('../../tools/blue-whale/bw-c20-synthetic-evaluation/fixtures');
const { canonicalCalibration } = require('../../lib/sensor-assignment-canonical');
const {
  installPilotSchema,
  validatePilotSchema
} = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-schema');
const { createPilotLedger } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-ledger');

const CALIBRATION_REVISION_ID = 'calibration-a';
const DEFAULT_WRITERS = Object.freeze(['sensor-authority', 'assignment-domain', 'assignment-machine', 'test-writer']);

function ensureExactFileModes(dbPath) {
  const dir = path.dirname(dbPath);
  try { fs.chmodSync(dir, 0o700); } catch (_) {}
  try { fs.chmodSync(dbPath, 0o600); } catch (_) {}
  for (const suffix of ['-wal', '-shm']) {
    try { fs.chmodSync(`${dbPath}${suffix}`, 0o600); } catch (_) {}
  }
}

/**
 * Build the nondefault calibration payload exactly as the assignment domain's canonical
 * encoder would, so the seeded revision is a valid strict PR5b calibration revision.
 */
function canonicalCalibrationPayload(offsets) {
  return canonicalCalibration(offsets).toString('utf8');
}

// The V7 seed mirrors createRealV10Database's arbitrary-terrarium construction, except the
// calibration revision is inserted with the nondefault payload so the V8 node-map derivation
// picks it up and the whole V10 database stays internally consistent.
function seedPristineV7({ terrariumId, calibrationPayload, calibrationHash }) {
  const db = new Database(':memory:');
  createCurrentSensorAuthoritySchema(db);

  const config = Buffer.from(JSON.stringify({ channel: 0, terrarium: terrariumId, label: 'temp' }));
  const configHash = sha256Hex(config);

  db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('producer-a', 'node-a', terrariumId, 'temp', 1);
  db.prepare('INSERT INTO sensor_node_credentials VALUES (?,?,?,?,?)').run('credential-a', 'node-a', 'active', 1, null);
  db.prepare('INSERT INTO sensor_config_revisions (revision_id,terrarium_id,label,payload_json,payload_hash,created_at_ms) VALUES (?,?,?,?,?,?)')
    .run('config-a', terrariumId, 'temp', config.toString(), configHash, 1);
  db.prepare('INSERT INTO sensor_calibration_revisions (revision_id,terrarium_id,label,payload_json,payload_hash,created_at_ms) VALUES (?,?,?,?,?,?)')
    .run(CALIBRATION_REVISION_ID, terrariumId, 'temp', calibrationPayload, calibrationHash, 1);
  db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run('producer-a', 'generation-a', terrariumId, 'temp', 1, 'active', 'capture', 1);
  db.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('producer-a', 'generation-a', 'config-a', CALIBRATION_REVISION_ID, 1);
  db.prepare('INSERT INTO sensor_provisioning_acknowledgments VALUES (?,?,?,?,?,?,?,?,?)').run('producer-a', 'generation-a', 'node-a', terrariumId, 'temp', 1, 'config-a', CALIBRATION_REVISION_ID, 1);

  const probes = [{
    terrarium_id: terrariumId,
    label: 'temp',
    producer_id: 'producer-a',
    generation_id: 'generation-a',
    fence: 1,
    config_revision: { id: 'config-a', sha256: configHash, payload: config.toString() },
    calibration_revision: { id: CALIBRATION_REVISION_ID, sha256: calibrationHash, payload: calibrationPayload }
  }];
  const nodeMap = canonicalStoredNodeMap('node-a', probes);
  db.prepare('INSERT INTO sensor_assignment_node_maps VALUES (?,?,?,?,?)')
    .run('node-a', nodeMap.bytes, nodeMap.sha256, nodeMap.sha256, 0);

  const seriesId = deterministicSeriesId(terrariumId, 'temp');
  db.prepare('INSERT INTO sensor_logical_series VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(seriesId, terrariumId, 'temp', 'temp', 'temp', 1, 'active', 1, 1, 1);
  db.prepare('INSERT INTO sensor_logical_name_reservations VALUES (?,?,?,?)')
    .run(terrariumId, 'temp', seriesId, 1);
  db.prepare('INSERT INTO sensor_logical_memberships VALUES (?,?,?,?,?,?)')
    .run(seriesId, 'producer-a', terrariumId, 'temp', 'v9_seed', 1);

  validateV10(db);
  return db;
}

function createPilotCalibrationFixture({
  scratchRoot,
  terrariumId,
  calibrationOffsets,
  scale = 16,
  epoch = crypto.randomUUID(),
  writers = DEFAULT_WRITERS
} = {}) {
  if (!scratchRoot || typeof scratchRoot !== 'string') throw new TypeError('scratchRoot is required');
  if (!terrariumId || typeof terrariumId !== 'string') throw new TypeError('terrariumId is required');
  if (!calibrationOffsets || typeof calibrationOffsets !== 'object') throw new TypeError('calibrationOffsets are required');

  const calibrationPayload = canonicalCalibrationPayload(calibrationOffsets);
  const calibrationHash = sha256Hex(calibrationPayload);

  const resolvedRoot = path.resolve(scratchRoot);
  fs.mkdirSync(resolvedRoot, { mode: 0o700, recursive: true });
  fs.chmodSync(resolvedRoot, 0o700);
  const dbPath = path.join(resolvedRoot, 'sensor-authority.db');

  // Step 1: build a real V10 database in memory for an arbitrary terrarium, with the
  // nondefault calibration present before the V8 node-map derivation.
  const memDb = seedPristineV7({ terrariumId, calibrationPayload, calibrationHash });
  memDb.pragma('mmap_size = 0');

  // Step 2: seed pilot history and the genuine secret-canary metadata, then register the
  // canary credential for this terrarium.
  seedPilotAuthorityEvents(memDb, scale, terrariumId);
  insertSecretCanaries(memDb);
  if (terrariumId !== 'terra') {
    memDb.prepare('INSERT OR REPLACE INTO sensor_credential_terrariums (credential_id, terrarium_id) VALUES (?, ?)')
      .run('cred-canary-1', terrariumId);
  }

  // Step 3: prove the pristine seed is complete and internally consistent (node map derived
  // from the nondefault calibration) before anything is installed.
  const nodeMap = JSON.parse(memDb.prepare('SELECT map_blob FROM sensor_assignment_node_maps WHERE node_id=?').get('node-a').map_blob.toString('utf8'));
  if (nodeMap.probes[0].calibration_revision.payload !== calibrationPayload ||
      nodeMap.probes[0].calibration_revision.sha256 !== calibrationHash) {
    throw new Error('Derived node map does not carry the seeded nondefault calibration');
  }
  validateCompleteSeed(memDb);
  const seedRows = countAllRows(memDb);

  // Step 4: serialize to a private 0600 file inside the 0700 scratch directory.
  fs.writeFileSync(dbPath, memDb.serialize(), { mode: 0o600 });
  fs.chmodSync(dbPath, 0o600);
  memDb.close();

  // Step 5: install the genuine pilot schema and create the ledger with the approved writers.
  const db = new Database(dbPath);
  installPilotSchema(db, { epoch });
  ensureExactFileModes(dbPath);
  validatePilotSchema(db);
  const ledger = createPilotLedger({ db, epoch, writers });

  return {
    get db() { return db; },
    get ledger() { return ledger; },
    get recorder() { return ledger; },
    dbPath,
    epoch,
    incarnation: epoch,
    terrariumId,
    seedRows,
    calibrationRevisionId: CALIBRATION_REVISION_ID,
    calibrationPayload,
    calibrationHash,
    registry: { terrariumId, nodeId: 'node-a', producerId: 'producer-a', generationId: 'generation-a' },
    close() { try { db.close(); } catch (_) {} }
  };
}

module.exports = {
  CALIBRATION_REVISION_ID,
  canonicalCalibrationPayload,
  createPilotCalibrationFixture,
  seedPristineV7
};
