'use strict';

const fs = require('fs');
const path = require('path');
const {
  openPinnedFixtureAuthority,
  readAuthenticatedComponentState,
  readAuthenticatedProof,
  validateSourceAllocations,
  acquireComponentSession,
  releaseComponentSession,
  assertCurrentComponentSession,
  rebindComponentEnrollment
} = require('./pilot-component-authority');
const {
  openPilotDatabase,
  validatePilotSchema,
  actualPilotFingerprintDigest,
  expectedPilotFingerprintDigest
} = require('./pilot-schema');
const { createPilotLedger, ZERO_DIGEST } = require('./pilot-ledger');
const { reopenPilotFileCohort } = require('./pilot-file-cohort');
const { listPreparedIntents, parsePilotPublicationsLogStrict } = require('./pilot-file-journal');
const { admitAuthorityAllocationScope, readPrivateFile } = require('./pilot-file-security');
const { mintPilotDbContext, mintPilotFileContext } = require('./pilot-context');
const { importTrustedSeedFromBootstrap } = require('./pilot-component-seed');
const { importVerifiedCutsFromBootstrap } = require('./pilot-component-verify');
const { createBootstrapTokenRegistry } = require('./pilot-component-bootstrap-tokens');
const {
  verifyBootstrapAncestralClosure,
  validateExactLatestHistoryAndCheckpoints,
  validateRawObservationsOnDisk
} = require('./pilot-component-bootstrap-verify');
const { foldAndCompareBootstrapTables, foldAndCompareBootstrapFiles } = require('./pilot-component-bootstrap-fold');
const { assertSourceContractBindings } = require('./pilot-component-authority-contract');
const { getCanonicalSpecDataSha256 } = require('../../../lib/sensor-authority-dla/source-spec');
const { canonicalJson, computeSchemaDigest } = require('./db-projection');
const { BlockedStateError } = require('./file-errors');

const bootstrapRegistry = createBootstrapTokenRegistry();
const authenticatedSources = new WeakMap();
const authenticatedSourcePaths = new Map();
function getAuthenticatedSourceBinding(source) {
  const dbPath = source?.dbLedger && require('./pilot-ledger').getEnrolledPilotLedger(source.dbLedger)?.dbPath;
  const journalRoot = source?.fileCohort && require('./pilot-file-cohort').getEnrolledPilotCohort(source.fileCohort)?.journalRoot;
  const binding = source && (authenticatedSources.get(source.dbLedger) || authenticatedSources.get(source.fileCohort) ||
    authenticatedSourcePaths.get(dbPath) || authenticatedSourcePaths.get(journalRoot));
  if (!binding) return null;
  if (source.dbLedger !== binding.source.dbLedger || source.fileCohort !== binding.source.fileCohort) {
    throw new BlockedStateError('Authenticated source instances cannot be mixed or downgraded');
  }
  assertCurrentComponentSession({ authority: binding.authority, session: binding.session, source });
  return binding;
}
function getAuthenticatedBindingForCohort(cohort) {
  const journal = require('./pilot-file-cohort').getEnrolledPilotCohort(cohort)?.journalRoot;
  return authenticatedSources.get(cohort) || authenticatedSourcePaths.get(journal) || null;
}
function assertAuthenticatedFileWriter(cohort, filePath = null, opCap = null) {
  const journal = require('./pilot-file-cohort').getEnrolledPilotCohort(cohort)?.journalRoot;
  const binding = authenticatedSources.get(cohort) || authenticatedSourcePaths.get(journal);
  if (!binding) return;
  if (binding.source.fileCohort !== cohort) throw new BlockedStateError('Borrowed cohort cannot bypass authenticated source custody');
  getAuthenticatedSourceBinding(binding.source);
  if (filePath) {
    if (opCap && require('./pilot-component-authority').isOperationScopeFile(opCap, filePath)) {
      return;
    }
    if (binding.session) {
      require('./pilot-component-authority').assertAuthenticatedSessionAllocationFile({
        authority: binding.authority, session: binding.session, filePath
      });
    } else require('./pilot-component-authority').assertAuthenticatedAllocationFile({
      authority: binding.authority, enrollmentOrState: binding.state, filePath
    });
  }
}

function assertAuthenticatedSourceQuiescent(session) {
  for (const binding of new Set(authenticatedSourcePaths.values())) {
    if (binding.session === session && !binding.source.fileCohort.isQuiescent()) {
      throw new BlockedStateError('Cannot release or seal a session with in-flight native operations');
    }
  }
}

