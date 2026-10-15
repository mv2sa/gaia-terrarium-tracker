'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { canonicalJson } = require('./db-projection');
const {
  DOMAIN_ENROLLMENT, DOMAIN_HANDOFF, signFramedAttestation, computeAttestationSha256
} = require('./pilot-component-authority-crypto');
const { createAuthorityCapabilityRegistry } = require('./pilot-component-authority-caps');
const {
  createAuthorityInstance, assertAuthorityInstance, getAuthorityInstanceIfOpen,
  createEnrollmentCap, assertEnrollmentCap, createAuthenticatedStateCap, assertAuthenticatedStateCap,
  createSessionCap, assertSessionCap, createAllocationBindingCap,
  createObservationOperationCap, assertObservationOperationCap,
  createReservationTicketCap, assertReservationTicketCap,
  getPrivateAllocationRecord
} = createAuthorityCapabilityRegistry();
const reservedMod = require('./pilot-component-authority-reserved');
const reservedProtocol = reservedMod.createReservedAuthorityProtocol({ assertAuthority: assertAuthorityInstance,
  assertSession: assertCurrentComponentSession, assertEnrollment: assertEnrollmentCap,
  createTicket: createReservationTicketCap, assertTicket: assertReservationTicketCap,
  assertAuthOperation: assertAuthReservedOperation });
const {
  safeFdRead, retainCandidateClosure,
  casCommitHead, casAcquireSessionFence, releaseSessionFence, verifySessionFence, readCurrentHead
} = require('./pilot-component-authority-store');
const {
  createSourceAllocationRecord, validateSourceAllocationRecord,
  validateOrdinarySourceAllocationMembers,
  assertOrdinaryAllocationFile,
  assertAuthenticatedAllocationFile: assertAuthAllocFileImpl,
  assertDisjointPaths
} = require('./pilot-source-allocation');
const {
  verifyCandidateChain, buildAuthenticatedProof,
  validateAuthenticatedRows, executeRebindEnrollment
} = require('./pilot-component-authority-proof');
const { validatePilotContext, isPilotContext } = require('./pilot-context');
const { isVerifiedCut, getVerifiedCutProvenance, getVerifiedCutSourceBinding } = require('./pilot-component-verify');
const { validateCandidateShape } = require('./pilot-component-cut');
const { validateEnrollmentSources, validateBoundSource, validateReboundSources } = require('./pilot-component-authority-source');
let preferenceAuthorityOps = null;
let componentSessionOps = null;
function getPreferenceAuthorityOps() {
  if (!preferenceAuthorityOps) throw new Error('Private length-preference authority is not initialized');
  return preferenceAuthorityOps;
}
function assertCurrentComponentSession(options = {}) {
  if (!componentSessionOps) throw new Error('Private component session operations are not initialized');
  return componentSessionOps.assertCurrentComponentSession(options);
}
function admitAuthorityAllocationScope(options = {}) {
  if (!componentSessionOps) throw new Error('Private component session operations are not initialized');
  return componentSessionOps.admitAuthorityAllocationScope(options);
}
componentSessionOps = require('./pilot-component-authority-session').createAuthoritySessionOps({
  assertAuthorityInstance, assertAuthenticatedStateCap, createSessionCap, assertSessionCap,
  casAcquireSessionFence, releaseSessionFence, verifySessionFence,
  assertBoundSource: options => validateBoundSource(options), validateSourceAllocationRecord,
  validateOrdinarySourceAllocationMembers,
  allocationScopeFor: options => require('./pilot-file-security').admitAuthorityAllocationScope(options),
  getPrivateAllocationRecord, assertOrdinaryAllocationFile,
  assertAllocationForState: options => assertAuthenticatedAllocationFile(options),
  careAuthorityProtocol, getPreferenceAuthorityOps, readAuthenticatedComponentState,
  buildAuthenticatedProof
});
const acquireComponentSession = (...args) => componentSessionOps.acquireComponentSession(...args);
const releaseComponentSession = (...args) => componentSessionOps.releaseComponentSession(...args);
const {
  captureSealedFileState, assertInitialObservationLineage,
  getGuardedObservationPaths, getCohortObservationPaths: getCohortObsPaths
} = require('./pilot-component-authority-files');
const { validateHandoffSource } = require('./pilot-component-handoff-validation');
const continuityBridge = require('./pilot-component-authority-continuity-bridge').createContinuityAuthorityBridge({
  assertAuthority: assertAuthorityInstance, assertSession: assertCurrentComponentSession
});
const birthBridge = require('./pilot-component-authority-birth-bridge').createBirthAuthorityBridge({
  assertAuthority: assertAuthorityInstance,
  assertSession: assertCurrentComponentSession,
  createOperationCap: createObservationOperationCap,
  assertOperationCap: assertObservationOperationCap
});
// Compose auth operations without exposing the private instance, DB, signing key, or custody mutators.
const authAuthorizations = require('./pilot-auth-recovery-authorization').createAuthorizationRegistry();
const authScopes = new WeakMap();
const authOwners = new WeakMap();
const allocationAuthorityOps = require('./pilot-component-authority-allocations').createAuthorityAllocationOps({
  assertAuthorityInstance, getPrivateAllocationRecord, createAllocationBindingCap,
  validateSourceAllocationRecord, assertAllocationFileRaw: assertAuthAllocFileImpl, authScopes,
  validateOrdinaryAllocationMembers: validateOrdinarySourceAllocationMembers,
  assertOrdinaryAllocationFile,
  validatePreferenceAllocation: options => getPreferenceAuthorityOps().validatePreferenceAllocation(options),
  assertPreferenceAllocationFile: options => getPreferenceAuthorityOps().assertAuthenticatedPreferenceFile(options),
  parseStrict: value => require('./core-artifacts').parseStrict(value),
  validateAuthCustody: (inst, enrollment, options) => require('./pilot-auth-validation').validateAuthCustody(inst, enrollment, options),
  validateCompletedBornAllocations: inst => require('./pilot-component-authority-birth').validateCompletedBornAllocations(inst),
  readContinuityAllocation: (inst, filePath) => require('./pilot-component-authority-continuity').readContinuityAllocation(inst, filePath),
  readReservedWitnessAllocation: (inst, filePath) => reservedMod.readWitnessAllocation(inst, filePath),
  readBornAllocation: (inst, filePath) => require('./pilot-component-authority-birth').readBornAllocation(inst, filePath)
});
const { validateSourceAllocations, assertAuthenticatedAllocationFile } = allocationAuthorityOps;
function assertAuthReservedOperation(enrollment, proof) {
  const enrolled = assertEnrollmentCap(enrollment);
  if (enrolled.payload.contractVersion !== 6) return;
  const scope = authScopes.get(enrollment);
  if (!scope) throw Object.assign(new Error('Native auth ownership is required'), { code: 'REFUSED_AUTH_OPERATION_BINDING' });
  const { pending, state } = scope.validate();
  if (!pending || pending.transactionId !== proof.transactionId ||
      canonicalJson(pending.fiveFieldEvent) !== canonicalJson(proof.event)) {
    throw Object.assign(new Error('Continuity operation differs from admitted auth request'), { code: 'REFUSED_AUTH_OPERATION_BINDING' });
  }
  if (proof.phase.startsWith('PUBLISH') || ['NATIVE_VERIFIED', 'COMPLETE'].includes(proof.phase)) {
    const op = require('./pilot-auth-validation').assertNativeAuthOperation(pending, state);
    if (op.audit_events.some(event => !op.audit_published_event_ids.includes(event.eventId))) throw new Error('Native auth audit acknowledgment must precede publication');
  }
}
function assertAuthSourceReady(cohort) {
  const owner = authOwners.get(cohort);
  if (!owner) return;
  const inst = assertAuthorityInstance(owner.authority), enrolled = assertEnrollmentCap(owner.enrollment);
  require('./pilot-auth-validation').validateAuthCustody(inst, enrolled.payload);
}
let authProtocol;
function authAuthorityProtocol() {
  if (!authProtocol) authProtocol = require('./pilot-auth-authority-protocol').createAuthAuthorityProtocol({
    assertAuthorityInstance,
    assertEnrollmentCap, validatePilotContext, assertCurrentComponentSession,
    authorizations: authAuthorizations,
    registerScope(enrollment, scope) {
      if (authScopes.has(enrollment)) throw new Error('Auth enrollment scope already active');
      authScopes.set(enrollment, scope);
      return () => authScopes.delete(enrollment);
    },
    openReservedContinuityRecovery: (...args) => getRecoveryProtocol().openReservedContinuityRecovery(...args),
    openPinnedFixtureAuthority
  });
  return authProtocol;
}

