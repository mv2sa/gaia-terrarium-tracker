'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { receiptStore: defaultReceiptStore, bootId: defaultBootId } = require('../local-ci/gate-receipt');
const { captureCandidate: defaultCaptureCandidate, compareCandidate, sourceIdentity } = require('../local-ci/candidate-inputs');
const { createCandidateSnapshot: defaultCreateSnapshot, validateScratchParent } = require('../local-ci/candidate-snapshot');
const { runSnapshotProcess: defaultRunSnapshotProcess } = require('../local-ci/snapshot-process');
const { buildAdminProfileBinding, validateAdminProfileReport } = require('../local-ci/admin-profile');
const { RELEASE_RESERVATION_CLASS, validateAdminDelta } = require('./admin-change-policy');
const { createReleaseReservationV2Store, ACCEPTANCE_CLASS, MAX_LIFETIME_MS,
  canonicalJsonString, domainHash } = require('./release-reservation-v2-store');
const { makeGit, checkReleaseAvailability: defaultCheckReleaseAvailability } = require('./admin-acceptance-private');
const { repository } = require('./source-state');
const { createReservationCheckerReadScope, deriveReservationCheckerClosure, sameReservationCheckerClosure } = require('./release-reservation-v2-dependencies');
const { ensureReservationCheckerQualification, verifyReservationCheckerQualification } = require('./release-reservation-v2-qualification');
const { readHistoricalReservationRoot, canonicalRepository, refuse, OID_40, HASH_64, UUID } = require('./release-reservation-v2-provenance');
const { assertReservationLineageAvailable } = require('./release-reservation-v2-lineage');
const { DUAL_IMAGE_REPOSITORIES } = require('../../lib/services/release-ledger');

const CANDIDATE_IDENTITY_FIELDS = Object.freeze(['head', 'candidateTree', 'comparisonBase', 'fingerprint',
  'sourceDigest', 'policyDigest', 'dependencyDigest', 'toolchainDigest', 'environmentDigest']);

function fail(category, message, details) {
  try {
    refuse(category, message || 'Inactive release-reservation-v2 validation refused.');
  } catch (error) {
    if (details && Object.getPrototypeOf(details) === Object.prototype) Object.assign(error, details);
    throw error;
  }
}

function clockValue(now) {
  const value = now();
  if (!Number.isSafeInteger(value) || value < 0) fail('evidence-unavailable', 'Reservation validation clock is invalid.');
  return value;
}

function checkCancelled(signal) {
  if (signal?.aborted) fail('cancelled', 'Release-reservation-v2 validation was cancelled.');
}

function candidateIdentity(candidate) {
  if (!candidate || !OID_40.test(candidate.head || '') || !OID_40.test(candidate.candidateTree || '') ||
      !OID_40.test(candidate.comparisonBase || '') || !HASH_64.test(candidate.fingerprint || '') ||
      ['sourceDigest', 'policyDigest', 'dependencyDigest', 'toolchainDigest', 'environmentDigest']
        .some(key => !HASH_64.test(candidate[key] || ''))) {
    fail('candidate-unavailable', 'Current reservation candidate identity is incomplete.');
  }
  return candidate;
}

function candidateDiffFields(first, second) {
  if (!first || !second) return ['missing-candidate'];
  return CANDIDATE_IDENTITY_FIELDS.filter(key => first[key] !== second[key]);
}

function sameCandidate(first, second) {
  return candidateDiffFields(first, second).length === 0;
}

function assertCandidateComponents(candidate, anchor) {
  // Policy and installed dependency bytes are historical application contract.
  // Toolchain/environment digests bind this fresh run and are location-specific.
  for (const key of ['policyDigest', 'dependencyDigest']) {
    if (candidate[key] !== anchor.rootReceipt[key]) {
      fail('candidate-mismatch', `Current reservation ${key} differs from the historical full acceptance.`);
    }
  }
}

function prefetchPriorQualification(context) {
  // A fresh qualification may seed bytes, but the normal closure/provenance checks remain authoritative.
  const source = context.nativeRoot.root;
  const repo = canonicalRepository(context.repositoryRaw);
  for (const id of context.store.listQualifications()) {
    const qualification = context.store.readQualification(id);
    if (qualification.repository !== repo || qualification.sourceAnchorId !== source.anchorId ||
        qualification.sourceCommit !== context.remoteBase || qualification.sourceTree !== context.baseTree) continue;
    context.readScope.prefetchBlobs({ entries: qualification.checkerClosure.entries, tree: qualification.sourceTree });
    return;
  }
}

function assertCandidateState({ git, cwd, candidate, expectedBase }) {
  candidateIdentity(candidate);
  if (candidate.comparisonBase !== expectedBase || git.nulText(['status', '--porcelain', '-z']) !== '' ||
      git.text(['rev-parse', '--show-toplevel']) !== cwd ||
      git.text(['rev-parse', 'HEAD^{commit}']) !== candidate.head ||
      git.text(['rev-parse', 'HEAD^{tree}']) !== candidate.candidateTree) {
    fail('candidate-mismatch', 'Reservation candidate must be clean, committed and pinned to the current F base.');
  }
  const parents = git.text(['rev-list', '--parents', '-n', '1', 'HEAD']).split(/\s+/).filter(Boolean);
  if (parents.length !== 2 || parents[0] !== candidate.head || parents[1] !== expectedBase ||
      git.text(['rev-parse', '--verify', 'origin/master^{commit}']) !== expectedBase) {
    fail('candidate-mismatch', 'Reservation candidate must have one parent equal to fresh origin/master F.');
  }
  const source = sourceIdentity(cwd);
  if (source.candidateTree !== candidate.candidateTree || source.sourceDigest !== candidate.sourceDigest) {
    fail('candidate-mismatch', 'Reservation candidate index or working bytes changed after capture.');
  }
}

