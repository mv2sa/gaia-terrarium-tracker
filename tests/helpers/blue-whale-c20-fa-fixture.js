'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { setupTestInstallation } = require('./backup-recovery-installation');
const { makeProfile } = require('../../lib/resident-profile-schema');
const { contextEpoch } = require('../../lib/occupancy-authority');
const { WIRE_FORMAT: BACKUP_WIRE_FORMAT } = require('../../lib/keeper-continuity-schema');
const { INCLUDED_TABLES } = require('../../lib/sensor-authority-dla/source-spec');
const {
  SECOND_TERRARIUM,
  SECOND_RESIDENT,
  SOURCE_CUTOFF,
  addSensorSeries,
  captureAuthorityRows
} = require('./blue-whale-c20-fa-fixture-authority');
const { verifyFaStagedDataset } = require('./blue-whale-c20-fa-fixture-verify');

const FIRST_TERRARIUM = 'terra-1';
const FIRST_RESIDENT = 'resident-1';
const SETUP_TOKEN_CANARY = 'FA_TEST_SETUP_TOKEN_CANARY_NEVER_EXPORT';
const NOTES_SECRET_CANARY = 'FA_TEST_NOTES_SECRET_CANARY_NEVER_EXPORT';
const WORKLOAD_BYTES = Object.freeze({ baseline: 64 * 1024, larger: 2 * 1024 * 1024 });
const READINGS_PER_TERRARIUM = Object.freeze({ baseline: 16, larger: 2048 });
const ownedFixtureHandles = new WeakMap();

function fixtureError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function writeFixtureFile(filePath, bytes) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(filePath, bytes, { mode: 0o600 });
  fs.chmodSync(filePath, 0o600);
}

function makeKeeperMarkdown(terrariumId, size) {
  const heading = Buffer.from(`# Keeper notes for ${terrariumId}\n\n`, 'utf8');
  const line = Buffer.from(`> Synthetic keeper markdown workload for ${terrariumId}.\n`, 'utf8');
  const chunks = [heading];
  let total = heading.length;
  while (total + line.length <= size) {
    chunks.push(line);
    total += line.length;
  }
  if (total < size) chunks.push(Buffer.from('x'.repeat(size - total), 'ascii'));
  return Buffer.concat(chunks, size);
}

function makeObservationInput(terrariumId, finalNewline) {
  const retained = Buffer.from(`{"resident_sighted":true,"resident_confirmed":true,"note":"confirmed ${terrariumId}"}\r\n`, 'utf8');
  const blanks = Buffer.from('\n \t\r\n', 'utf8');
  const candidate = Buffer.from(`{"resident_sighted":true,"note":"pending ${terrariumId}"}\r\n`, 'utf8');
  const malformed = Buffer.from(`{"note":"malformed ${terrariumId}"\n`, 'utf8');
  const invalidUtf8 = Buffer.concat([
    Buffer.from(`{"note":"invalid ${terrariumId} `, 'utf8'), Buffer.from([0xff, 0x80]), Buffer.from('"}\n', 'utf8')
  ]);
  const finalLine = Buffer.from(`{"resident_sighted":false,"note":"final ${terrariumId}"}${finalNewline ? '\n' : ''}`, 'utf8');
  return {
    source: Buffer.concat([retained, blanks, candidate, malformed, invalidUtf8, finalLine]),
    retained: Buffer.concat([retained, blanks, malformed, invalidUtf8, finalLine]),
    candidate
  };
}

function makeSecondBaseline(notesDir) {
  const firstPath = path.join(notesDir, FIRST_TERRARIUM, 'enclosure_baseline.json');
  const baseline = JSON.parse(fs.readFileSync(firstPath, 'utf8'));
  baseline.terrarium_id = SECOND_TERRARIUM;
  baseline.provenance = { source: 'isolated-c20-fa-fixture' };
  baseline.residents = [{ id: SECOND_RESIDENT, active: false }];
  baseline.periods = baseline.periods.map(period => ({
    ...period,
    resident_id: SECOND_RESIDENT,
    recognition_namespace: `recognition-${SECOND_RESIDENT}`
  }));
  baseline.context_epoch = contextEpoch(baseline);
  return Buffer.from(`${JSON.stringify(baseline, null, 2)}\n`, 'utf8');
}