function assertAuthenticatedRecoveryAllowed(cohort) {
  const journal = require('./pilot-file-cohort').getEnrolledPilotCohort(cohort)?.journalRoot;
  if (authenticatedSources.has(cohort) || authenticatedSourcePaths.has(journal)) {
    throw new BlockedStateError('Native recovery is a separate operation outside an authenticated component session');
  }
}

function getValidatedBootstrapAdmission(token) {
  const admission = bootstrapRegistry.getAdmission(token);
  assertCurrentComponentSession({
    authority: admission.authority,
    session: admission.session,
    source: admission.source
  });
  return admission;
}

function bootstrapColdComponent(options = {}) {
  return bootstrapColdComponentCore(options, null);
}

function bootstrapCareColdComponent(options, preopenedCare) {
  const authority = preopenedCare?.authority;
  const fileCohort = preopenedCare?.fileCohort;
  const careReadAdmission = preopenedCare?.careReadAdmission;
  require('./pilot-component-authority').assertCareReadAdmission(
    careReadAdmission, fileCohort, 'bootstrap', null, authority
  );
  return bootstrapColdComponentCore(options, { authority, fileCohort, careReadAdmission });
}

// Internal synchronous core. The public v1-v6 entry remains unchanged; v7 care
// is admitted only by the named asynchronous wrapper after it privately preopens
// authority/source owner, acquires the genuine baseline/observation cadence, and
// issues a WeakMap read admission.
function bootstrapColdComponentCore(options = {}, preopenedCare = null) {
  const { authorityRoot, trustedPin, expectedTerrariumId, continuity = null,
    observationCadence = null, fault = () => {} } = options;
  if (!authorityRoot || typeof authorityRoot !== 'string') {
    throw new TypeError('authorityRoot string path required');
  }
  if (!trustedPin || typeof trustedPin !== 'object') {
    throw new TypeError('trustedPin object required');
  }
  if (!expectedTerrariumId || typeof expectedTerrariumId !== 'string') {
    throw new TypeError('expectedTerrariumId string required');
  }

  const startTotalMs = Date.now();
  const metrics = {
    proofReadbackMs: 0,
    reopenSchemaMs: 0,
    fullHistoryMs: 0,
    foldMs: 0,
    sourceCompareMs: 0,
    totalBootstrapMs: 0,
    syscallCount: null
  };

  // 1. Independently pinned authority / state / proof / current head
  const startProofMs = Date.now();
  const authority = preopenedCare?.authority || openPinnedFixtureAuthority({ authorityRoot, trustedPin });
  let state = null;
  let proof = null;
  let allocScopeHandle = null;
  let db = null;
  let fileCohort = preopenedCare?.fileCohort || null;
  let session = null;
  let sourceGuard = null;

  try {
    if (preopenedCare) {
      if (!preopenedCare.careReadAdmission || !fileCohort) {
        throw Object.assign(new Error('Cold care core requires its private read admission'), {
          code: 'CARE_READ_ADMISSION_REFUSED', reason: 'CARE_BOOTSTRAP_ADMISSION_REQUIRED'
        });
      }
      require('./pilot-component-authority').assertCareReadAdmission(
        preopenedCare.careReadAdmission, fileCohort, 'bootstrap', null, authority
      );
    }
    state ||= readAuthenticatedComponentState({ authority, expectedTerrariumId });
    proof ||= readAuthenticatedProof({ authority, expectedTerrariumId });

    const signedEnrollPayload = proof.signedEnrollment.payload;
    const careDeclared = Boolean(Array.isArray(signedEnrollPayload.enabledCohorts) &&
      signedEnrollPayload.enabledCohorts.includes('care_append'));
    const lengthDeclared = Boolean(Array.isArray(signedEnrollPayload.enabledCohorts) &&
      signedEnrollPayload.enabledCohorts.includes('care_length_append'));
    const preferenceDeclared = Boolean(Array.isArray(signedEnrollPayload.enabledCohorts) &&
      signedEnrollPayload.enabledCohorts.includes('care_preference_replace'));
    const weightPreferenceDeclared = Boolean(Array.isArray(signedEnrollPayload.enabledCohorts) &&
      signedEnrollPayload.enabledCohorts.includes('care_weight_unit_preference_replace'));
    const weightPreferenceV11 = signedEnrollPayload.contractVersion === 11 &&
      require('./pilot-weight-preference-contract').isWeightPreferenceEnrollment(signedEnrollPayload);
    const careContinuityDeclared = signedEnrollPayload.contractVersion === 10 && require('./pilot-care-continuity-contract')
      .isCareContinuityEnrollment(signedEnrollPayload);
    // Protected care pending wins before source allocation validation, reopening,
    // or owner cleanup. This preflight only authenticates the signed enrollment and
    // reads private authority metadata.
    if (careDeclared) require('./pilot-component-authority').assertCareColdPendingClear(authority, state.terrariumId);
    if (careDeclared) {
      if (!preopenedCare?.careReadAdmission || !fileCohort) {
        throw Object.assign(new Error('Signed care bootstrap requires a coherent private read admission'), {
          code: 'CARE_READ_ADMISSION_REFUSED', reason: 'CARE_BOOTSTRAP_ADMISSION_REQUIRED'
        });
      }
      require('./pilot-component-authority').assertCareReadAdmission(
        preopenedCare.careReadAdmission, fileCohort, 'bootstrap', null, authority
      );
      const allowedCareCohorts = ['observation_append', 'profile_put', 'profile_delete', 'care_append',
        ...(lengthDeclared ? ['care_length_append'] : []),
        ...(preferenceDeclared ? ['care_preference_replace'] : []),
        ...(weightPreferenceDeclared ? ['care_weight_unit_preference_replace'] : []),
        ...(careContinuityDeclared ? ['continuity_merge'] : [])];
      if (![7, 8, 9].includes(signedEnrollPayload.contractVersion) && !careContinuityDeclared && !weightPreferenceV11 ||
            (lengthDeclared !== ([8, 9, 10].includes(signedEnrollPayload.contractVersion))) ||
            (preferenceDeclared !== ([9, 10].includes(signedEnrollPayload.contractVersion))) ||
            (weightPreferenceDeclared !== weightPreferenceV11) ||
            signedEnrollPayload.enabledCohorts.some(name => !allowedCareCohorts.includes(name))) {
        throw new BlockedStateError('Signed care optional combination is not qualified');
      }
      const enrolledSource = require('./pilot-file-cohort').validateEnrolledPilotCohort(fileCohort);
        if (!enrolledSource.careEnabled || Boolean(enrolledSource.lengthEnabled) !== lengthDeclared ||
            Boolean(enrolledSource.lengthPreferenceEnabled) !== preferenceDeclared ||
            Boolean(enrolledSource.weightPreferenceEnabled) !== weightPreferenceDeclared ||
            Boolean(enrolledSource.careContinuityEnabled) !== careContinuityDeclared ||
          enrolledSource.terrariumId !== state.terrariumId ||
          path.resolve(enrolledSource.journalRoot) !== path.resolve(state.journalRoot) ||
          ['N', 'T', 'R'].some(root => path.resolve(enrolledSource.roots[root]) !== path.resolve(state.roots[root])) ||
          ['N', 'T', 'R'].some(root => enrolledSource.incarnations[root] !== signedEnrollPayload.rootIncarnations[root])) {
        throw Object.assign(new Error('Preopened care cohort differs from authenticated signed scope'), {
          code: 'CARE_READ_ADMISSION_REFUSED', reason: 'CARE_COLD_SCOPE_MISMATCH'
        });
      }
    }

    const currentHead = authority.readHead();
    if (!currentHead || currentHead.headSha256 !== state.headSha256 || currentHead.cutSha256 !== state.cutSha256) {
      throw new Error('Current authority head does not match authenticated state');
    }

    validateSourceAllocations({ authority, enrollmentOrState: state });
    allocScopeHandle = admitAuthorityAllocationScope({ authority, enrollmentOrState: state, session: null });
    metrics.proofReadbackMs = Date.now() - startProofMs;

    assertSourceContractBindings(signedEnrollPayload);
    require('./pilot-component-authority-contract').assertReviewedWriters(signedEnrollPayload.allowedWriters);

    const { assertContinuityCadence, signedContinuityDeclared } = require('./pilot-component-bootstrap-continuity');
    const continuityDeclared = signedContinuityDeclared(signedEnrollPayload);
    if (continuity) {
      // Fail-closed: a caller label is never trusted; only the private cadence minted
      // under the real installation lock by bootstrapContinuityComponent is accepted.
      assertContinuityCadence(continuity, state.roots);
      if (!continuityDeclared) {
        throw new BlockedStateError('Continuity bootstrap refused: signed enrollment does not declare continuity');
      }
    } else if (continuityDeclared) {
      throw new BlockedStateError(
        'Continuity-enabled enrollment requires bootstrapContinuityComponent under the real installation lock'
      );
    }

    const birthDeclared = Boolean(
      Array.isArray(signedEnrollPayload.enabledCohorts) && signedEnrollPayload.enabledCohorts.includes('observation_birth')
    );
    const reservedPublicationDeclared = Boolean(
      Array.isArray(signedEnrollPayload.enabledCohorts) && signedEnrollPayload.enabledCohorts.includes('continuity_reserved_publish')
    );
    const recoveryDeclared = Boolean(signedEnrollPayload.contractVersion === 5 ||
      (typeof signedEnrollPayload.writerEnvelope === 'string' && signedEnrollPayload.writerEnvelope.includes('-recovery-v5')));
    if (birthDeclared) require('./pilot-file-observation-cadence').assertObservationCadence(observationCadence,
      { roots: state.roots, terrariumId: state.terrariumId },
      require('./pilot-component-authority').getGuardedObservationPaths({ authority, enrollmentOrState: state }));
    if (birthDeclared) {
      require('./pilot-component-authority').validateBirthCustody(
        authority,
        proof.signedHead.payload.birthInventoryDigest
      );
    }

    if (!signedEnrollPayload.rootIncarnations || typeof signedEnrollPayload.rootIncarnations !== 'object') {
      throw new Error('Missing rootIncarnations in signed enrollment');
    }
    if (!signedEnrollPayload.registry || typeof signedEnrollPayload.registry !== 'object') {
      throw new Error('Missing registry in signed enrollment');
    }
    const rootIncarnations = signedEnrollPayload.rootIncarnations;
    const registry = JSON.parse(JSON.stringify(signedEnrollPayload.registry));

    // Reopen file cohort with native locking before starting SQL transaction
    const startReopenSchemaMs = Date.now();
    if (!fileCohort) fileCohort = reopenPilotFileCohort({
      roots: state.roots,
      journalRoot: state.journalRoot,
      terrariumId: state.terrariumId,
      registry,
      incarnations: rootIncarnations,
      authenticatedSession: true,
      continuityEnabled: Boolean(continuity),
      careContinuityEnabled: careContinuityDeclared,
      birthEnabled: birthDeclared,
      reservedPublication: reservedPublicationDeclared,
      recoveryEnabled: recoveryDeclared,
      authOutboxEnabled: signedEnrollPayload.contractVersion === 6,
      careEnabled: careDeclared,
      lengthEnabled: lengthDeclared,
      lengthPreferenceEnabled: preferenceDeclared,
      weightPreferenceEnabled: weightPreferenceDeclared,
      fault
    });

    const intents = listPreparedIntents(path.join(state.journalRoot, 'intents'));
    if (intents.length > 0) {
      const careIntent = intents.find(entry => entry.intent &&
        ['care_append', 'care_length_append', 'care_preference_replace', 'care_weight_unit_preference_replace'].includes(entry.intent.kind));
      if (careIntent) {
        throw new BlockedStateError('Cold bootstrap refused: an uncertain pending care append must be explicitly recovered',
          { reason: 'CARE_PENDING_UNCERTAIN_APPEND', operationId: careIntent.intent.transactionId });
      }
      throw new BlockedStateError('Pending intents present during cold bootstrap; must fail closed');
    }

    // 2. Open canonical main DB and hold BEGIN IMMEDIATE through entire validation window
    db = openPilotDatabase({ dbPath: state.dbPath });
    db.pragma('mmap_size = 0');

    const dbLedger = createPilotLedger({
      db,
      epoch: state.epoch,
      writers: signedEnrollPayload.allowedWriters
    });

    const dbContext = mintPilotDbContext({
      ledger: dbLedger,
      dbPath: state.dbPath,
      epoch: state.epoch,
      registry,
      workflowEnvelope: signedEnrollPayload.workflowEnvelope || null
    });
    const fileContext = mintPilotFileContext({
      cohort: fileCohort,
      roots: state.roots,
      registry,
      journalRoot: state.journalRoot,
      incarnations: rootIncarnations
    });
    if (careDeclared) {
      require('./pilot-component-authority').bindBootstrapCareSource(preopenedCare.careReadAdmission, {
        source: { dbLedger, fileCohort }, dbContext, fileContext
      });
    }

    let returnResult = null;

    db.exec('BEGIN IMMEDIATE');
    try {
      const metaRows = db.prepare('SELECT key, value FROM _bw_meta').all();
      const meta = Object.fromEntries(metaRows.map(r => [r.key, r.value]));

      if (meta.schema_version !== '11' || meta.schema_label !== 'RESEARCH ONLY') {
        throw new Error('Database is not research schema version 11');
      }
      if (meta.epoch !== state.epoch || meta.incarnation !== state.epoch) {
        throw new Error(`Database epoch/incarnation mismatch: expected ${state.epoch}, found epoch=${meta.epoch}, incarnation=${meta.incarnation}`);
      }
      if (meta.spec_digest !== getCanonicalSpecDataSha256()) {
        throw new Error('Database spec digest mismatch');
      }
      if (!signedEnrollPayload.schemaDigest || meta.schema_digest !== signedEnrollPayload.schemaDigest) {
        throw new Error('Database schema digest mismatch against signed enrollment');
      }
      if (!signedEnrollPayload.specDigest || meta.spec_digest !== signedEnrollPayload.specDigest) {
        throw new Error('Database spec digest mismatch against signed enrollment');
      }
      if (!signedEnrollPayload.expectedSchemaFingerprint || actualPilotFingerprintDigest(db) !== signedEnrollPayload.expectedSchemaFingerprint) {
        throw new Error('Database expected schema fingerprint mismatch against signed enrollment');
      }
      if (!signedEnrollPayload.registry || canonicalJson(registry) !== canonicalJson(signedEnrollPayload.registry)) {
        throw new Error('Registry mismatch against signed enrollment');
      }
      if (!signedEnrollPayload.rootIncarnations || canonicalJson(rootIncarnations) !== canonicalJson(signedEnrollPayload.rootIncarnations)) {
        throw new Error('Root incarnations mismatch against signed enrollment');
      }

      const recomputedSchemaDigest = computeSchemaDigest(db);
      if (recomputedSchemaDigest !== signedEnrollPayload.schemaDigest) {
        throw new Error('Recomputed database schema digest under lock differs from signed enrollment');
      }

      const producer = db.prepare('SELECT 1 FROM sensor_producers WHERE terrarium_id = ?').get(state.terrariumId);
      if (!producer) {
        throw new Error(`Database not bound to expected terrarium: ${state.terrariumId}`);
      }

      const baselinePath = path.join(state.roots.N, state.terrariumId, 'enclosure_baseline.json');
      const baselineDoc = JSON.parse(readPrivateFile(baselinePath, 'utf8'));
      if (fileCohort.contextEvidence.contextEpoch !== baselineDoc.context_epoch) {
        throw new BlockedStateError('Baseline context epoch mismatch against file cohort');
      }
      if (signedEnrollPayload.registry.contexts?.[state.terrariumId] &&
          baselineDoc.context_epoch !== signedEnrollPayload.registry.contexts[state.terrariumId]) {
        throw new BlockedStateError('Baseline context epoch does not match signed enrollment registry');
      }

      metrics.reopenSchemaMs = Date.now() - startReopenSchemaMs;

      // 4. Independently read/hash/strictparse complete seed/candidate ancestral closure
      const startHistoryMs = Date.now();
      const {
        seedDescriptorData,
        seedRef,
        allDbTransactions,
        allFilePublications,
        latestCandidate
      } = verifyBootstrapAncestralClosure({
        authorityRoot,
        candidateChain: proof.candidateChain,
        expectedSeedSha: state.seedSha256,
        state,
        lengthPreferenceEnabled: preferenceDeclared,
        weightPreferenceEnabled: weightPreferenceDeclared
      });

      const pubsDir = path.join(state.journalRoot, 'publications');
      const stateDir = path.join(state.journalRoot, 'state');
      const pubsLogPath = path.join(pubsDir, 'publications.jsonl');
      const parsedLog = parsePilotPublicationsLogStrict(pubsLogPath, { allowWeightPreference: weightPreferenceDeclared });

      validateExactLatestHistoryAndCheckpoints({
        pubsDir,
        stateDir,
        parsedLog,
        latestCandidate,
        careEnabled: careDeclared,
        lengthEnabled: lengthDeclared,
        lengthPreferenceEnabled: preferenceDeclared,
        weightPreferenceEnabled: weightPreferenceDeclared
      });

      validateRawObservationsOnDisk({
        roots: state.roots,
        stateDir,
        parsedLog,
        latestCandidate,
        authority,
        enrollmentOrState: state,
        continuityEnabled: Boolean(continuity),
        careEnabled: careDeclared,
        lengthEnabled: lengthDeclared,
        lengthPreferenceEnabled: preferenceDeclared,
        weightPreferenceEnabled: weightPreferenceDeclared
      });
      require('./pilot-component-authority-files').assertSealedFileState({
        fileCohort, authority, enrollmentOrState: state, expected: proof.signedHead.payload.sealedFileState,
        careReadAdmission: preopenedCare?.careReadAdmission || null,
        sourceLedger: careDeclared ? dbLedger : null
      });

      metrics.fullHistoryMs = Date.now() - startHistoryMs;

      // 5. Read genuine source ranges ZERO -> latest sealed and compare exactly
      const startCompareMs = Date.now();
      const zeroDbThrough = {
        sequence: '0',
        seq: '0',
        digest: ZERO_DIGEST,
        epoch: state.epoch,
        incarnation: state.epoch,
        schemaDigest: seedDescriptorData.dbCursor.schemaDigest,
        specDigest: seedDescriptorData.dbCursor.specDigest
      };
      const zeroFileThrough = {
        sequence: '0',
        digest: ZERO_DIGEST,
        rootIncarnations: { ...seedDescriptorData.fileCursor.rootIncarnations }
      };

      const currentDbTip = dbLedger.cursor();
      if (currentDbTip.sequence !== latestCandidate.authority.through.sequence ||
          currentDbTip.digest !== latestCandidate.authority.through.digest) {
        throw new BlockedStateError('Database source tip is ahead of or behind latest sealed cut');
      }

      const currentFileTip = fileCohort.cursor();
      if (currentFileTip.sequence !== latestCandidate.files.through.sequence ||
          currentFileTip.digest !== latestCandidate.files.through.digest) {
        throw new BlockedStateError('File cohort source tip is ahead of or behind latest sealed cut');
      }

      const sourceDbRange = dbLedger.readRange({
        after: zeroDbThrough,
        through: latestCandidate.authority.through
      });
      const sourceFileRange = fileCohort.readRange({
        after: zeroFileThrough,
        through: latestCandidate.files.through
      });

      if (sourceDbRange.length !== allDbTransactions.length) {
        throw new Error(`Database transaction count mismatch: source ${sourceDbRange.length}, closure ${allDbTransactions.length}`);
      }
      for (let i = 0; i < sourceDbRange.length; i++) {
        if (canonicalJson(sourceDbRange[i]) !== canonicalJson(allDbTransactions[i])) {
          throw new Error(`Database transaction content mismatch at sequence ${sourceDbRange[i].sequence}`);
        }
      }

      if (sourceFileRange.length !== allFilePublications.length) {
        throw new Error(`File publication count mismatch: source ${sourceFileRange.length}, closure ${allFilePublications.length}`);
      }
      for (let i = 0; i < sourceFileRange.length; i++) {
        if (canonicalJson(sourceFileRange[i]) !== canonicalJson(allFilePublications[i])) {
          throw new Error(`File publication content mismatch at sequence ${sourceFileRange[i].sequence}`);
        }
      }
      metrics.sourceCompareMs = Date.now() - startCompareMs;

      // Fold 41 tables and compare with live SQL encoded readSourceRows
      const startFoldMs = Date.now();
      foldAndCompareBootstrapTables({
        db,
        seedData: seedDescriptorData,
        allTransactions: allDbTransactions
      });

      // Fold files and compare with live projected captureSeedFiles
      const dbRegistry = registry;
      const fileRegistry = registry;
      const fileBindingForFold = {
        terrariumId: state.terrariumId,
        roots: state.roots,
        journalRoot: state.journalRoot,
        incarnations: rootIncarnations,
        careEnabled: careDeclared,
        lengthEnabled: lengthDeclared,
        lengthPreferenceEnabled: preferenceDeclared,
        weightPreferenceEnabled: weightPreferenceDeclared,
        cohort: careDeclared ? fileCohort : null,
        sourceLedger: careDeclared ? dbLedger : null
      };
      foldAndCompareBootstrapFiles({
        fileContext: fileBindingForFold,
        seedData: seedDescriptorData,
        allFilePublications,
        continuityEnabled: Boolean(continuity),
        careReadAdmission: preopenedCare?.careReadAdmission || null,
        sourceLedger: careDeclared ? dbLedger : null,
        weightPreferenceEnabled: weightPreferenceDeclared
      });
      metrics.foldMs = Date.now() - startFoldMs;

      // Recheck allocations and head
      validateSourceAllocations({ authority, enrollmentOrState: state });
      const preSessionHead = authority.readHead();
      if (preSessionHead.headSha256 !== state.headSha256) {
        throw new Error('Authority head moved prior to session acquisition');
      }
      if (canonicalJson(dbLedger.cursor()) !== canonicalJson(latestCandidate.authority.through) ||
          canonicalJson(fileCohort.cursor()) !== canonicalJson(latestCandidate.files.through)) {
        throw new BlockedStateError('Source changed during cold-bootstrap validation');
      }

      // 6. Acquire session fence CAS
      session = acquireComponentSession({ authority, state });
      assertCurrentComponentSession({ authority, session, source: { dbLedger, fileCohort } });
      sourceGuard = Object.freeze({ authority, session, state, source: Object.freeze({ dbLedger, fileCohort }) });
      authenticatedSources.set(dbLedger, sourceGuard);
      authenticatedSources.set(fileCohort, sourceGuard);
      authenticatedSourcePaths.set(state.dbPath, sourceGuard);
      authenticatedSourcePaths.set(state.journalRoot, sourceGuard);
      dbLedger.bindWriterLease(() => {
        getAuthenticatedSourceBinding(sourceGuard.source);
        return true;
      });

      const sourceBinding = Object.freeze({
        dbPath: path.resolve(state.dbPath),
        roots: Object.freeze({
          N: path.resolve(state.roots.N),
          T: path.resolve(state.roots.T),
          R: path.resolve(state.roots.R)
        }),
        journalRoot: path.resolve(state.journalRoot),
        journal: path.resolve(state.journalRoot),
        terrariumId: state.terrariumId,
        tid: state.terrariumId,
        epoch: state.epoch,
        source: { dbLedger, fileCohort },
        dbLedger,
        fileCohort
      });

      // Mint private bootstrap admission token
      const retainedObjectsDir = path.join(authorityRoot, 'retained', 'objects');
      const bootstrapToken = bootstrapRegistry.mintAdmissionToken({
        candidateChain: proof.candidateChain,
        seedRef,
        seedData: seedDescriptorData,
        stagingRoot: retainedObjectsDir,
        dbBinding: { dbPath: state.dbPath, db },
        fileBinding: { roots: state.roots, journalRoot: state.journalRoot },
        session,
        authority,
        source: { dbLedger, fileCohort },
        sourceBinding,
        state,
        dbContext,
        fileContext
      });

      // Import genuine seed using private token before rebinding enrollment
      importTrustedSeedFromBootstrap(bootstrapToken);

      // 7. Rebind enrollment with genuine seed and contexts
      const enrollment = rebindComponentEnrollment({
        authority,
        state,
        session,
        dbContext,
        fileContext,
        seedRef,
        source: { dbLedger, fileCohort },
        careReadAdmission: preopenedCare?.careReadAdmission || null
      });
      if (continuity) require('./pilot-component-authority').validateContinuityNoopReceipts(fileCohort,
        require('./pilot-file-continuity-noops').loadContinuityNoops(state.journalRoot));

      // Import verified cut chain using private token
      const { base: latestVerifiedCut } = importVerifiedCutsFromBootstrap(bootstrapToken);

      metrics.totalBootstrapMs = Date.now() - startTotalMs;

      let closed = false;
      function close() {
        if (closed) return;
        assertAuthenticatedSourceQuiescent(session);
        closed = true;
        if (sourceGuard) {
          if (authenticatedSourcePaths.get(state?.dbPath) === sourceGuard) {
            authenticatedSourcePaths.delete(state.dbPath);
          }
          if (authenticatedSourcePaths.get(state?.journalRoot) === sourceGuard) {
            authenticatedSourcePaths.delete(state.journalRoot);
          }
        }
        try { releaseComponentSession({ authority, session }); } catch (_) {}
        try { if (allocScopeHandle) allocScopeHandle.release(); } catch (_) {}
        try { if (fileCohort) fileCohort.close(); } catch (_) {}
        try { if (db) db.close(); } catch (_) {}
        try { if (authority) authority.close(); } catch (_) {}
      }

      let installationContext = null;
      if (continuity) {
        const { createInstallationContext } = require('./pilot-file-continuity');
        // Reissued genuinely AFTER full scope/history validation, bound to the
        // reopened continuity-enabled cohort (private issuer WeakMap).
        installationContext = createInstallationContext({
          fileContext,
          cohort: fileCohort,
          roots: state.roots,
          registry: dbContext.registry,
          terrariumId: state.terrariumId,
          incarnation: rootIncarnations.N
        });
      }

      returnResult = {
        authority,
        state,
        enrollment,
        session,
        dbContext,
        fileContext,
        seedRef,
        seedData: seedDescriptorData,
        base: latestVerifiedCut,
        source: { dbLedger, fileCohort },
        installationContext,
        metrics: Object.freeze({ ...metrics }),
        ...(careDeclared ? { careCustodyCosts: fileCohort.costs.careCustody } : {}),
        close
      };
    } finally {
      db.exec('ROLLBACK');
    }

    return returnResult;
  } catch (err) {
    if (sourceGuard) {
      if (authenticatedSourcePaths.get(state?.dbPath) === sourceGuard) {
        authenticatedSourcePaths.delete(state.dbPath);
      }
      if (authenticatedSourcePaths.get(state?.journalRoot) === sourceGuard) {
        authenticatedSourcePaths.delete(state.journalRoot);
      }
    }
    if (session) {
      try { releaseComponentSession({ authority, session }); } catch (_) {}
    }
    if (allocScopeHandle && !preopenedCare?.allocScopeHandle) {
      try { allocScopeHandle.release(); } catch (_) {}
    }
    if (fileCohort && !preopenedCare?.fileCohort) {
      try { fileCohort.close(); } catch (_) {}
    }
    if (db) {
      try { db.close(); } catch (_) {}
    }
    if (authority && !preopenedCare?.authority) {
      try { authority.close(); } catch (_) {}
    }
    throw err;
  }
}

