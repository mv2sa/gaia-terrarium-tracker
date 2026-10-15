'use strict';

const fs = require('fs');
const path = require('path');
const { createObservationLogStore } = require('../../../lib/observation-log-store');
const { withObservationLock } = require('../../../lib/observation-lock');
const { RESIDENT_ID } = require('../../../lib/resident-profile-schema');
const { ensureTerrariumBaseline } = require('./pilot-file-terrarium-baseline');
const {
  ZERO_DIGEST, sha256, canonicalJson, acquirePilotJournalLock,
  initPilotJournalDirectories, verifyOrPersistBinding, listPreparedIntents, parsePilotPublicationsLogStrict
} = require('./pilot-file-journal');
const { reconcileSingleIntent } = require('./pilot-file-recovery');
const { validatePublication } = require('./pilot-file-records');
const { privateDirectory, privateFile, payloadPath, assertGeneratedBaseline } = require('./pilot-file-security');
const { assertRootRequirements } = require('./file-path-security');
const { initializeFileHistory, validateHistoryCheckpoint, writeTip } = require('./pilot-file-checkpoints');
const { handleObsAppendLocked } = require('./pilot-file-obs');
const { verifyPilotFileCohortReopen } = require('./pilot-file-reopen');

const ENROLLED_PILOT_COHORTS = new WeakMap();
const COHORT_SERIALIZATIONS = new WeakMap();
// Private care-append channel. The cohort arms it from inside its own entity lock
// immediately before the authority entry point, which consumes it one-shot. There
// is no exported arm/set function, so a caller cannot supply or forge a journal.
const CARE_APPEND_CHANNELS = new WeakMap();
const LENGTH_PREFERENCE_JOURNALS = new WeakMap();
const WEIGHT_PREFERENCE_JOURNALS = new WeakMap();
const cohortMemberAccess = require('./pilot-file-cohort-members').createCohortMemberAccess({
  enrolledCohorts: ENROLLED_PILOT_COHORTS, preferenceJournals: LENGTH_PREFERENCE_JOURNALS,
  weightPreferenceJournals: WEIGHT_PREFERENCE_JOURNALS,
  careJournals: CARE_APPEND_CHANNELS, serializations: COHORT_SERIALIZATIONS
});
const continuityOperations = require('./pilot-file-continuity-operation').createContinuityOperationRegistry();
const observationOperations = require('./pilot-file-observation-operation').createObservationOperationRegistry();
const reservationOperations = require('./pilot-file-reservation-operation').createReservationOperationRegistry();
const {
  CAP_PROFILE_MAX_BYTES
} = require('./pilot-file-profile');
const {
  CapsExceededError,
  BlockedStateError,
  InvalidRangeError,
  IntegrityViolationError,
  IncarnationMismatchError
} = require('./file-errors');
const cohortWorkflowGates = require('./pilot-file-cohort-workflow-gates').createCohortWorkflowGates(BlockedStateError);
const { blockedUnsupported } = cohortWorkflowGates;

const { createCostCounters } = require('./pilot-file-cost-counters');
const { assertTerrariumInRegistry } = require('./pilot-file-registry');

const { validateTransactionId } = require('./pilot-file-continuity-operation');

function checkIncarnationsComplete(inc, expectedIncarnations) {
  if (!inc || typeof inc !== 'object') throw new IncarnationMismatchError('Cursor rootIncarnations object required');
  for (const r of ['N', 'T', 'R']) {
    if (inc[r] !== expectedIncarnations[r]) {
      throw new IncarnationMismatchError(`Cursor root ${r} incarnation mismatch: expected ${expectedIncarnations[r]}, got ${inc[r]}`);
    }
  }
}