function secondWeightEvent(baseline) {
  return {
    version: 2,
    type: 'resident_weight',
    record_id: '22222222-2222-4222-8222-222222222222',
    corrects: null,
    terrarium_id: SECOND_TERRARIUM,
    resident_id: SECOND_RESIDENT,
    context_epoch: baseline.context_epoch,
    request_hash: 'c'.repeat(64),
    source_value: '38.40',
    source_unit: 'g',
    grams: '38.4',
    measured_date: '2026-10-16',
    entered_at: '2026-10-16T12:05:00.000Z',
    note: 'Routine synthetic weigh-in',
    actor: { kind: 'keeper', label: 'Keeper' }
  };
}

function createReport(terrariumId) {
  return Buffer.from(`${JSON.stringify({
    format: 'synthetic-report', version: 1, terrarium_id: terrariumId,
    generated_at: SOURCE_CUTOFF, summary: 'Synthetic fixture report.'
  })}\n`, 'utf8');
}

function createSensorCache(terrariumId) {
  return Buffer.from(`${JSON.stringify({
    timestamp: SOURCE_CUTOFF, terrarium_id: terrariumId, temp: 24.5, humidity: 61.25
  })}\n`, 'utf8');
}

function writeTerrariumInputs(installation, registry, workload) {
  const { roots } = installation;
  const markdownBytes = WORKLOAD_BYTES[workload];
  const firstJpeg = fs.readFileSync(path.join(roots.N, FIRST_TERRARIUM, 'photos', 'resident-photo.jpg'));
  const firstBaselineText = fs.readFileSync(path.join(roots.N, FIRST_TERRARIUM, 'enclosure_baseline.txt'));
  const secondBaselineBytes = makeSecondBaseline(roots.N);
  const secondBaseline = JSON.parse(secondBaselineBytes.toString('utf8'));
  const secondProfile = makeProfile({
    terrariumId: SECOND_TERRARIUM, residentId: SECOND_RESIDENT,
    story: 'Synthetic second-terrarium profile for an isolated staging fixture.', highlights: []
  });

  registry.terrariums.push({
    id: SECOND_TERRARIUM, name: 'Canopy Terrarium', has_camera: true,
    has_sensors: true, role: 'animal', camera_prefix: 'cam-fa-'
  });
  writeFixtureFile(path.join(roots.N, 'terrariums.json'), Buffer.from(`${JSON.stringify(registry, null, 2)}\n`, 'utf8'));

  const observationExpectations = {};
  const noteFiles = new Map();
  for (const [index, terrarium] of [
    { id: FIRST_TERRARIUM, residentId: FIRST_RESIDENT },
    { id: SECOND_TERRARIUM, residentId: SECOND_RESIDENT }
  ].entries()) {
    const observations = makeObservationInput(terrarium.id, index !== 0);
    const observationPath = path.join(roots.N, terrarium.id, 'observations', '2026-10-16-observations.jsonl');
    writeFixtureFile(observationPath, observations.source);
    observationExpectations[terrarium.id] = observations;

    const notePath = path.join(roots.N, terrarium.id, 'care', 'keeper-notes.md');
    writeFixtureFile(notePath, makeKeeperMarkdown(terrarium.id, markdownBytes));
    const reportPath = path.join(roots.N, terrarium.id, 'observations', '2026-10-16-report.json');
    writeFixtureFile(reportPath, createReport(terrarium.id));
    const cachePath = path.join(roots.N, terrarium.id, 'sensors', '2026-10-16-sensors.jsonl');
    writeFixtureFile(cachePath, createSensorCache(terrarium.id));

    writeFixtureFile(path.join(roots.N, terrarium.id, 'fixture-private.key'), Buffer.from(NOTES_SECRET_CANARY));
    if (terrarium.id === FIRST_TERRARIUM) {
      noteFiles.set(`notes/${terrarium.id}/enclosure_baseline.json`, fs.readFileSync(path.join(roots.N, terrarium.id, 'enclosure_baseline.json')));
      noteFiles.set(`notes/${terrarium.id}/enclosure_baseline.txt`, firstBaselineText);
      noteFiles.set(`notes/${terrarium.id}/care/resident-weights.jsonl`, fs.readFileSync(path.join(roots.N, terrarium.id, 'care', 'resident-weights.jsonl')));
      noteFiles.set(`notes/${terrarium.id}/photos/resident-photo.jpg`, firstJpeg);
    } else {
      writeFixtureFile(path.join(roots.N, terrarium.id, 'enclosure_baseline.json'), secondBaselineBytes);
      writeFixtureFile(path.join(roots.N, terrarium.id, 'enclosure_baseline.txt'), Buffer.from('# Canopy Terrarium Baseline\n', 'utf8'));
      writeFixtureFile(path.join(roots.N, terrarium.id, 'care', 'resident-weights.jsonl'), Buffer.from(`${JSON.stringify(secondWeightEvent(secondBaseline))}\n`, 'utf8'));
      writeFixtureFile(path.join(roots.N, terrarium.id, 'photos', 'resident-photo.jpg'), firstJpeg);
      writeFixtureFile(path.join(roots.R, terrarium.id, `${terrarium.residentId}.json`), Buffer.from(`${JSON.stringify(secondProfile, null, 2)}\n`, 'utf8'));
      noteFiles.set(`notes/${terrarium.id}/enclosure_baseline.json`, secondBaselineBytes);
      noteFiles.set(`notes/${terrarium.id}/enclosure_baseline.txt`, fs.readFileSync(path.join(roots.N, terrarium.id, 'enclosure_baseline.txt')));
      noteFiles.set(`notes/${terrarium.id}/care/resident-weights.jsonl`, fs.readFileSync(path.join(roots.N, terrarium.id, 'care', 'resident-weights.jsonl')));
      noteFiles.set(`notes/${terrarium.id}/photos/resident-photo.jpg`, firstJpeg);
    }
    noteFiles.set(`notes/${terrarium.id}/observations/2026-10-16-observations.jsonl`, observations.retained);
    noteFiles.set(`notes/${terrarium.id}/observations/2026-10-16-report.json`, fs.readFileSync(reportPath));
    noteFiles.set(`notes/${terrarium.id}/care/keeper-notes.md`, fs.readFileSync(notePath));
    noteFiles.set(`notes/${terrarium.id}/sensors/2026-10-16-sensors.jsonl`, fs.readFileSync(cachePath));
  }

  writeFixtureFile(path.join(roots.N, 'setup-token.txt'), Buffer.from(SETUP_TOKEN_CANARY));
  const firstTimelapse = path.join(roots.T, 'cam-1', '2026', '10', '16', 'cam-1_20261016120000.jpg');
  const secondTimelapse = path.join(roots.T, 'cam-fa-canopy', '2026', '10', '16', 'cam-fa-canopy_20261016130000.jpg');
  writeFixtureFile(secondTimelapse, fs.readFileSync(firstTimelapse));

  const profileFiles = new Map([
    ['resident-profile-authority/terra-1/resident-1.json', fs.readFileSync(path.join(roots.R, 'terra-1', 'resident-1.json'))],
    [`resident-profile-authority/${SECOND_TERRARIUM}/${SECOND_RESIDENT}.json`,
      fs.readFileSync(path.join(roots.R, SECOND_TERRARIUM, `${SECOND_RESIDENT}.json`))]
  ]);
  const mediaFiles = new Map([
    ['timelapse/cam-1/2026/10/16/cam-1_20261016120000.jpg', fs.readFileSync(firstTimelapse)],
    ['timelapse/cam-fa-canopy/2026/10/16/cam-fa-canopy_20261016130000.jpg', fs.readFileSync(secondTimelapse)]
  ]);
  return { observationExpectations, noteFiles, profileFiles, mediaFiles };
}

