'use strict';

const path = require('path');
const { canonicalJson, computeSchemaDigest } = require('./db-projection');
const { validatePilotContext } = require('./pilot-context');
const { validateEnrolledPilotLedger } = require('./pilot-ledger');
const { validateEnrolledPilotCohort } = require('./pilot-file-cohort');
const { isTrustedSeed, getSeedProvenance, validateTrustedSeedDescriptor } = require('./pilot-component-seed');
const { expectedPilotFingerprintDigest } = require('./pilot-schema');
const { getCanonicalSpecDataSha256 } = require('../../../lib/sensor-authority-dla/source-spec');
const { computeSourceContractBindings, assertSourceContractBindings, assertReviewedWriters } = require('./pilot-component-authority-contract');

function refusal(message, code = 'SOURCE_MISMATCH') {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function validateEnrollmentSources({ dbContext, fileContext, seedRef, source, readSeed }) {
  if (!source?.dbLedger || !source?.fileCohort) refusal('Actual enrolled source instances are required');
  const dbBinding = validatePilotContext(dbContext, 'db', source.dbLedger);
  const fileBinding = validatePilotContext(fileContext, 'file', source.fileCohort);
  const writerBinding = validateEnrolledPilotLedger(source.dbLedger);
  const allowedWriters = [...writerBinding.writers].sort();
  assertReviewedWriters(allowedWriters);
  if (!isTrustedSeed(seedRef)) refusal('A genuine source seed is required', 'INVALID_SEED_PROVENANCE');
  const provenance = getSeedProvenance(seedRef);
  if (dbContext.terrariumId !== fileContext.terrariumId ||
      provenance.scope.terrariumId !== dbContext.terrariumId ||
      provenance.scope.epoch !== dbContext.epoch || provenance.dbPath !== dbBinding.dbPath ||
      canonicalJson(provenance.roots) !== canonicalJson(fileBinding.roots) ||
      canonicalJson(provenance.fileCursor.rootIncarnations) !== canonicalJson(fileBinding.incarnations)) {
    refusal('Seed and source contexts belong to different enrollments', 'SEED_PROVENANCE_MISMATCH');
  }
  const schemaDigest = computeSchemaDigest(dbBinding.db);
  const specDigest = getCanonicalSpecDataSha256();
  if (dbBinding.schemaDigest !== schemaDigest || dbBinding.specDigest !== specDigest ||
      provenance.dbCursor.schemaDigest !== schemaDigest || provenance.dbCursor.specDigest !== specDigest) {
    refusal('Seed/source contracts differ from independently expected contracts', 'SEED_PROVENANCE_MISMATCH');
  }
  const seedBytes = readSeed(path.join(provenance.stagingRoot, seedRef.rel_path), seedRef.size, seedRef.sha256);
  const seedData = require('./core-artifacts').parseStrict(seedBytes);
  validateTrustedSeedDescriptor(seedData);
  if (canonicalJson(seedData.dbCursor) !== canonicalJson(provenance.dbCursor) ||
      canonicalJson(seedData.fileCursor) !== canonicalJson(provenance.fileCursor) ||
      canonicalJson(seedData.scope) !== canonicalJson(provenance.scope)) {
    refusal('Seed readback does not match genuine capture provenance', 'SEED_PROVENANCE_MISMATCH');
  }
  return { ...computeSourceContractBindings({
    continuityEnabled: fileBinding.continuityEnabled === true,
    birthEnabled: fileBinding.birthEnabled === true,
    reservedPublication: fileBinding.reservedPublicationEnabled === true,
    recoveryEnabled: fileBinding.recoveryEnabled === true,
    authOutboxEnabled: fileBinding.authOutboxEnabled === true,
    careEnabled: fileBinding.careEnabled === true,
    lengthEnabled: fileBinding.lengthEnabled === true,
    lengthPreferenceEnabled: fileBinding.lengthPreferenceEnabled === true,
    weightPreferenceEnabled: fileBinding.weightPreferenceEnabled === true,
    careContinuityEnabled: fileBinding.careContinuityEnabled === true
  }),
    schemaDigest, specDigest, expectedSchemaFingerprint: expectedPilotFingerprintDigest(),
    allowedWriters, dbCursor: seedData.dbCursor, fileCursor: seedData.fileCursor,
    registry: fileContext.registry, workflowEnvelope: dbContext.workflowEnvelope || null };
}

function validateBoundSource({ source, enrollment }) {
  assertSourceContractBindings(enrollment);
  if (!source?.dbLedger || !source?.fileCohort) refusal('Actual source ledger and cohort are required');
  const db = validateEnrolledPilotLedger(source.dbLedger, {
    expectedPath: enrollment.dbPath, expectedEpoch: enrollment.epoch
  });
  const files = validateEnrolledPilotCohort(source.fileCohort, {
    expectedRoots: enrollment.roots, expectedJournalRoot: enrollment.journalRoot,
    expectedIncarnations: enrollment.rootIncarnations
  });
  if (Boolean(files.continuityEnabled) !== enrollment.enabledCohorts.includes('continuity_merge')) {
    refusal('Actual file cohorts differ from signed continuity enablement', 'SOURCE_CONTRACT_MISMATCH');
  }
  if (Boolean(files.birthEnabled) !== enrollment.enabledCohorts.includes('observation_birth')) {
    refusal('Actual file cohorts differ from signed birth enablement', 'SOURCE_CONTRACT_MISMATCH');
  }
  if (Boolean(files.reservedPublication) !== enrollment.enabledCohorts.includes('continuity_reserved_publish')) {
    refusal('Actual file cohorts differ from signed reserved publication enablement', 'SOURCE_CONTRACT_MISMATCH');
  }
  const isEnrolledRecovery = enrollment.contractVersion === 5 ||
    (typeof enrollment.writerEnvelope === 'string' && enrollment.writerEnvelope.includes('-recovery-v5'));
  if (Boolean(files.recoveryEnabled) !== isEnrolledRecovery) {
    refusal('Actual file cohorts differ from signed recovery enablement', 'SOURCE_CONTRACT_MISMATCH');
  }
  if (Boolean(files.authOutboxEnabled) !== (enrollment.contractVersion === 6)) refusal('Actual auth cohort differs from signed enablement', 'SOURCE_CONTRACT_MISMATCH');
  if (Boolean(files.careEnabled) !== enrollment.enabledCohorts.includes('care_append')) {
    refusal('Actual care cohort differs from signed enablement', 'SOURCE_CONTRACT_MISMATCH');
  }
  if (Boolean(files.lengthEnabled) !== enrollment.enabledCohorts.includes('care_length_append')) {
    refusal('Actual length cohort differs from signed enablement', 'SOURCE_CONTRACT_MISMATCH');
  }
  if (Boolean(files.lengthPreferenceEnabled) !== enrollment.enabledCohorts.includes('care_preference_replace')) {
    refusal('Actual preference cohort differs from signed enablement', 'SOURCE_CONTRACT_MISMATCH');
  }
  if (Boolean(files.weightPreferenceEnabled) !== enrollment.enabledCohorts.includes('care_weight_unit_preference_replace')) {
    refusal('Actual weight preference cohort differs from signed enablement', 'SOURCE_CONTRACT_MISMATCH');
  }
  if (Boolean(files.careContinuityEnabled) !== (enrollment.careContinuityEnabled === true)) {
    refusal('Actual care-continuity opt-in differs from signed enablement', 'SOURCE_CONTRACT_MISMATCH');
  }
  assertReviewedWriters(enrollment.allowedWriters);
  if (canonicalJson([...db.writers].sort()) !== canonicalJson(enrollment.allowedWriters)) {
    refusal('Actual ledger writers differ from the signed reviewed inventory', 'SOURCE_CONTRACT_MISMATCH');
  }
  if ((source.dbPath && source.dbPath !== enrollment.dbPath) ||
      (source.journalRoot && source.journalRoot !== enrollment.journalRoot)) refusal('Explicit source path relabelling is forbidden');
  if (files.terrariumId !== enrollment.terrariumId || db.epoch !== enrollment.epoch) {
    refusal('Actual source terrarium/epoch differs from enrollment');
  }
  return { db, files };
}

function validateReboundSources({ dbContext, fileContext, seedRef, source, enrollment }) {
  validateBoundSource({ source, enrollment });
  const db = validatePilotContext(dbContext, 'db', source.dbLedger);
  const files = validatePilotContext(fileContext, 'file', source.fileCohort);
  if (seedRef.sha256 !== enrollment.seed.sha256) refusal('Rebinding seed differs from enrollment', 'SEED_COMMITMENT_MISMATCH');
  if (!isTrustedSeed(seedRef)) refusal('Rebinding requires a genuine seed capability', 'INVALID_SEED_PROVENANCE');
  const seed = getSeedProvenance(seedRef);
  if (dbContext.terrariumId !== enrollment.terrariumId || fileContext.terrariumId !== enrollment.terrariumId ||
      db.dbPath !== enrollment.dbPath || db.epoch !== enrollment.epoch ||
      canonicalJson(files.roots) !== canonicalJson(enrollment.roots) ||
      files.journalRoot !== enrollment.journalRoot ||
      canonicalJson(files.incarnations) !== canonicalJson(enrollment.rootIncarnations) ||
      seed.dbPath !== enrollment.dbPath || canonicalJson(seed.roots) !== canonicalJson(enrollment.roots) ||
      seed.scope.epoch !== enrollment.epoch || seed.scope.terrariumId !== enrollment.terrariumId ||
      db.schemaDigest !== enrollment.schemaDigest || db.specDigest !== enrollment.specDigest) {
    refusal('Fresh capability identity differs from authenticated enrollment');
  }
}

module.exports = { validateEnrollmentSources, validateBoundSource, validateReboundSources };
