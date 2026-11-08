'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { canonicalJson } = require('./db-projection');
const { CARE_WEIGHT_WORKFLOWS } = require('./pilot-care-policy');
const { LENGTH_WORKFLOWS } = require('./pilot-length-policy');

const CONTRACT_FILES = Object.freeze({
  projection: ['../../../lib/sensor-authority-dla/spec.json', '../../../lib/sensor-authority-dla/codec.js',
    '../../../lib/sensor-authority-dla/source-spec.js', 'db-projection.js', 'file-jsonl.js', 'pilot-file-records.js',
    'pilot-preference-family.js', 'pilot-preference-policy-core.js', 'pilot-preference-wire-core.js',
    'pilot-length-preference-policy.js', 'pilot-length-preference-wire.js',
    '../../../lib/resident-length-values.js', '../../../lib/resident-weight-values.js',
    '../../../lib/resident-measurement-core.js', '../../../lib/occupancy-authority.js', '../../../lib/bioactive.js',
    '../../../lib/backup-export-line-filter.js', '../../../lib/behavior-stats.js', '../../../lib/resident-observation.js'],
  ledger: ['pilot-ledger.js', 'pilot-ledger-sql.js', 'pilot-file-records.js',
    'pilot-file-journal.js', 'pilot-file-checkpoints.js',
    'pilot-preference-family.js', 'pilot-preference-policy-core.js', 'pilot-preference-wire-core.js',
    'pilot-length-preference-policy.js', 'pilot-length-preference-wire.js',
    '../../../lib/resident-length-values.js', '../../../lib/resident-weight-values.js',
    '../../../lib/resident-measurement-core.js', '../../../lib/occupancy-authority.js', '../../../lib/bioactive.js'],
  writers: ['pilot-db-workflows.js', 'pilot-file-obs.js', 'pilot-file-profile.js',
    '../../../lib/observation-log-store.js', '../../../lib/observation-lock.js',
    '../../../lib/services/resident-profile-authority.js', '../../../lib/services/sensor-authority.js',
    '../../../lib/sensor-authority-history-reader.js',
    '../../../lib/sensor-logical-purpose-domain.js', '../../../lib/sensor-logical-series-domain.js',
    '../../../lib/sensor-assignment-domain.js', '../../../lib/services/sensor-assignment-machine.js']
});
// Signed inventory covers the native weight and length append implementations and
// every source contract that can affect their portable file custody.
const CARE_FILES = Object.freeze(['pilot-care-policy.js', 'pilot-care-projection.js', 'pilot-care-wire.js',
  'pilot-care-append-wire-core.js', 'pilot-care-operation-ids.js',
  'pilot-file-records.js', 'pilot-control-wire.js', 'core-file-fold.js',
  'pilot-file-care-operation.js', 'pilot-care-authority-protocol.js', 'pilot-care-cadence.js', 'pilot-care-custody.js',
  'core-artifacts.js', 'contracts.js', 'core-table-fold.js', 'file-path-security.js', 'file-admission.js',
  'pilot-schema.js', 'pilot-ledger.js', 'pilot-component-verify.js', 'pilot-component-bootstrap-tokens.js',
  'pilot-care-preference-history.js', 'pilot-care-preference-records.js', 'pilot-care-preference-custody.js',
  'pilot-care-preference-resolver.js',
  'pilot-preference-family.js', 'pilot-preference-policy-core.js', 'pilot-preference-wire-core.js',
  'pilot-length-preference-policy.js', 'pilot-weight-preference-policy.js', 'pilot-weight-preference-wire.js',
  'pilot-weight-preference-contract.js', 'pilot-care-authority-bindings.js',
  'pilot-component-preference-execution.js', 'pilot-file-weight-preference-journal.js', 'pilot-weight-preference-fixtures.js',
  'pilot-care-preference-records.js', 'pilot-care-preference-custody.js', 'pilot-care-preference-history.js',
  'pilot-care-preference-resolver.js', 'pilot-component-authority-preferences.js',
  'pilot-file-cohort-preference.js', 'pilot-file-cohort.js', 'pilot-file-cohort-members.js',
  'pilot-file-records.js', 'pilot-file-checkpoints.js', 'pilot-context.js', 'pilot-source-allocation.js',
  'pilot-component-authority.js', 'pilot-component-authority-allocations.js', 'pilot-component-authority-session.js',
  'pilot-component-authority-proof.js', 'pilot-component-authority-files.js', 'pilot-component-seed.js',
  'pilot-component-seed-files.js', 'pilot-component-stage.js', 'pilot-component-verify.js',
  'pilot-component-bootstrap.js', 'pilot-component-bootstrap-verify.js', 'pilot-component-bootstrap-fold.js',
  'pilot-component-handoff-validation.js', 'pilot-control-wire.js', 'core-file-fold.js',
  'pilot-comparison-bridge.js', 'reconstruct.js', 'restore-child.js',
  '../../../lib/resident-length-values.js', '../../../lib/bioactive.js',
  'pilot-care-authority-preference-operations.js',
  'pilot-component-authority-proof.js',
  'pilot-file-cohort-care-entries.js',
  'pilot-file-cohort-members.js',
  'pilot-file-cohort-preference.js', 'pilot-file-cohort-workflow-gates.js', 'pilot-component-authority-session.js',
  'pilot-care-history.js', 'pilot-care-baseline-lock.js', 'pilot-file-care.js', 'pilot-care-native-io.js', 'pilot-file-care-journal.js',
  'file-journal.js',
  'pilot-care-fs-adapter.js', 'pilot-care-worker.js', 'pilot-component-bootstrap-care.js',
  'pilot-care-fixtures.js', 'pilot-db-fixtures.js', 'pilot-file-terrarium-baseline.js', 'pilot-file-fixtures.js', 'pilot-file-profile-service.js',
  'pilot-file-cohort.js', 'pilot-file-cohort-serialization.js', 'pilot-file-care-execution-seam.js', 'pilot-component-care-consumers.js',
  'pilot-file-recovery.js', 'pilot-file-obs.js', 'pilot-file-reopen.js', 'pilot-file-continuity-operation.js',
  'pilot-file-observation-operation.js', 'pilot-file-reservation-operation.js', 'pilot-file-profile.js',
  'pilot-file-cost-counters.js', 'pilot-file-registry.js', 'pilot-file-observation-birth.js',
   'pilot-component-care-authority-entries.js',
  'pilot-file-registry.js', 'pilot-file-security.js', 'pilot-file-proof.js',
  'pilot-context.js', 'pilot-source-allocation.js', 'pilot-component-authority-caps.js',
  'pilot-component-authority-crypto.js', 'pilot-component-authority.js', 'pilot-component-authority-allocations.js',
  'pilot-component-authority-instances.js', 'pilot-component-authority-store.js',
  'pilot-component-authority-schema.js', 'pilot-component-authority-reserved.js', 'pilot-auth-validation.js',
  'pilot-component-authority-continuity-bridge.js', 'pilot-component-authority-continuity.js',
  'pilot-file-continuity.js', 'file-continuity.js', 'pilot-file-continuity-reserved.js',
  'pilot-component-authority-birth.js', 'pilot-component-authority-birth-bridge.js',
  'pilot-component-authority-recovery.js', 'pilot-auth-recovery-authorization.js', 'pilot-auth-authority-protocol.js',
  'pilot-component-bootstrap-continuity.js', 'pilot-component-bootstrap-birth.js',
  'pilot-auth-custody.js', 'pilot-auth-factory.js', 'pilot-auth-recovery.js', 'pilot-auth-source-binding.js',
  'pilot-component-authority-contract.js',
  'file-errors.js', 'pilot-file-continuity-noops.js', 'pilot-file-continuity.js',
  'pilot-component-authority-process.js', 'pilot-file-observation-cadence.js',
  'pilot-component-authority-preferences.js', 'pilot-file-length-preference.js', 'pilot-file-length-preference-journal.js',
  'pilot-length-preference-process-faults.js',
  'pilot-component-authority-source.js', 'pilot-component-authority-files.js',
  'pilot-component-seed.js', 'pilot-component-seed-files.js', 'pilot-component-cut.js',
  'pilot-component-stage.js', 'pilot-component-verify.js', 'pilot-component-bootstrap.js',
  'pilot-component-base-cache.js',
  'pilot-component-bootstrap-verify.js', 'pilot-component-bootstrap-fold.js',
  'pilot-component-handoff-validation.js', 'pilot-component-bootstrap-worker.js',
  'pilot-component-bootstrap-worker-comparison.js',
  'pilot-comparison-bridge.js', 'pilot-control-oracle.js', 'oracle.js', 'pilot-comparison-report.js',
  'pilot-control-runner.js', 'pilot-comparison-runner.js',
  'pilot-cost-fixtures.js', 'transport.js', 'restore-child.js', 'pilot-control-meter.js', 'pilot-control-binding.js',
  'pilot-costs.js', 'pilot-cost-trace.js', 'pilot-cost-guards.js', 'qualification-meter.js',
  'qualification-instrumented.js', 'qualification-trace-stream.js', 'qualification-analysis-result.js',
  'qualification-source-provenance.js', '../../../tests/helpers/dla-fixture.js',
  '../bw-c20-synthetic-evaluation/fixtures.js', '../../../lib/sensor-authority-store-v10.js',
  '../../../lib/sensor-authority-canonical.js', 'pilot-control-adapter.js',
  '../../../lib/resident-profile-schema.js',
  '../../../lib/resident-care-anchor.js', '../../../lib/resident-care-storage.js',
  '../../../lib/resident-weight-ledger.js', '../../../lib/resident-weight-values.js',
  '../../../lib/resident-weight-storage.js', '../../../lib/resident-weight-snapshot-cache.js',
  '../../../lib/resident-measurement-core.js', '../../../lib/resident-care-scope.js',
   '../../../lib/services/resident-weights.js', '../../../lib/services/resident-lifecycle.js',
   'pilot-care-source-bindings.js', 'pilot-care-append-custody.js',
   '../../../lib/occupancy-authority.js', '../../../lib/resident-lifecycle.js',
  '../../../lib/occupancy-persistence.js', '../../../lib/atomic-write.js',
  '../../../lib/fs-mutation-lock.js', '../../../lib/restore-jobs.js',
  '../../../lib/keeper-continuity-schema.js', '../../../lib/services/keeper-continuity.js',
  '../bw-c20-synthetic-evaluation/engines.js',
  '../bw-c20-source-proof/engine-points.js']);