function createPilotFileCohort(options = {}) {
  const careContinuityEnabled = require('./pilot-component-authority-contract').readCareContinuityFlag(options);
  if (careContinuityEnabled) require('./pilot-care-continuity-contract').assertCareContinuityOptions(options);
  const weightPreferenceContract = require('./pilot-weight-preference-contract');
  const weightPreferenceEnabled = weightPreferenceContract.readWeightPreferenceFlag(options);
  if (weightPreferenceEnabled) weightPreferenceContract.assertWeightPreferenceOptions(options);
  const {
    root, terrariumId = 'forest-1', historyRows = 0, fault = () => {},
    roots: inputRoots, journalRoot: inputJournalRoot, registry: inputRegistry,
    incarnations: inputIncarnations, costTracker, reopenOnly = false,
    authenticatedSession = false, continuityEnabled = false, birthEnabled = false,
    reservedPublication = false, recoveryEnabled = false, authOutboxEnabled = false,
    careEnabled = false, lengthEnabled = false, lengthPreferenceEnabled = false
  } = options;
  if (lengthEnabled && !careEnabled) throw new TypeError('Native length append requires care enablement');
  if (lengthPreferenceEnabled && (!careEnabled || !lengthEnabled || continuityEnabled && !careContinuityEnabled || birthEnabled ||
      reservedPublication || recoveryEnabled || authOutboxEnabled)) {
    throw new TypeError('Native length preferences require care and length with no optional cohorts');
  }
  if (weightPreferenceEnabled && (!careEnabled || lengthEnabled || lengthPreferenceEnabled ||
      continuityEnabled || birthEnabled || reservedPublication || recoveryEnabled || authOutboxEnabled)) {
    throw new TypeError('Native weight preferences require care and no length or optional cohorts');
  }
  if (careEnabled && continuityEnabled && !careContinuityEnabled) {
    throw Object.assign(new Error('careEnabled cannot combine with continuity without careContinuityEnabled'), { code: 'SOURCE_CONTRACT_MISMATCH' });
  }
  const registry = inputRegistry || {
    version: 1,
    terrariums: [{ id: terrariumId, name: `Generated ${terrariumId}`, has_camera: false, has_sensors: false }],
    contexts: {}
  };
  assertTerrariumInRegistry(registry, terrariumId);
  if (!root && (!inputRoots || !inputJournalRoot)) {
    throw new TypeError('root directory or explicit roots and journalRoot required');
  }
  const roots = Object.freeze(Object.fromEntries(Object.entries(inputRoots || {
    N: path.join(root, 'N'),
    T: path.join(root, 'T'),
    R: path.join(root, 'R')
  }).map(([rootName, directory]) => [rootName, path.resolve(directory)])));
  const journalRoot = path.resolve(inputJournalRoot || path.join(root, 'pilot-journal'));
  const incarnations = Object.freeze({ ...(inputIncarnations || {
    N: 'inc-n-pilot-1',
    T: 'inc-t-pilot-1',
    R: 'inc-r-pilot-1'
  }) });

  let intentsDir;
  let pubsDir;
  let stateDir;
  let pubsLogPath;

  if (reopenOnly) {
    const verified = verifyPilotFileCohortReopen({
      roots,
      journalRoot,
      terrariumId,
      registry,
      incarnations
    });
    intentsDir = verified.intentsDir;
    pubsDir = verified.pubsDir;
    stateDir = verified.stateDir;
    pubsLogPath = verified.pubsLogPath;
  } else {
    for (const dir of Object.values(roots)) privateDirectory(dir, true);
    assertRootRequirements(roots, journalRoot);
    assertGeneratedBaseline(roots.N, terrariumId);
    payloadPath(roots.N, `${terrariumId}/enclosure_baseline.json`, true);
    privateDirectory(path.join(roots.R, terrariumId), true);
    ensureTerrariumBaseline({ roots, terrariumId, registry, historyRows });

    const journalDirs = initPilotJournalDirectories(journalRoot);
    intentsDir = journalDirs.intentsDir;
    pubsDir = journalDirs.pubsDir;
    stateDir = journalDirs.stateDir;
    pubsLogPath = path.join(pubsDir, 'publications.jsonl');
  }

  const journalLockHandle = acquirePilotJournalLock(journalRoot);
  let parsedLog;
  let freshBinding = false;
  try {
    if (reopenOnly) {
      verifyPilotFileCohortReopen({
        roots,
        journalRoot,
        terrariumId,
        registry,
        incarnations
      });
    } else {
      freshBinding = !privateFile(path.join(journalRoot, 'binding.json'), true);
      if (freshBinding && Object.values(roots).some(directory => privateFile(path.join(directory, '.bw-research-incarnation'), true))) {
        throw new BlockedStateError('Previously bound roots cannot be silently reseeded after journal loss');
      }
      verifyOrPersistBinding(journalRoot, roots, incarnations);
      initializeFileHistory({ journalRoot, pubsDir, intentsDir, stateDir, freshBinding });
    }
    parsedLog = parsePilotPublicationsLogStrict(pubsLogPath, { allowWeightPreference: weightPreferenceEnabled });
    validateHistoryCheckpoint(pubsDir, stateDir, parsedLog);
  } catch (err) {
    journalLockHandle.release();
     if ((careEnabled || lengthEnabled) && err.message === 'Publication history rolled back or changed behind its durable tip') {
      throw Object.assign(new Error(err.message), {
        code: 'CARE_AUTHORITY_REFUSED', reason: 'PUBLICATION_TIP_LOG_MISMATCH'
      });
    }
    throw err;
  }
  const publicationsMap = parsedLog.publicationsMap;
  const processedTransactions = new Map(parsedLog.txMap);
  try { require('./pilot-file-continuity-noops').restoreContinuityNoops(journalRoot, processedTransactions, continuityEnabled); }
  catch (error) { journalLockHandle.release(); throw error; }

  const seqState = {
    lastSequence: parsedLog.lastSequence,
    lastDigest: parsedLog.lastDigest
  };

  const costs = costTracker || createCostCounters();
  if (careEnabled && !costs.careCustody) {
    if (!Object.isExtensible(costs)) throw new TypeError('Care cost tracker must be extensible for measured custody work');
    costs.careCustody = {
      currentReads: { count: 0, bytes: 0 },
      sourceReads: { count: 0, bytes: 0 },
      historyManifestReads: { count: 0, bytes: 0 },
      historyObjectReads: { count: 0, bytes: 0 },
      hashes: { count: 0, bytes: 0 },
      chainVerifications: { count: 0 },
      publicationReads: { count: 0, bytes: 0 },
      checkpointReads: { count: 0, bytes: 0 },
      lockEvents: {
        baselineAcquisitions: 0, observationCadences: 0,
        sourceTransactionsActive: 0, authorityTransactionsActive: 0
      }, ledgers: { weight: {}, ...(lengthEnabled ? { length: {} } : {}) },
      preference: {
        historyManifestReads: { count: 0, bytes: 0 },
        historyObjectReads: { count: 0, bytes: 0 }, hashes: { count: 0, bytes: 0 },
        historyObjectWrites: { count: 0, bytes: 0 }, chainVerifications: { count: 0 },
        nativeScopeSourceReads: { count: 0, bytes: 0 }, setterCalls: 0, nativeIO: null
      }
    };
  }
  if ((lengthPreferenceEnabled || weightPreferenceEnabled) && !costs.careCustody.preference) {
    costs.careCustody.preference = {
      historyManifestReads: { count: 0, bytes: 0 },
      historyObjectReads: { count: 0, bytes: 0 }, hashes: { count: 0, bytes: 0 },
      historyObjectWrites: { count: 0, bytes: 0 }, chainVerifications: { count: 0 },
      nativeScopeSourceReads: { count: 0, bytes: 0 }, setterCalls: 0, nativeIO: null
    };
  }
  costs.startup.count += 1;
  costs.journalMetadata.count += 1;
  if (fs.existsSync(pubsLogPath)) costs.journalMetadata.bytes += fs.statSync(pubsLogPath).size;

  let closed = false;
  const activeProfileContextsByLock = new Map();
  const activeObsContextsByLock = new Map();
  const jsonlStates = new Map();

  const positiveCohorts = ['observation_append', 'profile_put', 'profile_delete'];
  const blockedWorkflows = ['baseline', 'config', 'uploads', 'reference', 'rawT', 'unclassified'];
  if (careEnabled) positiveCohorts.push('care_append'); else blockedWorkflows.push('care');
  if (lengthEnabled) positiveCohorts.push('care_length_append');
  if (lengthPreferenceEnabled) positiveCohorts.push('care_preference_replace');
  if (weightPreferenceEnabled) positiveCohorts.push('care_weight_unit_preference_replace');
  if (continuityEnabled) positiveCohorts.push('continuity_merge'); else blockedWorkflows.push('continuity');
  if (birthEnabled) positiveCohorts.push('observation_birth');
  if (reservedPublication) positiveCohorts.push('continuity_reserved_publish');
  const contextEvidence = Object.freeze({
    terrariumId,
    contextEpoch: registry.contexts[terrariumId] || null,
    supportedPositiveCohorts: Object.freeze(positiveCohorts),
    blockedFileWorkflows: Object.freeze(blockedWorkflows),
    admissionDisposition: 'CONTROLLED_POSITIVE_PILOT',
    researchWitness: 'REAL_MUTATION_LOCK_COUPLED'
  });

  function assertOpen() {
    if (closed) throw new BlockedStateError('Pilot cohort handle is closed');
  }

  let serialization = null;

  function withEntityLock(relPath, fn, recovery = false, reserved = false) {
    // Every writer reserves synchronously in the same FIFO before any await.
    const run = recovery ? serialization.runRecovery : reserved ? serialization.runReserved : serialization.runWriter;
    return run(async ticket => {
      if (recovery) {
        assertOpen();
        require('./pilot-component-bootstrap').assertAuthenticatedFileWriter(cohort);
      } else if (reserved) {
        assertOpen();
        require('./pilot-component-bootstrap').assertAuthenticatedFileWriter(cohort);
      }
      // Constructor-supplied fault instrumentation only; runtime callers cannot
      // fetch the serializer or obtain a ticket through membership metadata.
      fault('cohort-ticket', Object.freeze({ ticket }));
      return fn(ticket);
    });
  }

  function assertWriterReady() {
    assertOpen();
    if (careEnabled) require('./pilot-component-authority').assertCarePendingBeforeBaseline(cohort);
    require('./pilot-component-bootstrap').assertAuthenticatedFileWriter(cohort);
    require('./pilot-component-authority').assertReservedWriterReady(cohort);
    if (listPreparedIntents(intentsDir).length) throw new BlockedStateError('Pending intent requires explicit recovery');
  }

  const observationStore = createObservationLogStore({
    fs,
    withObservationLock: async (obsDir, fileName, fn, options = {}) => {
      const obsLockKey = path.join(obsDir, fileName);
      const callCtx = options.pilotContext || activeObsContextsByLock.get(obsLockKey);
      return withObservationLock(obsDir, fileName, async () => {
        let lockedContext = callCtx;
        if (callCtx?.isBirth) {
          const status = require('./pilot-file-observation-birth').determineObservationAllocationStatus({
            cohort, relPath: callCtx.relPath, fullPath: path.join(obsDir, fileName), authenticatedSession
          });
          if (!status.isBirth) lockedContext = Object.freeze({ ...callCtx, isBirth: false });
        }
        if (lockedContext?.isBirth) return observationOperations.execute({ cohort,
          transactionId: lockedContext.transactionId, events: lockedContext.record }, async operation => {
          try { return await executeLockedObservation(lockedContext, operation); }
          finally { require('./pilot-file-observation-birth').revokeObservationBirthPhase(operation); }
        });
        return executeLockedObservation(lockedContext, null);
        async function executeLockedObservation(callCtx, operation) {
        if (callCtx && callCtx.isBirth && typeof callCtx.executeBirthPreparation === 'function') {
          const prepRes = callCtx.executeBirthPreparation({
            operation,
            processedTransactions,
            assertWriterReady,
            cohortState: { publicationsMap, jsonlStates, intentsDir, pubsDir, stateDir },
            fault
          });
          if (prepRes?.replayed) {
            return prepRes.result;
          }
        }
        require('./pilot-component-bootstrap').assertAuthenticatedFileWriter(cohort, callCtx ? path.join(obsDir, fileName) : null, callCtx?.opCap);
        if (!callCtx) return fn();
        return handleObsAppendLocked({
          ctx: callCtx,
          obsDir,
          fileName,
          fn,
          stateDir,
          pubsDir,
          intentsDir,
          publicationsMap,
          processedTransactions,
          jsonlStates,
          seqState,
          incarnations,
          registry,
          costs,
          fault
        });
        }
      }, options);
    }
  });

  const profileService = require('./pilot-file-profile-service').createCohortProfileService({
    fs, roots, registry, incarnations, intentsDir, pubsDir, publicationsMap,
    processedTransactions, seqState, costs, fault,
    getCohort: () => cohort, activeProfileContextsByLock
  });

  async function appendObservation({ transactionId, terrariumId: tid, record, lockOptions = {} }) {
    assertOpen();
    lockOptions = require('./pilot-file-observation-operation').sanitizeObservationLockOptions(lockOptions);
    validateTransactionId(transactionId);
    require('./pilot-component-authority').assertContinuityOperationIdAvailable(cohort, transactionId);
    assertTerrariumInRegistry(registry, tid);

    const {
      callCtx,
      obsDir,
      fileName,
      relPath,
      frozenRecord
    } = require('./pilot-file-observation-birth').prepareObservationAppendContext({
      cohort, tid, record, transactionId, registry, authenticatedSession, roots
    });

    const obsLockKey = path.join(obsDir, fileName);
    return withEntityLock(relPath, async ticket => {
      if (careEnabled) await require('./pilot-component-authority')
        .assertCareOperationIdAvailable(cohort, transactionId, ticket);
      activeObsContextsByLock.set(obsLockKey, callCtx);
      try {
        return await observationStore.appendObservationEntry(obsDir, fileName, frozenRecord, { ...lockOptions, pilotContext: callCtx });
      } finally {
        activeObsContextsByLock.delete(obsLockKey);
      }
    });
  }

  async function putProfile({ transactionId, terrariumId: tid, residentId, contextEpoch, expectedRevision, profile }) {
    assertOpen();
    profile = require('./pilot-component-cut').deepCloneAndFreeze(profile || {});
    validateTransactionId(transactionId);
    require('./pilot-component-authority').assertContinuityOperationIdAvailable(cohort, transactionId);
    assertTerrariumInRegistry(registry, tid);
    if (!residentId || typeof residentId !== 'string' || !RESIDENT_ID.test(residentId)) {
      throw new TypeError('Valid residentId matching RESIDENT_ID pattern required');
    }

    const estimatedSize = Buffer.byteLength(JSON.stringify(profile));
    if (estimatedSize > CAP_PROFILE_MAX_BYTES) {
      throw new CapsExceededError(`Profile exceeds 256 KiB cap: ${estimatedSize} bytes`);
    }

    const relPath = `${tid}/${residentId}.json`;
    const callCtx = Object.freeze({
      type: 'put',
      cohort,
      transactionId,
      terrariumId: tid,
      residentId,
      contextEpoch,
      expectedRevision,
      profile,
      relPath
    });

    const lockKey = path.join(roots.N, tid, 'enclosure_baseline.json.mutation-lock');
    return withEntityLock(relPath, async ticket => {
      if (careEnabled) await require('./pilot-component-authority')
        .assertCareOperationIdAvailable(cohort, transactionId, ticket);
      payloadPath(roots.R, relPath, true);
      activeProfileContextsByLock.set(lockKey, callCtx);
      try {
        const res = await profileService.put({
          terrariumId: tid,
          residentId,
          context_epoch: contextEpoch,
          expected_revision: expectedRevision,
          story: profile?.story || '',
          highlights: profile?.highlights || []
        }, { pilotContext: callCtx });
        if (res?.replayed === true) return res;
        return { transactionId, sequence: seqState.lastSequence, digest: seqState.lastDigest, profile: res, status: 'COMMITTED', replayed: false };
      } finally {
        activeProfileContextsByLock.delete(lockKey);
      }
    });
  }

  async function deleteProfile({ transactionId, terrariumId: tid, residentId, contextEpoch, expectedRevision }) {
    assertOpen();
    validateTransactionId(transactionId);
    require('./pilot-component-authority').assertContinuityOperationIdAvailable(cohort, transactionId);
    assertTerrariumInRegistry(registry, tid);
    if (!residentId || typeof residentId !== 'string' || !RESIDENT_ID.test(residentId)) {
      throw new TypeError('Valid residentId matching RESIDENT_ID pattern required');
    }

    const relPath = `${tid}/${residentId}.json`;
    const callCtx = Object.freeze({
      type: 'delete',
      cohort,
      transactionId,
      terrariumId: tid,
      residentId,
      contextEpoch,
      expectedRevision,
      relPath
    });

    const lockKey = path.join(roots.N, tid, 'enclosure_baseline.json.mutation-lock');
    return withEntityLock(relPath, async ticket => {
      if (careEnabled) await require('./pilot-component-authority')
        .assertCareOperationIdAvailable(cohort, transactionId, ticket);
      payloadPath(roots.R, relPath, true);
      activeProfileContextsByLock.set(lockKey, callCtx);
      try {
        const res = await profileService.delete({
          terrariumId: tid,
          residentId,
          context_epoch: contextEpoch,
          expected_revision: expectedRevision
        }, { pilotContext: callCtx });
        if (res?.replayed === true) return res;
        return { transactionId, sequence: seqState.lastSequence, digest: seqState.lastDigest, result: res, status: 'COMMITTED', replayed: false };
      } finally {
        activeProfileContextsByLock.delete(lockKey);
      }
    });
  }

  async function mergeContinuity({ installationContext, transactionId, events }) {
    assertOpen();
    validateTransactionId(transactionId);
    events = require('./pilot-component-cut').deepCloneAndFreeze(events);
    return withEntityLock('continuity', ticket => continuityOperations.execute({ cohort, transactionId, events }, operation =>
      require('./pilot-file-continuity').runCohortContinuityMerge({ operation,
        continuityEnabled, installationContext, transactionId, events, cohort, roots, incarnations,
        intentsDir, pubsDir, stateDir, publicationsMap, processedTransactions, seqState, costs, fault,
        writerTicket: ticket })));
  }

  const { reserveContinuity, publishReservedContinuity } = require('./pilot-file-continuity-reserved').createReservedCohortMethods({
    getCohort: () => cohort, enabled: reservedPublication,
    serialize: callback => withEntityLock('continuity', callback, false, true),
    context: { roots, incarnations, journalRoot, intentsDir, pubsDir, stateDir,
      publicationsMap, processedTransactions, seqState, costs, fault, recoveryEnabled, authOutboxEnabled }, operations: reservationOperations
  });

  function cursor() {
    assertOpen();
    return {
      sequence: seqState.lastSequence,
      digest: seqState.lastDigest,
      rootIncarnations: { ...incarnations }
    };
  }

  function readRange({ after, through }) {
    assertOpen();
    if (!after || typeof after !== 'object' || !through || typeof through !== 'object') {
      throw new TypeError('Cursor objects after and through are required');
    }

    checkIncarnationsComplete(after.rootIncarnations, incarnations);
    checkIncarnationsComplete(through.rootIncarnations, incarnations);

    const startSeq = BigInt(after.sequence);
    const endSeq = BigInt(through.sequence);

    if (startSeq > endSeq) {
      throw new InvalidRangeError(`Invalid sequence range: after (${after.sequence}) > through (${through.sequence})`);
    }

    if (startSeq === 0n) {
      if (after.digest !== ZERO_DIGEST) throw new IntegrityViolationError('Initial cursor digest must be ZERO_DIGEST');
    } else {
      const atAfter = publicationsMap.get(after.sequence);
      if (!atAfter || atAfter.digest !== after.digest) {
        throw new IntegrityViolationError(`Cursor after digest mismatch at sequence ${after.sequence}`);
      }
    }

    if (endSeq === 0n) {
      if (through.digest !== ZERO_DIGEST) throw new IntegrityViolationError('Through digest at sequence 0 must be ZERO_DIGEST');
      return [];
    }

    const atThrough = publicationsMap.get(through.sequence);
    if (!atThrough || atThrough.digest !== through.digest) {
      throw new IntegrityViolationError(`Cursor through digest mismatch at sequence ${through.sequence}`);
    }

    const records = [];
    let curSeq = startSeq + 1n;
    let expectedParent = startSeq === 0n ? ZERO_DIGEST : after.digest;

    while (curSeq <= endSeq) {
      const s = String(curSeq);
      const rec = publicationsMap.get(s);
      if (!rec) throw new IntegrityViolationError(`Missing contiguous publication sequence ${s}`);
      if (rec.parentDigest !== expectedParent) throw new IntegrityViolationError(`Cryptographic chain broken at sequence ${s}`);

      const allowedKinds = ['observation_append', 'profile_put', 'profile_delete'];
      if (continuityEnabled) allowedKinds.push('continuity_merge');
      if (careEnabled) allowedKinds.push('care_append');
      if (lengthEnabled) allowedKinds.push('care_length_append');
      if (lengthPreferenceEnabled) allowedKinds.push('care_preference_replace');
      if (weightPreferenceEnabled) allowedKinds.push('care_weight_unit_preference_replace');
      if (!allowedKinds.includes(rec.kind)) {
        throw new IntegrityViolationError(`Invalid record kind: ${rec.kind}`);
      }
      if (rec.sourceIncarnation !== incarnations[rec.root]) {
        throw new IntegrityViolationError(`Record root incarnation mismatch at sequence ${s}`);
      }
      if (rec.kind === 'observation_append' && (!rec.sourceRange || !rec.sourceRange.from || !rec.sourceRange.to)) {
        throw new IntegrityViolationError(`Observation record missing sourceRange at sequence ${s}`);
      }
      if (rec.kind === 'continuity_merge') require('./pilot-file-continuity').assertInstallationScopeBound({
        roots, terrariumId, incarnation: incarnations.N, scopeSha256: rec.projectedOperation?.installationScopeSha256 });

      validatePublication(rec, {
        allowLengthAppend: lengthEnabled,
        allowLengthPreference: lengthPreferenceEnabled,
        allowWeightPreference: weightPreferenceEnabled
      });
      const wire = { ...rec };
      delete wire.digest;
      if (sha256(canonicalJson(wire)) !== rec.digest) throw new IntegrityViolationError('Mutable publication digest mismatch');
      records.push(JSON.parse(JSON.stringify(rec)));
      expectedParent = rec.digest;
      curSeq += 1n;
    }

    return records;
  }

  async function recoverLocked() {
    assertOpen();
    require('./pilot-component-bootstrap').assertAuthenticatedFileWriter(cohort);
    const reloaded = parsePilotPublicationsLogStrict(pubsLogPath, { allowWeightPreference: weightPreferenceEnabled });
    validateHistoryCheckpoint(pubsDir, stateDir, reloaded);
    seqState.lastSequence = reloaded.lastSequence;
    seqState.lastDigest = reloaded.lastDigest;
    for (const [k, v] of reloaded.publicationsMap) publicationsMap.set(k, v);
    for (const [k, v] of reloaded.txMap) processedTransactions.set(k, v);

    const intents = listPreparedIntents(intentsDir);
    const results = [];
    for (const intentEntry of intents) {
      const outcome = await reconcileSingleIntent({
        intentEntry,
        roots,
        incarnations,
        registry,
        pubsDir,
        intentsDir,
        publicationsMap,
        seqState,
        stateDir,
        jsonlStates,
        processedTransactions,
        costs
      });
      results.push(outcome);
    }
    if (results.every(result => result.status !== 'BLOCKED')) writeTip(pubsDir, seqState.lastSequence, seqState.lastDigest);
    return results;
  }

  async function recover() {
    require('./pilot-component-bootstrap').assertAuthenticatedRecoveryAllowed(cohort);
    return withEntityLock('recovery', recoverLocked, true);
  }

  function close() {
    if (serialization && !serialization.isQuiescent()) {
      throw new BlockedStateError('Cannot close a cohort with active or queued native operations');
    }
    if (!closed) {
      closed = true;
      journalLockHandle.release();
    }
  }

  let appendCareEntry;
  let careCustodyEntry;
  let replaceLengthPreferenceEntry;
  let replaceWeightUnitPreferenceEntry;

  const cohort = {
    registry, roots, journalRoot, contextEvidence, costCounters: costs,
    get costs() { return costs; },
    isOpen: () => !closed,
    isQuiescent: () => Boolean(serialization && serialization.isQuiescent()),
    appendObservation, putProfile, deleteProfile, mergeContinuity,
    reserveContinuity, publishReservedContinuity, cursor, readRange, recover, close,
    appendCare: (...args) => appendCareEntry(...args),
    careCustody: (...args) => careCustodyEntry(...args),
    replaceLengthPreference: (...args) => replaceLengthPreferenceEntry(...args),
    replaceWeightUnitPreference: (...args) => replaceWeightUnitPreferenceEntry(...args),
    ...cohortWorkflowGates.unsupportedMethods
  };
  const careEntries = require('./pilot-file-cohort-care-entries').createCohortCareEntries({
    cohort, careEnabled, assertOpen, blockedUnsupported, registry, roots, stateDir, pubsDir,
    intentsDir, publicationsMap, processedTransactions, seqState, incarnations, costs,
    jsonlStates, withEntityLock, lengthEnabled, lengthPreferenceEnabled,
    armChannel: (target, journal) => CARE_APPEND_CHANNELS.set(target, journal),
    clearChannel: target => CARE_APPEND_CHANNELS.delete(target)
  });
  appendCareEntry = careEntries.appendCare;
  careCustodyEntry = careEntries.careCustody;
  replaceLengthPreferenceEntry = require('./pilot-file-cohort-preference').createLengthPreferenceOperation({
    cohort, assertOpen, isEnabled: lengthPreferenceEnabled, withEntityLock,
    blockedUnsupported, registerJournal: (target, journal) => {
      if (journal) LENGTH_PREFERENCE_JOURNALS.set(target, journal);
      else LENGTH_PREFERENCE_JOURNALS.delete(target);
    },
    terrariumId, roots, incarnations, intentsDir, pubsDir, stateDir, publicationsMap,
    processedTransactions, seqState, costs
  });
  replaceWeightUnitPreferenceEntry = require('./pilot-file-cohort-preference').createWeightPreferenceOperation({
    cohort, assertOpen, isEnabled: weightPreferenceEnabled, withEntityLock,
    blockedUnsupported, registerJournal: (target, journal) => {
      if (journal) WEIGHT_PREFERENCE_JOURNALS.set(target, journal);
      else WEIGHT_PREFERENCE_JOURNALS.delete(target);
    },
    terrariumId, roots, incarnations, intentsDir, pubsDir, stateDir, publicationsMap,
    processedTransactions, seqState, costs
  });
  Object.assign(cohort, require('./pilot-component-care-consumers').createCohortCareConsumerMethods({
    cohort, careEnabled, lengthEnabled, lengthPreferenceEnabled, assertOpen,
    blockedCare: () => blockedUnsupported('care', 'CARE_PARTIAL_APPEND_UNCERTAINTY')
  }));

  const cohortMethods = Object.freeze({ ...cohort });

  serialization = require('./pilot-file-cohort-serialization').createCohortSerialization({
    cohort,
    assertOpen,
    assertWriterReady,
    freshGenesis: Boolean(careEnabled && freshBinding && seqState.lastSequence === '0'),
    assertReservedReady: () => {
      assertOpen();
      require('./pilot-component-bootstrap').assertAuthenticatedFileWriter(cohort);
    }
  });
  COHORT_SERIALIZATIONS.set(cohort, serialization);

  ENROLLED_PILOT_COHORTS.set(cohort, Object.freeze({
    roots: roots ? Object.freeze({ ...roots }) : null,
    journalRoot: journalRoot ? path.resolve(journalRoot) : null,
    registry: registry ? Object.freeze({ ...registry }) : null,
    incarnations: incarnations ? Object.freeze({ ...incarnations }) : null,
    costCounters: costs, terrariumId: terrariumId || null,
    isOpen: () => !closed, methods: cohortMethods,
    continuityEnabled: Boolean(continuityEnabled), birthEnabled: Boolean(birthEnabled),
    reservedPublication: Boolean(reservedPublication), recoveryEnabled: Boolean(recoveryEnabled),
    authOutboxEnabled: Boolean(authOutboxEnabled), careEnabled: Boolean(careEnabled),
    lengthEnabled: Boolean(lengthEnabled), lengthPreferenceEnabled: Boolean(lengthPreferenceEnabled),
    weightPreferenceEnabled: Boolean(weightPreferenceEnabled),
    careContinuityEnabled: Boolean(careContinuityEnabled),
    freshCareGenesis: Boolean(careEnabled && freshBinding && seqState.lastSequence === '0'), enrolledAtMs: Date.now()
  }));

  // Register the constructor-owned coordinator once with the private authority closure.
  require('./pilot-component-authority').attachCareCohortSerialization(cohort, serialization);

  Object.freeze(cohort);
  return cohort;
}