const { provisionFixtureAuthority, openPinnedFixtureAuthority } = require('./pilot-component-authority-instances')
  .createAuthorityInstances({ createAuthorityInstance, assertAuthorityInstance, getAuthorityInstanceIfOpen });

// Keep the sole care operation registry and protocol private to this authority closure.
const careOperationRegistry = require('./pilot-file-care-operation').createCareOperationRegistry();
let careProtocol = null;
function careAuthorityProtocol() {
  if (!careProtocol) {
    careProtocol = require('./pilot-care-authority-protocol').createCareAuthorityProtocol({
      assertAuthorityInstance, assertEnrollmentCap, getPrivateAllocationRecord,
      operations: careOperationRegistry,
      assertCurrentComponentSession,
       assertPreferenceAllocation: (binding, ownerCap = null) => ownerCap
          ? getPreferenceAuthorityOps().assertOwnerPhase(ownerCap)
          : getPreferenceAuthorityOps().assertBoundAllocation(binding),
       assertPreferenceIdAvailable: (binding, operationId) =>
         getPreferenceAuthorityOps().assertPreferenceOperationIdAvailable(binding, operationId),
       assertCohortTicket: (...args) => require('./pilot-file-cohort').assertCohortTicket(...args),
       assertContinuityOperationIdAvailable: (...args) => continuityBridge.assertOperationIdAvailable(...args)
     });
  }
  return careProtocol;
}
const isCareCohortBound = cohort => Boolean(careProtocol && careProtocol.hasBinding(cohort));
const careOperationIdAuthorityApi = require('./pilot-care-operation-ids').createAuthorityApi({
  isBound: isCareCohortBound, protocol: careAuthorityProtocol,
  requiresBinding: cohort => require('./pilot-file-cohort').getEnrolledPilotCohort(cohort)?.careContinuityEnabled === true
});