function closedRemote(remote, repo) {
  if (typeof remote !== 'function') fail('candidate-unavailable', 'A fresh read-only remote base adapter is required.');
  const endpoint = `repos/${repo}/git/ref/heads/master`;
  return async () => {
    const response = await remote({ method: 'GET', endpoint });
    const base = response?.object?.sha;
    if (!OID_40.test(base || '')) fail('candidate-unavailable', 'Fresh remote master base is unavailable.');
    return base;
  };
}

function createDefaultRemote({ cwd, signal, home, createReadonlyRemoteImpl }) {
  const createRemote = createReadonlyRemoteImpl || require('./readonly-remote').createReadonlyRemote;
  return createRemote({ cwd, signal, home });
}

function validateAvailability(value, version, revision, boot, startedAt, endedAt) {
  if (!value || Object.keys(value).sort().join('\0') !==
      ['version', 'releaseVersion', 'releaseRevision', 'checkedAt', 'boot', 'gitTagExists', 'imageResults'].sort().join('\0') ||
      value.version !== 1 || value.releaseVersion !== version || value.releaseRevision !== revision ||
      value.boot !== boot || value.gitTagExists !== false || !Number.isSafeInteger(value.checkedAt) ||
      value.checkedAt < startedAt || value.checkedAt > endedAt || !Array.isArray(value.imageResults) ||
      value.imageResults.length !== DUAL_IMAGE_REPOSITORIES.length ||
      value.imageResults.some((result, index) => !result ||
        Object.keys(result).sort().join('\0') !== ['repository', 'exists'].sort().join('\0') ||
        result.repository !== DUAL_IMAGE_REPOSITORIES[index] || result.exists !== false)) {
    fail('availability-unavailable', 'Fresh Git tag or image namespace availability is unknown or collided.');
  }
}

function sameAvailability(first, second) {
  return Boolean(first && second && first.version === second.version &&
    first.releaseVersion === second.releaseVersion && first.releaseRevision === second.releaseRevision &&
    first.boot === second.boot && first.gitTagExists === second.gitTagExists &&
    JSON.stringify(first.imageResults) === JSON.stringify(second.imageResults));
}

function snapshotConsumer(unlock, state) {
  return record => {
    if (typeof unlock.registerConsumer !== 'function') {
      throw Object.assign(new Error('Reservation snapshot consumer registration unavailable.'), { cleanupUnknown: true });
    }
    const release = unlock.registerConsumer(record);
    if (typeof release !== 'function') {
      throw Object.assign(new Error('Reservation snapshot consumer release unavailable.'), { cleanupUnknown: true });
    }
    state.registered++;
    let released = false;
    return () => {
      if (released) return;
      release();
      released = true;
      state.released++;
    };
  };
}

function assertAllowedInputs(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    fail('invalid-input', 'Reservation validation options must be a fixed object.');
  }
  if (Object.hasOwn(options, 'anchorId') || Object.hasOwn(options, 'root') ||
      Object.hasOwn(options, 'historicalRoot') || Object.hasOwn(options, 'anchor') ||
      Object.hasOwn(options, 'qualification') || Object.hasOwn(options, 'receipt') ||
      Object.hasOwn(options, 'review') || Object.hasOwn(options, 'predecessorOperationId')) {
    fail('invalid-input', 'Reservation validation accepts only an application anchor ID, never caller proof records.');
  }
  if (!HASH_64.test(options.applicationAnchorId || '')) {
    fail('invalid-input', 'A registered historical application anchor ID is required.');
  }
}

function createValidationContext(options, cwd) {
  return {
    ...options,
    cwd,
    fsImpl: options.fsImpl || fs,
    captureCandidateImpl: options.captureCandidateImpl || defaultCaptureCandidate,
    snapshotImpl: options.snapshotImpl || defaultCreateSnapshot,
    runSnapshotProcessImpl: options.runSnapshotProcessImpl || defaultRunSnapshotProcess,
    receiptStoreImpl: options.receiptStoreImpl || defaultReceiptStore,
    checkAvailabilityImpl: options.checkAvailabilityImpl || defaultCheckReleaseAvailability,
    now: options.now || (() => Date.now()),
    bootIdImpl: options.bootIdImpl || defaultBootId,
    uuidImpl: options.uuidImpl || (() => crypto.randomUUID()),
    state: { retainLock: false, unlock: null, disposable: null }
  };
}

function initializeValidationStore(context, cwd, options) {
  context.git = makeGit(cwd, options.gitImpl);
  context.gitImpl = options.gitImpl;
  context.gitBufferImpl = options.gitBufferImpl;
  context.commonDir = path.resolve(context.git.text(['rev-parse', '--path-format=absolute', '--git-common-dir']));
  context.store = createReleaseReservationV2Store({ commonDir: context.commonDir, fsImpl: context.fsImpl });
}