function validateEnrolledPilotCohort(cohort, { expectedRoots = null, expectedJournalRoot = null, expectedIncarnations = null } = {}) {
  if (!cohort || typeof cohort !== 'object') {
    const err = new Error('Cohort instance is required');
    err.code = 'UNSUPPORTED_NATIVE_SOURCE';
    err.reason = 'FORGED_SOURCE_CONTEXT';
    throw err;
  }
  const binding = ENROLLED_PILOT_COHORTS.get(cohort);
  if (!binding) {
    const err = new Error('File cohort instance is not an approved enrolled cohort');
    err.code = 'UNSUPPORTED_NATIVE_SOURCE';
    err.reason = 'FORGED_SOURCE_CONTEXT';
    throw err;
  }
  if (binding.methods) {
    for (const [key, origMethod] of Object.entries(binding.methods)) {
      if (cohort[key] !== origMethod) {
        const err = new Error(`File cohort method ${key} was replaced or tampered with`);
        err.code = 'UNSUPPORTED_NATIVE_SOURCE';
        err.reason = 'FORGED_SOURCE_CONTEXT';
        throw err;
      }
    }
  }
  if (typeof binding.isOpen === 'function' && !binding.isOpen()) {
    throw Object.assign(new Error('File cohort handle bound to context is closed'), { code: 'UNSUPPORTED_NATIVE_SOURCE', reason: 'COHORT_CLOSED' });
  }
  if (typeof cohort.isOpen === 'function' && !cohort.isOpen()) {
    throw Object.assign(new Error('File cohort handle bound to context is closed'), { code: 'UNSUPPORTED_NATIVE_SOURCE', reason: 'COHORT_CLOSED' });
  }
  if (expectedJournalRoot && binding.journalRoot !== path.resolve(expectedJournalRoot)) {
    throw Object.assign(new Error(`Cohort journal root mismatch: expected ${path.resolve(expectedJournalRoot)}, found ${binding.journalRoot}`), { code: 'UNSUPPORTED_NATIVE_SOURCE', reason: 'ROOT_PATH_MISMATCH' });
  }
  if (expectedRoots && binding.roots) {
    for (const r of ['N', 'T', 'R']) {
      if (expectedRoots[r] && binding.roots[r] && path.resolve(expectedRoots[r]) !== path.resolve(binding.roots[r])) {
        throw Object.assign(new Error(`Cohort root ${r} path mismatch`), { code: 'UNSUPPORTED_NATIVE_SOURCE', reason: 'ROOT_PATH_MISMATCH' });
      }
    }
  }
  if (expectedIncarnations && binding.incarnations) {
    for (const r of ['N', 'T', 'R']) {
      if (expectedIncarnations[r] && binding.incarnations[r] !== expectedIncarnations[r]) {
        throw Object.assign(new Error(`Cohort incarnation ${r} mismatch`), { code: 'UNSUPPORTED_NATIVE_SOURCE', reason: 'INCARNATION_MISMATCH' });
      }
    }
  }
  return binding;
}