const careConsumers = require('./pilot-component-care-authority-entries').createAuthorityCareConsumers({
  isBound: isCareCohortBound,
  careAuthorityProtocol,
  assertAuthorityInstance,
  assertEnrollmentCap,
  getCohortObservationPaths: cohort => getCohortObsPaths(cohort, birthBridge.observationPaths(cohort)),
  openPinnedFixtureAuthority,
  readAuthenticatedComponentState,
  readAuthenticatedProof,
  validateSourceAllocations,
  admitAuthorityAllocationScope,
  bootstrapCareColdCore: (options, admission, authority, fileCohort) => require('./pilot-component-bootstrap')
    .bootstrapCareColdComponent(options, { authority, fileCohort, careReadAdmission: admission })
});
const {
  assertCareReadAdmission, assertCareSeedMatchesLiveSource, assertCareSettled
} = careConsumers;
const assertCareHandoffReadAdmission = careConsumers.assertCareHandoffReadAdmission;
const attachCareCohortSerialization = careConsumers.registerCohortSerialization;
preferenceAuthorityOps = require('./pilot-component-authority-preferences').createComponentAuthorityPreferences({
  assertAuthorityInstance, assertEnrollmentCap, assertAuthenticatedStateCap, assertSessionCap, getPrivateAllocationRecord,
  createSourceAllocationRecord, validateOrdinarySourceAllocationMembers,
  getSeedProvenance: seedRef => require('./pilot-component-seed').getSeedProvenance(seedRef),
  createCareScope: (...args) => require('./pilot-component-bootstrap-care').createCareScope(...args),
  careAuthorityProtocol, validatePilotContext, assertCurrentComponentSession
});
function assertAuthenticatedSessionAllocationFile({ authority, session, filePath } = {}) {
  return componentSessionOps.assertAuthenticatedSessionAllocationFile({ authority, session, filePath });
}
function enrollComponentSources(options = {}) {
  const inst = assertAuthorityInstance(options.authority);
  const careEnabled = options.fileContext?.careEnabled === true;
  if (careEnabled) {
    assertCareSeedMatchesLiveSource({
      fileContext: options.fileContext, seedRef: options.seedRef,
      cohort: options.source?.fileCohort, admission: options.careReadAdmission,
      readScope: options.careReadScope
    });
  }
  if (options.fileContext?.birthEnabled) {
    const binding = validatePilotContext(options.fileContext, 'file', options.source?.fileCohort);
    require('./pilot-file-observation-cadence').assertObservationCadence(options.observationCadence, binding,
      getCohortObsPaths(options.source.fileCohort, birthBridge.observationPaths(options.source.fileCohort)));
  }
  if (options.fileContext?.continuityEnabled) {
    require('./pilot-component-bootstrap-continuity').assertContinuityCadence(options.continuity, options.fileContext.roots);
  }
  let preferencePreparation = null;
  const lengthPreferenceEnabled = options.fileContext?.lengthPreferenceEnabled === true;
  const weightPreferenceEnabled = options.fileContext?.weightPreferenceEnabled === true;
  if (lengthPreferenceEnabled || weightPreferenceEnabled) {
    if (!careEnabled || lengthPreferenceEnabled && options.fileContext.lengthEnabled !== true ||
        weightPreferenceEnabled && (options.fileContext.lengthEnabled === true || lengthPreferenceEnabled)) {
      throw Object.assign(new Error('Preference genesis options are not the exact enabled family tuple'), { code: 'SOURCE_CONTRACT_MISMATCH' });
    }
    assertCareReadAdmission(options.careReadAdmission, options.source?.fileCohort, 'enroll', options.careReadScope);
    const sourceDb = validatePilotContext(options.dbContext, 'db', options.source?.dbLedger).db;
    if (sourceDb.inTransaction || inst.db.inTransaction) {
      throw Object.assign(new Error('Preference genesis preparation requires idle source and authority databases'), {
        code: sourceDb.inTransaction ? 'SOURCE_TRANSACTION_ACTIVE' : 'AUTHORITY_TRANSACTION_ACTIVE'
      });
    }
    validateEnrollmentSources({
      dbContext: options.dbContext, fileContext: options.fileContext, seedRef: options.seedRef,
      source: options.source, readSeed: safeFdRead
    });
    if (inst.db.prepare('SELECT 1 FROM authority_enrollments LIMIT 1').get() || readCurrentHead(inst.db)) {
      throw Object.assign(new Error('This bounded authority already owns a source enrollment'), { code: 'AUTHORITY_ALREADY_ENROLLED' });
    }
    preferencePreparation = getPreferenceAuthorityOps().prepareGenesis({
      authority: options.authority, dbContext: options.dbContext, fileContext: options.fileContext,
      seedRef: options.seedRef, source: options.source, cohort: options.source?.fileCohort
    });
  }
  if (careEnabled) {
    const sourceDb = validatePilotContext(options.dbContext, 'db', options.source?.dbLedger).db;
    if (sourceDb.inTransaction) {
      throw Object.assign(new Error('Care enrollment requires an idle source database before filesystem cadence'), {
        code: 'SOURCE_TRANSACTION_ACTIVE'
      });
    }
    sourceDb.exec('BEGIN DEFERRED');
    try {
        return inst.db.transaction(() => enrollLockedComponentSources({ ...options, preferencePreparation })).immediate();
    } finally {
      if (sourceDb.inTransaction) sourceDb.exec('ROLLBACK');
    }
  }
  return inst.db.transaction(() => enrollLockedComponentSources({ ...options, preferencePreparation })).immediate();
}
function enrollLockedComponentSources({ authority, dbContext, fileContext, seedRef, source = null, authSource = null,
  careReadAdmission = null, careReadScope = null, preferencePreparation = null } = {}) {
  const inst = assertAuthorityInstance(authority);
  if (!dbContext || !isPilotContext(dbContext) || dbContext.kind !== 'db') {
    throw Object.assign(new Error('Approved enrolled pilot dbContext is required'), { code: 'INVALID_DB_CONTEXT' });
  }
  if (!fileContext || !isPilotContext(fileContext) || fileContext.kind !== 'file') {
    throw Object.assign(new Error('Approved enrolled pilot fileContext is required'), { code: 'INVALID_FILE_CONTEXT' });
  }
  if (dbContext.terrariumId !== fileContext.terrariumId) {
    throw Object.assign(new Error(`Context terrarium mismatch: DB has ${dbContext.terrariumId}, file has ${fileContext.terrariumId}`), { code: 'TERRARIUM_MISMATCH' });
  }

  if (fileContext.careEnabled === true) {
    // Revalidate the active read ticket; cadence locks are borrowed, never acquired here.
    assertCareReadAdmission(careReadAdmission, source?.fileCohort, 'enroll', careReadScope);
  }

  const sourceContracts = validateEnrollmentSources({ dbContext, fileContext, seedRef, source, readSeed: safeFdRead });
  if (sourceContracts.enabledCohorts.includes('care_length_append')) {
    require('./pilot-care-operation-ids').assertDistinctCareSeedProjections({
      projections: require('./pilot-component-seed').getSeedProvenance(seedRef)?.projections,
      terrariumId: dbContext.terrariumId,
      costs: require('./pilot-file-cohort').getEnrolledPilotCohort(source.fileCohort)?.costCounters?.careCustody
    });
  }
  if (sourceContracts.contractVersion === 6) {
    if (!authSource) throw Object.assign(new Error('V6 requires genuine initial auth custody'), { code: 'SOURCE_CONTRACT_MISMATCH' });
    require('./pilot-auth-custody').assertDisjointAuthPaths(authSource.authFilePath,
      { ...fileContext.roots, authority: inst.authorityRoot, journal: fileContext.journalRoot,
        database: path.dirname(dbContext.dbPath) }, require('./pilot-component-seed').getSeedProvenance(seedRef).stagingRoot);
  }

  const existingRow = inst.db.prepare(
    'SELECT terrarium_id FROM authority_enrollments WHERE terrarium_id = ?'
  ).get(dbContext.terrariumId);
  if (existingRow) {
    const err = new Error(`Terrarium ${dbContext.terrariumId} already enrolled in this authority`);
    err.code = 'TERRARIUM_ALREADY_ENROLLED';
    throw err;
  }
  if (inst.db.prepare('SELECT 1 FROM authority_enrollments LIMIT 1').get() || readCurrentHead(inst.db)) {
    throw Object.assign(new Error('This bounded authority already owns a source enrollment'), { code: 'AUTHORITY_ALREADY_ENROLLED' });
  }

  const lengthPreferenceEnabled = sourceContracts.contractVersion === 9 ||
    sourceContracts.contractVersion === 10 && sourceContracts.careContinuityEnabled === true;
  const weightPreferenceEnabled = sourceContracts.contractVersion === 11 && sourceContracts.weightPreferenceEnabled === true;
  const allocationRecord = lengthPreferenceEnabled || weightPreferenceEnabled
    ? getPreferenceAuthorityOps().allocationRecordForEnrollment(preferencePreparation)
    : createSourceAllocationRecord({ authorityRoot: inst.authorityRoot, dbContext, fileContext, seedRef });

  const allocDigest = computeAttestationSha256(DOMAIN_ENROLLMENT, allocationRecord);

  const enrollmentPayload = {
    format: 'bw-c20-authority-enrollment',
    version: 1,
    authorityId: inst.authorityId,
    keyId: inst.keyId,
    terrariumId: dbContext.terrariumId,
    epoch: dbContext.epoch,
    dbPath: dbContext.dbPath,
    dbDev: allocationRecord.db.dev,
    dbIno: allocationRecord.db.ino,
    roots: { ...fileContext.roots },
    journalRoot: fileContext.journalRoot,
    rootIncarnations: { ...fileContext.incarnations },
    ...sourceContracts,
    seed: {
      rel_path: seedRef.rel_path,
      size: seedRef.size,
      sha256: seedRef.sha256,
      role: seedRef.role
    },
    allocationCommitmentSha256: allocDigest,
    initialFileState: captureSealedFileState({
      fileCohort: source.fileCohort, allocationRecord,
      careReadAdmission: sourceContracts.enabledCohorts.includes('care_append') ? careReadAdmission : null,
      sourceLedger: source.dbLedger,
      preferencePreparation
    }),
    enrolledAtMs: allocationRecord.enrolledAtMs
  };

  if (sourceContracts.contractVersion === 6) require('./pilot-auth-source-binding').applyAuthSourceBinding(enrollmentPayload, authSource, inst);

  const signature = signFramedAttestation({
    privateKey: inst.privateKey,
    domain: DOMAIN_ENROLLMENT,
    payload: enrollmentPayload
  });

  const signedEnrollmentJson = canonicalJson({
    payload: enrollmentPayload,
    signature
  });

  const enrollmentSha256 = computeAttestationSha256(DOMAIN_ENROLLMENT, enrollmentPayload);

  inst.db.prepare('INSERT INTO authority_enrollments (terrarium_id, enrollment_sha256, signed_enrollment_json, allocation_record_json, epoch, db_path, db_dev, db_ino, roots_json, journal_root, seed_sha256, enrolled_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(dbContext.terrariumId, enrollmentSha256, signedEnrollmentJson, canonicalJson(allocationRecord),
      dbContext.epoch, dbContext.dbPath, allocationRecord.db.dev, allocationRecord.db.ino,
      canonicalJson(fileContext.roots), fileContext.journalRoot, seedRef.sha256, enrollmentPayload.enrolledAtMs);

  const cap = createEnrollmentCap({
    format: 'bw-c20-authority-enrollment', version: 1, authorityId: inst.authorityId,
    terrariumId: dbContext.terrariumId, epoch: dbContext.epoch, enrollmentSha256,
    seedSha256: seedRef.sha256, dbPath: dbContext.dbPath, roots: { ...fileContext.roots },
    journalRoot: fileContext.journalRoot, enrolledAtMs: enrollmentPayload.enrolledAtMs
  }, {
    payload: enrollmentPayload, signature, allocationRecord, dbContext, fileContext, seedRef
  });
  if (lengthPreferenceEnabled || weightPreferenceEnabled) {
    getPreferenceAuthorityOps().commitGenesis({ authority, enrollment: cap, preparationHandle: preferencePreparation });
  }
  if (sourceContracts.enabledCohorts.includes('continuity_merge') || sourceContracts.enabledCohorts.includes('continuity_reserved_publish')) {
    const state = require('./pilot-component-authority-continuity').initializeContinuityCustody(inst, fileContext.roots);
    continuityBridge.bind(source.fileCohort, { authority, enrollment: cap, source, session: null, initial: state });
  }
  if (sourceContracts.enabledCohorts.includes('observation_birth') || sourceContracts.contractVersion === 3) {
    require('./pilot-component-authority-birth').initializeBirthCustody(inst);
    birthBridge.bind(source.fileCohort, { authority, enrollment: cap, source, session: null });
  }
  if (sourceContracts.enabledCohorts.includes('continuity_reserved_publish')) {
    reservedProtocol.initialize(inst, fileContext.roots);
    reservedProtocol.bind(source.fileCohort, { authority, enrollment: cap, source, session: null });
  }
  if (sourceContracts.contractVersion === 6) authOwners.set(source.fileCohort, { authority, enrollment: cap });
  if (sourceContracts.enabledCohorts.includes('care_append')) {
    const lengthEnabled = sourceContracts.enabledCohorts.includes('care_length_append');
    const { careAllocations, initialBytesByFamily } = require('./pilot-care-source-bindings').initialCareBindingData({
      allocationRecord, terrariumId: dbContext.terrariumId,
      projections: require('./pilot-component-seed').getSeedProvenance(seedRef)?.projections,
      lengthEnabled
    });
    // Revalidate the cadence; its real source locks are borrowed, never reacquired here.
    assertCareReadAdmission(careReadAdmission, source.fileCohort, 'enroll', careReadScope);
    careAuthorityProtocol().bind(source.fileCohort, {
      authority, enrollment: cap, source, session: null, allocation: allocationRecord,
      careAllocations, fileContext, initialBytesByFamily
    });
  }
  return cap;
}