async function validateReleaseReservationV2(options = {}) {
  assertAllowedInputs(options);
  let cwd;
  try { cwd = fs.realpathSync(options.cwd || process.cwd()); }
  catch (_) { fail('invalid-input', 'Reservation validation checkout is unavailable.'); }
  const context = createValidationContext(options, cwd);
  checkCancelled(context.signal);
  initializeValidationStore(context, cwd, options);
  try { context.state.unlock = context.receiptStoreImpl(cwd).lock({ reclaim: false }); }
  catch (_) { fail('candidate-unavailable', 'An existing or uncertain full-gate run blocks reservation validation.'); }
  try {
    context.startedAt = clockValue(context.now);
    context.boot = context.bootIdImpl();
    if (!UUID.test(context.boot || '')) fail('evidence-unavailable', 'Current system boot identity is invalid.');
    context.nativeRoot = readHistoricalReservationRoot({ cwd, anchorId: options.applicationAnchorId,
      fsImpl: context.fsImpl, gitImpl: options.gitImpl });
    context.anchor = context.nativeRoot.anchor;
    context.repositoryRaw = repository(context.git.text(['remote', 'get-url', 'origin']));
    const pushRepositories = context.git.text(['remote', 'get-url', '--push', '--all', 'origin'])
      .split('\n').map(repository);
    if (pushRepositories.length !== 1 || pushRepositories[0] !== context.repositoryRaw ||
        canonicalRepository(context.repositoryRaw) !== context.nativeRoot.root.repository) {
      fail('historical-root-unavailable', 'Current repository differs from the registered application root.');
    }
    context.readRemote = options.readRemote || createDefaultRemote({ cwd, signal: context.signal,
      home: context.env?.HOME || process.env.HOME, createReadonlyRemoteImpl: context.createReadonlyRemoteImpl });
    context.readFreshBase = closedRemote(context.readRemote, context.repositoryRaw);
    context.remoteBase = await context.readFreshBase();
    checkCancelled(context.signal);
    if (context.remoteBase !== context.nativeRoot.root.sourceCommit) {
      fail('candidate-mismatch', 'Fresh remote master must equal the registered historical F commit.');
    }
    context.initialCandidate = candidateIdentity(await context.captureCandidateImpl({ cwd }));
    checkCancelled(context.signal);
    context.readScope = createReservationCheckerReadScope(context.git, {
      policyDigest: context.initialCandidate.policyDigest
    });
    context.git = context.readScope.git;
    if (context.scratchParent) validateScratchParent(context.scratchParent, {
      cwd, candidate: context.initialCandidate, requiredBytes: 0
    });
    assertCandidateComponents(context.initialCandidate, context.anchor);
    assertCandidateState({ git: context.git, cwd, candidate: context.initialCandidate, expectedBase: context.remoteBase });
    context.baseTree = context.git.text(['rev-parse', `${context.remoteBase}^{tree}`]);
    if (context.baseTree !== context.nativeRoot.root.sourceTree) {
      fail('candidate-mismatch', 'Fresh F tree differs from the registered historical squash tree.');
    }
    try {
      context.delta = await validateAdminDelta({
        acceptanceClass: RELEASE_RESERVATION_CLASS,
        baseTree: context.baseTree,
        candidateTree: context.initialCandidate.candidateTree,
        anchorRevision: context.nativeRoot.root.sourceCommit,
        readTree: tree => context.git.nulText(['ls-tree', '-r', '-z', tree]),
        readBlob: blob => context.git.buffer(['cat-file', 'blob', blob], context.gitBufferImpl)
      });
    } catch (error) {
      if (error?.code === 'RELEASE_RESERVATION_V2_REFUSED') throw error;
      fail('candidate-mismatch', 'Unchanged v1 reservation structural policy refused the candidate.');
    }
    if (context.delta.acceptanceClass !== RELEASE_RESERVATION_CLASS ||
        !Array.isArray(context.delta.changedPaths) || context.delta.changedPaths.length !== 1 ||
        context.delta.changedPaths[0] !== 'release-ledger.jsonl' ||
        context.delta.entry?.revision !== context.nativeRoot.root.sourceCommit) {
      fail('candidate-mismatch', 'Reservation structural delta is not one canonical append at F.');
    }
    prefetchPriorQualification(context);
    checkCancelled(context.signal);
    let baseClosure, candidateClosure;
    try {
      baseClosure = deriveReservationCheckerClosure({ git: context.git, tree: context.baseTree }).closure;
      candidateClosure = deriveReservationCheckerClosure({ git: context.git,
        tree: context.initialCandidate.candidateTree }).closure;
    } catch (_) {
      fail('checker-qualification-unavailable', 'Current reservation checker bytes have no genuine merged qualification yet.');
    }
    if (!sameReservationCheckerClosure(baseClosure, candidateClosure)) {
      fail('checker-qualification-unavailable', 'Reservation candidate changed the qualified checker closure.');
    }
    context.closure = baseClosure;
    context.qualification = ensureReservationCheckerQualification({
      repository: context.repositoryRaw,
      cwd,
      baseCommit: context.remoteBase,
      baseTree: context.baseTree,
      closureDigest: context.closure.digest,
      git: context.git,
      commonDir: context.commonDir,
      fsImpl: context.fsImpl
    });
    assertReservationLineageAvailable({ cwd, anchorId: options.applicationAnchorId,
      fsImpl: context.fsImpl, gitImpl: options.gitImpl });
    context.initialAvailability = await checkAvailability(context,
      context.initialCandidate, context.delta.entry.version, context.nativeRoot.root.sourceCommit);
    context.validationRunId = context.uuidImpl();
    if (!UUID.test(context.validationRunId || '')) fail('invalid-input', 'Reservation validation run ID must be a UUID.');
    context.binding = buildAdminProfileBinding({
      acceptanceClass: RELEASE_RESERVATION_CLASS,
      anchorId: context.nativeRoot.root.anchorId,
      validationRunId: context.validationRunId,
      rootReceiptSha256: context.nativeRoot.root.receiptSha256,
      boot: context.boot,
      startedAt: context.startedAt,
      candidate: context.initialCandidate
    });
    const report = await executeSnapshotProfile(context);
    return await publishEvidence(context, report);
  } catch (error) {
    await cleanupKnownSnapshot(context, error);
    if (error?.code === 'RELEASE_RESERVATION_V2_REFUSED') throw error;
    if (error?.cleanupUnknown === true || context.state.retainLock) {
      fail('cleanup-unknown', 'Reservation snapshot ownership or cleanup could not be confirmed.');
    }
    if (context.profileStarted) fail('profile-failed', 'The complete fixed reservation profile did not settle successfully.');
    fail('candidate-unavailable', 'Fresh release-reservation-v2 candidate validation is unavailable.');
  } finally {
    if (!context.state.retainLock && context.state.unlock) releaseGateLock(context.state);
  }
}

