'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Database = require('better-sqlite3');
const { createCurrentSensorAuthoritySchema } = require('../../lib/sensor-authority-current-schema');
const { validateV10 } = require('../../lib/sensor-authority-schema-v10');
const { hashSensorPayload } = require('../../lib/sensor-authority-canonical');
const { canonicalStoredNodeMap } = require('../../lib/sensor-assignment-stored-canonical');
const { deterministicSeriesId } = require('../../lib/sensor-logical-series-canonical');
const { createSensorAuthorityService } = require('../../lib/services/sensor-authority');
const { createSensorLogicalAuthorityExportMaintenance } = require('../../lib/sensor-logical-authority-export-maintenance');
const { parseSelectionRequest } = require('../../lib/backup-v2-selection');
const { createBackupArchiveToFile } = require('../../lib/backup-export');
const { CATEGORY_IDS } = require('../../lib/backup-v2-categories');

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function insertReadingEvent(db, {
  producerId, generationId, sequence, terrariumId, label,
  configRevId, calRevId, observedAtUtc, rawValue = 24.5, calibratedValue = 24.5,
  eventType = 'reading', heaterState = null, heaterReason = null,
  gapRangeEnd = null, gapReason = null
}) {
  const payload = {
    version: 'sensor-event-payload-v1',
    event_type: eventType,
    producer_id: producerId,
    generation_id: generationId,
    sequence,
    terrarium_id: terrariumId,
    label,
    config_revision_id: configRevId,
    calibration_revision_id: calRevId,
    observed_at_utc: observedAtUtc,
    original_timestamp: observedAtUtc,
    source_timezone: 'Etc/UTC',
    raw_value: eventType === 'reading' ? rawValue : null,
    raw_unit: eventType === 'reading' ? 'C' : null,
    calibrated_value: eventType === 'reading' ? calibratedValue : null,
    calibrated_unit: eventType === 'reading' ? 'C' : null,
    heater_state: heaterState,
    heater_reason: heaterReason,
    gap_range_end: gapRangeEnd,
    gap_reason: gapReason
  };
  const payloadHash = hashSensorPayload(payload);
  db.prepare(
    'INSERT INTO sensor_events (producer_id, generation_id, sequence, payload_hash, event_type, terrarium_id, label, ' +
    'config_revision_id, calibration_revision_id, observed_at_utc, original_timestamp, source_timezone, received_at_utc, ' +
    'raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason) ' +
    'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
  ).run(
    producerId, generationId, sequence, payloadHash, eventType, terrariumId, label,
    configRevId, calRevId, observedAtUtc, observedAtUtc, 'Etc/UTC', observedAtUtc,
    payload.raw_value, payload.raw_unit, payload.calibrated_value, payload.calibrated_unit,
    heaterState, heaterReason
  );
  if (eventType === 'gap_marker' && gapRangeEnd !== null) {
    db.prepare(
      'INSERT INTO sensor_gap_markers (producer_id, generation_id, sequence, range_end, reason) VALUES (?,?,?,?,?)'
    ).run(producerId, generationId, sequence, gapRangeEnd, gapReason);
  }
  return payloadHash;
}

