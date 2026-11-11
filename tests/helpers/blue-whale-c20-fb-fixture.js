'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const Database = require('better-sqlite3');
const { hashSensorPayload } = require('../../lib/sensor-authority-canonical');
const { createFaFixture, snapshotFaSources } = require('./blue-whale-c20-fa-fixture');
const { captureAuthorityRows } = require('./blue-whale-c20-fa-fixture-authority');
const { getSourceProjectDescriptors, INCLUDED_TABLES } = require('../../lib/sensor-authority-dla/source-spec');
const { openDla } = require('../../lib/sensor-authority-dla');
const { validateAuthorityDocument } = require('../../lib/keeper-continuity-schema');
const { createKeeperContinuityService } = require('../../lib/services/keeper-continuity');

const OBSERVATION_RELATIVE = 'terra-1/observations/2026-10-16-observations.jsonl';
const MEDIA_RELATIVE = 'timelapse/cam-1/2026/10/16/cam-1_20261016140000.jpg';
const OBSERVATION_ROW = Object.freeze({ resident_sighted: false,
  resident_notes: 'Generated C20-Fb retained-point update.' });
const SENTINEL_BYTES = Buffer.from('C20-Fb foreign sentinel; preserve bytes\n');
const EVENT_COLUMNS = Object.freeze(['producer_id', 'generation_id', 'sequence', 'payload_hash', 'event_type',
  'terrarium_id', 'label', 'config_revision_id', 'calibration_revision_id', 'observed_at_utc',
  'original_timestamp', 'source_timezone', 'received_at_utc', 'raw_value', 'raw_unit',
  'calibrated_value', 'calibrated_unit', 'heater_state', 'heater_reason']);

function cloneValue(value) {
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (Array.isArray(value)) return value.map(cloneValue);
  if (value instanceof Map) return new Map([...value].map(([key, item]) => [key, cloneValue(item)]));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cloneValue(item)]));
  return value;
}

function fixtureError(code) { return Object.assign(new Error(code), { code }); }

function freezeExpected(fixture) {
  if (!fixture?.expected || !fixture?.roots) throw fixtureError('C20_FB_EXPECTATION_INVALID');
  return Object.freeze({ registry: cloneValue(fixture.expected.registry),
    registryBytes: Buffer.from(fs.readFileSync(path.join(fixture.roots.N, 'terrariums.json'))),
    noteFiles: cloneValue(fixture.expected.noteFiles), profileFiles: cloneValue(fixture.expected.profileFiles),
    mediaFiles: cloneValue(fixture.expected.mediaFiles), authorityRows: cloneValue(fixture.expected.sensorAuthority.rows),
    continuity: cloneValue(fixture.expected.continuity), secretCanaries: [...fixture.expected.secretCanaries] });
}

function createFbFixture(runRoot) {
  return createFaFixture(path.join(runRoot, 'baseline'), { workload: 'baseline' });
}

function makePlannedAuthorityEvent(rows) {
  const events = rows.sensor_events.filter(row => row.producer_id === 'p-1' && row.generation_id === 'g-1');
  const prior = events.reduce((latest, row) => !latest || row.sequence > latest.sequence ? row : latest, null);
  const maxRowId = rows.sensor_events.reduce((maximum, row) => row.event_rowid > maximum ? row.event_rowid : maximum, 0n);
  if (!prior || !Number.isSafeInteger(Number(prior.sequence))) throw fixtureError('C20_FB_MUTATION_INVALID');
  const sequence = Number(prior.sequence) + 1;
  const observed = new Date(Date.parse(prior.observed_at_utc) + 60_000).toISOString();
  const payload = { event_type: 'reading', producer_id: 'p-1', generation_id: 'g-1', sequence,
    terrarium_id: 'terra-1', label: 'temp', config_revision_id: 'c-1', calibration_revision_id: 'ca-1',
    observed_at_utc: observed, original_timestamp: observed.slice(0, -5), source_timezone: 'Etc/UTC',
    raw_value: 23.75, raw_unit: 'C', calibrated_value: 23.875, calibrated_unit: 'C' };
  const databaseEvent = { ...payload, payload_hash: hashSensorPayload(payload),
    received_at_utc: new Date(Date.parse(observed) + 1000).toISOString(), heater_state: null, heater_reason: null };
  return { databaseEvent, authorityRow: { ...databaseEvent, event_rowid: maxRowId + 1n, sequence: BigInt(sequence) },
    priorSequence: Number(prior.sequence), expectedRowId: maxRowId + 1n };
}

