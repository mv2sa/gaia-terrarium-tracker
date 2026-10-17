'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { createPositiveClosureFixture } = require('../../../tests/helpers/dla-closure-fixture');
const { hashSensorPayload } = require('../../../lib/sensor-authority-canonical');
const { expectedTableBytes, expectedSourceRows } = require('../bw-c20-synthetic-evaluation/source-oracle');
const spec = require('../../../lib/sensor-authority-dla/spec.json');

const SECRET_CANARY = 'SECRET_CANARY_SHOULD_NEVER_LEAK_INTO_BACKUP_12345';
const EXCLUDED_CANARY_TOKEN = 'CANARY_AUTH_TOKEN_EXCLUDED_99999';

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function writePrivateFile(filePath, content) {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, content, { mode: 0o600 });
}

function computeTablesExpectation(database) {
  const expectedTables = {};
  const includedTableNames = Object.keys(spec.tables)
    .filter(t => spec.tables[t].action === 'include')
    .sort();

  for (const tableName of includedTableNames) {
    const tableBytes = expectedTableBytes(database, tableName);
    const rows = expectedSourceRows(database, tableName);
    expectedTables[tableName] = {
      rowCount: rows.length,
      sha256: sha256Hex(tableBytes)
    };
  }
  return expectedTables;
}