async function checkAvailability(context, candidate, version, revision) {
  checkCancelled(context.signal);
  let value;
  try {
    value = await context.checkAvailabilityImpl({
      candidate, version, revision, anchorRevision: context.nativeRoot.root.sourceCommit,
      cwd: context.cwd, now: context.now, boot: context.boot,
      signal: context.signal, execImpl: context.availabilityExecImpl, fsImpl: context.fsImpl
    });
  } catch (_) {
    fail('availability-unavailable', 'Fresh release tag and image availability could not be established.');
  }
  checkCancelled(context.signal);
  const checkedAt = clockValue(context.now);
  if (checkedAt < context.startedAt) fail('availability-unavailable', 'Reservation availability clock moved backwards.');
  validateAvailability(value, version, revision, context.boot, context.startedAt, checkedAt);
  return value;
}

async function executeSnapshotProfile(context) {
  const { state, cwd, snapshotImpl, initialCandidate, scratchParent, store, binding, signal } = context;
  context.profileStarted = true;
  try { state.disposable = await snapshotImpl({ cwd, candidate: initialCandidate, scratchParent }); }
  catch (error) { state.retainLock = true; error.cleanupUnknown = true; throw error; }
  await state.disposable.verify();
  checkCancelled(signal);
  state.consumerState = { registered: 0, released: 0 };
  const bindingPath = path.join(path.dirname(state.disposable.cwd), 'admin-profile-binding.json');
  store.writeExclusiveFile(bindingPath, canonicalJsonString(binding), 65536);
  const report = await context.runSnapshotProcessImpl({
    cwd: state.disposable.cwd,
    origin: cwd,
    candidate: initialCandidate,
    signal: signal || new AbortController().signal,
    mode: binding.mode,
    adminBinding: binding,
    adminBindingPath: bindingPath,
    registerConsumer: snapshotConsumer(state.unlock, state.consumerState)
  });
  if (!state.consumerState.registered || state.consumerState.registered !== state.consumerState.released) {
    state.retainLock = true;
    const error = new Error('Release-reservation-v2 profile consumer termination was not confirmed.');
    error.cleanupUnknown = true;
    throw error;
  }
  try { validateAdminProfileReport(report, binding); }
  catch (_) { fail('profile-failed', 'The existing v1 reservation adapter returned a noncanonical profile report.'); }
  await state.disposable.verify();
  try { await state.disposable.cleanup(); state.disposable = null; }
  catch (error) { state.retainLock = true; error.cleanupUnknown = true; throw error; }
  return report;
}

async function cleanupKnownSnapshot(context, error) {
  const state = context.state;
  if (error?.cleanupUnknown === true) state.retainLock = true;
  const consumers = state.consumerState;
  if (consumers?.registered > 0 && consumers.registered !== consumers.released) {
    state.retainLock = true;
    error.cleanupUnknown = true;
  }
  if (!state.retainLock && state.disposable) {
    try { await state.disposable.cleanup(); state.disposable = null; }
    catch (_) { state.retainLock = true; error.cleanupUnknown = true; }
  }
}

