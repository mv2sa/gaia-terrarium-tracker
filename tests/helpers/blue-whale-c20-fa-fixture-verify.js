'use strict';

const fs = require('fs');
const path = require('path');
const { isDeepStrictEqual, TextDecoder } = require('node:util');
const { INCLUDED_TABLES, getSourceProjectDescriptors } = require('../../lib/sensor-authority-dla/source-spec');
const { decodeRow } = require('../../lib/sensor-authority-dla/codec');
const { WIRE_FORMAT: BACKUP_WIRE_FORMAT } = require('../../lib/keeper-continuity-schema');

const MAX_VERIFY_FILE_BYTES = 50 * 1024 * 1024;
const DESCRIPTORS = getSourceProjectDescriptors();
const PHYSICAL_EVENT_FIELDS = [
  'event_type', 'producer_id', 'generation_id', 'sequence', 'payload_hash', 'terrarium_id',
  'label', 'config_revision_id', 'calibration_revision_id', 'observed_at_utc',
  'original_timestamp', 'source_timezone', 'received_at_utc', 'raw_value', 'raw_unit',
  'calibrated_value', 'calibrated_unit', 'heater_state', 'heater_reason'
];

function verificationError(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function requireInvariant(condition, code) {
  if (!condition) verificationError(code);
}

function readStagedFiles(root) {
  const files = new Map();
  let rootStat;
  try { rootStat = fs.lstatSync(root); } catch (_) { verificationError('FA_STAGED_ROOT_MISSING'); }
  requireInvariant(rootStat.isDirectory() && !rootStat.isSymbolicLink(), 'FA_STAGED_ROOT_INVALID');

  function walk(directory, relativeDirectory = '') {
    for (const name of fs.readdirSync(directory).sort((a, b) => a.localeCompare(b))) {
      const relativePath = relativeDirectory ? `${relativeDirectory}/${name}` : name;
      const fullPath = path.join(directory, name);
      const stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink()) verificationError('FA_STAGED_OBJECT_INVALID');
      if (stat.isDirectory()) {
        walk(fullPath, relativePath);
      } else if (stat.isFile() && stat.nlink === 1 && stat.size <= MAX_VERIFY_FILE_BYTES) {
        files.set(relativePath, fs.readFileSync(fullPath));
      } else {
        verificationError('FA_STAGED_OBJECT_INVALID');
      }
    }
  }
  walk(root);
  return files;
}

function verifyPathSet(actualFiles, expectedPaths, code) {
  const actual = [...actualFiles.keys()].sort();
  if (!isDeepStrictEqual(actual, [...expectedPaths].sort())) verificationError(code);
}

function verifyExactPayloads(actualFiles, expectedFiles, code) {
  for (const [relativePath, expectedBytes] of expectedFiles) {
    const actualBytes = actualFiles.get(relativePath);
    if (!Buffer.isBuffer(actualBytes) || !actualBytes.equals(expectedBytes)) verificationError(code);
  }
}

function parseJson(bytes, code) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return JSON.parse(text);
  } catch (_) {
    verificationError(code);
  }
}

function decodeTableFile(bytes, table) {
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch (_) { verificationError('FA_SENSOR_AUTHORITY_CONTENT_MISMATCH'); }
  if (!text.endsWith('\n')) verificationError('FA_SENSOR_AUTHORITY_CONTENT_MISMATCH');
  const lines = text.slice(0, -1).split('\n');
  try {
    return lines.map(line => decodeRow(JSON.parse(line), DESCRIPTORS[table].projectedColumns));
  } catch (_) {
    verificationError('FA_SENSOR_AUTHORITY_CONTENT_MISMATCH');
  }
}

function verifyAuthorityRows(actualFiles, expected) {
  const actualRows = {};
  for (const table of INCLUDED_TABLES) {
    const expectedRows = expected.sensorAuthority.rows[table];
    if (expectedRows.length === 0) {
      actualRows[table] = [];
      continue;
    }
    const relativePath = `sensor-authority/${table}/0001.ndjson`;
    const bytes = actualFiles.get(relativePath);
    if (!Buffer.isBuffer(bytes)) verificationError('FA_SENSOR_AUTHORITY_PATHS_MISMATCH');
    const rows = decodeTableFile(bytes, table);
    if (!isDeepStrictEqual(rows, expectedRows)) verificationError('FA_SENSOR_AUTHORITY_CONTENT_MISMATCH');
    actualRows[table] = rows;
  }
  return actualRows;
}

