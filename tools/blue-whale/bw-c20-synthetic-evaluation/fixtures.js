'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { createRealV10Database } = require('../../../tests/helpers/dla-fixture');
const { validateV10 } = require('../../../lib/sensor-authority-schema-v10');
const { hashSensorPayload } = require('../../../lib/sensor-authority-canonical');
const {
  AUTHORITY_FORMAT,
  AUTHORITY_VERSION,
  TRANSITIONS,
  validateAuthorityDocument
} = require('../../../lib/keeper-continuity-schema');

const SECRET_CANARY = 'GAIA_SYNTHETIC_SECRET_CANARY_DO_NOT_EXPORT';

// Precomputed CRC32 table for PNG chunk generation
function makeCrcTable() {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c;
  }
  return table;
}
const CRC_TABLE = makeCrcTable();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(typeStr, dataBuf = Buffer.alloc(0)) {
  const typeBuf = Buffer.from(typeStr, 'latin1');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(dataBuf.length, 0);

  const crcTarget = Buffer.concat([typeBuf, dataBuf]);
  const crcVal = crc32(crcTarget);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crcVal, 0);

  return Buffer.concat([lenBuf, crcTarget, crcBuf]);
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function createDeterministicPng(index, timestampMs) {
  const ihdrData = Buffer.from([
    0x00, 0x00, 0x00, 0x01, // width 1
    0x00, 0x00, 0x00, 0x01, // height 1
    0x08,                   // bit depth 8
    0x02,                   // color type 2 (RGB)
    0x00, 0x00, 0x00        // compression 0, filter 0, interlace 0
  ]);
  const ihdrChunk = makePngChunk('IHDR', ihdrData);

  const textPayload = `frame_index=${index};ts=${timestampMs}`;
  const textData = Buffer.from('Comment\0' + textPayload, 'latin1');
  const textChunk = makePngChunk('tEXt', textData);

  // IDAT chunk with scanline (filter 0 + RGB 3 bytes)
  const r = (index * 37) % 256;
  const g = (index * 73) % 256;
  const b = (index * 109) % 256;
  const rawScanline = Buffer.from([0x00, r, g, b]);
  const compressed = zlib.deflateSync(rawScanline);
  const idatChunk = makePngChunk('IDAT', compressed);
  const iendChunk = makePngChunk('IEND');

  return Buffer.concat([PNG_MAGIC, ihdrChunk, textChunk, idatChunk, iendChunk]);
}

