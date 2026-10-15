'use strict';

const fs = require('fs');
const path = require('path');
const { getCanonicalSpecDataSha256 } = require('../../../lib/sensor-authority-dla/source-spec');
const { validatePilotSettingsAndSchema } = require('./pilot-schema');
const {
  validateEnrolledPilotLedger,
  getEnrolledPilotLedger,
  getEnrolledLedgerForDb
} = require('./pilot-ledger');
const {
  validateEnrolledPilotCohort,
  getEnrolledPilotCohort
} = require('./pilot-file-cohort');

const MINTED_PILOT_CONTEXTS = new WeakMap();
const { assertStrictAncestors, privateFile, privateDirectory } = require('./pilot-file-security');

function deepFreeze(obj) {
  if (obj === null || typeof obj !== 'object') return obj;
  if (Object.isFrozen(obj)) return obj;
  Object.freeze(obj);
  for (const key of Object.keys(obj)) {
    const val = obj[key];
    if (val !== null && typeof val === 'object' && !Object.isFrozen(val)) {
      deepFreeze(val);
    }
  }
  return obj;
}

function extractTerrariumId(registry) {
  if (!registry || typeof registry !== 'object') {
    const err = new Error('Registry object required for terrarium resolution');
    err.code = 'INVALID_REGISTRY';
    throw err;
  }
  let tid = null;
  if (typeof registry.terrariumId === 'string' && registry.terrariumId) {
    tid = registry.terrariumId;
  } else if (Array.isArray(registry.terrariums) && registry.terrariums.length === 1) {
    tid = registry.terrariums[0]?.id;
  }
  if (!tid || typeof tid !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(tid)) {
    const err = new Error(`Strict terrarium normalization failed: invalid or missing terrarium ID in registry: ${tid}`);
    err.code = 'INVALID_TERRARIUM_ID';
    throw err;
  }
  return tid;
}

function assertSafePath(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') {
    throw new TypeError('Path must be a non-empty string');
  }
  const resolved = path.resolve(targetPath);
  assertStrictAncestors(resolved);
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch (err) {
    if (err.code === 'ENOENT') {
      const e = new Error(`Target path does not exist: ${resolved}`);
      e.code = 'ENOENT';
      throw e;
    }
    throw err;
  }
  if (stat.isSymbolicLink()) {
    const err = new Error(`Target path must not be a symbolic link: ${resolved}`);
    err.code = 'INSECURE_STORAGE_PATH';
    throw err;
  }
  return fs.realpathSync(resolved);
}

function assertReadonlyPersistedBindings(journalRoot, canonicalRoots, incarnations) {
  const bindingFile = path.join(journalRoot, 'binding.json');
  let stat;
  try {
    stat = fs.lstatSync(bindingFile);
  } catch (err) {
    if (err.code === 'ENOENT') {
      const e = new Error(`Persisted file cohort bindings file missing: ${bindingFile}`);
      e.code = 'BINDINGS_FILE_MISSING';
      throw e;
    }
    throw err;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    const err = new Error(`Binding file must be a regular file, not a symlink: ${bindingFile}`);
    err.code = 'INSECURE_STORAGE_PATH';
    throw err;
  }
  let persisted;
  try {
    persisted = JSON.parse(fs.readFileSync(bindingFile, 'utf8'));
  } catch (parseErr) {
    const err = new Error(`Corrupt persisted file cohort bindings: ${parseErr.message}`);
    err.code = 'CORRUPT_BINDINGS';
    throw err;
  }
  for (const r of ['N', 'T', 'R']) {
    if (persisted.incarnations?.[r] !== incarnations[r]) {
      const err = new Error(`Persisted root ${r} incarnation mismatch: expected ${incarnations[r]}, found ${persisted.incarnations?.[r]}`);
      err.code = 'INCARNATION_MISMATCH';
      throw err;
    }
    if (path.resolve(persisted.roots?.[r] || '') !== canonicalRoots[r]) {
      const err = new Error(`Persisted root ${r} path mismatch: expected ${canonicalRoots[r]}, found ${persisted.roots?.[r]}`);
      err.code = 'ROOT_PATH_MISMATCH';
      throw err;
    }
  }
  return persisted;
}

