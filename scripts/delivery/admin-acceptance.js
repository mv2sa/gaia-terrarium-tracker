'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { receiptStore: defaultReceiptStore, reusableReceipt, bootId: defaultBootId } = require('../local-ci/gate-receipt');
const { captureCandidate: defaultCaptureCandidate, compareCandidate, sourceIdentity } = require('../local-ci/candidate-inputs');
const { createCandidateSnapshot: defaultCreateSnapshot, validateScratchParent } = require('../local-ci/candidate-snapshot');
const { runSnapshotProcess: defaultRunSnapshotProcess } = require('../local-ci/snapshot-process');
const { ALL_STAGE_COMMANDS, commandIdentity } = require('../local-ci/command-manifest');
const {
  ADMIN_CLASSES,
  buildAdminProfileBinding,
  validateAdminProfileReport
} = require('../local-ci/admin-profile');
const {
  validateAdminDelta,
  RELEASE_RESERVATION_CLASS,
  PROJECT_CLOSEOUT_CLASS,
  PROJECT_CLOSEOUT_V2_CLASS
} = require('./admin-change-policy');
const { createAdminStore, contentHash, canonicalJsonString } = require('./admin-store');
const { createSourceJournal: defaultCreateSourceJournal } = require('./source-journal');
const { readHistoricalMergeProof: defaultReadHistoricalMergeProof } = require('./source-reconcile');
const { repository } = require('./source-state');
const { checkReleaseAvailability: defaultCheckReleaseAvailability, readGateSnapshots,
  sameGateBytes, verifyGateSnapshots, makeGit } = require('./admin-acceptance-private');
const { DUAL_IMAGE_REPOSITORIES } = require('../../lib/services/release-ledger');
const { createAdmissionCaptureMetrics } = require('../local-ci/capture-metrics');

const MAX_ADMIN_LIFETIME_MS = 3600000;
const MAX_ROOT_LIFETIME_MS = 86400000;
const CANONICAL_FULL_COMMANDS = Object.freeze(ALL_STAGE_COMMANDS.map(commandIdentity));
const HASH_64 = /^[a-f0-9]{64}$/;
const OID_40 = /^[a-f0-9]{40}$/;
const SOURCE_ID = /^[a-f0-9]{32}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

function fail(message) {
  throw new Error(message || 'Administrative acceptance is unavailable.');
}

function checkCancelled(signal) {
  if (signal?.aborted) fail('Administrative validation cancelled.');
}

function captureCandidateOptions(capture, cwd, metricsClock) {
  const request = { cwd };
  if (capture === defaultCaptureCandidate && metricsClock !== undefined) request.metricsClock = metricsClock;
  return request;
}

function captureAdminCandidate(context, phase) {
  return context.captureMetrics.measureAsync(phase, () => context.captureCandidateImpl(
    captureCandidateOptions(context.captureCandidateImpl, context.cwd, context.metricsClock)));
}

function captureAdminCandidateSynchronously(context, phase) {
  return context.captureMetrics.measureSync(phase, () => captureSynchronously(
    context.captureCandidateImpl, context.cwd, context.metricsClock));
}

function clockValue(now) {
  const value = now();
  if (!Number.isSafeInteger(value) || value < 0) fail('Administrative clock is invalid.');
  return value;
}

function rootCandidate(anchor) {
  const root = anchor.rootReceipt;
  return {
    fingerprint: root.fingerprint,
    candidateTree: root.candidateTree,
    comparisonBase: root.comparisonBase,
    sourceDigest: root.sourceDigest,
    policyDigest: root.policyDigest,
    dependencyDigest: root.dependencyDigest,
    toolchainDigest: root.toolchainDigest,
    environmentDigest: root.environmentDigest
  };
}

function assertRootWindow({ anchor, snapshots, boot, time }) {
  verifyGateSnapshots(snapshots, anchor);
  const root = anchor.rootReceipt;
  if (boot !== anchor.originContext.bootId || boot !== root.bootId) fail('Administrative boot identity changed.');
  if (time < anchor.originContext.createdAt || time < root.startedAt) fail('Administrative clock moved backwards.');
  if (time > Math.min(anchor.originContext.createdAt + MAX_ADMIN_LIFETIME_MS,
    root.startedAt + MAX_ROOT_LIFETIME_MS)) fail('Root administrative acceptance has expired.');
  const reusable = reusableReceipt(snapshots.receipt, rootCandidate(anchor), {
    now: time, boot, commands: CANONICAL_FULL_COMMANDS
  });
  if (!reusable) fail('Original full-gate receipt is expired or no longer matches current command policy.');
}

