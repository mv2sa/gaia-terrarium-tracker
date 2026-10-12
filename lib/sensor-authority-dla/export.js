'use strict';

const nodeFs = require('fs');
const { TABLES, DESCRIPTORS, COMPANION_PATH, MANIFEST_PATH, CLASSES,
  normalizeLimits, requireArchive, isReadOnlySnapshot, classifyArchiveFailure } = require('./archive-contract');
const { validateDlaManifest, manifestBytes } = require('./archive-manifest');
const { createExportStage } = require('./export-stage');
const { sourceContext, validateCoordinator, validateCompanion } = require('./export-source');
const { validateSourceInventory, readSourceRows } = require('./source-spec');
const { createDlaSchema, validateDlaSchema } = require('./schema');
const { validateDlaClosure } = require('./validate');
const { writeDlaChunks, createDlaTableReader } = require('./chunks');
const { sha256, hashOverallRoot } = require('./evidence');

function projectTables(source, target, stage, context, companion, limits) {
  return target.transaction(() => {
    target.pragma('defer_foreign_keys=ON');
    const tables = [];
    for (const table of TABLES) {
      const projected = writeDlaChunks({ table, rows: readSourceRows(source, DESCRIPTORS[table]),
        count: context.physical_counts[table], stage, limits });
      const reader = createDlaTableReader({ database: target, table: projected, limits });
      for (const chunk of projected.chunks) reader.readChunk(chunk, stage.readBlocks(chunk.path));
      reader.finish();
      tables.push(projected);
    }
    validateDlaSchema(target);
    validateDlaClosure(target, { knownTerrariums: context.terrariums, companionMemberships: companion.memberships });
    return tables;
  }).immediate();
}

function writeArtifact(stage, name, bytes) {
  const sink = stage.openFile(name);
  sink.write(bytes);
  sink.finish();
}

function exportDla({ database, outputDir, context: input, companionBytes, fs = nodeFs, Database, limits: requested, expectedCoordinator }) {
  let stage;
  let target;
  try {
    const limits = normalizeLimits(requested);
    requireArchive(isReadOnlySnapshot(database) && typeof Database === 'function'
      && input !== null && typeof input === 'object', 'source');
    requireArchive(expectedCoordinator !== undefined, 'coordinator');
    stage = createExportStage({ fs, outputDir, sourcePath: database.name, limits });
    return database.transaction(() => {
      validateSourceInventory(database);
      const context = sourceContext(database, input);
      validateCoordinator(database, expectedCoordinator, context);
      const companion = validateCompanion(database, companionBytes, context);
      target = new Database(stage.validationPath());
      target.pragma('journal_mode=DELETE');
      target.pragma('synchronous=FULL');
      target.pragma('temp_store=FILE');
      target.pragma('cache_size=-2048');
      createDlaSchema(target);
      const tables = projectTables(database, target, stage, context, companion, limits);
      target.close();
      target = null;
      stage.removeValidation();
      const sensorAuthority = { format: 'gaia-sensor-authority-logical', version: 1, context, tables,
        companion: { path: COMPANION_PATH, sha256: sha256(companionBytes) }, digest_classes: [...CLASSES],
        dla_root: hashOverallRoot(tables.map(table => ({ tableName: table.source, rowCount: table.rows, tableRoot: table.root }))) };
      validateDlaManifest(sensorAuthority, { limits });
      writeArtifact(stage, COMPANION_PATH, companionBytes);
      writeArtifact(stage, MANIFEST_PATH, manifestBytes(sensorAuthority));
      const stagedFiles = stage.finish();
      validateDlaManifest(sensorAuthority, { limits, entries: stagedFiles.map(({ path, size, sha256: digest }) => ({ path, size, sha256: digest })) });
      return { sensorAuthority, stagedFiles };
    }).deferred();
  } catch (error) {
    let preserveTemporary = false;
    if (target) {
      try { target.close(); } catch (_) { preserveTemporary = true; }
    }
    if (stage) stage.cleanup(preserveTemporary);
    throw classifyArchiveFailure(error);
  }
}

module.exports = { exportDla };