function appExpectedPaths(expected) {
  const fixed = ['backup-manifest.json', 'notes/terrariums.json', 'keeper-continuity/events.json',
    'sensor-authority/manifest.json', 'sensor-authority/companion-v2.json'];
  const tablePaths = expected.sensorAuthority.tableNamesWithRows.map(table => `sensor-authority/${table}/0001.ndjson`);
  return [...fixed, ...expected.noteFiles.keys(), ...expected.profileFiles.keys(), ...tablePaths].sort();
}

function mediaExpectedPaths(expected) {
  return [...expected.mediaFiles.keys()].sort();
}

function continuityDocument(installation) {
  const source = JSON.parse(fs.readFileSync(path.join(installation.roots.N, 'keeper-continuity', 'events.json'), 'utf8'));
  return { format: BACKUP_WIRE_FORMAT, version: 2, archive_scope: 'keeper_continuity',
    generated_at: SOURCE_CUTOFF, events: source.events };
}

function createExpected(installation, workload, inputFiles, authority) {
  const rows = captureAuthorityRows(installation.dbPath);
  const registry = JSON.parse(fs.readFileSync(path.join(installation.roots.N, 'terrariums.json'), 'utf8'));
  const tableNamesWithRows = INCLUDED_TABLES.filter(table => rows[table].length > 0);
  return {
    terrariumIds: registry.terrariums.map(terrarium => terrarium.id),
    registry,
    sourceCutoff: SOURCE_CUTOFF,
    eventCount: authority.readings.length,
    physicalReadings: authority.readings,
    identityScopes: authority.identityScopes,
    sensorIdentityCount: authority.identityScopes.length,
    sensorRevisionCount: rows.sensor_config_revisions.length + rows.sensor_calibration_revisions.length,
    sensorAuthority: { rows, tableNamesWithRows },
    noteFiles: inputFiles.noteFiles,
    profileFiles: inputFiles.profileFiles,
    mediaFiles: inputFiles.mediaFiles,
    observationExpectations: inputFiles.observationExpectations,
    continuity: continuityDocument(installation),
    workloadBytesPerTerrarium: WORKLOAD_BYTES[workload],
    secretCanaries: [SETUP_TOKEN_CANARY, NOTES_SECRET_CANARY, authority.credentialCanary],
    appPaths: [],
    mediaPaths: []
  };
}