async function publishEvidence(context, report) {
  const { cwd, initialCandidate, nativeRoot, closure, qualification } = context;
  checkCancelled(context.signal);
  const observedRemoteBase = await context.readFreshBase();
  checkCancelled(context.signal);
  if (observedRemoteBase !== context.remoteBase) {
    fail('candidate-mismatch', 'Fresh remote master moved during reservation profile execution.');
  }
  const observedCandidate = candidateIdentity(await context.captureCandidateImpl({ cwd }));
  if (!compareCandidate(initialCandidate, observedCandidate) || !sameCandidate(initialCandidate, observedCandidate)) {
    const differingFields = candidateDiffFields(initialCandidate, observedCandidate);
    if (!differingFields.length) differingFields.push('fingerprint');
    fail('candidate-mismatch', `Reservation candidate or captured runtime components drifted during execution (differing fields: ${differingFields.join(', ')}).`, { differingFields });
  }
  assertCandidateComponents(observedCandidate, context.anchor);
  assertCandidateState({ git: context.git, cwd, candidate: observedCandidate, expectedBase: context.remoteBase });
  const observedClosure = deriveReservationCheckerClosure({ git: context.git,
    tree: observedCandidate.candidateTree }).closure;
  if (!sameReservationCheckerClosure(observedClosure, closure)) {
    fail('checker-qualification-unavailable', 'Reservation checker closure drifted during profile execution.');
  }
  const observedQualification = verifyReservationCheckerQualification({
    qualification: qualification.qualification,
    repository: context.repositoryRaw,
    cwd,
    baseCommit: context.remoteBase,
    baseTree: context.baseTree,
    git: context.git,
    commonDir: context.commonDir,
    fsImpl: context.fsImpl
  });
  if (observedQualification.qualification.qualificationId !== qualification.qualification.qualificationId) {
    fail('checker-qualification-unavailable', 'Genuine reservation checker qualification changed during validation.');
  }
  const observedRoot = readHistoricalReservationRoot({ cwd, anchorId: nativeRoot.root.anchorId,
    fsImpl: context.fsImpl, gitImpl: context.gitImpl });
  if (canonicalJsonString(observedRoot.root) !== canonicalJsonString(nativeRoot.root)) {
    fail('historical-root-unavailable', 'Native application root changed during reservation validation.');
  }
  const lineage = assertReservationLineageAvailable({ cwd, anchorId: nativeRoot.root.anchorId,
    fsImpl: context.fsImpl, gitImpl: context.gitImpl });
  if (lineage.exhausted) fail('lineage-exhausted', 'F transition was consumed during profile execution.');

  const finalAvailability = await checkAvailability(context, observedCandidate,
    context.delta.entry.version, nativeRoot.root.sourceCommit);
  if (!sameAvailability(context.initialAvailability, finalAvailability)) {
    fail('availability-unavailable', 'Release availability changed during reservation validation.');
  }
  checkCancelled(context.signal);
  const finalRemoteBase = await context.readFreshBase();
  checkCancelled(context.signal);
  if (finalRemoteBase !== context.remoteBase) {
    fail('candidate-mismatch', 'Fresh remote master moved at the reservation evidence fence.');
  }

  const lastCandidate = captureSynchronously(context.captureCandidateImpl, cwd);
  if (!sameCandidate(initialCandidate, lastCandidate)) {
    const differingFields = candidateDiffFields(initialCandidate, lastCandidate);
    fail('candidate-mismatch', `Reservation candidate changed at the evidence issue fence (differing fields: ${differingFields.join(', ')}).`, { differingFields });
  }
  assertCandidateComponents(lastCandidate, context.anchor);
  assertCandidateState({ git: context.git, cwd, candidate: lastCandidate, expectedBase: context.remoteBase });
  const lastClosure = deriveReservationCheckerClosure({ git: context.git, tree: lastCandidate.candidateTree }).closure;
  if (!sameReservationCheckerClosure(lastClosure, closure)) {
    fail('checker-qualification-unavailable', 'Reservation checker closure changed at the evidence issue fence.');
  }
  const lastQualification = verifyReservationCheckerQualification({
    qualification: qualification.qualification,
    repository: context.repositoryRaw,
    cwd,
    baseCommit: context.remoteBase,
    baseTree: context.baseTree,
    git: context.git,
    commonDir: context.commonDir,
    fsImpl: context.fsImpl
  });
  if (lastQualification.qualification.qualificationId !== qualification.qualification.qualificationId) {
    fail('checker-qualification-unavailable', 'Reservation checker qualification changed at the evidence issue fence.');
  }
  const lastRoot = readHistoricalReservationRoot({ cwd, anchorId: nativeRoot.root.anchorId,
    fsImpl: context.fsImpl, gitImpl: context.gitImpl });
  if (canonicalJsonString(lastRoot.root) !== canonicalJsonString(nativeRoot.root)) {
    fail('historical-root-unavailable', 'Historical root registration changed at the evidence issue fence.');
  }
  const finalLineage = assertReservationLineageAvailable({ cwd, anchorId: nativeRoot.root.anchorId,
    fsImpl: context.fsImpl, gitImpl: context.gitImpl });
  if (finalLineage.exhausted) fail('lineage-exhausted', 'F transition was consumed at the evidence issue fence.');
  checkCancelled(context.signal);
  const observedAt = clockValue(context.now);
  if (observedAt < context.startedAt || observedAt > context.startedAt + MAX_LIFETIME_MS) {
    fail('evidence-expired', 'Reservation validation exceeded its new one-hour evidence window.');
  }
  const finalBoot = context.bootIdImpl();
  if (finalBoot !== context.boot) fail('evidence-unavailable', 'System boot changed during reservation validation.');
  checkCancelled(context.signal);
  const endedAt = clockValue(context.now);
  if (endedAt < observedAt || endedAt > context.startedAt + MAX_LIFETIME_MS) {
    fail('evidence-expired', 'Reservation evidence expired at its final local clock fence.');
  }
  return writeEvidence(context, report, lastCandidate, finalAvailability, endedAt);
}