function commitComponentHandoff(options = {}) {
  assertAuthorityInstance(options.authority);
  const enrollment = assertEnrollmentCap(options.enrollment);
  if (enrollment.payload.enabledCohorts.includes('observation_birth')) {
    require('./pilot-file-observation-cadence').assertObservationCadence(options.observationCadence,
      { roots: enrollment.payload.roots, terrariumId: enrollment.payload.terrariumId },
      getGuardedObservationPaths({ authority: options.authority, enrollmentOrState: options.enrollment }, { assertAuthorityInstance, getPrivateAllocationRecord }));
  }
  if (enrollment.payload.enabledCohorts.includes('continuity_merge')) {
    require('./pilot-component-bootstrap-continuity').assertContinuityCadence(options.continuity, enrollment.payload.roots);
  }
  validatePilotContext(enrollment.dbContext, 'db', options.source?.dbLedger);
  validatePilotContext(enrollment.fileContext, 'file', options.source?.fileCohort);
  const careEnrolled = enrollment.payload.enabledCohorts.includes('care_append');
  if (careEnrolled) {
    assertCareHandoffReadAdmission(options.careReadAdmission, options.source.fileCohort, options.careReadScope);
    assertCareSettled(options.source.fileCohort);
  }
  if (!options.source.fileCohort.isQuiescent() && !careEnrolled) {
    throw Object.assign(new Error('In-flight file mutation blocks component handoff'), { code: 'SOURCE_BUSY' });
  }
  const { db } = validateBoundSource({ source: options.source, enrollment: enrollment.payload });
  if (db.db.inTransaction) {
    throw Object.assign(new Error('Handoff requires its own source snapshot transaction'), { code: 'SOURCE_TRANSACTION_ACTIVE' });
  }
  db.db.exec('BEGIN IMMEDIATE');
  try { return commitLockedComponentHandoff(options); }
  finally { if (db.db.inTransaction) db.db.exec('ROLLBACK'); }
}

