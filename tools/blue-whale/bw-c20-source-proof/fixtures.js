'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { createRealV10Database } = require('../../../tests/helpers/dla-fixture');
const { validateV10, canonicalPurposeRequest } = require('../../../lib/sensor-authority-schema-v10');
const { hashSensorPayload } = require('../../../lib/sensor-authority-canonical');
const { getCanonicalSpecDataSha256 } = require('../../../lib/sensor-authority-dla/source-spec');
const { createSensorLogicalPurposeDomain } = require('../../../lib/sensor-logical-purpose-domain');
const { createSensorLogicalSeriesDomain } = require('../../../lib/sensor-logical-series-domain');
const { makeProfile, validateProfile } = require('../../../lib/resident-profile-schema');
const {
  AUTHORITY_FORMAT,
  AUTHORITY_VERSION,
  TRANSITIONS,
  validateAuthorityDocument
} = require('../../../lib/keeper-continuity-schema');
const {
  SECRET_CANARY,
  createDeterministicPng,
  insertSecretCanaries,
  buildObservationFixture
} = require('../bw-c20-synthetic-evaluation/fixtures');
const {
  EXERCISED_TABLES,
  computeSchemaDigest,
  computeFilterDigest,
  computeSourceIdentity,
  computeDbIdentity,
  installObserverTriggers,
  drainObserverLog,
  createWitness
} = require('./witness');

const BASE_ROWID = 9007199254740992n; // 2^53