function captureSynchronously(capture, cwd) {
  let candidate;
  try { candidate = capture({ cwd }); }
  catch (_) { fail('candidate-unavailable', 'Synchronous current candidate capture failed.'); }
  if (candidate && typeof candidate.then === 'function') {
    fail('candidate-unavailable', 'Final reservation candidate capture must be synchronous.');
  }
  return candidateIdentity(candidate);
}

function writeEvidence(context, report, candidate, availability, endedAt) {
  const { store, startedAt, validationRunId, qualification, closure, delta, nativeRoot, binding } = context;
  const expiresAt = startedAt + MAX_LIFETIME_MS;
  if (endedAt > expiresAt) fail('evidence-expired', 'Reservation validation is already expired.');
  const body = {
    version: 2,
    kind: 'release-reservation-v2-evidence',
    acceptanceClass: ACCEPTANCE_CLASS,
    qualificationId: qualification.qualification.qualificationId,
    sourceAnchorId: nativeRoot.root.anchorId,
    sourceOperationId: nativeRoot.root.sourceOperationId,
    repository: nativeRoot.root.repository,
    sourceCommit: nativeRoot.root.sourceCommit,
    sourceTree: nativeRoot.root.sourceTree,
    baseOid: nativeRoot.root.baseOid,
    sourceRunId: nativeRoot.root.sourceRunId,
    sourceFingerprint: nativeRoot.root.sourceFingerprint,
    validationRunId,
    head: candidate.head,
    tree: candidate.candidateTree,
    comparisonBase: candidate.comparisonBase,
    baseTree: context.baseTree,
    fingerprint: candidate.fingerprint,
    componentDigests: {
      sourceDigest: candidate.sourceDigest,
      policyDigest: candidate.policyDigest,
      dependencyDigest: candidate.dependencyDigest,
      toolchainDigest: candidate.toolchainDigest,
      environmentDigest: candidate.environmentDigest,
      checkerDigest: closure.digest
    },
    checkerClosureDigest: closure.digest,
    classification: {
      version: 2,
      acceptanceClass: ACCEPTANCE_CLASS,
      baseTree: context.baseTree,
      candidateTree: candidate.candidateTree,
      changedPaths: [...delta.changedPaths].sort(),
      releaseVersion: delta.entry.version,
      releaseRevision: delta.entry.revision
    },
    executionProfile: {
      acceptanceClass: binding.acceptanceClass,
      mode: binding.mode,
      bindingSha256: crypto.createHash('sha256').update(canonicalJsonString(binding)).digest('hex')
    },
    commands: [...report.commands],
    outcomes: report.results.map(result => ({ ...result })),
    availability,
    status: 'passed',
    times: { startedAt, endedAt, durationMs: endedAt - startedAt, expiresAt },
    boot: context.boot,
    fullRun: false,
    receiptPublished: false,
    authority: false,
    admissionEnabled: false
  };
  const evidence = { evidenceId: domainHash('evidence', body, 'evidenceId'), ...body };
  store.writeEvidence(evidence);
  const reread = store.readEvidence(evidence.evidenceId);
  if (canonicalJsonString(reread) !== canonicalJsonString(evidence)) {
    fail('evidence-unavailable', 'Release-reservation-v2 evidence did not persist identically.');
  }
  return {
    evidenceId: evidence.evidenceId,
    validationRunId,
    acceptanceClass: ACCEPTANCE_CLASS,
    fullRun: false,
    receiptPublished: false,
    authority: false,
    admissionEnabled: false
  };
}

function releaseGateLock(state) {
  const unlock = state.unlock;
  state.unlock = null;
  try { unlock(); }
  catch (error) {
    state.retainLock = true;
    error.cleanupUnknown = true;
    fail('cleanup-unknown', 'Full-gate exclusion lock cleanup is uncertain.');
  }
}