function mintPilotDbContext({ ledger, dbPath, epoch, registry, workflowEnvelope = null } = {}) {
  const targetLedger = ledger;
  if (!targetLedger || !getEnrolledPilotLedger(targetLedger)) {
    const err = new Error('Approved enrolled pilot ledger instance required for DB context');
    err.code = 'UNSUPPORTED_NATIVE_SOURCE';
    err.reason = 'FORGED_SOURCE_CONTEXT';
    throw err;
  }

  if (!epoch || typeof epoch !== 'string') {
    const err = new Error('Valid epoch string required');
    err.code = 'INVALID_EPOCH';
    throw err;
  }

  const enrolled = validateEnrolledPilotLedger(targetLedger, { expectedEpoch: epoch });
  const actualDb = enrolled.db;
  const resolvedDbPath = dbPath || enrolled.dbPath;
  if (!resolvedDbPath || typeof resolvedDbPath !== 'string' || path.resolve(resolvedDbPath) !== actualDb.name) {
    const err = new Error(`Database handle name '${actualDb.name}' does not match canonical dbPath '${resolvedDbPath}'`);
    err.code = 'DATABASE_HANDLE_PATH_MISMATCH';
    throw err;
  }

  const canonicalPath = assertSafePath(resolvedDbPath);
  privateDirectory(path.dirname(canonicalPath));
  privateFile(canonicalPath);
  const terrariumId = extractTerrariumId(registry);
  if (!actualDb.prepare('SELECT 1 FROM sensor_producers WHERE terrarium_id=?').get(terrariumId)) throw new Error('Database terrarium scope mismatch');

  // Exact version 11 pilot schema check with bounded settings validation
  validatePilotSettingsAndSchema(actualDb);

  // Validate metadata record
  const metaRows = actualDb.prepare('SELECT key, value FROM _bw_meta').all();
  const meta = Object.fromEntries(metaRows.map(r => [r.key, r.value]));

  const storedEpoch = meta.epoch || meta.incarnation;
  if (storedEpoch !== epoch) {
    const err = new Error(`Database metadata epoch mismatch: expected ${epoch}, found ${storedEpoch}`);
    err.code = 'EPOCH_MISMATCH';
    throw err;
  }

  const canonicalSpecDigest = getCanonicalSpecDataSha256();
  if (meta.spec_digest !== canonicalSpecDigest) {
    const err = new Error('Database metadata spec digest mismatch against canonical specification');
    err.code = 'SPEC_MISMATCH';
    throw err;
  }

  if (meta.schema_version !== '11' || meta.schema_label !== 'RESEARCH ONLY') {
    const err = new Error('Database metadata is not research version 11');
    err.code = 'SCHEMA_MISMATCH';
    throw err;
  }

  const ctx = deepFreeze({
    kind: 'db',
    nature: 'pilot-research-db',
    dbPath: canonicalPath,
    epoch,
    terrariumId,
    registry: registry ? deepFreeze({ ...registry }) : null,
    workflowEnvelope: workflowEnvelope || enrolled.workflowEnvelope || null,
    nativeAdmission: 'BLOCKED',
    createdAtMs: Date.now()
  });

  MINTED_PILOT_CONTEXTS.set(ctx, Object.freeze({
    kind: 'db',
    ledger: targetLedger,
    db: actualDb,
    dbPath: canonicalPath,
    epoch,
    terrariumId,
    registry: registry ? deepFreeze({ ...registry }) : null,
    specDigest: meta.spec_digest,
    schemaDigest: meta.schema_digest
  }));

  return ctx;
}