const LENGTH_FILES = Object.freeze([
  'pilot-length-policy.js', 'pilot-length-wire.js', 'pilot-length-native.js', 'pilot-length-fixtures.js',
  'pilot-preference-family.js', 'pilot-preference-policy-core.js', 'pilot-preference-wire-core.js',
  'pilot-length-preference-policy.js', 'pilot-length-preference-wire.js',
  '../../../lib/resident-weight-values.js', '../../../lib/resident-measurement-core.js',
  '../../../lib/occupancy-authority.js', '../../../lib/bioactive.js',
  'pilot-length-preference-fs-adapter.js', 'pilot-length-preference-fs-pins.js',
  'pilot-length-preference-native-io.js', 'pilot-file-length-preference.js', 'pilot-file-length-preference-journal.js',
  '../../../lib/resident-length-ledger.js', '../../../lib/resident-length-values.js',
  '../../../lib/services/resident-lengths.js'
]);
const PREFERENCE_FILES = Object.freeze([
  'pilot-length-preference-worker.js', 'pilot-care-preference-owner-phase.js'
]);
const WEIGHT_PREFERENCE_FILES = Object.freeze([
  'pilot-weight-preference-policy.js',
  'pilot-weight-preference-wire.js',
  'pilot-file-weight-preference.js',
  'pilot-weight-preference-fs-adapter.js',
  'pilot-weight-preference-fs-pins.js',
  'pilot-weight-preference-contract.js',
  'pilot-care-authority-bindings.js',
  'pilot-component-preference-execution.js',
  'pilot-file-weight-preference-journal.js'
]);
const CONTROL_ADAPTER_HELPERS = Object.freeze(['pilot-control-view-files.js', 'pilot-control-empty-media.js']);
const SHARED_L_DIRECT_FILES = Object.freeze([
  'pilot-length-native.js',
  'pilot-length-preference-fs-adapter.js',
  'pilot-length-preference-fs-pins.js',
  '../../../lib/services/resident-lengths.js',
  '../../../lib/resident-length-ledger.js'
]);
const SHARED_R_DIRECT_FILES = Object.freeze([
  'restoration-origin.js',
  '../bw-c20-synthetic-evaluation/source-oracle.js',
  '../bw-c20-synthetic-evaluation/baselines.js',
  '../../../lib/auth-data-protection.js',
  '../../../lib/sensor-authority-dla/archive-contract.js'
]);
const V11_WEIGHT_PREFERENCE_CLOSURE = Object.freeze([
  'pilot-care-continuity-authority.js', 'pilot-component-comparison-proof.js',
  'pilot-control-offline-comparison.js', 'pilot-control-comparison-binding.js',
  'pilot-control-comparison-record.js', 'oracle-restoration-compare.js', 'reconstruct-v11.js',
  'pilot-weight-preference-worker.js', 'pilot-weight-preference-process-evidence.js',
  'pilot-length-preference-native-io.js'
]);
const REVIEWED_WRITERS = Object.freeze(['assignment-domain', 'assignment-machine', 'sensor-authority', 'test-writer']);
const BASE_COHORTS = Object.freeze(['observation_append', 'profile_put', 'profile_delete']);
const CONTINUITY_FILES = Object.freeze(['pilot-file-continuity.js', 'file-continuity.js', 'pilot-control-wire.js',
  'pilot-file-records.js', 'core-file-fold.js', 'pilot-component-authority-proof.js',
  'pilot-component-bootstrap-fold.js',
  'pilot-file-cohort-preference.js', 'pilot-file-cohort-workflow-gates.js', 'pilot-file-cohort-care-entries.js',
  'pilot-file-cohort-members.js', 'pilot-component-authority-session.js', 'pilot-component-authority-crypto.js',
  'pilot-component-bootstrap-continuity.js', 'pilot-component-authority-continuity.js',
  'pilot-component-authority-continuity-bridge.js', 'pilot-file-continuity-operation.js', 'pilot-file-continuity-noops.js',
  'pilot-component-seed-files.js', 'pilot-component-bootstrap-verify.js', '../../../lib/services/keeper-continuity.js',
  '../../../lib/keeper-continuity-schema.js', '../../../lib/atomic-write.js', '../../../lib/fs-mutation-lock.js',
  '../../../lib/atomic-write-stream.js']);