function consumeRecoveryBootstrapAdmission({
  recoveryScope,
  authority,
  session,
  source,
  dbContext,
  fileContext,
  state,
  authorityRoot,
  enrollment
}) {
  if (!require('./pilot-component-authority').assertRecoveryScope(recoveryScope, { authority, session, source, state, authorityRoot })) {
    throw Object.assign(new Error('Authentic private recovery scope required to consume bootstrap admission'), {
      code: 'UNAUTHORIZED_BOOTSTRAP_ADMISSION'
    });
  }

  const { parseStrict } = require('./core-artifacts');
  const { readPrivateFile } = require('./pilot-file-security');
  const { sha256Hex } = require('./pilot-component-cut');
  const { importTrustedSeedFromBootstrap } = require('./pilot-component-seed');
  const { importVerifiedCutsFromBootstrap } = require('./pilot-component-verify');

  const retainedObjectsDir = path.join(authorityRoot, 'retained', 'objects');
  const seedDescriptorBytes = readPrivateFile(path.join(retainedObjectsDir, 'seed', 'seed-descriptor.json'));
  const seedData = parseStrict(seedDescriptorBytes);
  const seedSha256 = sha256Hex(seedDescriptorBytes);
  const seedRef = { rel_path: 'seed/seed-descriptor.json', role: 'seed_descriptor', sha256: seedSha256, size: seedDescriptorBytes.length };

  const candidatePath = path.join(authorityRoot, 'retained', 'candidates', `cut-1-${state.cutSha256}.json`);
  const parentCandidate = parseStrict(readPrivateFile(candidatePath));

  const bootstrapToken = bootstrapRegistry.mintAdmissionToken({
    candidateChain: [parentCandidate],
    seedRef,
    seedData,
    stagingRoot: retainedObjectsDir,
    dbBinding: { dbPath: state.dbPath, db: source.dbLedger.db },
    fileBinding: { roots: state.roots, journalRoot: state.journalRoot },
    session,
    authority,
    enrollment,
    source,
    sourceBinding: {
      dbPath: path.resolve(state.dbPath),
      roots: state.roots,
      journalRoot: state.journalRoot,
      terrariumId: state.terrariumId,
      epoch: state.epoch,
      source,
      dbLedger: source.dbLedger,
      fileCohort: source.fileCohort
    },
    state,
    dbContext,
    fileContext
  });

  importTrustedSeedFromBootstrap(bootstrapToken);
  const { base: parentVerifiedCut } = importVerifiedCutsFromBootstrap(bootstrapToken);

  const sourceGuard = Object.freeze({ authority, session, state, source: Object.freeze({ dbLedger: source.dbLedger, fileCohort: source.fileCohort }) });
  authenticatedSources.set(source.dbLedger, sourceGuard);
  authenticatedSources.set(source.fileCohort, sourceGuard);
  authenticatedSourcePaths.set(state.dbPath, sourceGuard);
  authenticatedSourcePaths.set(state.journalRoot, sourceGuard);

  let released = false;
  return { seedRef, parentVerifiedCut, sourceGuard, release() {
    if (released) return;
    released = true;
    releaseSourceGuard(state.dbPath, state.journalRoot, sourceGuard);
  } };
}

function releaseSourceGuard(dbPath, journalRoot, expectedGuard = null) {
  if (dbPath && expectedGuard && authenticatedSourcePaths.get(dbPath) === expectedGuard) {
    authenticatedSourcePaths.delete(dbPath);
  }
  if (journalRoot && expectedGuard && authenticatedSourcePaths.get(journalRoot) === expectedGuard) {
    authenticatedSourcePaths.delete(journalRoot);
  }
}

module.exports = {
  bootstrapColdComponent,
  bootstrapCareColdComponent,
  bootstrapComponent: bootstrapColdComponent,
  getValidatedBootstrapAdmission,
  getAuthenticatedSourceBinding,
  getAuthenticatedBindingForCohort,
  assertAuthenticatedFileWriter,
  assertAuthenticatedSourceQuiescent,
  assertAuthenticatedRecoveryAllowed,
  consumeRecoveryBootstrapAdmission
};