function commitLockedComponentHandoff({
  authority,
  enrollment,
  verifiedCut,
  source,
  stagingRoot,
  expectedHead,
  session = null,
  careReadAdmission = null,
  careReadScope = null
} = {}) {
  const inst = assertAuthorityInstance(authority);
  const enrolledPriv = assertEnrollmentCap(enrollment);
  const authState = require('./pilot-auth-validation').validateAuthCustody(inst, enrolledPriv.payload);
  reservedMod.validateReservationCustody(inst);
  const continuityState = (enrolledPriv.payload.enabledCohorts.includes('continuity_merge') || enrolledPriv.payload.enabledCohorts.includes('continuity_reserved_publish'))
    ? require('./pilot-component-authority-continuity').validateContinuityCustody(inst) : null;
  const birthState = (enrolledPriv.payload.enabledCohorts.includes('observation_birth') || enrolledPriv.payload.contractVersion === 3)
    ? require('./pilot-component-authority-birth').validateBirthCustody(inst) : null;

  if (enrolledPriv.payload.authorityId !== inst.authorityId) {
    throw Object.assign(new Error('Enrollment capability does not belong to this authority'), { code: 'AUTHORITY_MISMATCH' });
  }

  if (!source || !source.dbLedger || !source.fileCohort) {
    throw Object.assign(new Error('Source containing dbLedger and fileCohort is required'), { code: 'INVALID_SOURCE' });
  }
  if (enrolledPriv.payload.enabledCohorts.includes('care_append')) {
    assertCareHandoffReadAdmission(careReadAdmission, source.fileCohort, careReadScope);
  }
  validatePilotContext(enrolledPriv.dbContext, 'db', source.dbLedger);
  validatePilotContext(enrolledPriv.fileContext, 'file', source.fileCohort);
  if (enrolledPriv.session) {
    if (session !== enrolledPriv.session) throw Object.assign(new Error('Cold continuation requires its exact active session'), { code: 'STALE_SESSION_FENCE' });
    assertCurrentComponentSession({ authority, session, source });
  }
  const meta = Object.fromEntries(source.dbLedger.db.prepare('SELECT key,value FROM _bw_meta').all().map(row => [row.key, row.value]));
  if (meta.epoch !== enrolledPriv.payload.epoch || meta.incarnation !== enrolledPriv.payload.epoch) {
    throw Object.assign(new Error('Contradictory source epoch/incarnation blocks handoff'), { code: 'SOURCE_MISMATCH' });
  }

  let preferenceResolution = null;
  const weightPreferenceEnrolled = enrolledPriv.payload.contractVersion === 11 &&
    require('./pilot-weight-preference-contract').isWeightPreferenceEnrollment(enrolledPriv.payload);
  if (weightPreferenceEnrolled || enrolledPriv.payload.contractVersion === 9 || enrolledPriv.payload.contractVersion === 10 &&
      require('./pilot-care-continuity-contract').isCareContinuityEnrollment(enrolledPriv.payload)) {
    preferenceResolution = getPreferenceAuthorityOps().resolveEnrollment({ authority, enrollment, mode: 'live' });
    validateOrdinarySourceAllocationMembers({ allocationRecord: enrolledPriv.allocationRecord });
  } else validateSourceAllocationRecord({ allocationRecord: enrolledPriv.allocationRecord });
  if (Array.isArray(enrolledPriv.payload.enabledCohorts) && enrolledPriv.payload.enabledCohorts.includes('care_append')) {
    // An unbound care cohort refuses rather than silently skipping custody validation.
    careAuthorityProtocol().assertSettledForHandoff(source.fileCohort);
  }

  if (!verifiedCut || !isVerifiedCut(verifiedCut)) {
    throw Object.assign(new Error('Authoritative verified cut capability is required'), { code: 'INVALID_VERIFIED_CUT' });
  }

  if (verifiedCut.seed.sha256 !== enrolledPriv.payload.seed.sha256) {
    throw Object.assign(new Error('Verified cut seed does not match enrolled seed commitment'), { code: 'SEED_COMMITMENT_MISMATCH' });
  }

  const captured = getVerifiedCutSourceBinding(verifiedCut);
  if (!captured || captured.dbLedger !== source.dbLedger || captured.fileCohort !== source.fileCohort ||
      captured.dbPath !== enrolledPriv.payload.dbPath || captured.journalRoot !== enrolledPriv.payload.journalRoot ||
      captured.terrariumId !== enrolledPriv.payload.terrariumId || captured.epoch !== enrolledPriv.payload.epoch ||
      canonicalJson(captured.roots) !== canonicalJson(enrolledPriv.payload.roots)) {
    throw Object.assign(new Error('Verified cut belongs to another genuine source binding'), { code: 'SOURCE_MISMATCH' });
  }

  const cutProvenance = getVerifiedCutProvenance(verifiedCut);
  const candidate = cutProvenance?.candidate;
  if (!candidate) {
    const err = new Error('Verified cut lacks candidate provenance');
    err.code = 'MISSING_CUT_PROVENANCE';
    throw err;
  }
  validateCandidateShape(candidate);
  if (candidate.sha256 !== verifiedCut.sha256) {
    const err = new Error('Candidate cut SHA256 recomputation failed');
    err.code = 'CANDIDATE_SHA_MISMATCH';
    throw err;
  }

  const currentHead = readCurrentHead(inst.db);
  const expectedSha = typeof expectedHead === 'string' ? expectedHead : expectedHead?.headSha256;
  if (expectedHead === undefined || (expectedHead === null ? currentHead !== null : currentHead?.headSha256 !== expectedSha)) {
    throw Object.assign(new Error('Handoff predecessor head is stale or missing'), { code: 'CAS_HEAD_CONFLICT' });
  }
  if (currentHead && candidate.ordinal !== String(BigInt(currentHead.ordinal) + 1n)) {
    throw Object.assign(new Error('Handoff is not the exact next ordinal'), { code: 'ORDINAL_SEQUENCE_GAP' });
  }
  if (canonicalJson(source.dbLedger.cursor()) !== canonicalJson(candidate.authority.through) ||
      canonicalJson(source.fileCohort.cursor()) !== canonicalJson(candidate.files.through)) {
    throw Object.assign(new Error('Unsealed source changes block handoff publication'), { code: 'SOURCE_UNSEALED' });
  }

  assertDisjointPaths(inst.authorityRoot, stagingRoot, 'authorityRoot', 'stagingRoot');
  const priorHead = inst.db.prepare('SELECT signed_head_json FROM authority_head WHERE id=1').get();
  const sealedFiles = validateHandoffSource({ authority, enrollment, source, seedRef: enrolledPriv.seedRef,
    candidate, priorSignedHead: priorHead?.signed_head_json, birthInventory: birthState, careReadAdmission,
    weightPreferenceEnabled: weightPreferenceEnrolled });

  // Retain candidate wire, seed, and full new_objects closure
  retainCandidateClosure({
    authorityRoot: inst.authorityRoot,
    stagingRoot,
    candidate,
    db: inst.db
  });

  const parentCutSha256 = candidate.parent ? candidate.parent.cut_sha256 : null;
  assertInitialObservationLineage({ fileCohort: source.fileCohort, initial: enrolledPriv.payload.initialFileState,
    current: sealedFiles, publications: source.fileCohort.readRange({ after: enrolledPriv.payload.fileCursor, through: candidate.files.through }),
    birthInventory: birthState });

  const handoffPayload = {
    format: 'bw-c20-authority-handoff',
    version: 1,
    authorityId: inst.authorityId,
    keyId: inst.keyId,
    terrariumId: enrolledPriv.payload.terrariumId,
    ordinal: verifiedCut.ordinal,
    cutSha256: verifiedCut.sha256,
    parentCutSha256,
    descriptorSha256: verifiedCut.descriptor.sha256,
    seedSha256: verifiedCut.seed.sha256,
    authorityThrough: verifiedCut.authority.through,
    filesThrough: verifiedCut.files.through,
    sealedFileState: sealedFiles,
    continuityCustodyDigest: continuityState ? require('./pilot-component-cut').sha256Hex(canonicalJson(continuityState)) : null,
    birthInventoryDigest: birthState ? require('./pilot-component-cut').sha256Hex(canonicalJson(birthState)) : null,
    reservationCustodyDigest: reservedMod.validateReservationCustody(inst),
    ...(preferenceResolution ? (weightPreferenceEnrolled
      ? { weightUnitPreferenceTip: preferenceResolution.current }
      : { lengthPreferenceTip: preferenceResolution.current }) : {}),
    ...(authState ? { authCustodyDigest: require('./pilot-component-cut').sha256Hex(canonicalJson(authState.current)) } : {}),
    committedAtMs: Date.now()
  };

  const signature = signFramedAttestation({
    privateKey: inst.privateKey,
    domain: DOMAIN_HANDOFF,
    payload: handoffPayload
  });

  const signedHandoffJson = canonicalJson({
    payload: handoffPayload,
    signature
  });
  if (enrolledPriv.session) assertCurrentComponentSession({ authority, session, source });

  const casResult = casCommitHead({
    db: inst.db,
    terrariumId: enrolledPriv.payload.terrariumId,
    epoch: enrolledPriv.payload.epoch,
    handoffPayload,
    signedHandoffJson,
    expectedHead
  });

  return Object.freeze({
    format: 'bw-c20-authority-head',
    version: 1,
    authorityId: inst.authorityId,
    terrariumId: enrolledPriv.payload.terrariumId,
    ordinal: casResult.ordinal,
    headSha256: casResult.headSha256,
    cutSha256: casResult.cutSha256,
    signature,
    committedAtMs: casResult.committedAtMs
  });
}