const BIRTH_FILES = Object.freeze(['pilot-component-authority-birth.js', 'pilot-component-authority-birth-bridge.js',
  'pilot-file-cohort-preference.js', 'pilot-file-cohort-workflow-gates.js', 'pilot-file-cohort-care-entries.js',
  'pilot-file-cohort-members.js', 'pilot-component-authority-session.js', 'pilot-component-authority-crypto.js',
  'pilot-file-observation-cadence.js', 'pilot-file-observation-birth.js', 'pilot-component-bootstrap-birth.js',
  'pilot-file-observation-operation.js', 'pilot-file-obs.js', 'pilot-component-bootstrap-fold.js', 'pilot-control-wire.js',
  'pilot-file-records.js', 'core-file-fold.js', 'pilot-component-authority-proof.js',
  'pilot-file-cohort.js', 'pilot-file-registry.js', 'pilot-component-authority.js', 'pilot-component-authority-allocations.js', 'pilot-component-authority-caps.js',
  'pilot-component-authority-source.js', 'pilot-component-seed.js', 'pilot-component-stage.js',
  'pilot-component-bootstrap.js', 'pilot-component-bootstrap-verify.js', 'pilot-component-handoff-validation.js',
  'pilot-component-authority-files.js', 'pilot-source-allocation.js',
  '../../../lib/observation-lock.js', '../../../lib/observation-log-store.js']);