function createControlledMutationPlan(fixture, expectationA) {
  const sourceObservationPath = path.join(fixture.roots.N, OBSERVATION_RELATIVE);
  const sourceObservationBefore = fs.readFileSync(sourceObservationPath);
  const appendRow = Buffer.from(`${JSON.stringify(OBSERVATION_ROW)}\n`, 'utf8');
  const separator = sourceObservationBefore.length && sourceObservationBefore.at(-1) !== 10 ? Buffer.from('\n') : Buffer.alloc(0);
  const observationAfter = Buffer.concat([sourceObservationBefore, separator, appendRow]);
  const templateMedia = expectationA.mediaFiles.get('timelapse/cam-1/2026/10/16/cam-1_20261016120000.jpg');
  if (!Buffer.isBuffer(templateMedia)) throw fixtureError('C20_FB_EXPECTATION_INVALID');
  const authorityEvent = makePlannedAuthorityEvent(expectationA.authorityRows);
  const expectedB = cloneValue(expectationA);
  const observationExpectedPath = `notes/${OBSERVATION_RELATIVE}`;
  const priorArchiveObservation = expectationA.noteFiles.get(observationExpectedPath);
  if (!Buffer.isBuffer(priorArchiveObservation)) throw fixtureError('C20_FB_EXPECTATION_INVALID');
  const archiveSeparator = priorArchiveObservation.length && priorArchiveObservation.at(-1) !== 10 ? Buffer.from('\n') : Buffer.alloc(0);
  expectedB.noteFiles.set(observationExpectedPath, Buffer.concat([priorArchiveObservation, archiveSeparator, appendRow]));
  expectedB.mediaFiles.set(MEDIA_RELATIVE, Buffer.from(templateMedia));
  expectedB.authorityRows.sensor_events.push(authorityEvent.authorityRow);
  return Object.freeze({ observationPath: sourceObservationPath, observationBeforeSha256: digest(sourceObservationBefore),
    observationAfterSha256: digest(observationAfter), observationSuffix: observationAfter.subarray(sourceObservationBefore.length),
    appendRow, authorityEvent,
    mediaRelative: 'cam-1/2026/10/16/cam-1_20261016140000.jpg', mediaBytes: Buffer.from(templateMedia),
    mediaSha256: digest(templateMedia), expectedB: Object.freeze(expectedB), expectedBSha256: expectationSha256(expectedB) });
}

function serializeMutationPlan(plan) {
  return JSON.stringify({ observationBeforeSha256: plan.observationBeforeSha256,
    observationAfterSha256: plan.observationAfterSha256, observationSuffixBase64: plan.observationSuffix.toString('base64'),
    databaseEvent: plan.authorityEvent.databaseEvent, priorSequence: plan.authorityEvent.priorSequence,
    expectedRowId: plan.authorityEvent.expectedRowId.toString(), mediaRelative: plan.mediaRelative,
    mediaSha256: plan.mediaSha256 });
}

function decodeMutationPlan(text) {
  let plan;
  try { plan = JSON.parse(text); } catch (_) { throw fixtureError('C20_FB_MUTATION_INVALID'); }
  const keys = ['databaseEvent', 'expectedRowId', 'mediaRelative', 'mediaSha256', 'observationAfterSha256',
    'observationBeforeSha256', 'observationSuffixBase64', 'priorSequence'];
  if (!plan || Object.keys(plan).sort().join('\0') !== keys.sort().join('\0') ||
      !/^[0-9a-f]{64}$/.test(plan.observationBeforeSha256) || !/^[0-9a-f]{64}$/.test(plan.observationAfterSha256) ||
      !/^[0-9a-f]{64}$/.test(plan.mediaSha256) || !Number.isSafeInteger(plan.priorSequence) ||
      typeof plan.expectedRowId !== 'string' || !/^[1-9][0-9]*$/.test(plan.expectedRowId) ||
      plan.mediaRelative !== 'cam-1/2026/10/16/cam-1_20261016140000.jpg') throw fixtureError('C20_FB_MUTATION_INVALID');
  if (!plan.databaseEvent || Object.keys(plan.databaseEvent).sort().join('\0') !== [...EVENT_COLUMNS].sort().join('\0') ||
      plan.databaseEvent.producer_id !== 'p-1' || plan.databaseEvent.generation_id !== 'g-1' ||
      plan.databaseEvent.sequence !== plan.priorSequence + 1) throw fixtureError('C20_FB_MUTATION_INVALID');
  const { payload_hash: payloadHash, received_at_utc: _received, heater_state: _heater, heater_reason: _reason, ...payload } = plan.databaseEvent;
  if (hashSensorPayload(payload) !== payloadHash) throw fixtureError('C20_FB_MUTATION_INVALID');
  const observationSuffix = Buffer.from(plan.observationSuffixBase64, 'base64');
  const row = Buffer.from(`${JSON.stringify(OBSERVATION_ROW)}\n`);
  const allowedSuffixes = [row, Buffer.concat([Buffer.from('\n'), row])];
  if (!allowedSuffixes.some(suffix => suffix.equals(observationSuffix)) ||
      observationSuffix.toString('base64') !== plan.observationSuffixBase64) throw fixtureError('C20_FB_MUTATION_INVALID');
  return { ...plan, observationSuffix, expectedRowId: BigInt(plan.expectedRowId) };
}