function createSnapshotFixture({ scratchRoot, scale = 128, terrariumIds = ['terra', 'desert-2'] } = {}) {
  // Validate and enforce explicit terrariumIds: arbitrary explicit terrarium ID, no fallback!
  if (!Array.isArray(terrariumIds) || terrariumIds.length === 0 || terrariumIds.some(id => typeof id !== 'string' || !id.trim())) {
    throw new Error('createSnapshotFixture requires an explicit non-empty array of valid terrarium string IDs');
  }

  const resolvedRoot = path.resolve(scratchRoot);
  ensureDir(resolvedRoot);

  const authorityDir = path.join(resolvedRoot, 'authority');
  ensureDir(authorityDir);
  fs.chmodSync(authorityDir, 0o700);

  const dbPath = path.join(authorityDir, 'sensor-authority.db');
  const roots = {
    N: path.join(resolvedRoot, 'files', 'N'),
    R: path.join(resolvedRoot, 'files', 'R'),
    T: path.join(resolvedRoot, 'files', 'T')
  };

  for (const r of Object.values(roots)) {
    ensureDir(r);
    fs.chmodSync(r, 0o700);
  }

  const explicitTids = [...new Set(terrariumIds)];
  const allTids = explicitTids.includes('terra') ? explicitTids : ['terra', ...explicitTids];

  const registry = {
    version: 1,
    terrariums: allTids.map(id => ({
      id,
      name: `Terrarium ${id}`,
      has_camera: true,
      has_sensors: true
    }))
  };
  writePrivateFile(path.join(roots.N, 'terrariums.json'), JSON.stringify(registry, null, 2) + '\n');

  // 1. Create and seed the initial V10 database using positive closure fixture
  const fix = createPositiveClosureFixture();
  const memDb = fix.v10Db;
  memDb.pragma('mmap_size = 0');

  // Populate data for second or other terrariums if present
  const primaryTid = allTids[0];
  const secondaryTid = allTids[1] || `${primaryTid}-aux`;

  memDb.prepare('INSERT OR IGNORE INTO sensor_producers VALUES (?, ?, ?, ?, ?)')
    .run('producer-b', 'node-a', secondaryTid, 'temp', 1);
  memDb.prepare('INSERT OR IGNORE INTO sensor_node_credentials VALUES (?, ?, ?, ?, ?)')
    .run('cred-desert', 'node-a', 'active', 1, null);

  const cfgJson = JSON.stringify({ channel: 0, terrarium: secondaryTid, label: 'temp' });
  const calJson = JSON.stringify({ temp_offset_c: 0.5, humidity_offset_pct: 0 });
  memDb.prepare('INSERT OR IGNORE INTO sensor_config_revisions (revision_id, terrarium_id, label, payload_json, payload_hash, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)')
    .run('config-b', secondaryTid, 'temp', cfgJson, sha256Hex(cfgJson), 1000);
  memDb.prepare('INSERT OR IGNORE INTO sensor_calibration_revisions (revision_id, terrarium_id, label, payload_json, payload_hash, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)')
    .run('calibration-b', secondaryTid, 'temp', calJson, sha256Hex(calJson), 1000);
  memDb.prepare('INSERT OR IGNORE INTO sensor_generations VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('producer-b', 'generation-b', secondaryTid, 'temp', 1, 'active', 'capture', 1000);
  memDb.prepare('INSERT OR IGNORE INTO sensor_generation_revisions VALUES (?, ?, ?, ?, ?)')
    .run('producer-b', 'generation-b', 'config-b', 'calibration-b', 1000);

  // Logical series and memberships for secondaryTid
  const desertSeriesId = '2'.repeat(64);
  memDb.prepare('INSERT OR IGNORE INTO sensor_logical_series VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(desertSeriesId, secondaryTid, 'temp', 'Desert Temperature', 'Basking Area', 1, 'active', 1000, 1000, 1);
  memDb.prepare('INSERT OR IGNORE INTO sensor_logical_name_reservations VALUES (?, ?, ?, ?)')
    .run(secondaryTid, 'Desert Temperature', desertSeriesId, 1000);
  memDb.prepare('INSERT OR IGNORE INTO sensor_logical_memberships VALUES (?, ?, ?, ?, ?, ?)')
    .run(desertSeriesId, 'producer-b', secondaryTid, 'temp', 'assignment', 1000);

  // Planted credentials & secrets that MUST BE EXCLUDED from backup
  memDb.prepare('INSERT OR REPLACE INTO sensor_node_credentials VALUES (?, ?, ?, ?, ?)')
    .run('cred-canary-secret', 'node-canary', 'active', 1000, Buffer.from(SECRET_CANARY, 'utf8'));

  // Serialize to disk and open live Database with WAL mode
  const dbBytes = memDb.serialize();
  memDb.close();
  fs.writeFileSync(dbPath, dbBytes, { mode: 0o600 });
  fs.chmodSync(dbPath, 0o600);

  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');

  // Scale actually changes reading count with valid contiguous sensor sequences!
  const insEv = db.prepare(`
    INSERT INTO sensor_events (
      rowid, producer_id, generation_id, sequence, payload_hash, event_type,
      terrarium_id, label, config_revision_id, calibration_revision_id,
      observed_at_utc, original_timestamp, source_timezone, received_at_utc,
      raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const eventCount = Math.max(1, Math.floor(scale));
  let rowidCounter = 300;
  const insertBatch = db.transaction(() => {
    for (let s = 1; s <= eventCount; s++) {
      const timeIso = new Date(1790856000000 + s * 1000).toISOString();
      const ev = {
        producer_id: 'producer-b',
        generation_id: 'generation-b',
        sequence: s,
        event_type: 'reading',
        terrarium_id: secondaryTid,
        label: 'temp',
        config_revision_id: 'config-b',
        calibration_revision_id: 'calibration-b',
        observed_at_utc: timeIso,
        original_timestamp: timeIso,
        source_timezone: 'UTC',
        raw_value: 30.0 + (s % 100) * 0.1,
        raw_unit: 'C',
        calibrated_value: 30.0 + (s % 100) * 0.1,
        calibrated_unit: 'C',
        heater_state: null,
        heater_reason: null
      };
      insEv.run(
        ++rowidCounter,
        ev.producer_id,
        ev.generation_id,
        ev.sequence,
        hashSensorPayload(ev),
        ev.event_type,
        ev.terrarium_id,
        ev.label,
        ev.config_revision_id,
        ev.calibration_revision_id,
        ev.observed_at_utc,
        ev.original_timestamp,
        ev.source_timezone,
        ev.observed_at_utc,
        ev.raw_value,
        ev.raw_unit,
        ev.calibrated_value,
        ev.calibrated_unit,
        ev.heater_state,
        ev.heater_reason
      );
    }
  });
  insertBatch();

  // 2. Seed files in N, R, T with correct source taxonomy and independent literal observation expectations
  const independentExpectedObsBytes = {};

  for (const tid of allTids) {
    const tDirN = path.join(roots.N, tid);
    const tDirR = path.join(roots.R, tid);
    const tDirT = path.join(roots.T, tid);
    ensureDir(tDirN);
    ensureDir(tDirR);
    ensureDir(tDirT);

    // Baselines & config in core
    const baseline = {
      schema_version: 2,
      installation_timezone: 'Etc/UTC',
      residents: [
        {
          id: `resident-${tid}-active`,
          active: true,
          photo: `residents/resident-${tid}-active/profile.jpg`
        },
        {
          id: `resident-${tid}-archived`,
          active: false
        }
      ],
      primary_resident_id: `resident-${tid}-active`,
      periods: [{
        resident_id: `resident-${tid}-active`,
        start_at: '2020-01-01T00:00:00Z',
        end_at: null,
        arrival_date: '2020-01-01',
        departure_date: null,
        recognition_namespace: `gen-${tid}`,
        primary: true
      }],
      provenance: { source: 'pilot-snapshot-fixture' }
    };
    writePrivateFile(path.join(tDirN, 'enclosure_baseline.json'), JSON.stringify(baseline, null, 2) + '\n');
    writePrivateFile(path.join(tDirN, 'enclosure_baseline.txt'), `Baseline for ${tid}\n`);
    writePrivateFile(path.join(tDirN, 'terrarium.json'), JSON.stringify({ id: tid, has_camera: true, has_sensors: true }) + '\n');

    // Real per-tid care ledgers: resident-weights.jsonl and resident-lengths.jsonl
    const careWeights = [
      JSON.stringify({ date: '2020-05-10', resident_id: `resident-${tid}-active`, weight_grams: 40.0, note: 'Intake weight' }),
      JSON.stringify({ date: '2026-10-01', resident_id: `resident-${tid}-active`, weight_grams: 48.5, note: 'Current weight' })
    ];
    writePrivateFile(path.join(tDirN, 'care', 'resident-weights.jsonl'), careWeights.join('\n') + '\n');

    const careLengths = [
      JSON.stringify({ date: '2020-05-10', resident_id: `resident-${tid}-active`, length_cm: 12.0 }),
      JSON.stringify({ date: '2026-10-01', resident_id: `resident-${tid}-active`, length_cm: 18.2 })
    ];
    writePrivateFile(path.join(tDirN, 'care', 'resident-lengths.jsonl'), careLengths.join('\n') + '\n');

    // Independent literal observation chunks:
    // Kept line, blank line, CRLF line, candidate drop line, malformed line, unterminated line.
    const obsChunk1 = Buffer.from(JSON.stringify({ timestamp: '2026-10-01T10:00:00.000Z', resident_sighted: true, resident_confirmed: true, notes: `Obs 1 in ${tid}` }) + '\n', 'utf8');
    const obsChunk2Blank = Buffer.from('\n', 'utf8');
    const obsChunk3Crlf = Buffer.from(JSON.stringify({ timestamp: '2026-10-01T10:05:00.000Z', resident_sighted: false, notes: 'Hidden' }) + '\r\n', 'utf8');
    const obsChunk4CandidateDrop = Buffer.from(JSON.stringify({ timestamp: '2026-10-01T10:07:00.000Z', resident_sighted: true, provisional: true, notes: 'Candidate dropped' }) + '\n', 'utf8');
    const obsChunk5Malformed = Buffer.from('{"malformed_json_unparseable": true, unterminated_syntax\n', 'utf8');
    const obsChunk6Unterminated = Buffer.from(JSON.stringify({ timestamp: '2026-10-01T10:10:00.000Z', resident_sighted: false, notes: `Obs 2 in ${tid}` }), 'utf8');

    // Raw on-disk bytes includes the candidate dropped row
    const rawObsBuffer = Buffer.concat([
      obsChunk1,
      obsChunk2Blank,
      obsChunk3Crlf,
      obsChunk4CandidateDrop,
      obsChunk5Malformed,
      obsChunk6Unterminated
    ]);
    writePrivateFile(path.join(tDirN, 'observations', '2026-10-01-observations.jsonl'), rawObsBuffer);

    // Expected oracle buffer independently retains chunks WITHOUT the candidate drop row
    const expectedC1Obs = Buffer.concat([
      obsChunk1,
      obsChunk2Blank,
      obsChunk3Crlf,
      obsChunk5Malformed,
      obsChunk6Unterminated
    ]);
    independentExpectedObsBytes[tid] = {
      cut1: expectedC1Obs,
      cut2: null // will populate on mutate(2)
    };

    // Real reports & sensor cache matching repository classifiers
    writePrivateFile(path.join(tDirN, 'observations', '2026-10-01-daily-report.json'), JSON.stringify({
      terrariumId: tid,
      date: '2026-10-01',
      status: 'ok'
    }, null, 2) + '\n');
    writePrivateFile(path.join(tDirN, 'sensors', '2026-10-01-sensors.jsonl'), JSON.stringify({
      timestamp: '2026-10-01T10:00:00.000Z',
      temp: 26.5,
      humidity: 55.0
    }) + '\n');

    // Resident reference media in N/<tid>/residents/<residentId>/profile.jpg
    writePrivateFile(path.join(tDirN, 'residents', `resident-${tid}-active`, 'profile.jpg'), Buffer.from(`JPG_BINARY_PROFILE_${tid}`));

    // Core branding media in N/<tid>/brand/logo.png
    writePrivateFile(path.join(tDirN, 'brand', 'logo.png'), Buffer.from(`PNG_BINARY_BRAND_LOGO_${tid}`));

    // Keeper uploads in N/<tid>/photos/intake.jpg
    writePrivateFile(path.join(tDirN, 'photos', 'intake.jpg'), Buffer.from(`JPG_BINARY_INTAKE_${tid}_INITIAL`));

    // Resident profiles in R/<tid>/
    writePrivateFile(path.join(tDirR, `resident-${tid}-active.json`), JSON.stringify({
      residentId: `resident-${tid}-active`,
      terrariumId: tid,
      active: true,
      name: `Resident Active ${tid}`,
      revision: 1
    }, null, 2) + '\n');
    writePrivateFile(path.join(tDirR, `resident-${tid}-archived.json`), JSON.stringify({
      residentId: `resident-${tid}-archived`,
      terrariumId: tid,
      active: false,
      name: `Resident Archived ${tid}`,
      revision: 1
    }, null, 2) + '\n');

    // Raw camera frames and provenance in T/<tid>/camera/
    writePrivateFile(path.join(tDirT, 'camera', 'frame-001.jpg'), Buffer.from(`JPG_RAW_CAMERA_FRAME_001_${tid}`));
    writePrivateFile(path.join(tDirT, 'camera', 'frame-001.meta.json'), JSON.stringify({
      terrariumId: tid,
      frame: 1,
      camera: 'cam-main',
      iso: '2026-10-01T10:00:00.000Z'
    }, null, 2) + '\n');

    // Planted secrets in terrarium directory (MUST BE EXCLUDED)
    writePrivateFile(path.join(tDirN, '.env'), `TERRARIUM_SECRET=${SECRET_CANARY}\n`);
    writePrivateFile(path.join(tDirN, 'private.key'), `-----BEGIN RSA PRIVATE KEY-----\n${SECRET_CANARY}\n-----END RSA PRIVATE KEY-----\n`);

    // Planted generated video in T (MUST BE EXCLUDED)
    writePrivateFile(path.join(tDirT, 'camera', 'timelapse.mp4'), Buffer.from(`MP4_GENERATED_VIDEO_${SECRET_CANARY}`));
    writePrivateFile(path.join(tDirT, 'camera', 'preview.tmp.avi'), Buffer.from('AVI_TEMP_PREVIEW'));
  }

  // Keeper continuity events in N/keeper-continuity/
  writePrivateFile(path.join(roots.N, 'keeper-continuity', 'events.json'), JSON.stringify({
    version: 1,
    events: [{ id: 'evt-1', kind: 'shift_change', timestamp: '2026-10-01T08:00:00.000Z' }]
  }, null, 2) + '\n');

  // Planted secrets in root N (MUST BE EXCLUDED)
  writePrivateFile(path.join(roots.N, '.env'), `DATABASE_PASSWORD=${SECRET_CANARY}\nAPI_KEY=${EXCLUDED_CANARY_TOKEN}\n`);
  writePrivateFile(path.join(roots.N, 'private.key'), `-----BEGIN RSA PRIVATE KEY-----\n${SECRET_CANARY}\n-----END RSA PRIVATE KEY-----\n`);
  writePrivateFile(path.join(roots.N, 'auth', 'tokens.json'), JSON.stringify({ token: EXCLUDED_CANARY_TOKEN }) + '\n');

  // Quiesce writer guard
  let isQuiesced = false;
  function quiesce() {
    if (isQuiesced) {
      throw new Error('Fixture is already quiesced');
    }
    isQuiesced = true;
    let released = false;
    return {
      release() {
        if (!released) {
          released = true;
          isQuiesced = false;
        }
      }
    };
  }

  // Helper to build explicit relationships
  function buildRelationships(cutNum) {
    const relationships = [];
    for (const tid of allTids) {
      relationships.push({
        type: 'resident_reference_media',
        terrariumId: tid,
        residentId: `resident-${tid}-active`,
        profilePath: `roots/R/${tid}/resident-${tid}-active.json`,
        referenceSlot: 'profile',
        mediaPath: `roots/N/${tid}/residents/resident-${tid}-active/profile.jpg`
      });
      relationships.push({
        type: 'raw_camera_frame',
        terrariumId: tid,
        frameNumber: 1,
        imagePath: `roots/T/${tid}/camera/frame-001.jpg`,
        provenancePath: `roots/T/${tid}/camera/frame-001.meta.json`
      });
      if (cutNum >= 2) {
        relationships.push({
          type: 'raw_camera_frame',
          terrariumId: tid,
          frameNumber: 2,
          imagePath: `roots/T/${tid}/camera/frame-002.jpg`,
          provenancePath: `roots/T/${tid}/camera/frame-002.meta.json`
        });
      }
    }
    return relationships;
  }

  // Helper to compute and freeze file expectations using independent literal buffers for observations
  function buildFileExpectations(cutNum) {
    const fileHashes = {};

    function addFile(rootKey, subPath, overrideBytes = null) {
      const relPath = `roots/${rootKey}/${subPath}`;
      if (overrideBytes !== null) {
        fileHashes[relPath] = sha256Hex(overrideBytes);
      } else {
        const diskPath = path.join(roots[rootKey], subPath);
        fileHashes[relPath] = sha256Hex(fs.readFileSync(diskPath));
      }
    }

    addFile('N', 'terrariums.json');
    addFile('N', 'keeper-continuity/events.json');

    for (const tid of allTids) {
      addFile('N', `${tid}/enclosure_baseline.json`);
      addFile('N', `${tid}/enclosure_baseline.txt`);
      addFile('N', `${tid}/terrarium.json`);
      addFile('N', `${tid}/care/resident-weights.jsonl`);
      addFile('N', `${tid}/care/resident-lengths.jsonl`);

      // Observation hash from independent literal expected buffer!
      const obsExpected = cutNum >= 2
        ? independentExpectedObsBytes[tid].cut2
        : independentExpectedObsBytes[tid].cut1;
      addFile('N', `${tid}/observations/2026-10-01-observations.jsonl`, obsExpected);

      addFile('N', `${tid}/observations/2026-10-01-daily-report.json`);
      addFile('N', `${tid}/sensors/2026-10-01-sensors.jsonl`);
      addFile('N', `${tid}/residents/resident-${tid}-active/profile.jpg`);
      addFile('N', `${tid}/brand/logo.png`);
      addFile('N', `${tid}/photos/intake.jpg`);

      addFile('R', `${tid}/resident-${tid}-active.json`);
      addFile('R', `${tid}/resident-${tid}-archived.json`);

      addFile('T', `${tid}/camera/frame-001.jpg`);
      addFile('T', `${tid}/camera/frame-001.meta.json`);

      if (cutNum >= 2) {
        addFile('N', `${tid}/photos/photo-2.jpg`);
        addFile('T', `${tid}/camera/frame-002.jpg`);
        addFile('T', `${tid}/camera/frame-002.meta.json`);
      }
    }

    const expectedFiles = Object.keys(fileHashes).sort();
    return { expectedFiles, expectedFileHashes: fileHashes };
  }

  // Pre-calculate and freeze C1 expectations immediately while at Cut 1
  const cachedExpectations = {};
  const c1Files = buildFileExpectations(1);
  cachedExpectations[1] = {
    cutOrdinal: 1,
    scale,
    expectedFiles: c1Files.expectedFiles,
    expectedFileHashes: c1Files.expectedFileHashes,
    expectedTables: computeTablesExpectation(db),
    tablesCount: 41,
    relationships: buildRelationships(1)
  };

  let currentCut = 1;
  function mutate(targetCut) {
    if (isQuiesced) {
      throw new Error('Cannot mutate fixture while quiesced');
    }
    if (targetCut <= currentCut && targetCut !== 3) {
      throw new Error(`Invalid cut sequence: current is ${currentCut}, target is ${targetCut}`);
    }

    if (targetCut === 2) {
      currentCut = 2;

      // Database mutation: add next contiguous sensor event under WAL
      const nextSeq = eventCount + 1;
      const timeIso = '2026-10-01T12:00:00.000Z';
      const ev = {
        producer_id: 'producer-b',
        generation_id: 'generation-b',
        sequence: nextSeq,
        event_type: 'reading',
        terrarium_id: secondaryTid,
        label: 'temp',
        config_revision_id: 'config-b',
        calibration_revision_id: 'calibration-b',
        observed_at_utc: timeIso,
        original_timestamp: timeIso,
        source_timezone: 'UTC',
        raw_value: 32.5,
        raw_unit: 'C',
        calibrated_value: 32.5,
        calibrated_unit: 'C',
        heater_state: 'active',
        heater_reason: 'thermostat_trigger'
      };
      insEv.run(
        ++rowidCounter,
        ev.producer_id,
        ev.generation_id,
        ev.sequence,
        hashSensorPayload(ev),
        ev.event_type,
        ev.terrarium_id,
        ev.label,
        ev.config_revision_id,
        ev.calibration_revision_id,
        ev.observed_at_utc,
        ev.original_timestamp,
        ev.source_timezone,
        ev.observed_at_utc,
        ev.raw_value,
        ev.raw_unit,
        ev.calibrated_value,
        ev.calibrated_unit,
        ev.heater_state,
        ev.heater_reason
      );

      // File mutations across terrariums
      for (const tid of allTids) {
        // Append observation
        const obsAppendBuf = Buffer.from(
          '\n' + JSON.stringify({ timestamp: '2026-10-01T12:00:00.000Z', resident_sighted: true, resident_confirmed: true, notes: `Afternoon observation in ${tid}` }) + '\n',
          'utf8'
        );
        const obsFile = path.join(roots.N, tid, 'observations', '2026-10-01-observations.jsonl');
        fs.appendFileSync(obsFile, obsAppendBuf);

        // Update Cut 2 independent literal expected buffer
        independentExpectedObsBytes[tid].cut2 = Buffer.concat([
          independentExpectedObsBytes[tid].cut1,
          obsAppendBuf
        ]);

        // Append care weight
        const careFile = path.join(roots.N, tid, 'care', 'resident-weights.jsonl');
        fs.appendFileSync(
          careFile,
          JSON.stringify({ date: '2026-10-01', resident_id: `resident-${tid}-active`, weight_grams: 48.7, note: 'Afternoon weight check' }) + '\n'
        );

        // Update active profile revision
        const profFile = path.join(roots.R, tid, `resident-${tid}-active.json`);
        writePrivateFile(profFile, JSON.stringify({
          residentId: `resident-${tid}-active`,
          terrariumId: tid,
          active: true,
          name: `Resident Active ${tid} (Updated)`,
          revision: 2
        }, null, 2) + '\n');

        // Add photo in N/<tid>/photos
        writePrivateFile(path.join(roots.N, tid, 'photos', 'photo-2.jpg'), Buffer.from(`JPG_BINARY_PHOTO_2_${tid}`));

        // Add camera frame in T/<tid>/camera
        writePrivateFile(path.join(roots.T, tid, 'camera', 'frame-002.jpg'), Buffer.from(`JPG_RAW_CAMERA_FRAME_002_${tid}`));
        writePrivateFile(path.join(roots.T, tid, 'camera', 'frame-002.meta.json'), JSON.stringify({
          terrariumId: tid,
          frame: 2,
          camera: 'cam-main',
          iso: '2026-10-01T12:00:00.000Z'
        }, null, 2) + '\n');
      }

      // Freeze C2 expectations immediately after mutation
      const c2Files = buildFileExpectations(2);
      cachedExpectations[2] = {
        cutOrdinal: 2,
        scale,
        expectedFiles: c2Files.expectedFiles,
        expectedFileHashes: c2Files.expectedFileHashes,
        expectedTables: computeTablesExpectation(db),
        tablesCount: 41,
        relationships: buildRelationships(2)
      };
    } else if (targetCut === 3) {
      currentCut = 3;
      cachedExpectations[3] = {
        ...cachedExpectations[2],
        cutOrdinal: 3
      };
    }
  }

  function expectedAtCut(cutOrdinal) {
    if (cachedExpectations[cutOrdinal]) {
      return JSON.parse(JSON.stringify(cachedExpectations[cutOrdinal]));
    }
    // Default to C1 if unmutated
    return JSON.parse(JSON.stringify(cachedExpectations[1]));
  }

  function close() {
    if (!db || db.open === false) {
      return;
    }
    let closeErr = null;
    let didThrow = false;
    try {
      db.close();
    } catch (err) {
      didThrow = true;
      closeErr = err;
    }
    if (didThrow) {
      const failure = closeErr instanceof Error
        ? closeErr
        : new Error(String(closeErr || 'Database close failed with falsey throw'));
      if (!failure.code) {
        failure.code = 'FIXTURE_DB_CLOSE_FAILED';
      }
      throw failure;
    }
    if (db.open !== false) {
      const err = new Error('Database handle remained open after close call');
      err.code = 'FIXTURE_DB_CLOSE_INCOMPLETE';
      throw err;
    }
  }

  return {
    dbPath,
    authorityDir,
    db,
    roots,
    registry,
    terrariumIds: allTids,
    scale,
    mutate,
    quiesce,
    expectedAtCut,
    close,
    SECRET_CANARY,
    EXCLUDED_CANARY_TOKEN
  };
}

module.exports = {
  createSnapshotFixture,
  SECRET_CANARY,
  EXCLUDED_CANARY_TOKEN
};