function insertSecretCanaries(db) {
  // 1. Insert into dropped tables (verified present in 47-table schema)
  // Must insert into sensor_node_credentials first because other dropped tables reference it via foreign key
  db.prepare(`
    INSERT OR REPLACE INTO sensor_node_credentials (credential_id, node_id, state, created_at_ms)
    VALUES (?, ?, 'active', ?)
  `).run('cred-canary-1', 'node-a', Date.now());

  db.prepare(`
    INSERT OR REPLACE INTO sensor_credential_nonces (credential_id, nonce, expires_at_ms)
    VALUES (?, ?, ?)
  `).run('cred-canary-1', SECRET_CANARY, Date.now() + 3600000);

  db.prepare(`
    INSERT OR REPLACE INTO sensor_credential_terrariums (credential_id, terrarium_id)
    VALUES (?, ?)
  `).run('cred-canary-1', 'terra');

  db.prepare(`
    INSERT OR REPLACE INTO sensor_credential_proofs (proof_id, node_id, active_credential_id, pending_credential_id, challenge, created_at_ms, expires_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run('proof-canary-1', 'node-a', 'cred-canary-1', 'cred-canary-1', SECRET_CANARY, Date.now(), Date.now() + 3600000);

  db.prepare(`
    INSERT OR REPLACE INTO sensor_node_credentials (credential_id, node_id, state, created_at_ms)
    VALUES (?, ?, 'revoked', ?)
  `).run('cred-canary-revoked', 'node-a', Date.now());

  db.prepare(`
    INSERT OR REPLACE INTO sensor_assignment_credential_finalizations (credential_id, node_id, finalized_at_ms)
    VALUES (?, ?, ?)
  `).run('cred-canary-revoked', 'node-a', Date.now());

  // 2. Insert canary into dropped columns of included tables
  db.prepare(`
    INSERT OR REPLACE INTO sensor_activation_authorizations (
      activation_id, node_id, expires_at, artifact, artifact_sha256, signature, signing_credential_id, created_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'act-canary-1',
    'node-a',
    Date.now() + 3600000,
    SECRET_CANARY,
    '0000000000000000000000000000000000000000000000000000000000000000',
    'a'.repeat(64),
    'cred-canary-1',
    Date.now()
  );
}

function buildSyntheticAuthorityDatabase({ targetPath, eventCount = 128 }) {
  const db = createRealV10Database();
  db.pragma('mmap_size = 0');

  // Discover active metadata from initialized schema
  const producer = db.prepare('SELECT * FROM sensor_producers LIMIT 1').get();
  const terrariumId = producer ? producer.terrarium_id : 'terra';
  const label = producer ? producer.label : 'temp';
  const producerId = producer ? producer.producer_id : 'producer-a';

  const generation = db.prepare('SELECT * FROM sensor_generations WHERE producer_id = ? LIMIT 1').get(producerId);
  const generationId = generation ? generation.generation_id : 'generation-a';

  // Seed sensor_events up to eventCount
  const insertEvent = db.prepare(`
    INSERT INTO sensor_events (
      rowid, producer_id, generation_id, sequence, payload_hash, event_type,
      terrarium_id, label, config_revision_id, calibration_revision_id,
      observed_at_utc, original_timestamp, source_timezone, received_at_utc,
      raw_value, raw_unit, calibrated_value, calibrated_unit,
      heater_state, heater_reason
    ) VALUES (
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?
    )
  `);

  const baseTime = Date.parse('2026-10-01T00:00:00.000Z');
  const runInsert = db.transaction(() => {
    for (let seq = 1; seq <= eventCount; seq++) {
      const timeIso = new Date(baseTime + seq * 60000).toISOString();
      const isHeater = seq % 50 === 0;

      let eventType = 'reading';
      const rawVal = 24.0 + (seq % 40) * 0.1;
      const rawUnit = 'C';
      let heaterState = null;
      let heaterReason = null;

      if (isHeater) {
        eventType = 'heater_marker';
        heaterState = 'active';
        heaterReason = 'periodic_cycle';
      }

      const payloadObj = {
        producer_id: producerId,
        generation_id: generationId,
        sequence: seq,
        event_type: eventType,
        terrarium_id: terrariumId,
        label,
        config_revision_id: 'config-a',
        calibration_revision_id: 'calibration-a',
        observed_at_utc: timeIso,
        original_timestamp: timeIso,
        source_timezone: 'UTC',
        raw_value: rawVal,
        raw_unit: rawUnit,
        calibrated_value: rawVal,
        calibrated_unit: rawUnit,
        heater_state: heaterState,
        heater_reason: heaterReason
      };

      const payloadHash = hashSensorPayload(payloadObj);
      insertEvent.run(
        9007199254740992n + BigInt(seq),
        producerId,
        generationId,
        seq,
        payloadHash,
        eventType,
        terrariumId,
        label,
        'config-a',
        'calibration-a',
        timeIso,
        timeIso,
        'UTC',
        timeIso,
        rawVal,
        rawUnit,
        rawVal,
        rawUnit,
        heaterState,
        heaterReason
      );
    }

    insertSecretCanaries(db);
  });

  runInsert();
  validateV10(db);

  if (targetPath) {
    fs.mkdirSync(path.dirname(targetPath), { mode: 0o700, recursive: true });
    fs.writeFileSync(targetPath, db.serialize(), { mode: 0o600 });
  }

  return {
    db,
    terrariumId,
    label,
    producerId,
    generationId,
    eventCount
  };
}

function buildObservationFixture(scale = 128) {
  const lines = [];
  const expectedKeptChunks = [];

  // Line 1: Confirmed (kept)
  const l1 = JSON.stringify({
    resident_sighted: true,
    resident_confirmed: true,
    resident_notes: 'basking actively under light',
    timestamp: '2026-10-01T08:00:00.000Z'
  }) + '\n';
  lines.push(Buffer.from(l1, 'utf8'));
  expectedKeptChunks.push(Buffer.from(l1, 'utf8'));

  // Line 2: Candidate (dropped)
  const l2 = JSON.stringify({
    resident_sighted: true,
    resident_notes: 'unconfirmed shadow blur in background',
    timestamp: '2026-10-01T08:15:00.000Z'
  }) + '\n';
  lines.push(Buffer.from(l2, 'utf8'));

  // Line 3: Non-sighting (kept)
  const l3 = JSON.stringify({
    resident_sighted: false,
    resident_notes: 'resident inside humid shelter',
    timestamp: '2026-10-01T08:30:00.000Z'
  }) + '\r\n'; // CRLF tested
  lines.push(Buffer.from(l3, 'utf8'));
  expectedKeptChunks.push(Buffer.from(l3, 'utf8'));

  // Line 4: Blank line with whitespace (kept per v2 filter)
  const l4 = '   \r\n';
  lines.push(Buffer.from(l4, 'utf8'));
  expectedKeptChunks.push(Buffer.from(l4, 'utf8'));

  // Line 5: Invalid UTF-8 sequence (kept per v2 filter)
  const l5 = Buffer.from([0x68, 0x65, 0x6c, 0x6c, 0x6f, 0xff, 0xfe, 0x0a]);
  lines.push(l5);
  expectedKeptChunks.push(l5);

  // Proportional rows to scale actual bytes
  // Target: scale 128 -> ~500 rows, scale 512 -> ~2000 rows, scale 2048 -> ~8000 rows
  const recordCount = Math.max(32, scale * 4);
  const baseTime = Date.parse('2026-10-01T09:00:00.000Z');

  for (let i = 0; i < recordCount; i++) {
    const isCandidate = i % 4 === 1;
    const timeIso = new Date(baseTime + i * 60000).toISOString();
    const rowObj = isCandidate
      ? {
          resident_sighted: true,
          resident_notes: `synthetic unconfirmed movement index ${i} hash ${crypto.createHash('sha256').update(String(i)).digest('hex').slice(0, 16)}`,
          timestamp: timeIso
        }
      : {
          resident_sighted: true,
          resident_confirmed: true,
          resident_notes: `synthetic verified observation index ${i} hash ${crypto.createHash('sha256').update(String(i)).digest('hex').slice(0, 16)}`,
          timestamp: timeIso
        };

    const rowStr = JSON.stringify(rowObj) + '\n';
    const rowBuf = Buffer.from(rowStr, 'utf8');
    lines.push(rowBuf);
    if (!isCandidate) {
      expectedKeptChunks.push(rowBuf);
    }
  }

  // Final line: Unterminated EOF record (kept per v2 filter)
  const lEnd = JSON.stringify({
    resident_sighted: true,
    resident_confirmed: true,
    resident_notes: 'unterminated EOF observation record',
    timestamp: '2026-10-01T23:59:59.000Z'
  }); // NO trailing \n
  lines.push(Buffer.from(lEnd, 'utf8'));
  expectedKeptChunks.push(Buffer.from(lEnd, 'utf8'));

  const rawBytes = Buffer.concat(lines);
  const expectedKeptBytes = Buffer.concat(expectedKeptChunks);

  return {
    rawBytes,
    expectedKeptBytes
  };
}

function buildSyntheticFixtureTree({
  sourceDir,
  mediaDir,
  scale = 128
}) {
  fs.mkdirSync(sourceDir, { mode: 0o700, recursive: true });
  fs.mkdirSync(mediaDir, { mode: 0o700, recursive: true });

  const appDir = path.join(sourceDir, 'app');
  const careDir = path.join(appDir, 'care');
  const terrariumDir = path.join(appDir, 'N', 'terra');
  const obsDir = path.join(terrariumDir, 'observations');
  const profilesDir = path.join(appDir, 'R', 'terra');
  const continuityDir = path.join(appDir, 'N', 'keeper-continuity');
  const authorityDbDir = path.join(sourceDir, 'authority');

  fs.mkdirSync(careDir, { mode: 0o700, recursive: true });
  fs.mkdirSync(obsDir, { mode: 0o700, recursive: true });
  fs.mkdirSync(profilesDir, { mode: 0o700, recursive: true });
  fs.mkdirSync(continuityDir, { mode: 0o700, recursive: true });
  fs.mkdirSync(authorityDbDir, { mode: 0o700, recursive: true });

  // 1. Care logs (verbatim JSONL)
  const weightRows = [];
  const lengthRows = [];
  const careRecordCount = Math.max(32, scale * 2);
  for (let i = 0; i < careRecordCount; i++) {
    weightRows.push(JSON.stringify({
      date: `2026-10-${String((i % 28) + 1).padStart(2, '0')}`,
      resident: 'synthetic-resident-1',
      weight_g: 45.0 + (i % 50) * 0.2,
      keeper: 'keeper-a',
      notes: `routine check entry ${i}`
    }));
    lengthRows.push(JSON.stringify({
      date: `2026-10-${String((i % 28) + 1).padStart(2, '0')}`,
      resident: 'synthetic-resident-1',
      length_cm: 28.5 + (i % 30) * 0.1,
      keeper: 'keeper-a',
      notes: `routine measurement entry ${i}`
    }));
  }
  const weightPath = path.join(careDir, 'resident-weights.jsonl');
  const lengthPath = path.join(careDir, 'resident-lengths.jsonl');
  fs.writeFileSync(weightPath, weightRows.join('\n') + '\n', { mode: 0o600 });
  fs.writeFileSync(lengthPath, lengthRows.join('\n') + '\n', { mode: 0o600 });

  // 2. Observations (candidate-filtered JSONL)
  const obsFixture = buildObservationFixture(scale);
  const obsPath = path.join(obsDir, '2026-10-01-observations.jsonl');
  fs.writeFileSync(obsPath, obsFixture.rawBytes, { mode: 0o600 });

  // 3. Resident profiles (generic synthetic positive fields only)
  const profilePath = path.join(profilesDir, 'synthetic-resident-1.json');
  const profileContent = JSON.stringify({
    profile_version: 1,
    resident_id: 'synthetic-resident-1',
    display_name: 'Synthetic Resident 1',
    species_label: 'synthetic-taxa-a',
    enrolled_utc: '2026-01-01T00:00:00.000Z',
    enclosure_id: 'terra',
    notes: 'synthetic profile fixture positive fields only'
  }, null, 2);
  fs.writeFileSync(profilePath, profileContent, { mode: 0o600 });

  // 4. Keeper continuity (authority document conforming strictly to lib/keeper-continuity-schema.js)
  const continuityPath = path.join(continuityDir, 'events.json');
  const continuityDoc = {
    format: AUTHORITY_FORMAT,
    version: AUTHORITY_VERSION,
    events: [
      {
        event_id: '00000000-0000-4000-8000-000000000001',
        timestamp: '2026-10-01T08:00:00.000Z',
        transition: TRANSITIONS[0], // 'owner_promoted'
        actor_label: 'system_bootstrap',
        subject_label: 'keeper_alpha'
      },
      {
        event_id: '00000000-0000-4000-8000-000000000002',
        timestamp: '2026-10-01T12:00:00.000Z',
        transition: TRANSITIONS[3], // 'self_owner_demoted'
        actor_label: 'keeper_alpha',
        subject_label: 'keeper_alpha'
      }
    ]
  };
  validateAuthorityDocument(continuityDoc);
  fs.writeFileSync(continuityPath, JSON.stringify(continuityDoc, null, 2), { mode: 0o600 });

  // 5. Misplaced secret canary file (PROVES fixture-only selector rejects it)
  const misplacedPath = path.join(terrariumDir, 'misplaced.env.key.pem');
  fs.writeFileSync(misplacedPath, `KEY_SECRET=${SECRET_CANARY}\n`, { mode: 0o600 });

  // 6. Synthetic SQLite Authority Database (V10, 47 tables)
  const dbPath = path.join(authorityDbDir, 'source.sqlite');
  const authorityInfo = buildSyntheticAuthorityDatabase({ targetPath: dbPath, eventCount: scale });

  // 7. Modality 2: Tiny Raw Media
  const imageCount = scale >= 2048 ? 8 : (scale >= 512 ? 4 : 2);
  const mediaSubdir = path.join(mediaDir, '2026', '10', '01');
  fs.mkdirSync(mediaSubdir, { mode: 0o700, recursive: true });

  const mediaFiles = [];
  const baseTime = Date.parse('2026-10-01T12:00:00.000Z');
  for (let idx = 1; idx <= imageCount; idx++) {
    const filename = `frame-${String(idx).padStart(3, '0')}.png`;
    const framePath = path.join(mediaSubdir, filename);
    const frameTime = new Date(baseTime + idx * 300000); // 5 min intervals
    const pngBytes = createDeterministicPng(idx, frameTime.getTime());
    fs.writeFileSync(framePath, pngBytes, { mode: 0o600 });
    fs.utimesSync(framePath, frameTime, frameTime);
    mediaFiles.push({
      path: framePath,
      name: filename,
      mtime: frameTime,
      size: pngBytes.length
    });
  }

  return {
    sourceDir,
    appDir,
    mediaDir,
    scale,
    authorityInfo,
    obsFixture,
    mediaFiles,
    dbPath,
    secretCanary: SECRET_CANARY
  };
}

module.exports = {
  SECRET_CANARY,
  crc32,
  makePngChunk,
  createDeterministicPng,
  insertSecretCanaries,
  buildSyntheticAuthorityDatabase,
  buildObservationFixture,
  buildSyntheticFixtureTree
};