function assertOriginPaths({ cwd, gitDir, commonDir, anchor, git }) {
  if (cwd !== anchor.originContext.cwd || gitDir !== anchor.originContext.gitDir ||
      commonDir !== anchor.originContext.commonDir || fs.realpathSync(cwd) !== cwd) {
    fail('Administrative origin checkout context is missing or relocated.');
  }
  let repo;
  let pushRepos;
  try {
    repo = repository(git.text(['remote', 'get-url', 'origin']));
    pushRepos = git.text(['remote', 'get-url', '--push', '--all', 'origin']).split('\n').map(repository);
  } catch (_) {
    fail('Administrative origin repository binding is unavailable.');
  }
  if (repo !== anchor.repo || pushRepos.length !== 1 || pushRepos[0] !== anchor.repo) {
    fail('Administrative origin repository binding changed.');
  }
}

function assertCandidateComponents(candidate, anchor) {
  for (const key of ['policyDigest', 'dependencyDigest', 'toolchainDigest', 'environmentDigest']) {
    if (candidate[key] !== anchor.rootReceipt[key]) fail(`Qualified ${key} changed from root acceptance.`);
  }
}

function assertCandidateState({ git, cwd, candidate, expectedBase }) {
  if (!candidate || !OID_40.test(candidate.head || '') || !OID_40.test(candidate.candidateTree || '') ||
      !OID_40.test(candidate.comparisonBase || '') || candidate.comparisonBase !== expectedBase) {
    fail('Administrative candidate does not bind to its current pinned comparison base.');
  }
  if (git.nulText(['status', '--porcelain', '-z']) !== '' || git.text(['rev-parse', 'HEAD']) !== candidate.head ||
      git.text(['rev-parse', 'HEAD^{tree}']) !== candidate.candidateTree) {
    fail('Administrative candidate must be committed and clean.');
  }
  const parents = git.text(['rev-list', '--parents', '-n', '1', 'HEAD']).split(/\s+/).filter(Boolean);
  if (parents.length !== 2 || parents[0] !== candidate.head || parents[1] !== expectedBase) {
    fail('Administrative candidate must have exactly one parent equal to its pinned current base.');
  }
  if (git.text(['rev-parse', '--verify', 'origin/master^{commit}']) !== expectedBase) {
    fail('Local origin/master is not the exact pinned administrative comparison base.');
  }
  const source = sourceIdentity(cwd);
  if (source.candidateTree !== candidate.candidateTree) fail('Administrative candidate index tree changed after capture.');
  if (source.sourceDigest !== candidate.sourceDigest) fail('Administrative candidate working bytes changed after capture.');
}

function assertOperationAcceptance(operation, evidence, anchor) {
  const accepted = operation.acceptanceIdentity;
  const pin = operation.pin;
  if (operation.kind !== 'merge' || operation.outcome !== 'verified' || !Number.isSafeInteger(operation.number) ||
      operation.number < 1 || accepted?.receiptId !== evidence.evidenceId || accepted.policy !== evidence.acceptanceClass ||
      accepted.runId !== evidence.validationRunId || accepted.fingerprint !== evidence.fingerprint ||
      accepted.candidateTree !== evidence.tree || accepted.comparisonBase !== evidence.comparisonBase ||
      pin.repo !== anchor.repo || pin.base !== anchor.base || pin.head !== evidence.head ||
      pin.tree !== evidence.tree || pin.baseOid !== evidence.comparisonBase ||
      operation.reviewIdentity?.policy !== 'local-independent-v1' ||
      !HASH_64.test(operation.reviewIdentity?.artifactDigest || '')) {
    fail('Predecessor source merge is not bound to the exact locally issued reservation evidence.');
  }
}

function validateMergeProof(proof, operation, anchor, evidence) {
  const pin = operation.pin;
  if (!proof || proof.repo !== pin.repo || proof.head !== pin.head || proof.tree !== pin.tree ||
      proof.branch !== pin.branch || proof.base !== pin.base || proof.baseOid !== pin.baseOid ||
      proof.number !== operation.number || !OID_40.test(proof.mergedCommit || '') ||
      proof.mergedTree !== evidence.tree || proof.parent !== anchor.sourceCommit || proof.baseOid !== anchor.sourceCommit) {
    fail('Fresh predecessor merge proof is not the exact one-parent reservation squash.');
  }
}

function verifyLocalSquash(git, proof) {
  const values = git.text(['rev-list', '--parents', '-n', '1', proof.mergedCommit]).split(/\s+/).filter(Boolean);
  if (values.length !== 2 || values[0] !== proof.mergedCommit || values[1] !== proof.parent ||
      git.text(['rev-parse', `${proof.mergedCommit}^{tree}`]) !== proof.mergedTree) {
    fail('Local Git objects do not corroborate the verified predecessor squash.');
  }
}