function createFaFixture(baseDir, { workload = 'baseline' } = {}) {
  if (!Object.hasOwn(WORKLOAD_BYTES, workload)) throw fixtureError('FA_FIXTURE_WORKLOAD_INVALID');
  if (typeof baseDir !== 'string' || !path.isAbsolute(baseDir) || path.resolve(baseDir) !== baseDir) {
    throw fixtureError('FA_FIXTURE_BASE_DIR_INVALID');
  }

  const installation = setupTestInstallation(baseDir);
  const ownedHandles = { session: installation.session, workspace: installation.workspace };
  try {
    const inputFiles = writeTerrariumInputs(installation, installation.registry, workload);
    const authority = addSensorSeries(installation.dbPath, READINGS_PER_TERRARIUM[workload]);
    const expected = createExpected(installation, workload, inputFiles, authority);
    expected.appPaths = appExpectedPaths(expected);
    expected.mediaPaths = mediaExpectedPaths(expected);
    const fixture = { ...installation, workload, expected };
    ownedFixtureHandles.set(fixture, ownedHandles);
    return fixture;
  } catch (error) {
    closeOwnedHandles(ownedHandles);
    throw error;
  }
}

function quoteIdentifier(identifier) {
  return `"${String(identifier).replace(/"/g, '""')}"`;
}

function typedSqlValue(value) {
  if (value === null) return ['null'];
  if (Buffer.isBuffer(value)) return ['blob', value.toString('base64')];
  if (typeof value === 'bigint') return ['integer', value.toString(10)];
  if (typeof value === 'number') return ['real', Object.is(value, -0) ? '-0' : value.toString()];
  if (typeof value === 'string') return ['text', value];
  throw fixtureError('FA_SOURCE_SNAPSHOT_VALUE_INVALID');
}

