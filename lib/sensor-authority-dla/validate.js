'use strict';

const { validateV10LogicalState } = require('../sensor-authority-schema-v10');

const {
  dlaValidationError,
  createGenericValidationError
} = require('./errors');
const {
  checkKnownTerrariums
} = require('./validation-terrariums');
const {
  checkMembershipsResidue
} = require('./validation-memberships');
const {
  checkSeriesChains
} = require('./validation-chains');
const {
  checkLogicalIntents,
  checkImportApplications
} = require('./validation-intents');
const {
  checkAssignmentValidation
} = require('./validation-assignment');
const {
  streamAllIncludedTablesContentHashes
} = require('./validation-content');

const {
  auditGuardsRegistry
} = require('./validation-guards-registry');

function checkMigrationCheckpoints(db) {
  const checkpointsStmt = db.prepare(
    'SELECT operation_id, phase, parent_phase FROM sensor_migration_checkpoints ORDER BY committed_at_ms ASC'
  ).safeIntegers(true);

  const validParents = {
    'premap-retired': null,
    'epoch-transitioned': 'premap-retired',
    'pre-apply': 'epoch-transitioned',
    'import-complete': 'pre-apply',
    'gate3c-verified': 'import-complete'
  };

  for (const cp of checkpointsStmt.iterate()) {
    if (Object.hasOwn(validParents, cp.phase) && cp.parent_phase !== validParents[cp.phase]) {
      throw createGenericValidationError({
        check: 'migration_checkpoints_parent',
        table: 'sensor_migration_checkpoints',
        message: `Invalid parent_phase ${cp.parent_phase} for checkpoint phase ${cp.phase}`,
        ids: { operationId: cp.operation_id }
      });
    }
  }

  const badChunk = db.prepare(
    'SELECT chunk_ordinal FROM sensor_migration_chunk_checkpoints WHERE legacy_entry_count + mapped_entry_count != entry_count LIMIT 1'
  ).safeIntegers(true).get();
  if (badChunk) {
    throw createGenericValidationError({
      check: 'migration_chunk_accounting',
      table: 'sensor_migration_chunk_checkpoints',
      message: `Chunk checkpoint ${badChunk.chunk_ordinal} entry count accounting mismatch`
    });
  }
}

function validateDlaClosure(db, options = {}) {
  if (!db || typeof db.prepare !== 'function') {
    throw dlaValidationError('Database handle must be provided to validateDlaClosure');
  }

  if (!options || typeof options !== 'object') {
    throw createGenericValidationError({
      check: 'options',
      table: null,
      message: 'Options object must be provided to validateDlaClosure'
    });
  }

  // Both knownTerrariums and companionMemberships are mandatory; never skip checks if omitted
  checkKnownTerrariums(db, options.knownTerrariums);
  checkMembershipsResidue(db, options.companionMemberships);

  // V8-V10 assignment operations, staged/active constraints, watermarks, publications, receipts, scope reservations
  checkAssignmentValidation(db);
  auditGuardsRegistry(db);

  // Migration checkpoints lineage and chunk accounting
  checkMigrationCheckpoints(db);

  // Series chains (Name and Purpose version sequences, tips, reservations, 1:1 purpose requests and events)
  checkSeriesChains(db);

  // Canonical intents and import applications pure parser validation
  checkLogicalIntents(db);
  checkImportApplications(db);

  // Streaming content-hash registry for all 41 included tables with gap joins and 1:1 gap integrity
  streamAllIncludedTablesContentHashes(db);

  validateV10LogicalState(db, () => {
    throw createGenericValidationError({ check: 'logical_state', table: null });
  });

  return true;
}

module.exports = {
  checkMigrationCheckpoints,
  validateDlaClosure
};