function mintPilotFileContext({ cohort, roots, registry, journalRoot, incarnations } = {}) {
  if (!cohort || !getEnrolledPilotCohort(cohort)) {
    const err = new Error('Approved enrolled pilot file cohort instance required for file context');
    err.code = 'UNSUPPORTED_NATIVE_SOURCE';
    err.reason = 'FORGED_SOURCE_CONTEXT';
    throw err;
  }

  if (!roots || typeof roots !== 'object' || !roots.N || !roots.T || !roots.R) {
    const err = new Error('Roots N, T, R required');
    err.code = 'INVALID_ROOTS';
    throw err;
  }
  if (!incarnations || typeof incarnations !== 'object' || !incarnations.N || !incarnations.T || !incarnations.R) {
    const err = new Error('Incarnations for N, T, R required');
    err.code = 'INVALID_INCARNATIONS';
    throw err;
  }

  const enrolled = validateEnrolledPilotCohort(cohort, {
    expectedRoots: roots,
    expectedJournalRoot: journalRoot,
    expectedIncarnations: incarnations
  });

  const canonicalRoots = {
    N: assertSafePath(roots.N),
    T: assertSafePath(roots.T),
    R: assertSafePath(roots.R)
  };
  const canonicalJournal = assertSafePath(journalRoot);
  const terrariumId = extractTerrariumId(registry);
  if (terrariumId !== enrolled.terrariumId) throw new Error('File cohort terrarium scope mismatch');

  // Read-only verification of persisted binding on disk
  assertReadonlyPersistedBindings(canonicalJournal, canonicalRoots, incarnations);

  const fileContinuityEnabled = Boolean(cohort && cohort.contextEvidence?.supportedPositiveCohorts?.includes('continuity_merge'));
  const fileBirthEnabled = Boolean(cohort && (cohort.contextEvidence?.supportedPositiveCohorts?.includes('observation_birth') || getEnrolledPilotCohort(cohort)?.birthEnabled));
  const fileReservedPublicationEnabled = Boolean(cohort && (cohort.contextEvidence?.supportedPositiveCohorts?.includes('continuity_reserved_publish') || getEnrolledPilotCohort(cohort)?.reservedPublication));
  const fileRecoveryEnabled = Boolean(cohort && (cohort.contextEvidence?.supportedPositiveCohorts?.includes('continuity_reserved_recovery') || getEnrolledPilotCohort(cohort)?.recoveryEnabled));
  const fileAuthOutboxEnabled = Boolean(cohort && (cohort.contextEvidence?.supportedPositiveCohorts?.includes('auth_outbox') || getEnrolledPilotCohort(cohort)?.authOutboxEnabled));
  const fileCareEnabled = Boolean(cohort && (cohort.contextEvidence?.supportedPositiveCohorts?.includes('care_append') || getEnrolledPilotCohort(cohort)?.careEnabled));
  const fileLengthEnabled = Boolean(cohort && (cohort.contextEvidence?.supportedPositiveCohorts?.includes('care_length_append') || getEnrolledPilotCohort(cohort)?.lengthEnabled));
  const fileLengthPreferenceEnabled = Boolean(cohort && (cohort.contextEvidence?.supportedPositiveCohorts?.includes('care_preference_replace') || getEnrolledPilotCohort(cohort)?.lengthPreferenceEnabled));
  const fileWeightPreferenceEnabled = Boolean(cohort && (cohort.contextEvidence?.supportedPositiveCohorts?.includes('care_weight_unit_preference_replace') || getEnrolledPilotCohort(cohort)?.weightPreferenceEnabled));
  const fileCareContinuityEnabled = Boolean(cohort && getEnrolledPilotCohort(cohort)?.careContinuityEnabled);
  const ctx = deepFreeze({
    kind: 'file',
    nature: 'pilot-research-file',
    roots: deepFreeze({ ...canonicalRoots }),
    journalRoot: canonicalJournal,
    incarnations: deepFreeze({ ...incarnations }),
    terrariumId,
    registry: registry ? deepFreeze({ ...registry }) : null,
    continuityEnabled: fileContinuityEnabled,
    birthEnabled: fileBirthEnabled,
    reservedPublicationEnabled: fileReservedPublicationEnabled,
    recoveryEnabled: fileRecoveryEnabled,
    authOutboxEnabled: fileAuthOutboxEnabled,
    careEnabled: fileCareEnabled,
    lengthEnabled: fileLengthEnabled,
    lengthPreferenceEnabled: fileLengthPreferenceEnabled,
    weightPreferenceEnabled: fileWeightPreferenceEnabled,
    ...(fileCareContinuityEnabled ? { careContinuityEnabled: true } : {}),
    nativeAdmission: 'BLOCKED',
    createdAtMs: Date.now()
  });

  MINTED_PILOT_CONTEXTS.set(ctx, Object.freeze({
    kind: 'file',
    cohort,
    roots: canonicalRoots,
    journalRoot: canonicalJournal,
    incarnations: Object.freeze({ ...incarnations }),
    terrariumId,
    registry: registry ? deepFreeze({ ...registry }) : null,
    continuityEnabled: fileContinuityEnabled,
    birthEnabled: fileBirthEnabled,
    reservedPublicationEnabled: fileReservedPublicationEnabled,
    recoveryEnabled: fileRecoveryEnabled,
    authOutboxEnabled: fileAuthOutboxEnabled,
    careEnabled: fileCareEnabled,
    lengthEnabled: fileLengthEnabled,
    lengthPreferenceEnabled: fileLengthPreferenceEnabled,
    weightPreferenceEnabled: fileWeightPreferenceEnabled,
    ...(fileCareContinuityEnabled ? { careContinuityEnabled: true } : {})
  }));

  return ctx;
}