const RESERVED_FILES = Object.freeze(['pilot-file-continuity-reserved.js', 'pilot-component-authority-reserved.js',
  'pilot-file-cohort-preference.js', 'pilot-file-cohort-workflow-gates.js', 'pilot-file-cohort-care-entries.js',
  'pilot-file-cohort-members.js', 'pilot-component-authority-session.js', 'pilot-component-authority-crypto.js',
  'pilot-file-reservation-operation.js', 'pilot-file-cohort.js', 'pilot-context.js', 'pilot-component-authority.js',
  'pilot-component-authority-allocations.js', 'pilot-component-authority-caps.js', 'pilot-component-authority-source.js', 'pilot-component-seed.js',
  'pilot-component-stage.js', 'pilot-component-bootstrap.js', 'pilot-component-handoff-validation.js',
  'pilot-file-records.js', 'pilot-control-wire.js', 'pilot-component-authority-files.js',
  'pilot-file-continuity-writer.js', 'pilot-component-authority-recovery.js',
  'pilot-component-authority-recovery-seal.js', 'pilot-component-recovery-basis.js', 'pilot-recovery-source.js',
  'pilot-file-continuity-reserved-execution.js', 'pilot-reserved-completion.js', 'pilot-file-observation-cadence.js',
  'core-file-fold.js', 'pilot-component-bootstrap-fold.js',
  'file-journal.js', 'pilot-component-authority-process.js', 'pilot-component-authority-proof.js',
  'pilot-file-continuity.js', 'pilot-component-authority-continuity.js',
  'pilot-component-authority-continuity-bridge.js', '../../../lib/services/keeper-continuity.js',
  '../../../lib/keeper-continuity-schema.js', '../../../lib/atomic-write.js', '../../../lib/fs-mutation-lock.js',
  '../../../lib/atomic-write-stream.js']);
const AUTH_FILES = Object.freeze(['pilot-auth-outbox.js', 'pilot-auth-custody.js', 'pilot-auth-factory.js',
  'pilot-component-authority-session.js', 'pilot-component-authority-crypto.js',
  'pilot-auth-recovery.js', 'pilot-auth-source-binding.js', 'pilot-auth-recovery-authorization.js',
  'pilot-auth-authority-protocol.js', 'pilot-auth-validation.js', 'pilot-component-authority-instances.js',
  '../../../lib/owner-authority.js', '../../../lib/owner-authority-schema.js',
  '../../../lib/local-auth.js', '../../../lib/local-auth-store.js', '../../../lib/reauth-grants.js',
  '../../../lib/auth-audit.js', '../../../lib/auth-bootstrap.js', '../../../lib/auth-recovery.js',
  '../../../lib/authorization.js',
  '../../../lib/auth-v2/credential-cleanup.js', '../../../lib/auth-v2/auth-schema.js',
  '../../../lib/auth-v2/secure-auth-db.js', '../../../lib/auth-v2/runtime-ownership.js']);