function appendAuthorityEvent(dbPath, plan) {
  const db = new Database(dbPath);
  try {
    const prior = db.prepare(`SELECT sequence,observed_at_utc,received_at_utc FROM sensor_events
      WHERE producer_id='p-1' AND generation_id='g-1' ORDER BY sequence DESC LIMIT 1`).get();
    const actualMax = db.prepare('SELECT MAX(rowid) AS value FROM sensor_events').get()?.value;
    if (!prior || prior.sequence !== plan.priorSequence || BigInt(actualMax) + 1n !== BigInt(plan.expectedRowId)) {
      throw fixtureError('C20_FB_MUTATION_INVALID');
    }
    const insert = db.prepare(`INSERT INTO sensor_events (${EVENT_COLUMNS.join(',')}) VALUES (${EVENT_COLUMNS.map(() => '?').join(',')})`);
    db.transaction(() => insert.run(...EVENT_COLUMNS.map(column => plan.databaseEvent[column]))).immediate();
    return plan.databaseEvent;
  } finally { db.close(); }
}

function applyControlledFixtureMutation({ notesRoot, authorityDbPath, timelapseRoot, plan }) {
  const observationPath = path.join(notesRoot, OBSERVATION_RELATIVE);
  const observationBefore = fs.readFileSync(observationPath);
  if (digest(observationBefore) !== plan.observationBeforeSha256) throw fixtureError('C20_FB_MUTATION_INVALID');
  fs.appendFileSync(observationPath, plan.observationSuffix);
  const eventPlan = plan.databaseEvent ? plan : { ...plan.authorityEvent,
    observationBeforeSha256: plan.observationBeforeSha256, observationAfterSha256: plan.observationAfterSha256,
    observationSuffix: plan.observationSuffix, mediaRelative: plan.mediaRelative, mediaSha256: plan.mediaSha256 };
  const event = appendAuthorityEvent(authorityDbPath, eventPlan);
  const mediaPath = path.join(timelapseRoot, ...plan.mediaRelative.split('/'));
  const template = path.join(timelapseRoot, 'cam-1', '2026', '10', '16', 'cam-1_20261016120000.jpg');
  const templateBytes = fs.readFileSync(template);
  if (digest(templateBytes) !== plan.mediaSha256) throw fixtureError('C20_FB_MUTATION_INVALID');
  fs.writeFileSync(mediaPath, templateBytes, { flag: 'wx', mode: 0o600 });
  if (digest(fs.readFileSync(observationPath)) !== plan.observationAfterSha256) throw fixtureError('C20_FB_MUTATION_INVALID');
  return { observationPath, mediaPath, eventSequence: Number(event.sequence) };
}

function assertMutationMatchesPlan(fixture, plan) {
  if (digest(fs.readFileSync(plan.observationPath)) !== plan.observationAfterSha256) throw fixtureError('C20_FB_MUTATION_INVALID');
  const mediaPath = path.join(fixture.roots.T, ...plan.mediaRelative.split('/'));
  if (!fs.readFileSync(mediaPath).equals(plan.mediaBytes)) throw fixtureError('C20_FB_MUTATION_INVALID');
  const actualRows = captureAuthorityRows(fixture.dbPath);
  if (JSON.stringify(stableValue(actualRows)) !== JSON.stringify(stableValue(plan.expectedB.authorityRows))) {
    throw fixtureError('C20_FB_MUTATION_INVALID');
  }
  return true;
}

function createForeignSentinel(fixture) {
  const filePath = path.join(fixture.sourceDir, 'foreign-sentinel.c20fb');
  fs.writeFileSync(filePath, SENTINEL_BYTES, { flag: 'wx', mode: 0o600 });
  return Object.freeze({ path: filePath, sha256: digest(SENTINEL_BYTES) });
}

function digest(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }

function stableValue(value) {
  if (Buffer.isBuffer(value)) return { bytes: value.length, sha256: digest(value) };
  if (ArrayBuffer.isView(value)) return { bytes: value.byteLength,
    sha256: digest(Buffer.from(value.buffer, value.byteOffset, value.byteLength)) };
  if (typeof value === 'bigint') return value.toString(10);
  if (Array.isArray(value)) return value.map(stableValue);
  if (value instanceof Map) return [...value].sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stableValue(item)]);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
  return value;
}

function expectationSha256(expected) { return digest(Buffer.from(JSON.stringify(stableValue(expected)))); }

function sourceDigest(fixture) {
  try { return digest(Buffer.from(JSON.stringify(stableValue(snapshotFaSources(fixture))))); }
  catch (_) { throw fixtureError('C20_FB_SOURCE_CHANGED'); }
}

function assertSentinel(sentinel) {
  try {
    if (digest(fs.readFileSync(sentinel.path)) !== sentinel.sha256) throw new Error();
  } catch (_) { throw fixtureError('C20_FB_SENTINEL_CHANGED'); }
  return true;
}

function readRegularFiles(root) {
  const files = new Map();
  function walk(directory, relative = '') {
    for (const name of fs.readdirSync(directory).sort((a, b) => a.localeCompare(b))) {
      const current = relative ? `${relative}/${name}` : name;
      const full = path.join(directory, name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) throw fixtureError('C20_FB_RECONSTRUCTION_MISMATCH');
      if (stat.isDirectory()) walk(full, current);
      else if (stat.isFile() && stat.nlink === 1) files.set(current, fs.readFileSync(full));
      else throw fixtureError('C20_FB_RECONSTRUCTION_MISMATCH');
    }
  }
  walk(root);
  return files;
}

function assertExactFiles(root, expectedFiles, separatelyVerifiedPaths = []) {
  const actual = readRegularFiles(root);
  const wanted = expectedFiles instanceof Map ? expectedFiles : new Map(Object.entries(expectedFiles));
  const separate = [...new Set(separatelyVerifiedPaths)];
  if (separate.some(relative => typeof relative !== 'string' || path.isAbsolute(relative) ||
      relative.split('/').some(part => !part || part === '.' || part === '..')) ||
      [...wanted.keys()].some(relative => separate.includes(relative))) throw fixtureError('C20_FB_EXPECTATION_INVALID');
  const expectedPaths = [...wanted.keys(), ...separate].sort();
  if ([...actual.keys()].sort().join('\0') !== expectedPaths.join('\0')) throw fixtureError('C20_FB_RECONSTRUCTION_MISMATCH');
  for (const [relative, bytes] of wanted) if (!actual.get(relative)?.equals(bytes)) throw fixtureError('C20_FB_RECONSTRUCTION_MISMATCH');
  if (separate.some(relative => !actual.has(relative))) throw fixtureError('C20_FB_RECONSTRUCTION_MISMATCH');
  return { files: actual.size, bytes: [...actual.values()].reduce((sum, item) => sum + item.length, 0) };
}

function stripPrefixMap(files, prefix) {
  return new Map([...files].map(([relative, bytes]) => {
    if (!relative.startsWith(prefix)) throw fixtureError('C20_FB_EXPECTATION_INVALID');
    return [relative.slice(prefix.length), bytes];
  }));
}

function expectedOutputFiles(expected) {
  const notes = stripPrefixMap(expected.noteFiles, 'notes/');
  const logicalDocuments = new Map([['terrariums.json', cloneValue(expected.registry)]]);
  const separateNotesPaths = ['terrariums.json', 'keeper-continuity/events.json'];
  for (const [relative, bytes] of [...notes]) {
    if (relative.endsWith('/enclosure_baseline.json')) {
      try { logicalDocuments.set(relative, JSON.parse(bytes.toString('utf8'))); }
      catch (_) { throw fixtureError('C20_FB_EXPECTATION_INVALID'); }
      separateNotesPaths.push(relative);
      notes.delete(relative);
    }
  }
  return { notes, profiles: stripPrefixMap(expected.profileFiles, 'resident-profile-authority/'),
    media: stripPrefixMap(expected.mediaFiles, 'timelapse/'),
    separateNotesPaths, logicalDocuments };
}

function verifyLogicalNoteDocuments(notesDir, expectedDocuments) {
  for (const [relative, expected] of expectedDocuments) {
    let actual;
    try { actual = JSON.parse(fs.readFileSync(path.join(notesDir, relative), 'utf8')); }
    catch (_) { throw fixtureError('C20_FB_RECONSTRUCTION_MISMATCH'); }
    if (!isDeepStrictEqual(normalizeLogicalNoteDocument(relative, actual),
      normalizeLogicalNoteDocument(relative, expected))) throw fixtureError('C20_FB_RECONSTRUCTION_MISMATCH');
  }
  return { documents: expectedDocuments.size, authorityFieldsMatched: true };
}