function createControlledFixture({ root, scale = 128 } = {}) {
  if (!root || typeof root !== 'string') {
    throw new TypeError('Root directory required for controlled fixture');
  }

  const sourceDir = path.join(root, 'source');
  const mediaDir = path.join(root, 'media');
  const appDir = path.join(sourceDir, 'app');
  const careDir = path.join(appDir, 'care');
  const terrariumDir = path.join(appDir, 'N', 'terra');
  const obsDir = path.join(terrariumDir, 'observations');
  const profilesDir = path.join(appDir, 'R', 'terra');
  const continuityDir = path.join(appDir, 'N', 'keeper-continuity');
  const authorityDbDir = path.join(sourceDir, 'authority');

  fs.mkdirSync(sourceDir, { mode: 0o700, recursive: true });
  fs.mkdirSync(mediaDir, { mode: 0o700, recursive: true });
  fs.mkdirSync(careDir, { mode: 0o700, recursive: true });
  fs.mkdirSync(obsDir, { mode: 0o700, recursive: true });
  fs.mkdirSync(profilesDir, { mode: 0o700, recursive: true });
  fs.mkdirSync(continuityDir, { mode: 0o700, recursive: true });
  fs.mkdirSync(authorityDbDir, { mode: 0o700, recursive: true });

  const db = createRealV10Database();
  db.pragma('mmap_size = 0');

  // Discover active metadata
  const producer = db.prepare('SELECT * FROM sensor_producers LIMIT 1').get();
  const terrariumId = producer ? producer.terrarium_id : 'terra';
  const label = producer ? producer.label : 'temp';
  const producerId = producer ? producer.producer_id : 'producer-a';

  const generation = db.prepare('SELECT * FROM sensor_generations WHERE producer_id = ? LIMIT 1').get(producerId);
  const generationId = generation ? generation.generation_id : 'generation-a';

  // 1. Seed events with spaced rowids leaving gaps for later late arrivals
  const insertEvent = db.prepare(`
    INSERT INTO sensor_events (
      rowid, producer_id, generation_id, sequence, payload_hash, event_type,
      terrarium_id, label, config_revision_id, calibration_revision_id,
      observed_at_utc, original_timestamp, source_timezone, received_at_utc,
      raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const baseTime = Date.parse('2026-10-01T00:00:00.000Z');
  const seedEventTx = db.transaction(() => {
    for (let seq = 1; seq <= scale; seq++) {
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
      const eventRowid = BASE_ROWID + 1000n + BigInt(seq * 2);

      insertEvent.run(
        eventRowid,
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
  seedEventTx();

  const seedEarlierMaxRowid = BASE_ROWID + 1000n + BigInt(scale * 2);

  // 2. Grow Purpose / name histories with scale on the single series
  const existingSeries = db.prepare('SELECT series_id, name_version, purpose_version FROM sensor_logical_series LIMIT 1').get();
  if (existingSeries) {
    const purposeDomain = createSensorLogicalPurposeDomain({ database: db });
    const seriesDomain = createSensorLogicalSeriesDomain({ database: db });
    const historySteps = Math.max(1, Math.min(16, Math.floor(scale / 64)));

    for (let i = 1; i <= historySteps; i++) {
      const cur = db.prepare('SELECT series_id, name, name_version, purpose, purpose_version FROM sensor_logical_series WHERE series_id = ?').get(existingSeries.series_id);
      purposeDomain.updatePurpose({
        contract_version: 'sensor-logical-purpose-update-v1',
        operation_id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        series_id: cur.series_id,
        base_purpose_version: cur.purpose_version,
        purpose: `baseline_purpose_v${cur.purpose_version + 1}`
      });

      const updated = db.prepare('SELECT series_id, name, name_version, purpose, purpose_version FROM sensor_logical_series WHERE series_id = ?').get(existingSeries.series_id);
      seriesDomain.renameLogicalSeries({
        operation_id: `00000000-0000-4000-9000-${String(i).padStart(12, '0')}`,
        series_id: updated.series_id,
        base_name_version: updated.name_version,
        name: `baseline_name_v${updated.name_version + 1}`
      });
    }
  }

  // Validate V10 schema and integrity
  validateV10(db);

  // Write DB to disk and close in-memory bootstrap instance
  const dbPath = path.join(authorityDbDir, 'source.sqlite');
  fs.writeFileSync(dbPath, db.serialize(), { mode: 0o600 });
  db.close();

  // Reopen persistent on-disk database instance for the fixture
  const diskDb = new Database(dbPath);
  diskDb.pragma('mmap_size = 0');

  // 3. Care logs (grow with scale)
  const careRecordCount = Math.max(32, scale * 2);
  const weightRows = [];
  const lengthRows = [];
  for (let i = 0; i < careRecordCount; i++) {
    weightRows.push(JSON.stringify({
      date: `2026-10-${String((i % 28) + 1).padStart(2, '0')}`,
      resident: 'synthetic-resident-1',
      weight_g: 45.0 + (i % 50) * 0.2,
      keeper: 'keeper-a',
      notes: `routine baseline check entry ${i}`
    }));
    lengthRows.push(JSON.stringify({
      date: `2026-10-${String((i % 28) + 1).padStart(2, '0')}`,
      resident: 'synthetic-resident-1',
      length_cm: 28.5 + (i % 30) * 0.1,
      keeper: 'keeper-a',
      notes: `routine baseline measurement entry ${i}`
    }));
  }
  const weightPath = path.join(careDir, 'resident-weights.jsonl');
  const lengthPath = path.join(careDir, 'resident-lengths.jsonl');
  fs.writeFileSync(weightPath, weightRows.join('\n') + '\n', { mode: 0o600 });
  fs.writeFileSync(lengthPath, lengthRows.join('\n') + '\n', { mode: 0o600 });

  // 4. Observations (grow with scale)
  const obsFixture = buildObservationFixture(scale);
  const obsPath = path.join(obsDir, '2026-10-01-observations.jsonl');
  fs.writeFileSync(obsPath, obsFixture.rawBytes, { mode: 0o600 });

  // 5. Resident profile (single profile using real makeProfile/validateProfile)
  const profile = makeProfile({
    terrariumId: 'terra',
    residentId: 'synthetic-resident-1',
    story: `Synthetic resident baseline profile story for scale ${scale}`,
    highlights: [
      {
        id: '00000000-0000-4000-8000-000000000001',
        date: '2026-10-01',
        text: 'Baseline observation highlight'
      }
    ]
  });
  validateProfile(profile, { terrariumId: 'terra', residentId: 'synthetic-resident-1' });
  const profilePath = path.join(profilesDir, 'synthetic-resident-1.json');
  fs.writeFileSync(profilePath, JSON.stringify(profile, null, 2), { mode: 0o600 });

  // 6. Keeper continuity
  const continuityPath = path.join(continuityDir, 'events.json');
  const continuityDoc = {
    format: AUTHORITY_FORMAT,
    version: AUTHORITY_VERSION,
    events: [
      {
        event_id: '00000000-0000-4000-8000-000000000001',
        timestamp: '2026-10-01T08:00:00.000Z',
        transition: TRANSITIONS[0],
        actor_label: 'system_bootstrap',
        subject_label: 'keeper_alpha'
      }
    ]
  };
  validateAuthorityDocument(continuityDoc);
  fs.writeFileSync(continuityPath, JSON.stringify(continuityDoc, null, 2), { mode: 0o600 });

  // 7. Misplaced secret canary file
  const misplacedPath = path.join(terrariumDir, 'misplaced.env.key.pem');
  fs.writeFileSync(misplacedPath, `KEY_SECRET=${SECRET_CANARY}\n`, { mode: 0o600 });

  // 8. Media files
  const imageCount = scale >= 2048 ? 8 : (scale >= 512 ? 4 : 2);
  const mediaSubdir = path.join(mediaDir, '2026', '10', '01');
  fs.mkdirSync(mediaSubdir, { mode: 0o700, recursive: true });
  for (let idx = 1; idx <= imageCount; idx++) {
    const filename = `frame-${String(idx).padStart(3, '0')}.png`;
    const framePath = path.join(mediaSubdir, filename);
    const frameTime = new Date(baseTime + idx * 300000);
    const pngBytes = createDeterministicPng(idx, frameTime.getTime());
    fs.writeFileSync(framePath, pngBytes, { mode: 0o600 });
  }

  // 9. Attach TEMP observer triggers on writer connection
  installObserverTriggers(diskDb);
  drainObserverLog(diskDb); // Clear any setup observations

  const incarnation = crypto.randomUUID();
  const schemaDigest = computeSchemaDigest(diskDb);
  const specDigest = getCanonicalSpecDataSha256();
  const filterDigest = computeFilterDigest();

  const fileIdentities = {
    'care/resident-weights.jsonl': computeSourceIdentity(weightPath),
    'care/resident-lengths.jsonl': computeSourceIdentity(lengthPath),
    'N/terra/observations/2026-10-01-observations.jsonl': computeSourceIdentity(obsPath),
    'R/terra/synthetic-resident-1.json': computeSourceIdentity(profilePath),
    'N/keeper-continuity/events.json': computeSourceIdentity(continuityPath)
  };

  const context = {
    incarnation,
    schemaDigest,
    specDigest,
    filterDigest,
    seedEarlierMaxRowid: seedEarlierMaxRowid.toString()
  };

  const recipe = {
    scale,
    eventCount: scale,
    seedEarlierMaxRowid: seedEarlierMaxRowid.toString(),
    historySteps: Math.max(1, Math.min(16, Math.floor(scale / 64)))
  };

  // Build seed parent cut (ordinal 0)
  const seedWitness = createWitness({
    incarnation,
    schemaDigest,
    specDigest,
    filterDigest,
    cut: { ordinal: 0, parentOrdinal: 0 },
    changes: [],
    files: [],
    media: []
  });

  const seriesRows = diskDb.prepare('SELECT series_id, purpose, purpose_version, name, name_version FROM sensor_logical_series').all();
  const seriesTips = {};
  for (const s of seriesRows) {
    seriesTips[s.series_id] = {
      series_id: s.series_id,
      purpose: s.purpose,
      purpose_version: s.purpose_version,
      name: s.name,
      name_version: s.name_version
    };
  }

  const seedCut = {
    ordinal: 0,
    parentOrdinal: 0,
    digest: seedWitness.digest,
    seriesTips,
    fileIdentities: { ...fileIdentities },
    dbIdentity: computeDbIdentity(dbPath, diskDb)
  };

  const fixture = {
    root,
    sourceDir,
    appDir,
    mediaDir,
    dbPath,
    db: diskDb,
    context,
    recipe,
    seedCut,
    lastCut: seedCut,
    seedEarlierMaxRowid,
    fileIdentities: { ...fileIdentities },
    producerId,
    generationId,
    terrariumId,
    label,
    close() {
      if (diskDb) {
        diskDb.close();
      }
    }
  };

  return fixture;
}

function applyFixtureDelta(fixture, options = {}) {
  const parentCut = fixture.lastCut;
  const ordinal = options.ordinal !== undefined ? options.ordinal : parentCut.ordinal + 1;
  const parentOrdinal = parentCut.ordinal;
  const pendingCut = Boolean(options.pendingCut);
  const duringCaptureDrift = Boolean(options.duringCaptureDrift);
  const partialCategoryMutation = Boolean(options.partialCategoryMutation);
  const tamperClassBHash = Boolean(options.tamperClassBHash);
  const tamperRequestLink = Boolean(options.tamperRequestLink);
  const tamperVersionGap = Boolean(options.tamperVersionGap);
  const transitionsCount = Number.isInteger(options.transitionsCount) && options.transitionsCount > 0 ? options.transitionsCount : 1;
  const unknownTable = Boolean(options.unknownTable);

  const mutationStart = process.hrtime.bigint();

  // 1. Insert 32 events into sensor_events (16 below seedEarlierMaxRowid, 16 above)
  const lastSeqRow = fixture.db.prepare(
    'SELECT MAX(sequence) AS max_seq FROM sensor_events WHERE producer_id = ? AND generation_id = ?'
  ).get(fixture.producerId, fixture.generationId);
  const baseSeq = lastSeqRow ? Number(lastSeqRow.max_seq) : 0;

  const insertEvent = fixture.db.prepare(`
    INSERT INTO sensor_events (
      rowid, producer_id, generation_id, sequence, payload_hash, event_type,
      terrarium_id, label, config_revision_id, calibration_revision_id,
      observed_at_utc, original_timestamp, source_timezone, received_at_utc,
      raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const deltaOffset = BigInt(Math.max(0, baseSeq - fixture.recipe.scale));

  const deltaEventsTx = fixture.db.transaction(() => {
    for (let i = 1; i <= 32; i++) {
      const seq = baseSeq + i;
      let eventRowid;
      let timeIso;

      if (i <= 16) {
        // Late arrival into earlier seed gap: rowid < seedEarlierMaxRowid, but > 2^53
        eventRowid = BASE_ROWID + 1001n + deltaOffset + BigInt((i - 1) * 2);
        timeIso = new Date(Date.parse('2026-10-01T00:30:00.000Z') + (ordinal * 10000) + i * 1000).toISOString();
      } else {
        // Rowid above seedEarlierMaxRowid
        eventRowid = fixture.seedEarlierMaxRowid + deltaOffset + BigInt((i - 16) * 2);
        timeIso = new Date(Date.parse('2026-10-01T12:00:00.000Z') + (ordinal * 10000) + i * 60000).toISOString();
      }

      const rawVal = 25.0 + (i * 0.1);
      const payloadObj = {
        producer_id: fixture.producerId,
        generation_id: fixture.generationId,
        sequence: seq,
        event_type: 'reading',
        terrarium_id: fixture.terrariumId,
        label: fixture.label,
        config_revision_id: 'config-a',
        calibration_revision_id: 'calibration-a',
        observed_at_utc: timeIso,
        original_timestamp: timeIso,
        source_timezone: 'UTC',
        raw_value: rawVal,
        raw_unit: 'C',
        calibrated_value: rawVal,
        calibrated_unit: 'C',
        heater_state: null,
        heater_reason: null
      };

      const payloadHash = hashSensorPayload(payloadObj);

      insertEvent.run(
        eventRowid,
        fixture.producerId,
        fixture.generationId,
        seq,
        payloadHash,
        'reading',
        fixture.terrariumId,
        fixture.label,
        'config-a',
        'calibration-a',
        timeIso,
        timeIso,
        'UTC',
        timeIso,
        rawVal,
        'C',
        rawVal,
        'C',
        null,
        null
      );
    }
  });
  deltaEventsTx();

  if (partialCategoryMutation) {
    const mutationEnd = process.hrtime.bigint();
    return {
      witness: null,
      expectedChanges: { partial: true, eventCount: 32 },
      overhead: {
        mutationNs: Number(mutationEnd - mutationStart),
        witnessNs: 0
      }
    };
  }

  // 2. Metadata changes: Purpose updates (supports multiple transitions per cut)
  const purposeDomain = createSensorLogicalPurposeDomain({ database: fixture.db });
  const seriesDomain = createSensorLogicalSeriesDomain({ database: fixture.db });

  for (let t = 1; t <= transitionsCount; t++) {
    const currentSeriesForPurpose = fixture.db.prepare(
      'SELECT series_id, purpose, purpose_version FROM sensor_logical_series LIMIT 1'
    ).get();
    const nextPurposeVer = currentSeriesForPurpose.purpose_version + 1;
    const purposeOpId = crypto.randomUUID();

    if (!tamperClassBHash && !tamperRequestLink && !tamperVersionGap) {
      purposeDomain.updatePurpose({
        contract_version: 'sensor-logical-purpose-update-v1',
        operation_id: purposeOpId,
        series_id: currentSeriesForPurpose.series_id,
        base_purpose_version: currentSeriesForPurpose.purpose_version,
        purpose: `delta_purpose_v${nextPurposeVer}_${t}`
      });
    } else {
      const createdAt = Date.now();
      const normalized = canonicalPurposeRequest({
        contract_version: 'sensor-logical-purpose-update-v1',
        operation_id: purposeOpId,
        series_id: currentSeriesForPurpose.series_id,
        base_purpose_version: currentSeriesForPurpose.purpose_version,
        purpose: `delta_purpose_v${nextPurposeVer}_${t}`
      });

      fixture.db.prepare(`
        INSERT INTO sensor_logical_purpose_requests (operation_id, series_id, base_purpose_version, purpose, request_blob, request_sha256, result, purpose_version, created_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        purposeOpId, currentSeriesForPurpose.series_id, currentSeriesForPurpose.purpose_version,
        `delta_purpose_v${nextPurposeVer}_${t}`, normalized.bytes, normalized.sha256, 'updated', nextPurposeVer, createdAt
      );

      const eventId = crypto.randomUUID();
      const entryHash = tamperClassBHash ? 'f'.repeat(64) : null;
      const opIdToUse = tamperRequestLink ? crypto.randomUUID() : purposeOpId;
      const priorVerToUse = tamperVersionGap ? currentSeriesForPurpose.purpose_version + 99 : currentSeriesForPurpose.purpose_version;

      fixture.db.prepare(`
        INSERT INTO sensor_logical_purpose_events (event_id, operation_id, series_id, prior_purpose, new_purpose, prior_version, new_version, request_sha256, created_at_ms, entry_sha256)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        eventId, opIdToUse, currentSeriesForPurpose.series_id, currentSeriesForPurpose.purpose,
        `delta_purpose_v${nextPurposeVer}_${t}`, priorVerToUse, nextPurposeVer, normalized.sha256, createdAt, entryHash || '0'.repeat(64)
      );

      fixture.db.prepare(`
        UPDATE sensor_logical_series
        SET purpose = ?, purpose_version = ?, updated_at_ms = ?
        WHERE series_id = ?
      `).run(
        `delta_purpose_v${nextPurposeVer}_${t}`,
        nextPurposeVer,
        createdAt,
        currentSeriesForPurpose.series_id
      );
    }

    // 3. Metadata changes: Rename update
    const currentSeriesForRename = fixture.db.prepare(
      'SELECT series_id, name, name_version FROM sensor_logical_series LIMIT 1'
    ).get();
    const nextNameVer = currentSeriesForRename.name_version + 1;
    const renameOpId = crypto.randomUUID();
    seriesDomain.renameLogicalSeries({
      operation_id: renameOpId,
      series_id: currentSeriesForRename.series_id,
      base_name_version: currentSeriesForRename.name_version,
      name: `delta_name_v${nextNameVer}_${t}`
    });
  }

  // If testing unknown table insertion
  if (unknownTable) {
    fixture.db.exec('CREATE TABLE IF NOT EXISTS _bw_unsupported_writer (id INTEGER PRIMARY KEY)');
    fixture.db.prepare('INSERT INTO _bw_unsupported_writer VALUES (?)').run(1);
  }

  // 4. Profile update (MUST be explicit replacement)
  const profileRelPath = 'R/terra/synthetic-resident-1.json';
  const profileAbsPath = path.join(fixture.appDir, profileRelPath);
  const existingProfile = JSON.parse(fs.readFileSync(profileAbsPath, 'utf8'));
  const profileBeforeId = fixture.lastCut.fileIdentities[profileRelPath] || computeSourceIdentity(profileAbsPath);
  const profileBeforeSize = fs.statSync(profileAbsPath).size;

  const updatedProfile = makeProfile({
    terrariumId: 'terra',
    residentId: 'synthetic-resident-1',
    story: `${existingProfile.story} - updated in delta cut ${ordinal}`,
    highlights: [
      ...existingProfile.highlights,
      {
        id: crypto.randomUUID(),
        date: '2026-10-02',
        text: `Delta cut ${ordinal} resident highlight`
      }
    ]
  });
  validateProfile(updatedProfile, { terrariumId: 'terra', residentId: 'synthetic-resident-1' });
  fs.writeFileSync(profileAbsPath, JSON.stringify(updatedProfile, null, 2), { mode: 0o600 });
  const profileAfterId = computeSourceIdentity(profileAbsPath);
  const profileAfterSize = fs.statSync(profileAbsPath).size;

  // 5. Continuity update (MUST be explicit replacement)
  const continuityRelPath = 'N/keeper-continuity/events.json';
  const continuityAbsPath = path.join(fixture.appDir, continuityRelPath);
  const contBeforeId = fixture.lastCut.fileIdentities[continuityRelPath] || computeSourceIdentity(continuityAbsPath);
  const contBeforeSize = fs.statSync(continuityAbsPath).size;
  const contDoc = JSON.parse(fs.readFileSync(continuityAbsPath, 'utf8'));
  contDoc.events.push({
    event_id: crypto.randomUUID(),
    timestamp: new Date(Date.parse('2026-10-01T12:00:00.000Z') + (ordinal * 3600000) + contDoc.events.length * 1000).toISOString(),
    transition: TRANSITIONS[(ordinal % (TRANSITIONS.length - 1)) + 1],
    actor_label: 'keeper_alpha',
    subject_label: 'keeper_beta'
  });
  contDoc.events.sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.event_id.localeCompare(b.event_id));
  validateAuthorityDocument(contDoc);
  fs.writeFileSync(continuityAbsPath, JSON.stringify(contDoc, null, 2), { mode: 0o600 });
  const contAfterId = computeSourceIdentity(continuityAbsPath);
  const contAfterSize = fs.statSync(continuityAbsPath).size;

  // 6. Care append
  const weightRelPath = 'care/resident-weights.jsonl';
  const weightAbsPath = path.join(fixture.appDir, weightRelPath);
  const weightBeforeId = fixture.lastCut.fileIdentities[weightRelPath] || computeSourceIdentity(weightAbsPath);
  const weightBeforeSize = fs.statSync(weightAbsPath).size;
  const newCareLine = JSON.stringify({
    date: `2026-10-${String((ordinal % 28) + 1).padStart(2, '0')}`,
    resident: 'synthetic-resident-1',
    weight_g: 48.5 + ordinal,
    keeper: 'keeper-delta',
    notes: `delta cut ${ordinal} measurement`
  }) + '\n';
  fs.appendFileSync(weightAbsPath, newCareLine, { mode: 0o600 });
  const weightAfterId = computeSourceIdentity(weightAbsPath);
  const weightAfterSize = fs.statSync(weightAbsPath).size;

  // 7. Observation append
  const obsRelPath = 'N/terra/observations/2026-10-01-observations.jsonl';
  const obsAbsPath = path.join(fixture.appDir, obsRelPath);
  const obsBeforeId = fixture.lastCut.fileIdentities[obsRelPath] || computeSourceIdentity(obsAbsPath);
  const obsBeforeSize = fs.statSync(obsAbsPath).size;
  const newObsLine = JSON.stringify({
    resident_sighted: true,
    resident_confirmed: true,
    resident_notes: `delta cut ${ordinal} confirmed sighting`,
    timestamp: '2026-10-01T20:00:00.000Z'
  }) + '\n';
  fs.appendFileSync(obsAbsPath, newObsLine, { mode: 0o600 });
  const obsAfterId = computeSourceIdentity(obsAbsPath);
  const obsAfterSize = fs.statSync(obsAbsPath).size;

  // 8. Media create
  const mediaRelPath = `media/2026/10/01/frame-delta-${ordinal}.png`;
  const mediaAbsPath = path.join(fixture.root, mediaRelPath);
  fs.mkdirSync(path.dirname(mediaAbsPath), { recursive: true, mode: 0o700 });
  const pngBytes = createDeterministicPng(100 + ordinal, Date.now());
  fs.writeFileSync(mediaAbsPath, pngBytes, { mode: 0o600 });
  const mediaAfterId = computeSourceIdentity(mediaAbsPath);

  const mutationEnd = process.hrtime.bigint();

  // If pendingCut: crash before publication. DO NOT DRAIN OBSERVER LOG! DO NOT ADVANCE ORDINAL!
  if (pendingCut) {
    return {
      pending: true,
      witness: null,
      expectedChanges: {
        eventCount: 32,
        pending: true
      },
      overhead: {
        mutationNs: Number(mutationEnd - mutationStart),
        witnessNs: 0
      }
    };
  }

  // Witness generation (DRAIN OBSERVER LOG ONLY ON READY CUT)
  const witnessStart = process.hrtime.bigint();
  const rawObserved = drainObserverLog(fixture.db, { retain: false });

  const files = [
    { relativePath: weightRelPath, category: 'care', operation: 'append', beforeSize: weightBeforeSize, afterSize: weightAfterSize, beforeIdentity: weightBeforeId, afterIdentity: weightAfterId },
    { relativePath: obsRelPath, category: 'observations', operation: 'append', beforeSize: obsBeforeSize, afterSize: obsAfterSize, beforeIdentity: obsBeforeId, afterIdentity: obsAfterId },
    { relativePath: profileRelPath, category: 'profile', operation: 'replace', beforeSize: profileBeforeSize, afterSize: profileAfterSize, beforeIdentity: profileBeforeId, afterIdentity: profileAfterId },
    { relativePath: continuityRelPath, category: 'continuity', operation: 'replace', beforeSize: contBeforeSize, afterSize: contAfterSize, beforeIdentity: contBeforeId, afterIdentity: contAfterId }
  ];

  const media = [
    { relativePath: mediaRelPath, operation: 'create', beforeSize: 0, afterSize: pngBytes.length, beforeIdentity: null, afterIdentity: mediaAfterId }
  ];

  const witness = createWitness({
    incarnation: fixture.context.incarnation,
    schemaDigest: fixture.context.schemaDigest,
    specDigest: fixture.context.specDigest,
    filterDigest: fixture.context.filterDigest,
    cut: {
      ordinal,
      parentOrdinal
    },
    changes: rawObserved,
    files,
    media
  });

  // During-capture drift simulation
  if (duringCaptureDrift) {
    fs.appendFileSync(weightAbsPath, '{"drift": true}\n');
  }

  const witnessEnd = process.hrtime.bigint();

  // Update fixture tracking for files
  fixture.fileIdentities[profileRelPath] = profileAfterId;
  fixture.fileIdentities[continuityRelPath] = contAfterId;
  fixture.fileIdentities[weightRelPath] = weightAfterId;
  fixture.fileIdentities[obsRelPath] = obsAfterId;
  fixture.fileIdentities[mediaRelPath] = mediaAfterId;

  return {
    witness,
    expectedChanges: {
      eventCount: rawObserved.filter(c => c.table === 'sensor_events').length,
      tablesModified: [...new Set(rawObserved.map(c => c.table))],
      filesModified: files.length,
      mediaCreated: media.length
    },
    overhead: {
      mutationNs: Number(mutationEnd - mutationStart),
      witnessNs: Number(witnessEnd - witnessStart)
    }
  };
}

function openControlledFixture({
  root,
  dbPath,
  context,
  recipe,
  seedCut,
  lastCut,
  seedEarlierMaxRowid,
  fileIdentities = {}
}) {
  if (!dbPath || !fs.existsSync(dbPath)) {
    throw new Error(`Database path not found: ${dbPath}`);
  }

  const sourceDir = path.join(root, 'source');
  const mediaDir = path.join(root, 'media');
  const appDir = path.join(sourceDir, 'app');

  const db = new Database(dbPath);
  db.pragma('mmap_size = 0');
  installObserverTriggers(db);
  drainObserverLog(db);

  const producer = db.prepare('SELECT * FROM sensor_producers LIMIT 1').get();
  const generation = db.prepare('SELECT * FROM sensor_generations WHERE producer_id = ? LIMIT 1').get(producer.producer_id);

  const rawMax = typeof seedEarlierMaxRowid === 'string'
    ? BigInt(seedEarlierMaxRowid)
    : (seedEarlierMaxRowid || (BASE_ROWID + 1000n + BigInt((recipe?.scale || 128) * 2)));

  const fixture = {
    root, sourceDir, appDir, mediaDir, dbPath, db, context,
    recipe: recipe || { scale: 128 },
    seedCut: seedCut || null,
    lastCut: lastCut || seedCut || null,
    seedEarlierMaxRowid: rawMax,
    fileIdentities: fileIdentities ? { ...fileIdentities } : {},
    producerId: producer.producer_id,
    generationId: generation.generation_id,
    terrariumId: producer.terrarium_id,
    label: producer.label,
    close() { if (db) db.close(); }
  };

  return fixture;
}

function exportFixtureState(fixture) {
  return {
    root: fixture.root,
    sourceDir: fixture.sourceDir,
    appDir: fixture.appDir,
    mediaDir: fixture.mediaDir,
    dbPath: fixture.dbPath,
    context: fixture.context,
    recipe: fixture.recipe,
    seedCut: fixture.seedCut,
    lastCut: fixture.lastCut,
    seedEarlierMaxRowid: fixture.seedEarlierMaxRowid.toString(),
    fileIdentities: { ...fixture.fileIdentities }
  };
}

module.exports = {
  BASE_ROWID,
  createControlledFixture,
  openControlledFixture,
  exportFixtureState,
  applyFixtureDelta,
  computeFilterDigest,
  EXERCISED_TABLES,
  SECRET_CANARY
};