function readCareContinuityFlag(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) return false;
  let descriptor;
  try { descriptor = Object.getOwnPropertyDescriptor(options, 'careContinuityEnabled'); }
  catch (_) { throw Object.assign(new Error('Care continuity opt-in is not inspectable'), { code: 'SOURCE_CONTRACT_MISMATCH' }); }
  if (!descriptor) return false;
  if (!Object.hasOwn(descriptor, 'value') || typeof descriptor.value !== 'boolean') {
    throw Object.assign(new Error('careContinuityEnabled must be an explicit boolean data property'), { code: 'SOURCE_CONTRACT_MISMATCH' });
  }
  return descriptor.value;
}

function assertReviewedWriters(writers) {
  if (!Array.isArray(writers) || !writers.length || !writers.includes('sensor-authority') ||
      new Set(writers).size !== writers.length || writers.some(writer => !REVIEWED_WRITERS.includes(writer))) {
    throw Object.assign(new Error('Ledger writers are outside the reviewed fixture envelope'), { code: 'SOURCE_CONTRACT_MISMATCH' });
  }
}

function readSourceContractOptions(options) {
  if (options === undefined) return Object.create(null);
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw Object.assign(new Error('Source contract options must be plain data'), { code: 'SOURCE_CONTRACT_MISMATCH' });
  }
  const values = Object.create(null);
  for (const name of ['continuityEnabled', 'birthEnabled', 'reservedPublication', 'recoveryEnabled',
    'authOutboxEnabled', 'careEnabled', 'lengthEnabled', 'lengthPreferenceEnabled', 'careContinuityEnabled', 'weightPreferenceEnabled']) {
    let descriptor;
    try { descriptor = Object.getOwnPropertyDescriptor(options, name); }
    catch (_) { throw Object.assign(new Error(`Source contract option ${name} is not inspectable`), { code: 'SOURCE_CONTRACT_MISMATCH' }); }
    if (!descriptor) continue;
    if (!Object.hasOwn(descriptor, 'value')) {
      throw Object.assign(new Error(`Source contract option ${name} must be a data property`), { code: 'SOURCE_CONTRACT_MISMATCH' });
    }
    values[name] = descriptor.value;
  }
  if (Object.hasOwn(values, 'careContinuityEnabled') && typeof values.careContinuityEnabled !== 'boolean') {
    throw Object.assign(new Error('careContinuityEnabled must be an explicit boolean'), { code: 'SOURCE_CONTRACT_MISMATCH' });
  }
  if (values.careContinuityEnabled === true) {
    require('./pilot-care-continuity-contract').assertCareContinuityOptions(options);
  }
  if (Object.hasOwn(values, 'weightPreferenceEnabled') && typeof values.weightPreferenceEnabled !== 'boolean') {
    throw Object.assign(new Error('weightPreferenceEnabled must be an explicit boolean'), { code: 'SOURCE_CONTRACT_MISMATCH' });
  }
  if (values.weightPreferenceEnabled === true) {
    require('./pilot-weight-preference-contract').assertWeightPreferenceOptions(options);
  }
  return values;
}

function sourceContractInventory({ continuityEnabled = false, birthEnabled = false, reservedPublication = false,
  recoveryEnabled = false, authOutboxEnabled = false, careEnabled = false, lengthEnabled = false,
  lengthPreferenceEnabled = false, careContinuityEnabled = false, weightPreferenceEnabled = false } = {}) {
  let contracts = CONTRACT_FILES;
  if (continuityEnabled) contracts = { ...contracts, continuity: CONTINUITY_FILES };
  if (birthEnabled) contracts = { ...contracts, birth: BIRTH_FILES };
  if (reservedPublication) contracts = { ...contracts, reserved: RESERVED_FILES };
  if (authOutboxEnabled) contracts = { ...contracts, auth: AUTH_FILES };
  if (careEnabled) contracts = { ...contracts,
    care: [...CARE_FILES, ...WEIGHT_PREFERENCE_FILES,
      ...(!careContinuityEnabled ? CONTROL_ADAPTER_HELPERS : []),
      ...(lengthEnabled ? LENGTH_FILES : []),
      ...(lengthPreferenceEnabled ? PREFERENCE_FILES : []),
      ...(weightPreferenceEnabled ? V11_WEIGHT_PREFERENCE_CLOSURE : []),
      ...((!lengthEnabled && !careContinuityEnabled) ? SHARED_L_DIRECT_FILES : []),
      ...(!careContinuityEnabled ? SHARED_R_DIRECT_FILES : []),
      ...(weightPreferenceEnabled ? ['pilot-care-preference-owner-phase.js'] : [])] };
  if (careContinuityEnabled) {
    const v10Closure = ['pilot-care-continuity-contract.js', 'pilot-care-continuity-authority.js',
      'pilot-care-continuity-lock.js', 'pilot-care-continuity-preflight.js',
      'pilot-care-continuity-worker.js', 'pilot-care-continuity-process-evidence.js',
      'pilot-control-comparison-binding.js', 'pilot-component-comparison-proof.js',
      'pilot-control-comparison-record.js', 'pilot-control-offline-comparison.js', 'oracle-restoration-compare.js',
      'pilot-control-view-files.js', 'pilot-control-empty-media.js', 'restoration-origin.js', 'reconstruct.js',
      '../bw-c20-synthetic-evaluation/source-oracle.js', '../bw-c20-synthetic-evaluation/baselines.js',
      '../../../lib/auth-data-protection.js', '../../../lib/sensor-authority-dla/archive-contract.js'];
    contracts = {
      ...contracts,
      care: [...contracts.care, ...v10Closure],
      continuity: [...contracts.continuity, ...v10Closure]
    };
  }
  // The eager suffix includes Snapshot-First B and its executable descendants.
  if (careEnabled) contracts = { ...contracts, care: [...contracts.care,
    ...require('./pilot-care-executable-source-suffix')] };
  return Object.freeze(Object.fromEntries(Object.entries(contracts).map(([kind, files]) =>
    [kind, Object.freeze([...new Set(files)])])));
}