function verifyCandidateEvidence({ candidate, evidence, captureCandidateImpl, cwd, native, git }) {
  const freshCandidate = captureSynchronously(captureCandidateImpl, cwd);
  const captureDiff = candidateDiffFields(candidate, freshCandidate);
  const evidenceDiff = candidateDiffFields(freshCandidate, {
    head: evidence.head,
    candidateTree: evidence.tree,
    comparisonBase: evidence.comparisonBase,
    fingerprint: evidence.fingerprint,
    ...evidence.componentDigests
  });
  if (captureDiff.length || evidenceDiff.length) {
    const differingFields = [...new Set([...captureDiff, ...evidenceDiff])];
    const reasons = [];
    if (captureDiff.length) reasons.push(`repeated capture differing fields: ${captureDiff.join(', ')}`);
    if (evidenceDiff.length) reasons.push(`evidence differing fields: ${evidenceDiff.join(', ')}`);
    fail('candidate-mismatch', `Current candidate differs from the exact release-reservation-v2 evidence (${reasons.join('; ')}).`, {
      differingFields,
      ...(captureDiff.length ? { repeatedCaptureDiff: captureDiff } : {}),
      ...(evidenceDiff.length ? { evidenceDiff } : {})
    });
  }
  if (evidence.comparisonBase !== native.root.sourceCommit || evidence.baseTree !== native.root.sourceTree ||
      evidence.classification.releaseRevision !== native.root.sourceCommit) {
    fail('candidate-mismatch', 'Reservation evidence no longer binds to its exact F base.');
  }
  assertCandidateComponents(freshCandidate, native.anchor);
  assertCandidateState({ git, cwd, candidate: freshCandidate, expectedBase: native.root.sourceCommit });
  const baseTree = git.text(['rev-parse', `${native.root.sourceCommit}^{tree}`]);
  if (baseTree !== evidence.baseTree) {
    fail('candidate-mismatch', 'Current F tree differs from the recorded reservation base tree.');
  }
  return { freshCandidate, baseTree };
}

function verifyCheckerEvidence({ readScope, qualification, git, freshCandidate, evidence,
  repositoryRaw, cwd, native, baseTree, commonDir, fsImpl, signal }) {
  readScope.prefetchBlobs({ entries: qualification.checkerClosure.entries, tree: qualification.sourceTree });
  checkCancelled(signal);
  const closure = deriveReservationCheckerClosure({ git, tree: baseTree }).closure;
  const candidateClosure = deriveReservationCheckerClosure({ git, tree: freshCandidate.candidateTree }).closure;
  if (!sameReservationCheckerClosure(closure, candidateClosure) ||
      closure.digest !== evidence.checkerClosureDigest || closure.digest !== qualification.checkerClosureDigest) {
    fail('checker-qualification-unavailable', 'Current reservation checker closure differs from evidence or qualification.');
  }
  verifyReservationCheckerQualification({ qualification, repository: repositoryRaw,
    cwd, baseCommit: native.root.sourceCommit, baseTree, git, commonDir, fsImpl });
  return closure;
}

function verifyExecutionProfileEvidence({ evidence, native, freshCandidate }) {
  const binding = buildAdminProfileBinding({
    acceptanceClass: RELEASE_RESERVATION_CLASS,
    anchorId: native.root.anchorId,
    validationRunId: evidence.validationRunId,
    rootReceiptSha256: native.root.receiptSha256,
    boot: evidence.boot,
    startedAt: evidence.times.startedAt,
    candidate: freshCandidate
  });
  const bindingSha256 = crypto.createHash('sha256').update(canonicalJsonString(binding)).digest('hex');
  if (bindingSha256 !== evidence.executionProfile.bindingSha256) {
    fail('evidence-unavailable', 'Recorded v1 execution adapter binding differs from the semantic v2 evidence.');
  }
  try {
    validateAdminProfileReport({
      acceptanceClass: evidence.executionProfile.acceptanceClass,
      commands: evidence.commands,
      results: evidence.outcomes,
      wallTimeMs: evidence.times.durationMs,
      fullRun: false,
      receiptPublished: false,
      authority: false
    }, binding);
  } catch (_) {
    fail('evidence-unavailable', 'Stored reservation profile evidence differs from the fixed v1 execution adapter.');
  }
  return binding;
}