function readAuthenticatedComponentState({ authority, expectedTerrariumId } = {}) {
  const inst = assertAuthorityInstance(authority);
  if (!expectedTerrariumId || typeof expectedTerrariumId !== 'string') {
    throw new TypeError('expectedTerrariumId string is required');
  }

  const enrollRow = inst.db.prepare(
    'SELECT * FROM authority_enrollments WHERE terrarium_id = ?'
  ).get(expectedTerrariumId);

  if (!enrollRow) {
    const err = new Error(`Terrarium ${expectedTerrariumId} is not enrolled in authority`);
    err.code = 'UNAUTHENTICATED_TERRARIUM';
    throw err;
  }

  const headRow = inst.db.prepare('SELECT * FROM authority_head WHERE id = 1').get();
  if (!headRow || headRow.terrarium_id !== expectedTerrariumId) {
    throw Object.assign(new Error(`No committed head found for terrarium ${expectedTerrariumId}`), { code: 'STATE_NOT_FOUND' });
  }
  const allocationRecord = require('./core-artifacts').parseStrict(Buffer.from(enrollRow.allocation_record_json, 'utf8'));
  validateAuthenticatedRows({ inst, headRow, enrollRow, allocationRecord });
  const signedEnrollmentEnvelope = require('./core-artifacts').parseStrict(Buffer.from(enrollRow.signed_enrollment_json));
  const signedEnrollment = signedEnrollmentEnvelope.payload;
  const signedAuthHead = require('./core-artifacts').parseStrict(Buffer.from(headRow.signed_head_json)).payload;
  if (signedEnrollment.contractVersion === 6 && !signedAuthHead.authCustodyDigest) throw new Error('Signed auth custody head commitment is missing');
  require('./pilot-auth-validation').validateAuthCustody(inst, signedEnrollment, { expectedDigest: signedAuthHead.authCustodyDigest || null });
  if (signedEnrollment.enabledCohorts?.includes('continuity_reserved_publish')) {
    const signedHead = require('./core-artifacts').parseStrict(Buffer.from(headRow.signed_head_json)).payload;
    if (!signedHead.reservationCustodyDigest) throw new Error('Signed reservation custody commitment is missing');
    reservedMod.validateReservationCustody(inst, signedHead.reservationCustodyDigest);
  }
  if (!Array.isArray(signedEnrollment.enabledCohorts)) throw Object.assign(new Error('Source enrollment lacks the explicit cohort contract'), { code: 'SOURCE_CONTRACT_MISMATCH' });
  if (signedEnrollment.enabledCohorts.includes('continuity_merge') || signedEnrollment.enabledCohorts.includes('continuity_reserved_publish')) {
    const signedHead = require('./core-artifacts').parseStrict(Buffer.from(headRow.signed_head_json)).payload;
    require('./pilot-component-authority-continuity').validateContinuityCustody(inst, signedHead.continuityCustodyDigest);
  }
  if (signedEnrollment.enabledCohorts.includes('observation_birth') || signedEnrollment.contractVersion === 3) {
    const signedHead = require('./core-artifacts').parseStrict(Buffer.from(headRow.signed_head_json)).payload;
    require('./pilot-component-authority-birth').validateBirthCustody(inst, signedHead.birthInventoryDigest);
  }
  reservedMod.validateReservationCustody(inst);
  if (signedEnrollment.contractVersion === 11 || signedEnrollment.contractVersion === 9 || signedEnrollment.contractVersion === 10 &&
      require('./pilot-care-continuity-contract').isCareContinuityEnrollment(signedEnrollment)) {
    getPreferenceAuthorityOps().assertNoPendingAuthority(authority);
    getPreferenceAuthorityOps().resolveSigned({ inst, enrollment: signedEnrollment,
      enrollmentSha256: enrollRow.enrollment_sha256, enrollmentSignature: signedEnrollmentEnvelope.signature,
      allocationRecord, headPayload: signedAuthHead, mode: 'sealed' });
  }

  // Recursively validate candidate wires and objects back through lineage
  const candidateChain = verifyCandidateChain({ inst, headRow });
  const candidateFull = path.join(inst.authorityRoot, 'retained', 'candidates', `cut-${headRow.ordinal}-${headRow.cut_sha256}.json`);

  return createAuthenticatedStateCap({
    format: 'bw-c20-authenticated-state', version: 1, authorityId: inst.authorityId,
    terrariumId: expectedTerrariumId, headSha256: headRow.head_sha256, cutSha256: headRow.cut_sha256,
    ordinal: headRow.ordinal, epoch: enrollRow.epoch, seedSha256: enrollRow.seed_sha256,
    dbPath: enrollRow.db_path, roots: JSON.parse(enrollRow.roots_json), journalRoot: enrollRow.journal_root,
    retainedCandidatePath: candidateFull, authenticatedAtMs: Date.now()
  }, {
    headRow, enrollRow, allocationRecord, candidateChain, authorityId: inst.authorityId
  });
}

