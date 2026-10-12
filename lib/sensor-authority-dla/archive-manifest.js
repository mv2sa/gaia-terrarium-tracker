'use strict';

const { hashOverallRoot, hashTable, sha256 } = require('./evidence');
const { TERRARIUM_ID } = require('../resident-profile-schema');
const { TABLES, DESCRIPTORS, COMPANION_PATH, MANIFEST_PATH, CLASSES, HEX, UUID,
  requireArchive, exact, integer, normalizeLimits, chunkPath, createArchiveBudget } = require('./archive-contract');

function validateContext(context) {
  exact(context, ['source_fingerprint', 'snapshot_time', 'export_operation_id', 'app_version',
    'terrariums', 'physical_counts', 'unresolved']);
  requireArchive(typeof context.source_fingerprint === 'string' && HEX.test(context.source_fingerprint), 'context');
  requireArchive(typeof context.export_operation_id === 'string' && UUID.test(context.export_operation_id), 'context');
  const time = context.snapshot_time;
  requireArchive(typeof time === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(time)
    && Number.isFinite(Date.parse(time)) && new Date(time).toISOString() === time, 'context');
  requireArchive(typeof context.app_version === 'string' && context.app_version.length <= 128
    && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?(?:\+[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/.test(context.app_version), 'context');
  requireArchive(Array.isArray(context.terrariums) && context.terrariums.every((id, i, ids) =>
    typeof id === 'string' && TERRARIUM_ID.test(id)
      && (i === 0 || ids[i - 1] < id)), 'context');
  exact(context.physical_counts, TABLES);
  requireArchive(TABLES.every(table => integer(context.physical_counts[table])) && context.unresolved === 0, 'counts');
  return true;
}

function manifestBytes(value) {
  return Buffer.from(JSON.stringify(value) + '\n', 'utf8');
}

function validateTable(table, source, budget, limits, expectedFiles) {
  exact(table, ['source', 'dla_table', 'root', 'rows', 'chunks']);
  requireArchive(table.source === source && table.dla_table === DESCRIPTORS[source].dlaTable, 'table');
  requireArchive(typeof table.root === 'string' && HEX.test(table.root) && integer(table.rows), 'table');
  requireArchive(Array.isArray(table.chunks) && table.chunks.length <= table.rows, 'chunks');
  requireArchive((table.rows === 0) === (table.chunks.length === 0), 'chunks');
  if (table.rows === 0) requireArchive(table.root === hashTable(source, []), 'table_root');
  table.chunks.forEach((chunk, i) => {
    exact(chunk, ['path', 'size', 'sha256']);
    requireArchive(chunk.path === chunkPath(source, i + 1) && integer(chunk.size, 1)
      && chunk.size <= limits.maxEntryBytes && typeof chunk.sha256 === 'string' && HEX.test(chunk.sha256), 'chunk');
    budget.addEntry();
    budget.addBytes(chunk.size);
    expectedFiles.set(chunk.path, chunk);
  });
}

// Optional entries is the complete inner-archive inventory, including companion
// and manifest. Structural validation alone cannot know companion byte length:
// its frozen wire descriptor deliberately contains path and hash only.
function validateDlaManifest(value, options = {}) {
  const limits = normalizeLimits(options.limits);
  exact(value, ['format', 'version', 'context', 'tables', 'companion', 'digest_classes', 'dla_root']);
  requireArchive(value.format === 'gaia-sensor-authority-logical' && value.version === 1, 'version');
  validateContext(value.context);
  requireArchive(JSON.stringify(value.digest_classes) === JSON.stringify(CLASSES), 'digest_classes');
  exact(value.companion, ['path', 'sha256']);
  requireArchive(value.companion.path === COMPANION_PATH && typeof value.companion.sha256 === 'string'
    && HEX.test(value.companion.sha256), 'companion');
  requireArchive(Array.isArray(value.tables) && value.tables.length === TABLES.length, 'tables');
  const budget = createArchiveBudget(limits);
  const expectedFiles = new Map();
  value.tables.forEach((table, i) => {
    validateTable(table, TABLES[i], budget, limits, expectedFiles);
    requireArchive(table.rows === value.context.physical_counts[table.source], 'counts');
  });
  const root = hashOverallRoot(value.tables.map(table => ({ tableName: table.source, rowCount: table.rows, tableRoot: table.root })));
  requireArchive(value.dla_root === root, 'root');
  const bytes = manifestBytes(value);
  requireArchive(bytes.length <= limits.maxEntryBytes, 'manifest_quota');
  budget.addEntry();
  budget.addBytes(bytes.length);
  budget.addEntry();
  expectedFiles.set(MANIFEST_PATH, { path: MANIFEST_PATH, size: bytes.length, sha256: sha256(bytes) });
  expectedFiles.set(COMPANION_PATH, value.companion);
  if (options.entries !== undefined) validateEntries(options.entries, expectedFiles, budget, limits);
  return true;
}

function validateEntries(entries, expectedFiles, budget, limits) {
  requireArchive(Array.isArray(entries) && entries.length === expectedFiles.size, 'entries');
  for (const entry of entries) {
    exact(entry, ['path', 'size', 'sha256']);
    const expected = expectedFiles.get(entry.path);
    requireArchive(expected && expected.sha256 === entry.sha256 && integer(entry.size, 1)
      && entry.size <= limits.maxEntryBytes, 'entries');
    if (entry.path === COMPANION_PATH) budget.addBytes(entry.size);
    else requireArchive(entry.size === expected.size, 'entries');
    expectedFiles.delete(entry.path);
  }
}

module.exports = { validateDlaManifest, validateContext, manifestBytes };