function verifyPhysicalReadings(actualRows, expected) {
  const rows = actualRows.sensor_events || [];
  if (rows.length !== expected.physicalReadings.length || rows.length !== expected.eventCount) {
    verificationError('FA_SENSOR_HISTORY_MISMATCH');
  }
  for (let index = 0; index < rows.length; index += 1) {
    const actual = rows[index];
    const input = expected.physicalReadings[index];
    for (const field of PHYSICAL_EVENT_FIELDS) {
      const wanted = field === 'sequence' ? BigInt(input[field]) : input[field];
      if (!isDeepStrictEqual(actual[field], wanted)) verificationError('FA_SENSOR_HISTORY_MISMATCH');
    }
  }
}

function verifySensorIdentityScopes(actualRows, expected) {
  const tables = actualRows;
  const includes = (table, predicate) => (tables[table] || []).some(predicate);
  for (const scope of expected.identityScopes) {
    requireInvariant(includes('sensor_producers', row => row.producer_id === scope.producerId &&
      row.terrarium_id === scope.terrariumId && row.label === scope.label), 'FA_SENSOR_IDENTITY_MISMATCH');
    requireInvariant(includes('sensor_generations', row => row.producer_id === scope.producerId &&
      row.generation_id === scope.generationId && row.terrarium_id === scope.terrariumId &&
      row.label === scope.label && row.state === 'active' && row.purpose === 'capture'), 'FA_SENSOR_IDENTITY_MISMATCH');
    requireInvariant(includes('sensor_generation_revisions', row => row.producer_id === scope.producerId &&
      row.generation_id === scope.generationId && row.config_revision_id === scope.configRevisionId &&
      row.calibration_revision_id === scope.calibrationRevisionId), 'FA_SENSOR_REVISION_MISMATCH');
    requireInvariant(includes('sensor_config_revisions', row => row.revision_id === scope.configRevisionId &&
      row.terrarium_id === scope.terrariumId && row.label === scope.label), 'FA_SENSOR_REVISION_MISMATCH');
    requireInvariant(includes('sensor_calibration_revisions', row => row.revision_id === scope.calibrationRevisionId &&
      row.terrarium_id === scope.terrariumId && row.label === scope.label), 'FA_SENSOR_REVISION_MISMATCH');
    requireInvariant(includes('sensor_provisioning_acknowledgments', row => row.producer_id === scope.producerId &&
      row.generation_id === scope.generationId && row.config_revision_id === scope.configRevisionId &&
      row.calibration_revision_id === scope.calibrationRevisionId), 'FA_SENSOR_REVISION_MISMATCH');
  }
}

function verifyManifests(actualFiles, expected) {
  const backupManifest = parseJson(actualFiles.get('backup-manifest.json'), 'FA_BACKUP_MANIFEST_INVALID');
  requireInvariant(backupManifest?.format === BACKUP_WIRE_FORMAT && backupManifest.version === 2 &&
    backupManifest.archive_scope === 'selective', 'FA_BACKUP_MANIFEST_INVALID');
  requireInvariant(isDeepStrictEqual([...backupManifest.selection?.terrariums || []].sort(),
    [...expected.terrariumIds].sort()), 'FA_BACKUP_MANIFEST_INVALID');
  const manifestPaths = Array.isArray(backupManifest.files)
    ? backupManifest.files.map(file => file?.path).sort()
    : [];
  const expectedManifestPaths = ['notes/terrariums.json', ...expected.noteFiles.keys()].sort();
  requireInvariant(isDeepStrictEqual(manifestPaths, expectedManifestPaths), 'FA_BACKUP_MANIFEST_PATHS_MISMATCH');

  const authorityManifest = parseJson(actualFiles.get('sensor-authority/manifest.json'), 'FA_SENSOR_AUTHORITY_MANIFEST_INVALID');
  requireInvariant(authorityManifest?.format === 'gaia-sensor-authority-logical' && authorityManifest.version === 1 &&
    Array.isArray(authorityManifest.tables), 'FA_SENSOR_AUTHORITY_MANIFEST_INVALID');
  const actualTableCounts = authorityManifest.tables.map(table => [table.source, table.rows]).sort((a, b) => a[0].localeCompare(b[0]));
  const expectedTableCounts = INCLUDED_TABLES.map(table => [table, expected.sensorAuthority.rows[table].length]).sort((a, b) => a[0].localeCompare(b[0]));
  requireInvariant(isDeepStrictEqual(actualTableCounts, expectedTableCounts), 'FA_SENSOR_AUTHORITY_MANIFEST_INVALID');
}