function readAuthenticatedProof({ authority, expectedTerrariumId } = {}) {
  return componentSessionOps.readAuthenticatedProof({ authority, expectedTerrariumId });
}

function rebindComponentEnrollment({
  authority,
  state,
  session,
  dbContext,
  fileContext,
  seedRef,
  source = null,
  careReadAdmission = null
} = {}) {
  const inst = assertAuthorityInstance(authority);
  const statePriv = assertAuthenticatedStateCap(state);
  const sessionPriv = assertSessionCap(session);
  const protectedEnrollment = require('./core-artifacts').parseStrict(
    Buffer.from(statePriv.enrollRow.signed_enrollment_json, 'utf8')
  ).payload;
  if (protectedEnrollment.enabledCohorts?.includes('care_append')) {
    assertCareReadAdmission(careReadAdmission, source?.fileCohort, 'bootstrap', null, authority);
  }

  if (protectedEnrollment.contractVersion === 11 || protectedEnrollment.contractVersion === 9 || protectedEnrollment.contractVersion === 10 &&
      require('./pilot-care-continuity-contract').isCareContinuityEnrollment(protectedEnrollment)) {
    const signed = require('./core-artifacts').parseStrict(Buffer.from(statePriv.enrollRow.signed_enrollment_json, 'utf8'));
    const head = require('./core-artifacts').parseStrict(Buffer.from(statePriv.headRow.signed_head_json, 'utf8')).payload;
    getPreferenceAuthorityOps().resolveSigned({
      inst, enrollment: signed.payload, enrollmentSha256: statePriv.enrollRow.enrollment_sha256,
      enrollmentSignature: signed.signature, allocationRecord: statePriv.allocationRecord,
      headPayload: head, mode: 'sealed'
    });
  }

  assertCurrentComponentSession({ authority, session });

  if (state.authorityId !== inst.authorityId || state.headSha256 !== session.headSha256 ||
      state.terrariumId !== dbContext.terrariumId || fileContext.terrariumId !== dbContext.terrariumId) {
    throw Object.assign(new Error('Rebinding terrarium ID mismatch'), { code: 'TERRARIUM_MISMATCH' });
  }

  const enrollmentPayload = protectedEnrollment;
  require('./pilot-auth-validation').validateAuthCustody(inst, enrollmentPayload);
  validateReboundSources({ dbContext, fileContext, seedRef, source, enrollment: enrollmentPayload });

  const rebound = executeRebindEnrollment({ inst, statePriv, sessionPriv, dbContext, fileContext, seedRef, source });
  const cap = createEnrollmentCap(rebound.publicFields, { ...rebound.privateData, session });
  const scopeHandle = admitAuthorityAllocationScope({ authority, enrollmentOrState: cap, session });
  componentSessionOps.registerSessionScopeHandle(session, scopeHandle);
  if (enrollmentPayload.enabledCohorts.includes('continuity_merge') || enrollmentPayload.enabledCohorts.includes('continuity_reserved_publish')) {
    continuityBridge.bind(source.fileCohort, { authority, enrollment: cap, source, session });
  }
  if (enrollmentPayload.enabledCohorts.includes('observation_birth') || enrollmentPayload.contractVersion === 3) {
    birthBridge.bind(source.fileCohort, { authority, enrollment: cap, source, session });
  }
  if (enrollmentPayload.enabledCohorts.includes('continuity_reserved_publish')) reservedProtocol.bind(source.fileCohort, { authority, enrollment: cap, source, session });
  if (enrollmentPayload.contractVersion === 6) authOwners.set(source.fileCohort, { authority, enrollment: cap });
  if (enrollmentPayload.enabledCohorts.includes('care_append')) {
    careAuthorityProtocol().bindFromProtected(source.fileCohort, { authority, source, session, fileContext });
  }
  return cap;
}
let recoveryProtocol = null;
function getRecoveryProtocol() {
  if (!recoveryProtocol) {
    recoveryProtocol = require('./pilot-component-authority-recovery').createRecoveryAuthorityProtocol({
      createAuthenticatedStateCap, createEnrollmentCap, createSessionCap, assertSessionCap,
      assertAuthorityInstance, acquireComponentSession, rebindComponentEnrollment, releaseComponentSession,
      openPinnedFixtureAuthority, reservedProtocol, assertAuthAuthorization: authAuthorizations.assert
    });
  }
  return recoveryProtocol;
}
module.exports = {
  provisionFixtureAuthority, openPinnedFixtureAuthority, enrollComponentSources,
  commitComponentHandoff, readAuthenticatedComponentState, validateSourceAllocations,
  assertAuthenticatedAllocationFile, acquireComponentSession, releaseComponentSession,
  replaceLengthPreferenceForCohort: (cohort, request, ticket = null) => getPreferenceAuthorityOps().replaceLengthPreferenceForCohort(cohort, request, ticket),
  readLengthPreferenceSource: options => getPreferenceAuthorityOps().readLengthPreferenceSource(options),
  readLengthPreferenceEvidence: options => getPreferenceAuthorityOps().readLengthPreferenceEvidence(options),
  replaceWeightUnitPreferenceForCohort: (cohort, request, ticket = null) => getPreferenceAuthorityOps().replaceWeightPreferenceForCohort(cohort, request, ticket),
  readWeightPreferenceSource: options => getPreferenceAuthorityOps().readWeightPreferenceSource(options),
  readWeightPreferenceEvidence: options => getPreferenceAuthorityOps().readWeightPreferenceEvidence(options),
  assertAuthenticatedSessionAllocationFile,
  assertCurrentComponentSession, readAuthenticatedProof, rebindComponentEnrollment,
  assertNativeContinuityPreimage: continuityBridge.assertPreimage, advanceNativeContinuityCustody: continuityBridge.advance,
  readNativeContinuityNoop: continuityBridge.readNoop, recordNativeContinuityNoop: continuityBridge.recordNoop,
  assertContinuityOperationIdAvailable: (cohort, transactionId) => { continuityBridge.assertOperationIdAvailable(cohort, transactionId); reservedProtocol.assertIdAvailable(cohort, transactionId); },
  validateContinuityNoopReceipts: continuityBridge.validateNoopReceipts,
  getGuardedObservationPaths: args => getGuardedObservationPaths(args, {
    assertAuthorityInstance, getPrivateAllocationRecord,
    validatePreferenceAllocation: options => getPreferenceAuthorityOps().validatePreferenceAllocation(options)
  }),
  getCohortObservationPaths: cohort => getCohortObsPaths(cohort, birthBridge.observationPaths(cohort)),
  getGuardedCohortPolicy: cohort => birthBridge.getGuardedCohortPolicy(cohort),
  isAllocatedObservationFile: (cohort, filePath) => birthBridge.isAllocatedObservationFile(cohort, filePath),
  executeObservationBirthPhase: operation => birthBridge.advanceNativeOperation(operation),
  isOperationScopeFile: (opCap, filePath) => birthBridge.isOperationScopeFile(opCap, filePath),
  validateBirthCustody: (auth, expected) => birthBridge.validateBirthCustody(auth, expected),
  getPendingBirth: auth => birthBridge.getPendingBirth(auth),
  getPendingReservation: auth => reservedMod.getPendingReservation(assertAuthorityInstance(auth)),
  getActiveReservationTicket: auth => reservedMod.getActiveTicket(assertAuthorityInstance(auth)),
  validateReservationCustody: auth => reservedMod.validateReservationCustody(assertAuthorityInstance(auth)),
  advanceReservedOperation: reservedProtocol.advance,
  createReservedOperationWriter: reservedProtocol.createOperationWriter,
  readReservedOperationPlan: reservedProtocol.operationPlan,
  inspectReservedTicket: reservedProtocol.inspect,
  assertReservedWriterReady: reservedProtocol.readiness,
  assertAuthSourceReady,
  assertReservedOperationIdAvailable: reservedProtocol.assertIdAvailable,
  assertReservationTicketCap: ticket => { assertReservationTicketCap(ticket); return true; },
  assertReservationCustodyAvailable: (cohort, transactionId) => continuityBridge.assertOperationIdAvailable(cohort, transactionId),
  openReservedContinuityRecovery: (...args) => getRecoveryProtocol().openReservedContinuityRecovery(...args),
  assertRecoveryScope: (scope, expected) => getRecoveryProtocol().assertScope(scope, expected),
  createAuthCustody: options => authAuthorityProtocol().createAuthCustody(options),
  openAuthCustodyRecovery: options => authAuthorityProtocol().openAuthCustodyRecovery(options),
  attachCareCohortSerialization,
  ...careOperationIdAuthorityApi,
  ...careConsumers.publicApi,
  executeCareAppendWithTicket: (...args) => require('./pilot-care-continuity-authority').executeCareAppendWithTicket(careAuthorityProtocol, ...args),
  assertCarePendingBeforeBaseline: cohort => isCareCohortBound(cohort) ? careAuthorityProtocol().assertCareContinuityPendingBeforeBaseline(cohort) : true,
  assertCareContinuityWriterReady: (...args) => careAuthorityProtocol().assertCareContinuityWriterReady(...args),
  executeNativeUnreservedContinuity: (op, tick, cad) => careAuthorityProtocol().executeNativeUnreservedContinuity(op, tick, cad),
  executeNativeContinuityReplay: (op, tick, cad) => careAuthorityProtocol().executeNativeContinuityReplay(op, tick, cad),
  assertHeldNativeContinuityScope: operation => careAuthorityProtocol().assertHeldNativeContinuityScope(operation)
};