function getOnlyRemote(readRemote, operation) {
  const pull = `repos/${operation.pin.repo}/pulls/${operation.number}`;
  const commits = `repos/${operation.pin.repo}/git/commits/`;
  return request => {
    if (!request || request.method !== 'GET' || Object.keys(request).some(key => !['method', 'endpoint'].includes(key)) ||
        (request.endpoint !== pull && !(request.endpoint.startsWith(commits) &&
          OID_40.test(request.endpoint.slice(commits.length))))) fail('Predecessor proof allows only fixed historical GET requests.');
    return readRemote(request);
  };
}

async function resolvePredecessor({ operationId, store, journal, anchor, git, readRemote,
  readHistoricalMergeProofImpl }) {
  if (!SOURCE_ID.test(operationId || '') || typeof readRemote !== 'function') {
    fail('Closeout predecessor requires a 32-hex source merge operation ID and GET adapter.');
  }
  const operation = journal.read(operationId);
  const evidenceId = operation.acceptanceIdentity?.receiptId;
  if (!HASH_64.test(evidenceId || '') || !store.hasEvidence(evidenceId)) fail('Predecessor receiptId is not locally issued evidence.');
  const evidence = store.readEvidence(evidenceId);
  assertOperationAcceptance(operation, evidence, anchor);
  if (evidence.anchorId !== anchor.anchorId || evidence.acceptanceClass !== RELEASE_RESERVATION_CLASS) {
    fail('Closeout predecessor must be the reservation evidence from this root anchor.');
  }
  const remote = getOnlyRemote(readRemote, operation);
  let proof;
  try {
    proof = await readHistoricalMergeProofImpl({ operation, readRemote: remote });
  } catch (_) {
    fail('Fresh historical squash proof for the reservation is unavailable.');
  }
  validateMergeProof(proof, operation, anchor, evidence);
  verifyLocalSquash(git, proof);
  return {
    operation,
    evidence,
    proof: {
      operationId,
      evidenceId,
      repo: proof.repo,
      head: proof.head,
      tree: proof.tree,
      branch: proof.branch,
      base: proof.base,
      baseOid: proof.baseOid,
      number: proof.number,
      mergedCommit: proof.mergedCommit,
      mergedTree: proof.mergedTree,
      parent: proof.parent
    },
    expectedBase: proof.mergedCommit
  };
}

function validateAvailability(value, acceptanceClass, version, revision, boot, start, end) {
  if (acceptanceClass === PROJECT_CLOSEOUT_CLASS) {
    if (value !== null) fail('Project closeout cannot include release availability results.');
    return;
  }
  if (!value || Object.keys(value).sort().join('\0') !==
      ['version', 'releaseVersion', 'releaseRevision', 'checkedAt', 'boot', 'gitTagExists', 'imageResults'].sort().join('\0') ||
      value.version !== 1 || value.releaseVersion !== version || value.releaseRevision !== revision ||
      value.boot !== boot || value.gitTagExists !== false ||
      !Number.isSafeInteger(value.checkedAt) || value.checkedAt < start || value.checkedAt > end ||
      !Array.isArray(value.imageResults) || value.imageResults.length !== 2 ||
      value.imageResults.some((result, index) => !result ||
        Object.keys(result).sort().join('\0') !== ['repository', 'exists'].sort().join('\0') ||
        result.repository !== DUAL_IMAGE_REPOSITORIES[index] || result.exists !== false)) {
    fail('Candidate release availability is unknown or collided.');
  }
}

function sameAvailability(left, right) {
  if (!left || !right) return left === right;
  return left.version === right.version && left.releaseVersion === right.releaseVersion &&
    left.releaseRevision === right.releaseRevision &&
    left.boot === right.boot && left.gitTagExists === right.gitTagExists &&
    JSON.stringify(left.imageResults) === JSON.stringify(right.imageResults);
}