function verifyCanaryExclusion(files, expected) {
  const allFiles = [...files.app.values(), ...files.media.values()];
  for (const canary of expected.secretCanaries) {
    const bytes = Buffer.from(canary, 'utf8');
    if (allFiles.some(content => content.includes(bytes))) verificationError('FA_CREDENTIAL_EXCLUSION_FAILED');
  }
}

function isCanonicalSourceCutoff(sourceCutoff) {
  if (typeof sourceCutoff !== 'string') return false;
  const timestamp = Date.parse(sourceCutoff);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === sourceCutoff;
}

function verifyFaStagedDataset(fixture, options = {}) {
  const appDir = options?.appDir;
  const mediaDir = options?.mediaDir;
  const sourceCutoff = options?.sourceCutoff ?? fixture?.expected?.sourceCutoff;
  if (!fixture?.expected || typeof appDir !== 'string' || typeof mediaDir !== 'string') {
    verificationError('FA_STAGED_DATASET_INPUT_INVALID');
  }
  if (!isCanonicalSourceCutoff(sourceCutoff)) verificationError('FA_STAGED_SOURCE_CUTOFF_INVALID');
  const appFiles = readStagedFiles(appDir);
  const mediaFiles = readStagedFiles(mediaDir);
  verifyPathSet(appFiles, fixture.expected.appPaths, 'FA_STAGED_APP_PATHS_MISMATCH');
  verifyPathSet(mediaFiles, fixture.expected.mediaPaths, 'FA_STAGED_MEDIA_PATHS_MISMATCH');
  verifyExactPayloads(appFiles, fixture.expected.noteFiles, 'FA_STAGED_CONTENT_MISMATCH');
  verifyExactPayloads(appFiles, fixture.expected.profileFiles, 'FA_STAGED_CONTENT_MISMATCH');
  verifyExactPayloads(mediaFiles, fixture.expected.mediaFiles, 'FA_STAGED_CONTENT_MISMATCH');

  const registry = parseJson(appFiles.get('notes/terrariums.json'), 'FA_STAGED_REGISTRY_MISMATCH');
  if (!isDeepStrictEqual(registry, fixture.expected.registry)) verificationError('FA_STAGED_REGISTRY_MISMATCH');
  const continuity = parseJson(appFiles.get('keeper-continuity/events.json'), 'FA_STAGED_CONTINUITY_MISMATCH');
  const expectedContinuity = { ...fixture.expected.continuity, generated_at: sourceCutoff };
  if (!isDeepStrictEqual(continuity, expectedContinuity)) verificationError('FA_STAGED_CONTINUITY_MISMATCH');

  verifyManifests(appFiles, fixture.expected);
  const authorityRows = verifyAuthorityRows(appFiles, fixture.expected);
  verifyPhysicalReadings(authorityRows, fixture.expected);
  verifySensorIdentityScopes(authorityRows, fixture.expected);
  verifyCanaryExclusion({ app: appFiles, media: mediaFiles }, fixture.expected);
  return {
    verified: true,
    terrariumCount: fixture.expected.terrariumIds.length,
    eventCount: fixture.expected.eventCount,
    sensorIdentityCount: fixture.expected.sensorIdentityCount,
    sensorRevisionCount: fixture.expected.sensorRevisionCount,
    appFileCount: appFiles.size,
    mediaFileCount: mediaFiles.size,
    secretCanariesExcluded: true
  };
}

module.exports = { verifyFaStagedDataset };