function validatePilotContext(ctx, kind, source) {
  if (!ctx || typeof ctx !== 'object') {
    const err = new Error('Context object is required');
    err.code = 'UNSUPPORTED_NATIVE_SOURCE';
    err.reason = 'FORGED_SOURCE_CONTEXT';
    throw err;
  }

  const binding = MINTED_PILOT_CONTEXTS.get(ctx);
  if (!binding) {
    const err = new Error('Context is not a minted pilot research context');
    err.code = 'UNSUPPORTED_NATIVE_SOURCE';
    err.reason = 'FORGED_SOURCE_CONTEXT';
    throw err;
  }

  if (ctx.kind !== kind || binding.kind !== kind) {
    const err = new Error(`Context kind mismatch: expected ${kind}, found ${ctx.kind}`);
    err.code = 'UNSUPPORTED_NATIVE_SOURCE';
    err.reason = 'KIND_MISMATCH';
    throw err;
  }

  if (kind === 'db') {
    const sourceLedger = source?.ledger || source?.dbLedger || (getEnrolledPilotLedger(source) ? source : null);
    if (!sourceLedger || binding.ledger !== sourceLedger) {
      const err = new Error('Database ledger instance does not match minted context binding');
      err.code = 'UNSUPPORTED_NATIVE_SOURCE';
      err.reason = 'INSTANCE_MISMATCH';
      throw err;
    }
    validateEnrolledPilotLedger(binding.ledger, { expectedPath: binding.dbPath, expectedEpoch: binding.epoch });
    validatePilotSettingsAndSchema(binding.db);
  } else if (kind === 'file') {
    const sourceCohort = source?.cohort || source?.fileCohort || (getEnrolledPilotCohort(source) ? source : null);
    if (!sourceCohort || binding.cohort !== sourceCohort) {
      const err = new Error('File cohort instance does not match minted context binding');
      err.code = 'UNSUPPORTED_NATIVE_SOURCE';
      err.reason = 'INSTANCE_MISMATCH';
      throw err;
    }
    validateEnrolledPilotCohort(binding.cohort, {
      expectedRoots: binding.roots,
      expectedJournalRoot: binding.journalRoot,
      expectedIncarnations: binding.incarnations
    });
    assertReadonlyPersistedBindings(binding.journalRoot, binding.roots, binding.incarnations);
  }

  const { ledger, db, cohort, ...shallow } = binding;
  return Object.freeze({
    ledger,
    db,
    cohort,
    ...deepFreeze(JSON.parse(JSON.stringify(shallow)))
  });
}

function isPilotContext(ctx) {
  return typeof ctx === 'object' && ctx !== null && MINTED_PILOT_CONTEXTS.has(ctx);
}

module.exports = {
  deepFreeze,
  extractTerrariumId,
  mintPilotDbContext,
  mintPilotFileContext,
  validatePilotContext,
  isPilotContext
};