function snapshotConsumer(unlock, state) {
  return record => {
    if (typeof unlock.registerConsumer !== 'function') {
      throw Object.assign(new Error('Snapshot consumer registration unavailable.'), { cleanupUnknown: true });
    }
    const release = unlock.registerConsumer(record);
    if (typeof release !== 'function') throw Object.assign(new Error('Snapshot consumer release unavailable.'), { cleanupUnknown: true });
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

function scanMergedAdminTransitions({ store, journal, anchor, git }) {
  const evidence = new Map(store.listEvidence().map(id => [id, store.readEvidence(id)]));
  const transitions = [];
  for (const operation of journal.status()) {
    const receiptId = operation.acceptanceIdentity?.receiptId;
    const bound = evidence.get(receiptId);
    if (!bound || bound.anchorId !== anchor.anchorId || operation.kind !== 'merge') continue;
    if (operation.outcome === 'rejected') continue;
    if (operation.outcome !== 'verified') fail('Unresolved administrative source merge blocks further transitions.');
    assertOperationAcceptance(operation, bound, anchor);
    const mergedCommit = operation.phases.at(-1)?.data?.mergedCommit;
    if (!OID_40.test(mergedCommit || '')) fail('Verified administrative merge record lacks its squash commit.');
    verifyLocalSquash(git, { mergedCommit, mergedTree: bound.tree, parent: bound.comparisonBase });
    transitions.push({ operation, evidence: bound, mergedCommit });
  }
  return transitions;
}

function validateMergedLineage({ transitions, acceptanceClass, predecessorOperationId }) {
  const reservationMerges = transitions.filter(item => item.evidence.acceptanceClass === RELEASE_RESERVATION_CLASS);
  const closeoutMerges = transitions.filter(item => item.evidence.acceptanceClass === PROJECT_CLOSEOUT_CLASS);
  if (closeoutMerges.length || reservationMerges.length > 1) fail('Administrative merged lineage is exhausted or repeated.');
  if (acceptanceClass === RELEASE_RESERVATION_CLASS) {
    if (predecessorOperationId || reservationMerges.length) fail('Release reservation is not a valid repeated or predecessor transition.');
    return;
  }
  if (reservationMerges.length) {
    if (reservationMerges.length !== 1 || predecessorOperationId !== reservationMerges[0].operation.operationId) {
      fail('A merged reservation requires its exact source operation as closeout predecessor.');
    }
  } else if (predecessorOperationId) {
    fail('Closeout predecessor does not name a verified reservation merge.');
  }
}

async function runAvailability(options, acceptanceClass, candidate, version, revision, now, boot) {
  if (acceptanceClass !== RELEASE_RESERVATION_CLASS) return null;
  const availability = await options.checkAvailabilityImpl({
    candidate, version, revision, anchorRevision: options.anchor.sourceCommit,
    cwd: options.cwd, now, boot,
    signal: options.signal, execImpl: options.availabilityExecImpl, fsImpl: options.fsImpl
  });
  checkCancelled(options.signal);
  const checkedAt = clockValue(now);
  if (checkedAt < options.startedAt) fail('Clock moved backwards during release availability checks.');
  validateAvailability(availability, acceptanceClass, version, revision, boot, options.startedAt, checkedAt);
  return availability;
}

async function validateAdminCandidate(options = {}) {
  if (options.acceptanceClass === PROJECT_CLOSEOUT_V2_CLASS) {
    return require('./project-closeout-acceptance').validateProjectCloseoutCandidate(options);
  }
  const cwd = fs.realpathSync(options.cwd || process.cwd());
  const context = {
    ...options,
    cwd,
    fsImpl: options.fsImpl || fs,
    captureCandidateImpl: options.captureCandidateImpl || defaultCaptureCandidate,
    snapshotImpl: options.snapshotImpl || defaultCreateSnapshot,
    runSnapshotProcessImpl: options.runSnapshotProcessImpl || defaultRunSnapshotProcess,
    receiptStoreImpl: options.receiptStoreImpl || defaultReceiptStore,
    createSourceJournalImpl: options.createSourceJournalImpl || defaultCreateSourceJournal,
    readHistoricalMergeProofImpl: options.readHistoricalMergeProofImpl || defaultReadHistoricalMergeProof,
    checkAvailabilityImpl: options.checkAvailabilityImpl || defaultCheckReleaseAvailability,
    now: options.now || (() => Date.now()),
    metricsClock: options.metricsClock,
    captureMetrics: createAdmissionCaptureMetrics('admission', { clock: options.metricsClock }),
    bootIdImpl: options.bootIdImpl || defaultBootId,
    uuidImpl: options.uuidImpl || (() => crypto.randomUUID()),
    predecessorOperationId: options.predecessorOperationId || null,
    state: { retainLock: false, unlock: null, disposable: null }
  };
  checkCancelled(context.signal);
  if (!ADMIN_CLASSES.includes(context.acceptanceClass)) fail('Unknown administrative acceptance class.');
  if (context.acceptanceClass === RELEASE_RESERVATION_CLASS && context.predecessorOperationId) {
    fail('Release reservation cannot have a predecessor operation.');
  }
  if (!HASH_64.test(context.anchorId || '')) fail('Administrative anchor ID must be a registered 64-hex ID.');
  if (context.predecessorOperationId !== null && !SOURCE_ID.test(context.predecessorOperationId)) {
    fail('Predecessor operation ID must be a 32-hex source-journal ID.');
  }
  context.git = makeGit(cwd, options.gitImpl);
  context.gitBufferImpl = options.gitBufferImpl;
  context.gitDir = path.resolve(context.git.text(['rev-parse', '--absolute-git-dir']));
  context.commonDir = path.resolve(context.git.text(['rev-parse', '--path-format=absolute', '--git-common-dir']));
  context.state.unlock = context.receiptStoreImpl(cwd).lock({ reclaim: false });
  context.store = createAdminStore({ commonDir: context.commonDir, fsImpl: context.fsImpl });
  try {
    context.anchor = context.store.readAnchor(context.anchorId);
    assertOriginPaths({ cwd, gitDir: context.gitDir, commonDir: context.commonDir,
      anchor: context.anchor, git: context.git });
    context.startedAt = clockValue(context.now);
    context.boot = context.bootIdImpl();
    context.initialGate = readGateSnapshots({ store: context.store, gitDir: context.gitDir });
    assertRootWindow({ anchor: context.anchor, snapshots: context.initialGate,
      boot: context.boot, time: context.startedAt });
    context.initialCandidate = await captureAdminCandidate(context, 'initialCandidate');
    checkCancelled(context.signal);
    if (context.scratchParent) validateScratchParent(context.scratchParent, {
      cwd, candidate: context.initialCandidate, requiredBytes: 0
    });
    await prepareClassification(context);
    const report = await executeSnapshotProfile(context);
    return await publishCandidateEvidence(context, report);
  } catch (error) {
    await cleanKnownSnapshotOnFailure(context, error);
    throw error;
  } finally {
    if (!context.state.retainLock && context.state.unlock) releaseGateLock(context.state);
  }
}

async function prepareClassification(context) {
  const { cwd, git, store, anchor, initialCandidate, acceptanceClass, predecessorOperationId } = context;
  assertCandidateComponents(initialCandidate, anchor);
  context.journal = context.createSourceJournalImpl({ cwd, commonDir: context.commonDir, fsImpl: context.fsImpl });
  const transitions = scanMergedAdminTransitions({ store, journal: context.journal, anchor, git });
  validateMergedLineage({ transitions, acceptanceClass, predecessorOperationId });
  context.predecessor = null;
  context.expectedBase = anchor.sourceCommit;
  if (predecessorOperationId) {
    context.predecessor = await resolvePredecessor({ operationId: predecessorOperationId, store, journal: context.journal,
      anchor, git, readRemote: context.readRemote, readHistoricalMergeProofImpl: context.readHistoricalMergeProofImpl });
    if (!transitions.some(item => item.operation.operationId === predecessorOperationId &&
        item.evidence.evidenceId === context.predecessor.evidence.evidenceId)) fail('Predecessor is not the exact verified reservation merge.');
    context.expectedBase = context.predecessor.expectedBase;
  }
  assertCandidateState({ git, cwd, candidate: initialCandidate, expectedBase: context.expectedBase });
  context.baseTree = git.text(['rev-parse', `${context.expectedBase}^{tree}`]);
  context.delta = await validateAdminDelta({
    acceptanceClass,
    baseTree: context.baseTree,
    candidateTree: initialCandidate.candidateTree,
    anchorRevision: anchor.sourceCommit,
    readTree: tree => git.nulText(['ls-tree', '-r', '-z', tree]),
    readBlob: blob => git.buffer(['cat-file', 'blob', blob], context.gitBufferImpl)
  });
  if (context.delta.acceptanceClass !== acceptanceClass || !Array.isArray(context.delta.changedPaths)) {
    fail('Pure administrative classifier returned an invalid result.');
  }
  checkCancelled(context.signal);
  context.initialAvailability = await runAvailability(context, acceptanceClass,
    initialCandidate, context.delta.entry?.version, context.delta.entry?.revision, context.now, context.boot);
  context.validationRunId = context.uuidImpl();
  if (!UUID.test(context.validationRunId || '')) fail('Administrative validation run ID must be a UUID.');
  context.binding = buildAdminProfileBinding({
    acceptanceClass, anchorId: context.anchorId, validationRunId: context.validationRunId,
    predecessorOperationId: context.predecessor?.operation.operationId || null,
    predecessorEvidenceId: context.predecessor?.evidence.evidenceId || null,
    rootReceiptSha256: context.anchor.rootReceipt.receiptSha256,
    boot: context.boot, startedAt: context.startedAt, candidate: context.initialCandidate
  });
}

async function executeSnapshotProfile(context) {
  const { state, cwd, snapshotImpl, initialCandidate, scratchParent, store, binding } = context;
  try { state.disposable = await snapshotImpl({ cwd, candidate: initialCandidate, scratchParent }); }
  catch (error) { state.retainLock = true; error.cleanupUnknown = true; throw error; }
  await state.disposable.verify();
  checkCancelled(context.signal);
  state.consumerState = { registered: 0, released: 0 };
  const bindingPath = path.join(path.dirname(state.disposable.cwd), 'admin-profile-binding.json');
  store.writeExclusiveFile(bindingPath, canonicalJsonString(binding), 65536);
  const report = await context.runSnapshotProcessImpl({
    cwd: state.disposable.cwd,
    origin: cwd,
    candidate: initialCandidate,
    signal: context.signal || new AbortController().signal,
    mode: binding.mode,
    adminBinding: binding,
    adminBindingPath: bindingPath,
    registerConsumer: snapshotConsumer(state.unlock, state.consumerState)
  });
  if (!state.consumerState.registered || state.consumerState.registered !== state.consumerState.released) {
    state.retainLock = true;
    const error = new Error('Snapshot consumer termination was not confirmed.');
    error.cleanupUnknown = true;
    throw error;
  }
  validateAdminProfileReport(report, binding);
  await state.disposable.verify();
  try { await state.disposable.cleanup(); state.disposable = null; }
  catch (error) { state.retainLock = true; error.cleanupUnknown = true; throw error; }
  return report;
}

async function cleanKnownSnapshotOnFailure(context, error) {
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

async function publishCandidateEvidence(context, report) {
  const { cwd, anchor, initialCandidate, acceptanceClass } = context;
  checkCancelled(context.signal);
  const observedCandidate = await captureAdminCandidate(context, 'publicationCandidate');
  if (!compareCandidate(initialCandidate, observedCandidate)) fail('Qualified origin candidate drifted during profile execution.');
  assertCandidateComponents(observedCandidate, anchor);
  const observedAt = clockValue(context.now);
  if (observedAt < context.startedAt) fail('Clock moved backwards during administrative profile execution.');
  const finalAvailability = await runAvailability(context, acceptanceClass, observedCandidate,
    context.delta.entry?.version, context.delta.entry?.revision, context.now, context.boot);
  if (!sameAvailability(context.initialAvailability, finalAvailability)) fail('Release availability changed during validation.');
  const finalGate = readGateSnapshots({ store: context.store, gitDir: context.gitDir });
  if (!sameGateBytes(context.initialGate, finalGate)) fail('Original full-gate receipt changed during validation.');
  assertRootWindow({ anchor, snapshots: finalGate, boot: context.bootIdImpl(), time: observedAt });
  assertOriginPaths({ cwd, gitDir: context.gitDir, commonDir: context.commonDir, anchor, git: context.git });
  assertCandidateState({ git: context.git, cwd, candidate: observedCandidate, expectedBase: context.expectedBase });
  verifyContextPredecessor(context);
  checkCancelled(context.signal);
  const lastCandidate = captureAdminCandidateSynchronously(context, 'evidenceFenceCandidate');
  if (!compareCandidate(initialCandidate, lastCandidate)) fail('Qualified candidate changed at the evidence issue fence.');
  assertCandidateComponents(lastCandidate, anchor);
  const endedAt = clockValue(context.now);
  if (endedAt < observedAt || endedAt < context.startedAt) fail('Clock moved backwards at the administrative evidence issue fence.');
  const lastGate = readGateSnapshots({ store: context.store, gitDir: context.gitDir });
  if (!sameGateBytes(context.initialGate, lastGate)) fail('Root full-gate files changed at the evidence issue fence.');
  assertRootWindow({ anchor, snapshots: lastGate, boot: context.bootIdImpl(), time: endedAt });
  assertCandidateState({ git: context.git, cwd, candidate: lastCandidate, expectedBase: context.expectedBase });
  verifyContextPredecessor(context);
  checkCancelled(context.signal);
  return { ...writeEvidence(context, report, lastCandidate, finalAvailability, endedAt),
    captureMetrics: context.captureMetrics.snapshot() };
}

function verifyContextPredecessor(context) {
  if (!context.predecessor) return;
  verifyPredecessorSync({ evidence: {
    predecessorOperationId: context.predecessor.operation.operationId,
    predecessorEvidenceId: context.predecessor.evidence.evidenceId,
    comparisonBase: context.expectedBase,
    predecessorProof: context.predecessor.proof
  }, anchor: context.anchor, store: context.store, journal: context.journal, git: context.git });
}

function writeEvidence(context, report, candidate, availability, endedAt) {
  const { anchor, store, acceptanceClass, startedAt, validationRunId } = context;
  const expiresAt = Math.min(startedAt + MAX_ADMIN_LIFETIME_MS,
    anchor.originContext.createdAt + MAX_ADMIN_LIFETIME_MS,
    anchor.rootReceipt.startedAt + MAX_ROOT_LIFETIME_MS);
  if (endedAt > expiresAt) fail('Administrative validation exceeded its original lifetime.');
  const body = {
    version: 1,
    kind: 'administrative-acceptance',
    validationRunId,
    anchorId: anchor.anchorId,
    acceptanceClass,
    predecessorOperationId: context.predecessor?.operation.operationId || null,
    predecessorEvidenceId: context.predecessor?.evidence.evidenceId || null,
    predecessorProof: context.predecessor?.proof || null,
    head: candidate.head,
    tree: candidate.candidateTree,
    comparisonBase: candidate.comparisonBase,
    fingerprint: candidate.fingerprint,
    componentDigests: {
      sourceDigest: candidate.sourceDigest,
      policyDigest: candidate.policyDigest,
      dependencyDigest: candidate.dependencyDigest,
      toolchainDigest: candidate.toolchainDigest,
      environmentDigest: candidate.environmentDigest
    },
    classification: {
      version: 1, acceptanceClass,
      baseTree: context.baseTree,
      candidateTree: candidate.candidateTree,
      changedPaths: [...context.delta.changedPaths].sort()
    },
    commands: [...report.commands],
    outcomes: report.results.map(result => ({ ...result })),
    availability,
    status: 'passed',
    times: { startedAt, endedAt, durationMs: endedAt - startedAt, expiresAt },
    boot: context.boot
  };
  const evidence = { evidenceId: contentHash(body), ...body };
  store.writeEvidence(evidence);
  return { evidenceId: evidence.evidenceId, authority: false };
}

function releaseGateLock(state) {
  const unlock = state.unlock;
  state.unlock = null;
  try { unlock(); }
  catch (error) {
    state.retainLock = true;
    error.cleanupUnknown = true;
    throw error;
  }
}

function captureSynchronously(capture, cwd, metricsClock) {
  const candidate = capture(captureCandidateOptions(capture, cwd, metricsClock));
  if (candidate && typeof candidate.then === 'function') fail('Final candidate capture must be synchronous.');
  return candidate;
}

function assertSameQualifiedCandidate(expected, observed) {
  if (!expected || !observed || expected.head !== observed.head ||
      expected.candidateTree !== observed.candidateTree || expected.comparisonBase !== observed.comparisonBase ||
      expected.fingerprint !== observed.fingerprint ||
      ['sourceDigest', 'policyDigest', 'dependencyDigest', 'toolchainDigest', 'environmentDigest']
        .some(key => expected[key] !== observed[key])) fail('Fresh qualified candidate identity changed.');
}

function verifyPredecessorSync({ evidence, anchor, store, journal, git }) {
  if (!evidence.predecessorOperationId) return;
  const prior = store.readEvidence(evidence.predecessorEvidenceId);
  const operation = journal.read(evidence.predecessorOperationId);
  assertOperationAcceptance(operation, prior, anchor);
  if (operation.operationId !== evidence.predecessorProof.operationId) fail('Predecessor source operation ID changed.');
  if (prior.evidenceId !== evidence.predecessorProof.evidenceId) fail('Predecessor evidence ID changed.');
  if (prior.tree !== evidence.predecessorProof.tree || prior.head !== evidence.predecessorProof.head ||
      prior.comparisonBase !== evidence.predecessorProof.baseOid) fail('Predecessor evidence candidate binding changed.');
  if (evidence.predecessorProof.mergedCommit !== evidence.comparisonBase) fail('Predecessor squash no longer equals comparison base.');
  validateMergeProof(evidence.predecessorProof, operation, anchor, prior);
  verifyLocalSquash(git, evidence.predecessorProof);
}

function verifyEvidenceClassification(evidence, candidate, baseTree, anchor) {
  const item = evidence.classification;
  if (item.acceptanceClass !== evidence.acceptanceClass || item.baseTree !== baseTree ||
      item.candidateTree !== candidate.candidateTree || candidate.candidateTree !== evidence.tree) {
    fail('Fresh candidate does not match the recorded pure tree classification.');
  }
  validateAdminProfileReport({ acceptanceClass: evidence.acceptanceClass, commands: evidence.commands,
    results: evidence.outcomes, wallTimeMs: evidence.times.durationMs,
    fullRun: false, receiptPublished: false, authority: false }, buildAdminProfileBinding({
    acceptanceClass: evidence.acceptanceClass,
    anchorId: evidence.anchorId,
    validationRunId: evidence.validationRunId,
    predecessorOperationId: evidence.predecessorOperationId,
    predecessorEvidenceId: evidence.predecessorEvidenceId,
    rootReceiptSha256: anchor.rootReceipt.receiptSha256,
    boot: evidence.boot,
    startedAt: evidence.times.startedAt,
    candidate
  }));
}

function verifyAdminAcceptance(options = {}) {
  const cwd = fs.realpathSync(options.cwd || process.cwd());
  const {
    candidate, evidenceId, captureCandidateImpl = defaultCaptureCandidate, validateCandidate,
    fsImpl = fs, gitImpl, now = () => Date.now(),
    bootIdImpl = defaultBootId, receiptStoreImpl = defaultReceiptStore,
    createSourceJournalImpl = defaultCreateSourceJournal, signal
  } = options;
  const captureMetrics = createAdmissionCaptureMetrics('verification', { clock: options.metricsClock });
  checkCancelled(signal);
  if (!candidate || !HASH_64.test(evidenceId || '')) fail('A locally captured candidate and evidence ID are required.');
  const git = makeGit(cwd, gitImpl);
  const gitDir = path.resolve(git.text(['rev-parse', '--absolute-git-dir']));
  const commonDir = path.resolve(git.text(['rev-parse', '--path-format=absolute', '--git-common-dir']));
  const store = createAdminStore({ commonDir, fsImpl });
  const unlock = receiptStoreImpl(cwd).lock({ reclaim: false });
  try {
    const firstAt = clockValue(now);
    const firstBoot = bootIdImpl();
    const evidence = store.readEvidence(evidenceId);
    if (firstAt < evidence.times.endedAt || firstAt > evidence.times.expiresAt) fail('Administrative evidence expired or clock moved backwards.');
    const anchor = store.readAnchor(evidence.anchorId);
    assertOriginPaths({ cwd, gitDir, commonDir, anchor, git });
    const snapshots = readGateSnapshots({ store, gitDir });
    assertRootWindow({ anchor, snapshots, boot: firstBoot, time: firstAt });
    const freshCandidate = captureMetrics.measureSync('freshCandidate', () =>
      captureSynchronously(captureCandidateImpl, cwd, options.metricsClock));
    assertSameQualifiedCandidate(candidate, freshCandidate);
    assertEvidenceCandidate({ evidence, anchor, candidate: freshCandidate, git, cwd });
    let callbackResult;
    if (validateCandidate !== undefined) {
      if (typeof validateCandidate !== 'function') fail('validateCandidate must be a synchronous function.');
      callbackResult = validateCandidate(freshCandidate);
      if (callbackResult && typeof callbackResult.then === 'function') fail('validateCandidate must not return a promise.');
      if (callbackResult === false || callbackResult?.ok === false || callbackResult?.valid === false) {
        fail('Outgoing candidate validation refused administrative acceptance.');
      }
    }
    const verifiedCandidate = captureMetrics.measureSync('outgoingFenceCandidate', () =>
      captureSynchronously(captureCandidateImpl, cwd, options.metricsClock));
    assertSameQualifiedCandidate(freshCandidate, verifiedCandidate);
    const verifiedEvidence = store.readEvidence(evidenceId);
    const verifiedAnchor = store.readAnchor(anchor.anchorId);
    if (canonicalJsonString(verifiedEvidence) !== canonicalJsonString(evidence) ||
        canonicalJsonString(verifiedAnchor) !== canonicalJsonString(anchor)) {
      fail('Administrative evidence or root anchor changed during the outgoing-context fence.');
    }
    assertEvidenceCandidate({ evidence, anchor, candidate: verifiedCandidate, git, cwd });
    checkCancelled(signal);
    const lastSnapshots = readGateSnapshots({ store, gitDir });
    if (!sameGateBytes(snapshots, lastSnapshots)) fail('Original full-gate receipt changed during final candidate validation.');
    const lastAt = clockValue(now);
    const lastBoot = bootIdImpl();
    if (lastAt < firstAt) fail('Clock moved backwards during final candidate validation.');
    if (lastAt > evidence.times.expiresAt) fail('Administrative evidence expired during final candidate validation.');
    if (lastBoot !== firstBoot) fail('System boot changed during final candidate validation.');
    assertRootWindow({ anchor, snapshots: lastSnapshots, boot: lastBoot, time: lastAt });
    assertOriginPaths({ cwd, gitDir, commonDir, anchor, git });
    if (evidence.predecessorOperationId) {
      const journal = createSourceJournalImpl({ cwd, commonDir, fsImpl });
      verifyPredecessorSync({ evidence, anchor, store, journal, git });
    }
    checkCancelled(signal);
    return { valid: true, evidence, anchor, verifiedCandidate, authority: false,
      captureMetrics: captureMetrics.snapshot() };
  } finally {
    unlock();
  }
}

function assertEvidenceCandidate({ evidence, anchor, candidate, git, cwd }) {
  assertCandidateComponents(candidate, anchor);
  if (candidate.head !== evidence.head || candidate.candidateTree !== evidence.tree ||
      candidate.comparisonBase !== evidence.comparisonBase || candidate.fingerprint !== evidence.fingerprint ||
      Object.keys(evidence.componentDigests).some(key => candidate[key] !== evidence.componentDigests[key])) {
    fail('Fresh candidate does not match administrative evidence identity.');
  }
  const expectedBase = evidence.predecessorProof?.mergedCommit || anchor.sourceCommit;
  assertCandidateState({ git, cwd, candidate, expectedBase });
  const baseTree = git.text(['rev-parse', `${expectedBase}^{tree}`]);
  verifyEvidenceClassification(evidence, candidate, baseTree, anchor);
}

module.exports = {
  validateAdminCandidate,
  verifyAdminAcceptance,
  ADMIN_CLASSES,
  RELEASE_RESERVATION_CLASS,
  PROJECT_CLOSEOUT_CLASS,
  MAX_ADMIN_LIFETIME_MS,
  MAX_ROOT_LIFETIME_MS
};