function createSensorRetentionFixture({
  terrariums = [
    { id: 'paludarium-north', name: 'Paludarium North', has_camera: false, has_sensors: true, role: 'animal' },
    { id: 'vivarium-west', name: 'Vivarium West', has_camera: false, has_sensors: true, role: 'animal' }
  ],
  northFence = 1,
  customizeDb = null,
  walMode = true
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-ret-fix-'));
  fs.chmodSync(root, 0o700);
  const authorityDir = path.join(root, 'authority');
  const notesDir = path.join(root, 'notes');
  const authDir = path.join(root, 'auth');
  const mediaDir = path.join(root, 'media');
  const destDir = path.join(root, 'dest');
  const restoreDir = path.join(root, 'restore');
  for (const d of [authorityDir, notesDir, authDir, mediaDir, destDir, restoreDir]) {
    fs.mkdirSync(d, { mode: 0o700 });
  }
  for (const t of terrariums) {
    const tDir = path.join(notesDir, t.id);
    fs.mkdirSync(tDir, { mode: 0o700 });
    fs.writeFileSync(path.join(tDir, 'enclosure_baseline.json'), JSON.stringify({
      version: 1, name: t.name, role: t.role, has_camera: false, has_sensors: true, bioactive: false
    }), { mode: 0o600 });
  }
  const registry = { default_terrarium: terrariums[0].id, terrariums };
  const registryFile = path.join(notesDir, 'terrariums.json');
  fs.writeFileSync(registryFile, JSON.stringify(registry), { mode: 0o600 });

  const dbPath = path.join(authorityDir, 'sensor-authority.db');
  const db = new Database(dbPath);
  createCurrentSensorAuthoritySchema(db);

  db.prepare('INSERT INTO sensor_node_credentials VALUES (?,?,?,?,?)').run('cred-1', 'node-1', 'active', 100, null);
  const probes = [];

  // Primary terrarium: active capture generation + older calibration revision + newer calibration revision
  const t0 = terrariums[0].id;
  const cfg0 = Buffer.from(JSON.stringify({ channel: 0, terrarium: t0, label: 'canopy-temp' }));
  const cal0Old = Buffer.from(JSON.stringify({ temp_offset_c: -0.2, humidity_offset_pct: 0 }));
  const cal0New = Buffer.from(JSON.stringify({ temp_offset_c: 0.1, humidity_offset_pct: 0 }));
  db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('prod-north-1', 'node-1', t0, 'canopy-temp', 100);
  db.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run('cfg-north-1', t0, 'canopy-temp', cfg0.toString(), sha256(cfg0), 100);
  db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run('cal-north-old', t0, 'canopy-temp', cal0Old.toString(), sha256(cal0Old), 100);
  db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run('cal-north-new', t0, 'canopy-temp', cal0New.toString(), sha256(cal0New), 200);
  db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run('prod-north-1', 'gen-north-1', t0, 'canopy-temp', northFence, 'active', 'capture', 100);
  db.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('prod-north-1', 'gen-north-1', 'cfg-north-1', 'cal-north-new', 200);
  db.prepare('INSERT INTO sensor_provisioning_acknowledgments VALUES (?,?,?,?,?,?,?,?,?)').run('prod-north-1', 'gen-north-1', 'node-1', t0, 'canopy-temp', northFence, 'cfg-north-1', 'cal-north-new', 200);

  const series0 = deterministicSeriesId(t0, 'canopy-temp');
  db.prepare('INSERT INTO sensor_logical_series VALUES (?,?,?,?,?,?,?,?,?,?)').run(series0, t0, 'canopy-temp', 'canopy-temp', 'canopy-temp', 1, 'active', 100, 100, 1);
  db.prepare('INSERT INTO sensor_logical_name_reservations VALUES (?,?,?,?)').run(t0, 'canopy-temp', series0, 100);
  db.prepare('INSERT INTO sensor_logical_memberships VALUES (?,?,?,?,?,?)').run(series0, 'prod-north-1', t0, 'canopy-temp', 'v9_seed', 100);
  probes.push({
    terrarium_id: t0,
    label: 'canopy-temp',
    producer_id: 'prod-north-1',
    generation_id: 'gen-north-1',
    fence: northFence,
    config_revision: { id: 'cfg-north-1', sha256: sha256(cfg0), payload: cfg0.toString() },
    calibration_revision: { id: 'cal-north-new', sha256: sha256(cal0New), payload: cal0New.toString() }
  });

  // 10 sequential readings: seq 1..5 in 2025-01 (old, cal-north-old), seq 6..8 in 2025-11 (cal-north-old + cal-north-new), seq 9..10 in 2025-12-30/31 (recent tail)
  const northDates = [
    ['2025-01-01T00:00:00.000Z', 'cal-north-old'],
    ['2025-01-02T00:00:00.000Z', 'cal-north-old'],
    ['2025-01-03T00:00:00.000Z', 'cal-north-old'],
    ['2025-01-04T00:00:00.000Z', 'cal-north-old'],
    ['2025-01-05T00:00:00.000Z', 'cal-north-old'],
    ['2025-11-15T00:00:00.000Z', 'cal-north-new'],
    ['2025-12-01T00:00:00.000Z', 'cal-north-new'],
    ['2025-12-15T00:00:00.000Z', 'cal-north-new'],
    ['2025-12-30T12:00:00.000Z', 'cal-north-new'],
    ['2025-12-31T20:00:00.000Z', 'cal-north-new']
  ];
  northDates.forEach(([iso, calId], i) => {
    insertReadingEvent(db, {
      producerId: 'prod-north-1', generationId: 'gen-north-1', sequence: i + 1,
      terrariumId: t0, label: 'canopy-temp', configRevId: 'cfg-north-1', calRevId: calId,
      observedAtUtc: iso, rawValue: 22 + i * 0.1, calibratedValue: 22 + i * 0.1
    });
  });

  // Second arbitrary terrarium (if provided): active series with 4 events
  if (terrariums.length > 1) {
    const t1 = terrariums[1].id;
    const cfg1 = Buffer.from(JSON.stringify({ channel: 1, terrarium: t1, label: 'floor-humidity' }));
    const cal1 = Buffer.from(JSON.stringify({ temp_offset_c: 0, humidity_offset_pct: 1.5 }));
    db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('prod-west-1', 'node-1', t1, 'floor-humidity', 110);
    db.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run('cfg-west-1', t1, 'floor-humidity', cfg1.toString(), sha256(cfg1), 110);
    db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run('cal-west-1', t1, 'floor-humidity', cal1.toString(), sha256(cal1), 110);
    db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run('prod-west-1', 'gen-west-1', t1, 'floor-humidity', 1, 'active', 'capture', 110);
    db.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('prod-west-1', 'gen-west-1', 'cfg-west-1', 'cal-west-1', 110);
    db.prepare('INSERT INTO sensor_provisioning_acknowledgments VALUES (?,?,?,?,?,?,?,?,?)').run('prod-west-1', 'gen-west-1', 'node-1', t1, 'floor-humidity', 1, 'cfg-west-1', 'cal-west-1', 110);

    const series1 = deterministicSeriesId(t1, 'floor-humidity');
    db.prepare('INSERT INTO sensor_logical_series VALUES (?,?,?,?,?,?,?,?,?,?)').run(series1, t1, 'floor-humidity', 'floor-humidity', 'floor-humidity', 1, 'active', 110, 110, 1);
    db.prepare('INSERT INTO sensor_logical_name_reservations VALUES (?,?,?,?)').run(t1, 'floor-humidity', series1, 110);
    db.prepare('INSERT INTO sensor_logical_memberships VALUES (?,?,?,?,?,?)').run(series1, 'prod-west-1', t1, 'floor-humidity', 'v9_seed', 110);
    probes.push({
      terrarium_id: t1,
      label: 'floor-humidity',
      producer_id: 'prod-west-1',
      generation_id: 'gen-west-1',
      fence: 1,
      config_revision: { id: 'cfg-west-1', sha256: sha256(cfg1), payload: cfg1.toString() },
      calibration_revision: { id: 'cal-west-1', sha256: sha256(cal1), payload: cal1.toString() }
    });

    ['2025-02-01T00:00:00.000Z', '2025-02-02T00:00:00.000Z', '2025-12-20T00:00:00.000Z', '2025-12-31T21:00:00.000Z'].forEach((iso, i) => {
      insertReadingEvent(db, {
        producerId: 'prod-west-1', generationId: 'gen-west-1', sequence: i + 1,
        terrariumId: t1, label: 'floor-humidity', configRevId: 'cfg-west-1', calRevId: 'cal-west-1',
        observedAtUtc: iso, rawValue: 65 + i, calibratedValue: 66.5 + i
      });
    });
  }

  const nodeMap = canonicalStoredNodeMap('node-1', probes);
  db.prepare('INSERT INTO sensor_assignment_node_maps VALUES (?,?,?,?,?)').run('node-1', nodeMap.bytes, nodeMap.sha256, nodeMap.sha256, 100);

  if (typeof customizeDb === 'function') customizeDb(db);
  validateV10(db);
  if (walMode) db.pragma('journal_mode=WAL');
  db.close();
  fs.chmodSync(dbPath, 0o600);
  for (const suffix of ['-wal', '-shm']) {
    if (fs.existsSync(`${dbPath}${suffix}`)) fs.chmodSync(`${dbPath}${suffix}`, 0o600);
  }

  return { root, authorityDir, dbPath, notesDir, authDir, mediaDir, destDir, restoreDir, registry, registryFile };
}

async function exportVerifiedProofArchive(fixture, {
  destinationId = 'dest-a',
  attemptId = '00000000-0000-4000-8000-000000000001',
  cycleId = '00000000-0000-4000-8000-000000000099',
  scheduled = true,
  includeSensorAuthority = true,
  verifiedAt = '2026-01-01T00:00:00.000Z',
  targetDestDir = fixture.destDir
} = {}) {
  const config = { enabled: true, runtimeSchema: 'v10', authorityDir: fixture.authorityDir, dbPath: fixture.dbPath };
  const service = createSensorAuthorityService({
    config,
    openStore: () => new Database(fixture.dbPath),
    hashPayload: hashSensorPayload,
    readCredentialSecret: () => Buffer.alloc(32),
    randomBytes: size => Buffer.alloc(size, 1),
    validateTerrarium: () => true,
    now: () => Date.parse(verifiedAt)
  });
  const maintenance = createSensorLogicalAuthorityExportMaintenance({
    config,
    service,
    Database,
    fs,
    now: () => Date.parse(verifiedAt),
    notesDir: fixture.notesDir,
    authDir: fixture.authDir,
    mediaDir: fixture.mediaDir
  });

  const categories = includeSensorAuthority ? [...CATEGORY_IDS] : CATEGORY_IDS.filter(c => c !== 'sensor_authority');
  const parsed = parseSelectionRequest({ format_version: 2, categories }, fixture.registry, {
    sensorAuthorityArchiveEnabled: includeSensorAuthority
  });
  const stagingRoot = fs.mkdtempSync(path.join(fixture.root, 'export-stage-'));
  fs.chmodSync(stagingRoot, 0o700);
  const prefix = scheduled ? 'scheduled-backup' : 'backup-delivery';
  const archivePath = path.join(targetDestDir, `${prefix}-${attemptId}.zip`);
  const tmpPath = path.join(stagingRoot, 'archive.zip.tmp');
  const scratchDir = path.join(stagingRoot, 'scratch');

  const result = await createBackupArchiveToFile({
    notesDir: fixture.notesDir,
    registry: fixture.registry,
    generatedAt: verifiedAt,
    selectionPlan: parsed.selection,
    tmpPath,
    destPath: archivePath,
    scratchDir,
    ports: {
      sensorAuthorityArchiveEnabled: includeSensorAuthority,
      snapshotLogicalAuthorityForExport: opts => maintenance.snapshotLogicalAuthorityForExport(opts)
    }
  });
  service.close();
  fs.chmodSync(archivePath, 0o600);
  fs.rmSync(stagingRoot, { recursive: true, force: true });

  const receiptPath = path.join(targetDestDir, `${prefix}-${attemptId}.receipt.json`);
  const receiptObj = {
    version: 1,
    attempt_id: attemptId,
    ...(scheduled ? { kind: 'scheduled_backup_app_archive', cycle_id: cycleId } : {}),
    source: { sha256: result.sha256, bytes: result.size, archive_version: 2, kind: 'plain' },
    destination: { id: destinationId },
    verification: { outcome: 'verified', verified_at: verifiedAt }
  };
  fs.writeFileSync(receiptPath, `${JSON.stringify(receiptObj)}\n`, { mode: 0o600 });
  return { archivePath, receiptPath, sha256: result.sha256, size: result.size, manifest: result.manifest };
}

function snapshotDirectoryHashes(dir) {
  const entries = fs.readdirSync(dir).sort();
  return Object.fromEntries(entries.map(name => {
    const filePath = path.join(dir, name);
    const stat = fs.lstatSync(filePath);
    return [name, { size: stat.size, sha256: sha256(fs.readFileSync(filePath)) }];
  }));
}

module.exports = {
  insertReadingEvent,
  createSensorRetentionFixture,
  exportVerifiedProofArchive,
  snapshotDirectoryHashes
};