function reopenPilotFileCohort(options = {}) {
  return createPilotFileCohort({ ...options, reopenOnly: true });
}

function getActiveContinuityOperation(operation) {
  const record = continuityOperations.lookup(operation);
  validateEnrolledPilotCohort(record.cohort);
  return record;
}

function getActiveObservationOperation(operation) {
  let binding;
  try { binding = observationOperations.lookup(operation); }
  catch { throw Object.assign(new Error('Observation operation was not issued by the genuine native-lock cohort'), {
    code: 'FORGED_OBSERVATION_OPERATION_CAPABILITY'
  }); }
  validateEnrolledPilotCohort(binding.cohort);
  return binding;
}

function getActiveReservationOperation(operation) {
  const record = reservationOperations.lookup(operation);
  validateEnrolledPilotCohort(record.cohort);
  return record;
}

module.exports = {
  createCostCounters,
  assertTerrariumInRegistry,
  validateTransactionId,
  checkIncarnationsComplete,
  ensureTerrariumBaseline,
  createPilotFileCohort,
  reopenPilotFileCohort,
  validateEnrolledPilotCohort,
  ...cohortMemberAccess,
  getActiveContinuityOperation,
  getActiveObservationOperation,
  getActiveReservationOperation,
  CAP_PROFILE_MAX_BYTES
};