function computeSourceContractBindings(options = {}, testIo = null) {
  if (testIo !== null && (process.env.NODE_ENV !== 'test' || !testIo ||
      Object.keys(testIo).join('\0') !== 'readSourceBytes' || typeof testIo.readSourceBytes !== 'function')) {
    throw Object.assign(new Error('Source contract test I/O is unavailable'), { code: 'SOURCE_CONTRACT_MISMATCH' });
  }
  const sourceOptions = readSourceContractOptions(options);
  const { continuityEnabled = false, birthEnabled = false, reservedPublication = false,
    recoveryEnabled = false, authOutboxEnabled = false, careEnabled = false, lengthEnabled = false,
    lengthPreferenceEnabled = false, careContinuityEnabled = false, weightPreferenceEnabled = false } = sourceOptions;
  if (weightPreferenceEnabled && !careEnabled) {
    throw Object.assign(new Error('weightPreferenceEnabled requires careEnabled'), { code: 'SOURCE_CONTRACT_MISMATCH' });
  }
  if (weightPreferenceEnabled && (lengthEnabled || lengthPreferenceEnabled || careContinuityEnabled ||
      continuityEnabled || birthEnabled || reservedPublication || recoveryEnabled || authOutboxEnabled)) {
    throw Object.assign(new Error('weightPreferenceEnabled cannot combine with length, continuity, birth, reserved, recovery or auth outbox'), {
      code: 'SOURCE_CONTRACT_MISMATCH'
    });
  }
  // V7 remains weight-only; length is a separate explicit v8 inventory requiring
  // care enablement. Other optional feature combinations fail before hashing.
  if (lengthPreferenceEnabled && (!careEnabled || !lengthEnabled)) {
    throw Object.assign(new Error('lengthPreferenceEnabled requires careEnabled and lengthEnabled'), { code: 'SOURCE_CONTRACT_MISMATCH' });
  }
  if (careEnabled && !weightPreferenceEnabled && (continuityEnabled && !careContinuityEnabled || birthEnabled || reservedPublication || recoveryEnabled || authOutboxEnabled) ||
      lengthEnabled && !careEnabled) {
    throw Object.assign(new Error('careEnabled cannot combine with continuity/birth/reserved/recovery/authOutbox'), { code: 'SOURCE_CONTRACT_MISMATCH' });
  }
  if (authOutboxEnabled && (!reservedPublication || !continuityEnabled)) {
    throw Object.assign(new Error('authOutboxEnabled requires continuityEnabled and reservedPublication'), { code: 'SOURCE_CONTRACT_MISMATCH' });
  }
  if (recoveryEnabled && (!reservedPublication || !continuityEnabled)) {
    throw Object.assign(new Error('recoveryEnabled requires continuityEnabled and reservedPublication'), { code: 'SOURCE_CONTRACT_MISMATCH' });
  }
  if (reservedPublication && !continuityEnabled) {
    throw Object.assign(new Error('continuity_reserved_publish requires continuityEnabled'), { code: 'SOURCE_CONTRACT_MISMATCH' });
  }
  const digests = {};
  const contracts = sourceContractInventory({ continuityEnabled, birthEnabled, reservedPublication,
    recoveryEnabled, authOutboxEnabled, careEnabled, lengthEnabled, lengthPreferenceEnabled, careContinuityEnabled, weightPreferenceEnabled });
  for (const [kind, files] of Object.entries(contracts)) {
    const hash = crypto.createHash('sha256');
    hash.update(`bw-c20-source-contract:${kind}:v1\n`);
    for (const relative of [...new Set(files)]) {
      const file = path.resolve(__dirname, relative);
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Source contract input is not a repository-owned file');
      const bytes = testIo ? testIo.readSourceBytes(relative, file) : fs.readFileSync(file);
      if (!Buffer.isBuffer(bytes)) throw Object.assign(new Error('Source contract test reader must return bytes'), {
        code: 'SOURCE_CONTRACT_MISMATCH'
      });
      const record = Buffer.from(canonicalJson({ path: relative, size: bytes.length }), 'utf8');
      const size = Buffer.alloc(8);
      size.writeBigUInt64BE(BigInt(record.length));
      hash.update(size).update(record).update(bytes);
    }
    digests[`${kind}ContractDigest`] = hash.digest('hex');
  }

  let contractVersion = 1;
  let writerEnvelope = 'native-research-sensor-authority-observation-profile-v1';
  let enabledCohorts = [...BASE_COHORTS];
  let careWorkflows = null;
  if (careEnabled) {
    contractVersion = weightPreferenceEnabled ? 11 : careContinuityEnabled ? 10 : lengthPreferenceEnabled ? 9 : lengthEnabled ? 8 : 7;
    writerEnvelope = weightPreferenceEnabled
      ? 'native-research-component-observation-profile-care-weight-unit-preference-v11'
      : careContinuityEnabled
        ? 'native-research-component-observation-profile-care-weight-length-preference-continuity-v10'
        : lengthPreferenceEnabled
          ? 'native-research-component-observation-profile-care-weight-length-preference-v9'
        : lengthEnabled ? 'native-research-component-observation-profile-care-weight-length-v8'
          : 'native-research-component-observation-profile-care-v7';
    enabledCohorts = [...BASE_COHORTS, 'care_append'];
    careWorkflows = weightPreferenceEnabled
      ? [...CARE_WEIGHT_WORKFLOWS, 'weight_unit_preference']
      : lengthEnabled
        ? [...CARE_WEIGHT_WORKFLOWS, ...LENGTH_WORKFLOWS, ...(lengthPreferenceEnabled ? ['length_preference'] : [])]
        : [...CARE_WEIGHT_WORKFLOWS];
    if (lengthEnabled) enabledCohorts.push('care_length_append');
    if (lengthPreferenceEnabled) enabledCohorts.push('care_preference_replace');
    if (weightPreferenceEnabled) enabledCohorts.push('care_weight_unit_preference_replace');
    if (careContinuityEnabled) enabledCohorts.push('continuity_merge');
  } else if (authOutboxEnabled) {
    contractVersion = 6;
    writerEnvelope = birthEnabled
      ? 'native-research-component-continuity-birth-auth-outbox-v6'
      : 'native-research-component-continuity-auth-outbox-v6';
    enabledCohorts = [...BASE_COHORTS, 'continuity_merge'];
    if (birthEnabled) enabledCohorts.push('observation_birth');
    enabledCohorts.push('continuity_reserved_publish');
    enabledCohorts.push('auth_outbox');
  } else if (recoveryEnabled) {
    contractVersion = 5;
    writerEnvelope = birthEnabled
      ? 'native-research-component-continuity-birth-reserved-recovery-v5'
      : 'native-research-component-continuity-reserved-recovery-v5';
    enabledCohorts = [...BASE_COHORTS, 'continuity_merge'];
    if (birthEnabled) enabledCohorts.push('observation_birth');
    enabledCohorts.push('continuity_reserved_publish');
  } else if (reservedPublication) {
    contractVersion = 4;
    writerEnvelope = birthEnabled
      ? 'native-research-component-continuity-birth-reserved-v4'
      : 'native-research-component-continuity-reserved-v4';
    enabledCohorts = [...BASE_COHORTS, 'continuity_merge'];
    if (birthEnabled) enabledCohorts.push('observation_birth');
    enabledCohorts.push('continuity_reserved_publish');
  } else if (birthEnabled) {
    contractVersion = 3;
    writerEnvelope = continuityEnabled ? 'native-research-component-continuity-birth-v3' : 'native-research-component-birth-v3';
    enabledCohorts = continuityEnabled ? [...BASE_COHORTS, 'continuity_merge', 'observation_birth'] : [...BASE_COHORTS, 'observation_birth'];
  } else if (continuityEnabled) {
    contractVersion = 2;
    writerEnvelope = 'native-research-component-continuity-v2';
    enabledCohorts = [...BASE_COHORTS, 'continuity_merge'];
  }

  const bindings = {
    contractVersion,
    writerEnvelope,
    enabledCohorts: Object.freeze(enabledCohorts),
    ...digests
  };
  // v1-v6 keep exact byte-shape; optional care tuples bind workflows.
  if (careWorkflows) bindings.careWorkflows = Object.freeze(careWorkflows);
  if (careContinuityEnabled) bindings.careContinuityEnabled = true;
  if (weightPreferenceEnabled) bindings.weightPreferenceEnabled = true;
  return Object.freeze(bindings);
}