function normalizeLogicalNoteDocument(relative, document) {
  if (relative !== 'terrariums.json') return document;
  if (!Array.isArray(document?.terrariums) || document.terrariums.some(item => typeof item?.id !== 'string')) {
    throw fixtureError('C20_FB_RECONSTRUCTION_MISMATCH');
  }
  return { ...document, terrariums: [...document.terrariums].sort((left, right) => left.id.localeCompare(right.id)) };
}

async function verifyContinuityAuthority(notesDir, expectedEvents) {
  const authorityPath = path.join(notesDir, 'keeper-continuity', 'events.json');
  let document;
  try { document = JSON.parse(fs.readFileSync(authorityPath, 'utf8')); }
  catch (_) { throw fixtureError('C20_FB_RECONSTRUCTION_MISMATCH'); }
  try { validateAuthorityDocument(document); }
  catch (_) { throw fixtureError('C20_FB_RECONSTRUCTION_MISMATCH'); }
  let snapshot;
  try { snapshot = await createKeeperContinuityService({ notesDir, fs }).snapshot(); }
  catch (_) { throw fixtureError('C20_FB_RECONSTRUCTION_MISMATCH'); }
  if (JSON.stringify(stableValue(document.events)) !== JSON.stringify(stableValue(expectedEvents)) ||
      JSON.stringify(stableValue(snapshot.events)) !== JSON.stringify(stableValue(expectedEvents))) {
    throw fixtureError('C20_FB_RECONSTRUCTION_MISMATCH');
  }
  return { authorityDocumentValid: true, stableReaderMatched: true, events: snapshot.events.length };
}

function readDlaRows(dbPath) {
  const db = openDla({ dbPath, Database, fs });
  const descriptors = getSourceProjectDescriptors();
  try {
    return Object.fromEntries(INCLUDED_TABLES.map(table => {
      const descriptor = descriptors[table];
      const columns = descriptor.dlaColumns.map(name => `"${name.replaceAll('"', '""')}"`).join(',');
      const query = `SELECT ${columns} FROM "${descriptor.dlaTable}" ORDER BY ${descriptor.orderBy}`;
      const rows = db.prepare(query).safeIntegers(true).all();
      return [table, rows.map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => [key,
        Buffer.isBuffer(value) ? Buffer.from(value) : value])))];
    }));
  } finally { db.close(); }
}

function assertAuthorityRows(actual, expected) {
  if (JSON.stringify(stableValue(actual)) !== JSON.stringify(stableValue(expected))) throw fixtureError('C20_FB_RECONSTRUCTION_MISMATCH');
  return { tableCount: INCLUDED_TABLES.length,
    rowCount: Object.values(actual).reduce((sum, rows) => sum + rows.length, 0) };
}

function assertNoExcludedPayload(paths, expected) {
  const files = [...readRegularFiles(paths.notesDir).values(), ...readRegularFiles(paths.profileDir).values(),
    ...readRegularFiles(paths.timelapseDir).values(), ...readRegularFiles(paths.authorityDir).values()];
  if (files.some(bytes => expected.secretCanaries.some(canary => bytes.includes(Buffer.from(canary))) ||
      bytes.includes(Buffer.from('SQLite format 3')))) throw fixtureError('C20_FB_RECONSTRUCTION_MISMATCH');
  if (fs.readdirSync(path.join(paths.notesDir, 'auth')).length !== 0 || fs.readdirSync(paths.authorityDir).length !== 0) {
    throw fixtureError('C20_FB_RECONSTRUCTION_MISMATCH');
  }
  return true;
}

module.exports = Object.freeze({ OBSERVATION_RELATIVE, MEDIA_RELATIVE, OBSERVATION_ROW, SENTINEL_BYTES,
  createFbFixture, freezeExpected, createControlledMutationPlan, serializeMutationPlan, decodeMutationPlan,
  applyControlledFixtureMutation, assertMutationMatchesPlan, createForeignSentinel,
  expectationSha256, sourceDigest, assertSentinel, assertExactFiles, expectedOutputFiles, readDlaRows,
  assertAuthorityRows, assertNoExcludedPayload, verifyContinuityAuthority, verifyLogicalNoteDocuments,
  readRegularFiles, stripPrefixMap });