function updateDigestFrame(hash, label, bytes) {
  const key = Buffer.from(label, 'utf8');
  const value = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const keySize = Buffer.alloc(8), valueSize = Buffer.alloc(8);
  keySize.writeBigUInt64BE(BigInt(key.length));
  valueSize.writeBigUInt64BE(BigInt(value.length));
  hash.update(keySize).update(key).update(valueSize).update(value);
}

function hashLogicalAuthority(dbPath, hash) {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  let rowCount = 0;
  try {
    updateDigestFrame(hash, 'authority-user-version', String(db.pragma('user_version', { simple: true })));
    const tables = db.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
    for (const { name, sql } of tables) {
      updateDigestFrame(hash, 'authority-table', name);
      updateDigestFrame(hash, 'authority-schema', sql || '');
      const rows = db.prepare(`SELECT rowid AS "__fa_rowid", * FROM ${quoteIdentifier(name)} ORDER BY rowid`).safeIntegers(true);
      for (const row of rows.iterate()) {
        const encoded = Object.fromEntries(Object.keys(row).map(column => [column, typedSqlValue(row[column])]));
        updateDigestFrame(hash, 'authority-row', JSON.stringify(encoded));
        rowCount += 1;
      }
    }
  } finally {
    db.close();
  }
  return rowCount;
}

function isVolatileSqliteSidecar(relativePath) {
  return /(?:^|\/)sensor-authority\.sqlite-(?:wal|shm|journal)$/.test(relativePath);
}

function snapshotFaSources(fixture) {
  if (!fixture?.roots || !fixture?.dbPath) throw fixtureError('FA_SOURCE_SNAPSHOT_FIXTURE_INVALID');
  const hash = crypto.createHash('sha256');
  let fileCount = 0;
  let authorityRowCount = 0;
  for (const rootName of ['N', 'R', 'T', 'A']) {
    const root = fixture.roots[rootName];
    function walk(directory, relativeDirectory = '') {
      for (const name of fs.readdirSync(directory).sort((a, b) => a.localeCompare(b))) {
        const relative = relativeDirectory ? `${relativeDirectory}/${name}` : name;
        const fullPath = path.join(directory, name);
        const stat = fs.lstatSync(fullPath);
        if (stat.isSymbolicLink()) throw fixtureError('FA_SOURCE_SNAPSHOT_OBJECT_INVALID');
        if (stat.isDirectory()) {
          walk(fullPath, relative);
        } else if (stat.isFile() && !isVolatileSqliteSidecar(relative)) {
          if (rootName === 'A' && relative === 'sensor-authority.sqlite') {
            authorityRowCount = hashLogicalAuthority(fullPath, hash);
          } else {
            updateDigestFrame(hash, `${rootName}/${relative}`, fs.readFileSync(fullPath));
          }
          fileCount += 1;
        } else {
          throw fixtureError('FA_SOURCE_SNAPSHOT_OBJECT_INVALID');
        }
      }
    }
    walk(root);
  }
  return { sha256: hash.digest('hex'), fileCount, authorityRowCount };
}

function closeOwnedHandles(handles) {
  const errors = [];
  for (const handle of [handles.session, handles.workspace]) {
    if (handle && typeof handle.close === 'function') {
      try { handle.close(); } catch (error) { errors.push(error); }
    }
  }
  if (errors.length) {
    const error = new AggregateError(errors, 'FA_FIXTURE_CLOSE_FAILED');
    error.code = 'FA_FIXTURE_CLOSE_FAILED';
    throw error;
  }
  return true;
}

function closeFaFixture(fixture) {
  if (!fixture || typeof fixture !== 'object') return false;
  const handles = ownedFixtureHandles.get(fixture);
  if (!handles) return false;
  closeOwnedHandles(handles);
  ownedFixtureHandles.delete(fixture);
  return true;
}

module.exports = {
  SECOND_TERRARIUM,
  SOURCE_CUTOFF,
  WORKLOAD_BYTES,
  READINGS_PER_TERRARIUM,
  createFaFixture,
  verifyFaStagedDataset,
  snapshotFaSources,
  closeFaFixture
};