function assertSourceContractBindings(enrollment, testIo = null) {
  if (!enrollment || !Array.isArray(enrollment.enabledCohorts)) {
    throw Object.assign(new Error('Source enrollment lacks the explicit cohort contract'), { code: 'SOURCE_CONTRACT_MISMATCH' });
  }
  const continuityEnabled = Array.isArray(enrollment.enabledCohorts) && enrollment.enabledCohorts.includes('continuity_merge');
  const birthEnabled = Boolean(Array.isArray(enrollment.enabledCohorts) && enrollment.enabledCohorts.includes('observation_birth'));
  const reservedPublication = Boolean(Array.isArray(enrollment.enabledCohorts) && enrollment.enabledCohorts.includes('continuity_reserved_publish'));
  const authOutboxEnabled = enrollment.contractVersion === 6 || Boolean(Array.isArray(enrollment.enabledCohorts) && enrollment.enabledCohorts.includes('auth_outbox'));
  const recoveryEnabled = enrollment.contractVersion === 5;
  // Care is inferred from either the version or the cohort, so a missing cohort
  // (or a stray cohort on an old version) is a contradiction, not silence.
  const weightPreferenceEnabled = enrollment.contractVersion === 11 &&
    require('./pilot-weight-preference-contract').isWeightPreferenceEnrollment(enrollment);
  const careContinuityEnabled = enrollment.contractVersion === 10 &&
    require('./pilot-care-continuity-contract').isCareContinuityEnrollment(enrollment);
  const careEnabled = [7, 8, 9, 10, 11].includes(enrollment.contractVersion) || enrollment.enabledCohorts.includes('care_append');
  const lengthEnabled = [8, 9, 10].includes(enrollment.contractVersion) || enrollment.enabledCohorts.includes('care_length_append');
  const lengthPreferenceEnabled = [9, 10].includes(enrollment.contractVersion) || enrollment.enabledCohorts.includes('care_preference_replace');
  if (!careEnabled && enrollment.careWorkflows !== undefined) {
    throw Object.assign(new Error('Care workflow inventory is present without care enablement'), { code: 'SOURCE_CONTRACT_MISMATCH' });
  }
  if (enrollment.contractVersion === 11 && !weightPreferenceEnabled) {
    throw Object.assign(new Error('Signed source enrollment is not the exact v11 weight-preference tuple'), { code: 'SOURCE_CONTRACT_MISMATCH' });
  }
  if (enrollment.contractVersion !== 11 && Object.hasOwn(enrollment, 'weightPreferenceEnabled')) {
    throw Object.assign(new Error('Legacy source enrollment cannot import weight-preference opt-in'), { code: 'SOURCE_CONTRACT_MISMATCH' });
  }
  if (enrollment.contractVersion === 10 && !careContinuityEnabled) {
    throw Object.assign(new Error('Signed source enrollment is not the exact v10 care-continuity tuple'), { code: 'SOURCE_CONTRACT_MISMATCH' });
  }
  if (enrollment.contractVersion !== 10 && Object.hasOwn(enrollment, 'careContinuityEnabled')) {
    throw Object.assign(new Error('Legacy source enrollment cannot import care-continuity opt-in'), { code: 'SOURCE_CONTRACT_MISMATCH' });
  }
  const expected = computeSourceContractBindings({ continuityEnabled, birthEnabled, reservedPublication, recoveryEnabled,
    authOutboxEnabled, careEnabled, lengthEnabled, lengthPreferenceEnabled, careContinuityEnabled, weightPreferenceEnabled }, testIo);
  if (authOutboxEnabled && (!enrollment.authSource || !enrollment.authSource.initialAllocation ||
      require('./pilot-component-cut').sha256Hex(canonicalJson(enrollment.authSource)) !== enrollment.authSourceDigest)) {
    throw Object.assign(new Error('V6 requires signed initial auth allocation custody'), { code: 'SOURCE_CONTRACT_MISMATCH' });
  }
  for (const [key, value] of Object.entries(expected)) {
    if (canonicalJson(enrollment[key]) !== canonicalJson(value)) {
      throw Object.assign(new Error(`Source contract mismatch: ${key}`), { code: 'SOURCE_CONTRACT_MISMATCH' });
    }
  }
  return expected;
}

module.exports = {
  computeSourceContractBindings,
  assertSourceContractBindings,
  assertReviewedWriters,
  sourceContractInventory,
  readCareContinuityFlag,
  readWeightPreferenceFlag: require('./pilot-weight-preference-contract').readWeightPreferenceFlag
};