function verifyReleaseReservationV2(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    fail('invalid-input', 'Reservation verification options must be a fixed object.');
  }
  let cwd;
  try { cwd = fs.realpathSync(options.cwd || process.cwd()); }
  catch (_) { fail('invalid-input', 'Reservation verification checkout is unavailable.'); }
  const {
    candidate, evidenceId, captureCandidateImpl = defaultCaptureCandidate,
    fsImpl = fs, gitImpl, now = () => Date.now(), bootIdImpl = defaultBootId,
    receiptStoreImpl = defaultReceiptStore, signal, validateCandidate, inFlight
  } = options;
  checkCancelled(signal);
  if (!candidate || !HASH_64.test(evidenceId || '') ||
      Object.hasOwn(options, 'root') || Object.hasOwn(options, 'historicalRoot') ||
      Object.hasOwn(options, 'qualification') || Object.hasOwn(options, 'anchor')) {
    fail('invalid-input', 'A captured candidate and native release-reservation-v2 evidence ID are required.');
  }
  const readScope = createReservationCheckerReadScope(makeGit(cwd, gitImpl), {
    policyDigest: candidate.policyDigest
  });
  const git = readScope.git;
  const commonDir = path.resolve(git.text(['rev-parse', '--path-format=absolute', '--git-common-dir']));
  const store = createReleaseReservationV2Store({ commonDir, fsImpl });
  const unlock = receiptStoreImpl(cwd).lock({ reclaim: false });
  try {
    const firstAt = clockValue(now);
    const firstBoot = bootIdImpl();
    const evidence = store.readEvidence(evidenceId);
    if (firstAt < evidence.times.endedAt || firstAt > evidence.times.expiresAt) {
      fail('evidence-expired', 'Release-reservation-v2 evidence is incomplete, expired or the clock moved backwards.');
    }
    if (firstBoot !== evidence.boot) fail('evidence-expired', 'Release-reservation-v2 evidence belongs to a different boot.');
    const repositoryRaw = repository(git.text(['remote', 'get-url', 'origin']));
    if (canonicalRepository(repositoryRaw) !== evidence.repository) {
      fail('historical-root-unavailable', 'Release-reservation-v2 evidence belongs to a different repository.');
    }
    const native = readHistoricalReservationRoot({ cwd, anchorId: evidence.sourceAnchorId, fsImpl, gitImpl });
    if (native.root.sourceOperationId !== evidence.sourceOperationId ||
        native.root.sourceCommit !== evidence.sourceCommit || native.root.sourceTree !== evidence.sourceTree ||
        native.root.baseOid !== evidence.baseOid || native.root.sourceRunId !== evidence.sourceRunId ||
        native.root.sourceFingerprint !== evidence.sourceFingerprint ||
        native.root.repository !== evidence.repository) {
      fail('historical-root-unavailable', 'Release-reservation-v2 evidence does not join its registered application root.');
    }
    const qualification = store.readQualification(evidence.qualificationId);
    const { freshCandidate, baseTree } = verifyCandidateEvidence({
      candidate, evidence, captureCandidateImpl, cwd, native, git
    });
    const closure = verifyCheckerEvidence({ readScope, qualification, git, freshCandidate, evidence,
      repositoryRaw, cwd, native, baseTree, commonDir, fsImpl, signal });
    verifyExecutionProfileEvidence({ evidence, native, freshCandidate });
    assertReservationLineageAvailable({ cwd, anchorId: native.root.anchorId, fsImpl, gitImpl, inFlight });

    if (validateCandidate !== undefined) {
      if (typeof validateCandidate !== 'function') fail('invalid-input', 'Outgoing validation callback must be synchronous.');
      let callbackResult;
      try { callbackResult = validateCandidate(freshCandidate); }
      catch (_) { fail('candidate-mismatch', 'Outgoing candidate validation refused release-reservation-v2 evidence.'); }
      if (callbackResult && typeof callbackResult.then === 'function') {
        fail('invalid-input', 'Outgoing validation callback must not return a promise.');
      }
      if (callbackResult === false || callbackResult?.ok === false || callbackResult?.valid === false) {
        fail('candidate-mismatch', 'Outgoing candidate validation refused release-reservation-v2 evidence.');
      }
    }

    const finalCandidate = captureSynchronously(captureCandidateImpl, cwd);
    if (!sameCandidate(freshCandidate, finalCandidate)) {
      const differingFields = candidateDiffFields(freshCandidate, finalCandidate);
      fail('candidate-mismatch', `Candidate changed during the outgoing reservation validation fence (differing fields: ${differingFields.join(', ')}).`, { differingFields });
    }
    const finalEvidence = store.readEvidence(evidenceId);
    const finalQualification = store.readQualification(evidence.qualificationId);
    if (canonicalJsonString(finalEvidence) !== canonicalJsonString(evidence) ||
        canonicalJsonString(finalQualification) !== canonicalJsonString(qualification)) {
      fail('evidence-unavailable', 'Reservation evidence or checker qualification changed during verification.');
    }
    const finalRoot = readHistoricalReservationRoot({ cwd, anchorId: evidence.sourceAnchorId, fsImpl, gitImpl });
    if (canonicalJsonString(finalRoot.root) !== canonicalJsonString(native.root)) {
      fail('historical-root-unavailable', 'Registered application root changed during reservation verification.');
    }
    const finalClosure = deriveReservationCheckerClosure({ git, tree: baseTree }).closure;
    if (!sameReservationCheckerClosure(finalClosure, closure)) {
      fail('checker-qualification-unavailable', 'Current reservation checker closure changed during verification.');
    }
    verifyReservationCheckerQualification({ qualification: finalQualification, repository: repositoryRaw,
      cwd, baseCommit: native.root.sourceCommit, baseTree, git, commonDir, fsImpl });
    assertCandidateState({ git, cwd, candidate: finalCandidate, expectedBase: native.root.sourceCommit });
    assertReservationLineageAvailable({ cwd, anchorId: native.root.anchorId, fsImpl, gitImpl, inFlight });
    checkCancelled(signal);
    const finalAt = clockValue(now);
    const finalBoot = bootIdImpl();
    if (finalAt < firstAt || finalAt < evidence.times.endedAt || finalAt > evidence.times.expiresAt ||
        finalBoot !== firstBoot || finalBoot !== evidence.boot) {
      fail('evidence-expired', 'Reservation evidence expired or its local clock/boot fence changed.');
    }
    checkCancelled(signal);
    return {
      valid: true,
      evidence,
      qualification,
      root: native.root,
      verifiedCandidate: finalCandidate,
      acceptanceClass: ACCEPTANCE_CLASS,
      fullRun: false,
      receiptPublished: false,
      authority: false,
      admissionEnabled: false
    };
  } finally {
    unlock();
  }
}

module.exports = {
  MAX_LIFETIME_MS,
  candidateIdentity,
  sameCandidate,
  assertCandidateState,
  validateReleaseReservationV2,
  verifyReleaseReservationV2,
  validateAvailability,
  sameAvailability,
  captureSynchronously
};
