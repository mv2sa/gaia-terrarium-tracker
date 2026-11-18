'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { receiptStore: defaultReceiptStore, bootId: defaultBootId } = require('../local-ci/gate-receipt');
const { captureCandidate: defaultCaptureCandidate, compareCandidate } = require('../local-ci/candidate-inputs');
const { createCandidateSnapshot: defaultCreateSnapshot, validateScratchParent } = require('../local-ci/candidate-snapshot');
const { runSnapshotProcess: defaultRunSnapshotProcess } = require('../local-ci/snapshot-process');
const { makeGit } = require('./admin-acceptance-private');
const { repository } = require('./source-state');
const { classifyProjectCloseoutV2, classifyProjectCloseoutV2Sync } = require('./project-closeout-policy');
const {
  ACCEPTANCE_CLASS,
  canonicalJsonString,
  domainHash,
  validateEvidenceSchema,
  createProjectCloseoutStore
} = require('./project-closeout-store');
const {
  MODE,
  PROFILE_FAILURE_RECORD_NAME,
  PROFILE_COMMAND_IDS,
  buildProjectCloseoutBinding,
  validateProjectCloseoutBinding,
  validateProjectCloseoutReport
} = require('./project-closeout-profile');
const { assertExclusiveTarget, readPrivateRegularFile } = require('./admin-store-private');
const {
  deriveCheckerClosure,
  ensureNativeQualification,
  verifyNativeQualification
} = require('./project-closeout-qualification');
const {
  attachFailureDiagnostic,
  projectFailureDiagnostic,
  projectFailureDiagnosticFrom
} = require('./failure-diagnostic');

const MAX_PROJECT_CLOSEOUT_LIFETIME_MS = 3600000;
const OID_40 = /^[a-f0-9]{40}$/;
const HASH_64 = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

function fail(message, closeoutRecoveryReason) {
  throw Object.assign(new Error(message || 'Project closeout v2 validation is unavailable.'),
    closeoutRecoveryReason ? { closeoutRecoveryReason } : {});
}

function readSettledSnapshotFailureDiagnostic(cwd, binding, consumerState, error, slotAvailable) {
  if (!consumerState || consumerState.registered < 1 || consumerState.registered !== consumerState.released ||
      error?.cleanupUnknown === true || slotAvailable !== true || !path.isAbsolute(cwd) || path.resolve(cwd) !== cwd) return null;
  const file = path.join(path.dirname(cwd), PROFILE_FAILURE_RECORD_NAME);
  try {
    const { text } = readPrivateRegularFile(file, { maxBytes: 4096 });
    const value = JSON.parse(text);
    if (canonicalJsonString(value) !== text) return null;
    const diagnostic = projectFailureDiagnostic(value, {
      expectedDomain: 'project-closeout-v2',
      expectedStage: 'profile-command',
      expectedRunId: binding.validationRunId,
      commandIds: PROFILE_COMMAND_IDS
    });
    return diagnostic && ['unknown', 'fixed-command-failed'].includes(diagnostic.cause) && diagnostic.commandId &&
      diagnostic.cleanupCertain === false ? diagnostic : null;
  } catch (_) {
    return null;
  }
}

function markCleanupUnknown(error) {
  try {
    if (error && (typeof error === 'object' || typeof error === 'function')) error.cleanupUnknown = true;
  } catch (_) { /* Preserve the primary exception even when it is immutable. */ }
}

function cleanupIsCertain(context, error) {
  const state = context.state, consumers = state.consumerState;
  return error?.cleanupUnknown !== true && state.retainLock !== true && state.disposable === null && state.unlock === null &&
    Boolean(consumers && consumers.registered > 0 && consumers.registered === consumers.released);
}

function finalizeFailureDiagnostic(context, error) {
  const diagnostic = projectFailureDiagnosticFrom(error, {
    expectedDomain: 'project-closeout-v2',
    expectedStage: 'profile-command',
    expectedRunId: context.validationRunId,
    commandIds: PROFILE_COMMAND_IDS
  });
  if (!diagnostic) return;
  attachFailureDiagnostic(error, { ...diagnostic, cleanupCertain: cleanupIsCertain(context, error) }, {
    expectedDomain: 'project-closeout-v2',
    expectedStage: 'profile-command',
    expectedRunId: context.validationRunId,
    commandIds: PROFILE_COMMAND_IDS,
    replaceSamePrimary: true
  });
}

function clockValue(now) {
  const value = now();
  if (!Number.isSafeInteger(value) || value < 0) fail('Project closeout v2 clock is invalid.');
  return value;
}

function checkCancelled(signal) {
  if (signal?.aborted) fail('Project closeout v2 validation cancelled.');
}

function candidateIdentity(candidate) {
  if (!candidate || !OID_40.test(candidate.head || '') || !OID_40.test(candidate.candidateTree || '') ||
      !OID_40.test(candidate.comparisonBase || '') || !HASH_64.test(candidate.fingerprint || '')) {
    fail('Project closeout v2 candidate identity is malformed.');
  }
  const values = ['sourceDigest', 'policyDigest', 'dependencyDigest', 'toolchainDigest', 'environmentDigest'];
  if (values.some(key => !HASH_64.test(candidate[key] || ''))) fail('Project closeout v2 candidate components are incomplete.');
  return candidate;
}

function sameCandidate(first, second) {
  return Boolean(first && second && first.head === second.head && first.candidateTree === second.candidateTree &&
    first.comparisonBase === second.comparisonBase && first.fingerprint === second.fingerprint &&
    ['sourceDigest', 'policyDigest', 'dependencyDigest', 'toolchainDigest', 'environmentDigest']
      .every(key => first[key] === second[key]));
}

function assertCandidateState({ git, cwd, candidate, expectedBase }) {
  candidateIdentity(candidate);
  if (candidate.comparisonBase !== expectedBase || git.nulText(['status', '--porcelain', '-z']) !== '' ||
      git.text(['rev-parse', '--show-toplevel']) !== cwd || git.text(['rev-parse', 'HEAD^{commit}']) !== candidate.head ||
      git.text(['rev-parse', 'HEAD^{tree}']) !== candidate.candidateTree) {
    fail('Project closeout v2 candidate must be clean, committed and pinned to the current base.', 'candidate-drift');
  }
  const parents = git.text(['rev-list', '--parents', '-n', '1', 'HEAD']).split(/\s+/).filter(Boolean);
  if (parents.length !== 2 || parents[0] !== candidate.head || parents[1] !== expectedBase ||
      git.text(['rev-parse', '--verify', 'origin/master^{commit}']) !== expectedBase) {
    fail('Project closeout v2 candidate must have one parent equal to fresh origin/master.', 'candidate-drift');
  }
}

function closedRemote(remote, repo) {
  if (typeof remote !== 'function') fail('A read-only fresh remote base adapter is required.');
  const endpoint = `repos/${repo}/git/ref/heads/master`;
  return async () => {
    const response = await remote({ method: 'GET', endpoint });
    const base = response?.object?.sha;
    if (!OID_40.test(base || '')) fail('Fresh remote default branch is unavailable.');
    return base;
  };
}

function createDefaultRemote({ cwd, signal, home, createReadonlyRemoteImpl }) {
  const createRemote = createReadonlyRemoteImpl || require('./readonly-remote').createReadonlyRemote;
  return createRemote({ cwd, signal, home });
}

function snapshotConsumer(unlock, state) {
  return record => {
    if (typeof unlock.registerConsumer !== 'function') {
      throw Object.assign(new Error('Snapshot consumer registration unavailable.'), { cleanupUnknown: true });
    }
    const release = unlock.registerConsumer(record);
    if (typeof release !== 'function') {
      throw Object.assign(new Error('Snapshot consumer release unavailable.'), { cleanupUnknown: true });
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

async function validateProjectCloseoutCandidate(options = {}) {
  const cwd = fs.realpathSync(options.cwd || process.cwd());
  if (options.acceptanceClass !== undefined && options.acceptanceClass !== ACCEPTANCE_CLASS) fail('Unknown project closeout v2 class.');
  if (Object.hasOwn(options, 'anchorId') || Object.hasOwn(options, 'predecessorOperationId')) {
    fail('Project closeout v2 does not accept a v1 anchor or predecessor.');
  }
  const context = {
    ...options,
    cwd,
    fsImpl: options.fsImpl || fs,
    captureCandidateImpl: options.captureCandidateImpl || defaultCaptureCandidate,
    snapshotImpl: options.snapshotImpl || defaultCreateSnapshot,
    runSnapshotProcessImpl: options.runSnapshotProcessImpl || defaultRunSnapshotProcess,
    receiptStoreImpl: options.receiptStoreImpl || defaultReceiptStore,
    createReadonlyRemoteImpl: options.createReadonlyRemoteImpl,
    now: options.now || (() => Date.now()),
    bootIdImpl: options.bootIdImpl || defaultBootId,
    uuidImpl: options.uuidImpl || (() => crypto.randomUUID()),
    state: { retainLock: false, unlock: null, disposable: null }
  };
  checkCancelled(context.signal);
  context.git = makeGit(cwd, options.gitImpl);
  context.gitBufferImpl = options.gitBufferImpl;
  context.commonDir = path.resolve(context.git.text(['rev-parse', '--path-format=absolute', '--git-common-dir']));
  context.store = createProjectCloseoutStore({ commonDir: context.commonDir, fsImpl: context.fsImpl });
  context.state.unlock = context.receiptStoreImpl(cwd).lock({ reclaim: false });
  let result, primaryFailure;
  try {
    context.startedAt = clockValue(context.now);
    context.boot = context.bootIdImpl();
    if (!UUID.test(context.boot || '')) fail('Current system boot identity is invalid.');
    context.initialCandidate = candidateIdentity(await context.captureCandidateImpl({ cwd }));
    checkCancelled(context.signal);
    if (context.scratchParent) validateScratchParent(context.scratchParent, {
      cwd, candidate: context.initialCandidate, requiredBytes: 0
    });
    context.repository = repository(context.git.text(['remote', 'get-url', 'origin']));
    const pushUrls = context.git.text(['remote', 'get-url', '--push', '--all', 'origin']).split('\n').map(repository);
    if (pushUrls.length !== 1 || pushUrls[0] !== context.repository) fail('Current project closeout repository binding is ambiguous.');
    const remote = context.readRemote || createDefaultRemote({ cwd, signal: context.signal,
      home: context.env?.HOME || process.env.HOME, createReadonlyRemoteImpl: context.createReadonlyRemoteImpl });
    context.readFreshBase = closedRemote(remote, context.repository);
    context.remoteBase = await context.readFreshBase();
    checkCancelled(context.signal);
    assertCandidateState({ git: context.git, cwd, candidate: context.initialCandidate, expectedBase: context.remoteBase });
    context.baseTree = context.git.text(['rev-parse', `${context.remoteBase}^{tree}`]);
    const readTree = tree => context.git.nulText(['ls-tree', '-r', '-z', tree]);
    const readBlob = blob => context.git.buffer(['cat-file', 'blob', blob], context.gitBufferImpl);
    context.classification = await classifyProjectCloseoutV2({
      baseTree: context.baseTree,
      candidateTree: context.initialCandidate.candidateTree,
      readTree,
      readBlob
    });
    if (context.classification.acceptanceClass !== ACCEPTANCE_CLASS ||
        !Array.isArray(context.classification.changedPaths) || !context.classification.trackerPath) {
      fail('Project closeout v2 classifier returned an invalid result.');
    }
    checkCancelled(context.signal);
    context.baseClosure = deriveCheckerClosure({ git: context.git, tree: context.baseTree }).closure;
    context.candidateClosure = deriveCheckerClosure({ git: context.git, tree: context.initialCandidate.candidateTree }).closure;
    if (canonicalJsonString(context.baseClosure) !== canonicalJsonString(context.candidateClosure)) {
      fail('Project closeout v2 candidate changed the checker implementation closure.');
    }
    context.qualification = ensureNativeQualification({
      repository: context.repository,
      cwd,
      baseCommit: context.remoteBase,
      baseTree: context.baseTree,
      closureDigest: context.baseClosure.digest,
      git: context.git,
      commonDir: context.commonDir,
      fsImpl: context.fsImpl
    });
    context.validationRunId = context.uuidImpl();
    if (!UUID.test(context.validationRunId || '')) fail('Project closeout v2 run ID must be a UUID.');
    context.binding = buildProjectCloseoutBinding({
      validationRunId: context.validationRunId,
      qualificationId: context.qualification.qualification.qualificationId,
      repository: context.repository,
      boot: context.boot,
      startedAt: context.startedAt,
      baseTree: context.baseTree,
      candidate: { ...context.initialCandidate, checkerDigest: context.baseClosure.digest },
      checkerDigest: context.baseClosure.digest
    });
    const report = await executeSnapshotProfile(context);
    result = await publishEvidence(context, report);
  } catch (error) {
    primaryFailure = error;
    try { await cleanupKnownSnapshot(context, error); }
    catch (_) { markCleanupUnknown(error); context.state.retainLock = true; }
  }
  if (!context.state.retainLock && context.state.unlock) {
    try { releaseGateLock(context.state); }
    catch (cleanupError) {
      if (!primaryFailure) primaryFailure = cleanupError;
      else markCleanupUnknown(primaryFailure);
    }
  }
  if (primaryFailure) {
    finalizeFailureDiagnostic(context, primaryFailure);
    throw primaryFailure;
  }
  return result;
}

async function executeSnapshotProfile(context) {
  const { state, cwd, snapshotImpl, initialCandidate, scratchParent, store, binding, baseClosure } = context;
  try { state.disposable = await snapshotImpl({ cwd, candidate: initialCandidate, scratchParent }); }
  catch (error) { state.retainLock = true; error.cleanupUnknown = true; throw error; }
  await state.disposable.verify();
  checkCancelled(context.signal);
  state.consumerState = { registered: 0, released: 0 };
  const bindingPath = path.join(path.dirname(state.disposable.cwd), 'project-closeout-v2-binding.json');
  const snapshotCandidate = { ...initialCandidate, checkerDigest: baseClosure.digest };
  validateProjectCloseoutBinding(binding, { candidate: snapshotCandidate, mode: MODE });
  store.writeExclusiveFile(bindingPath, canonicalJsonString(binding), 65536);
  const failurePath = path.join(path.dirname(state.disposable.cwd), PROFILE_FAILURE_RECORD_NAME);
  try {
    assertExclusiveTarget(failurePath, { fsImpl: context.fsImpl });
    state.failureDiagnosticSlotAvailable = true;
  } catch (_) {
    state.failureDiagnosticSlotAvailable = false;
  }
  let report;
  try {
    report = await context.runSnapshotProcessImpl({
      cwd: state.disposable.cwd,
      origin: cwd,
      candidate: snapshotCandidate,
      signal: context.signal || new AbortController().signal,
      mode: MODE,
      adminBinding: binding,
      adminBindingPath: bindingPath,
      registerConsumer: snapshotConsumer(state.unlock, state.consumerState)
    });
  } catch (error) {
    const diagnostic = readSettledSnapshotFailureDiagnostic(state.disposable.cwd, binding, state.consumerState, error,
      state.failureDiagnosticSlotAvailable);
    if (diagnostic) attachFailureDiagnostic(error, diagnostic, {
      expectedDomain: 'project-closeout-v2', expectedStage: 'profile-command',
      expectedRunId: binding.validationRunId, commandIds: PROFILE_COMMAND_IDS
    });
    throw error;
  }
  if (!state.consumerState.registered || state.consumerState.registered !== state.consumerState.released) {
    state.retainLock = true;
    const error = new Error('Project closeout v2 snapshot consumer termination was not confirmed.');
    error.cleanupUnknown = true;
    throw error;
  }
  validateProjectCloseoutReport(report, binding);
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
  const { cwd, initialCandidate, baseClosure, qualification } = context;
  checkCancelled(context.signal);
  const observedRemoteBase = await context.readFreshBase();
  if (observedRemoteBase !== context.remoteBase) fail('Remote default branch advanced during project closeout validation.');
  const observedCandidate = await context.captureCandidateImpl({ cwd });
  if (!compareCandidate(initialCandidate, observedCandidate) || !sameCandidate(initialCandidate, observedCandidate)) {
    fail('Project closeout v2 candidate or qualified components drifted during profile execution.');
  }
  assertCandidateState({ git: context.git, cwd, candidate: observedCandidate, expectedBase: context.remoteBase });
  const observedTree = context.git.text(['rev-parse', `${observedCandidate.candidateTree}^{tree}`]);
  const observedClosure = deriveCheckerClosure({ git: context.git, tree: observedTree }).closure;
  if (canonicalJsonString(observedClosure) !== canonicalJsonString(baseClosure)) {
    fail('Project closeout v2 checker closure drifted during profile execution.');
  }
  const currentQualification = verifyNativeQualification({
    qualification: qualification.qualification,
    repository: context.repository,
    cwd,
    baseCommit: context.remoteBase,
    baseTree: context.baseTree,
    git: context.git,
    commonDir: context.commonDir,
    fsImpl: context.fsImpl
  });
  if (currentQualification.qualification.qualificationId !== qualification.qualification.qualificationId) {
    fail('Project closeout v2 checker qualification changed during validation.');
  }
  const observedAt = clockValue(context.now);
  if (observedAt < context.startedAt || observedAt > context.startedAt + MAX_PROJECT_CLOSEOUT_LIFETIME_MS) {
    fail('Project closeout v2 validation exceeded its one-hour evidence window.');
  }
  checkCancelled(context.signal);
  const finalRemoteBase = await context.readFreshBase();
  if (finalRemoteBase !== context.remoteBase) fail('Remote default branch advanced at the project closeout v2 evidence fence.');
  const lastCandidate = context.captureCandidateImpl({ cwd });
  if (lastCandidate && typeof lastCandidate.then === 'function') fail('Final project closeout capture must be synchronous.');
  if (!compareCandidate(initialCandidate, lastCandidate) || !sameCandidate(initialCandidate, lastCandidate)) {
    fail('Project closeout v2 candidate changed at the evidence issue fence.');
  }
  assertCandidateState({ git: context.git, cwd, candidate: lastCandidate, expectedBase: context.remoteBase });
  checkCancelled(context.signal);
  const finalBoot = context.bootIdImpl();
  if (finalBoot !== context.boot) fail('System boot changed during project closeout v2 validation.');
  const endedAt = clockValue(context.now);
  if (endedAt < observedAt || endedAt < context.startedAt) fail('Project closeout v2 validation clock moved backwards.');
  if (endedAt > context.startedAt + MAX_PROJECT_CLOSEOUT_LIFETIME_MS) {
    fail('Project closeout v2 validation exceeded its one-hour evidence window.');
  }
  checkCancelled(context.signal);
  return writeEvidence(context, report, lastCandidate, endedAt);
}

function writeEvidence(context, report, candidate, endedAt) {
  const { store, startedAt, validationRunId, qualification, baseClosure, classification } = context;
  const expiresAt = startedAt + MAX_PROJECT_CLOSEOUT_LIFETIME_MS;
  if (endedAt > expiresAt) fail('Project closeout v2 evidence is already expired.');
  const body = {
    version: 2,
    kind: 'project-closeout-v2-evidence',
    acceptanceClass: ACCEPTANCE_CLASS,
    qualificationId: qualification.qualification.qualificationId,
    validationRunId,
    repository: context.repository,
    head: candidate.head,
    tree: candidate.candidateTree,
    comparisonBase: candidate.comparisonBase,
    baseTree: context.baseTree,
    fingerprint: candidate.fingerprint,
    componentDigests: {
      sourceDigest: candidate.sourceDigest,
      policyDigest: candidate.policyDigest,
      checkerDigest: baseClosure.digest,
      dependencyDigest: candidate.dependencyDigest,
      toolchainDigest: candidate.toolchainDigest,
      environmentDigest: candidate.environmentDigest
    },
    checkerClosureDigest: baseClosure.digest,
    classification: {
      version: 2,
      acceptanceClass: ACCEPTANCE_CLASS,
      baseTree: context.baseTree,
      candidateTree: candidate.candidateTree,
      changedPaths: [...classification.changedPaths].sort(),
      trackerPath: classification.trackerPath
    },
    commands: [...report.commands],
    outcomes: report.results.map(result => ({ ...result })),
    status: 'passed',
    times: { startedAt, endedAt, durationMs: endedAt - startedAt, expiresAt },
    boot: context.boot,
    fullRun: false,
    receiptPublished: false,
    authority: false
  };
  const evidence = validateEvidenceSchema({ evidenceId: domainHash('evidence', body, 'evidenceId'), ...body });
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

function captureRegisteredCloseout({ cwd, candidate, evidenceId, captureCandidateImpl, git, commonDir,
  store, fsImpl, now, bootIdImpl, signal, validateCandidate, observeOnly }) {
    const firstAt = clockValue(now);
    const firstBoot = bootIdImpl();
    const evidence = store.readEvidence(evidenceId);
    if (firstAt > evidence.times.expiresAt) fail('Project closeout v2 evidence expired.', 'evidence-expired');
    if (firstAt < evidence.times.endedAt) {
      fail('Project closeout v2 evidence is not yet complete, expired or the clock moved backwards.');
    }
    if (firstBoot !== evidence.boot) fail('Project closeout v2 evidence belongs to a different system boot.');
    const qualification = store.readQualification(evidence.qualificationId);
    const repositoryName = repository(git.text(['remote', 'get-url', 'origin']));
    if (repositoryName !== evidence.repository || qualification.repository !== evidence.repository) {
      fail('Project closeout v2 evidence belongs to a different source repository.');
    }
    const freshCandidate = captureCandidateImpl({ cwd });
    if (freshCandidate && typeof freshCandidate.then === 'function') fail('Project closeout candidate capture must be synchronous.');
    candidateIdentity(freshCandidate);
    if (!sameCandidate(candidate, freshCandidate) || !sameCandidate(freshCandidate, {
      head: evidence.head, candidateTree: evidence.tree, comparisonBase: evidence.comparisonBase,
      fingerprint: evidence.fingerprint, ...evidence.componentDigests
    })) fail('Current candidate differs from the exact project closeout v2 evidence.', 'candidate-drift');
    assertCandidateState({ git, cwd, candidate: freshCandidate, expectedBase: evidence.comparisonBase });
    const baseTree = git.text(['rev-parse', `${evidence.comparisonBase}^{tree}`]);
    if (baseTree !== evidence.baseTree) fail('Project closeout v2 evidence comparison base changed.');
    const baseClosure = deriveCheckerClosure({ git, tree: baseTree }).closure;
    if (baseClosure.digest !== evidence.checkerClosureDigest ||
        baseClosure.digest !== qualification.checkerClosureDigest) fail('Current checker closure differs from project closeout v2 evidence.');
    verifyNativeQualification({ qualification, repository: repositoryName, cwd,
      baseCommit: evidence.comparisonBase, baseTree, git, commonDir, fsImpl });
    const observedTree = git.text(['rev-parse', `${freshCandidate.candidateTree}^{tree}`]);
    const headClosure = deriveCheckerClosure({ git, tree: observedTree }).closure;
    if (canonicalJsonString(headClosure) !== canonicalJsonString(baseClosure)) {
      fail('Candidate checker closure differs from project closeout v2 evidence.');
    }
    const classification = classifyProjectCloseoutV2Sync({
      baseTree,
      candidateTree: freshCandidate.candidateTree,
      readTree: tree => git.nulText(['ls-tree', '-r', '-z', tree]),
      readBlob: blob => git.buffer(['cat-file', 'blob', blob])
    });
    if (classification.trackerPath !== evidence.classification.trackerPath ||
        JSON.stringify([...classification.changedPaths].sort()) !== JSON.stringify(evidence.classification.changedPaths)) {
      fail('Fresh project closeout classification differs from registered evidence.');
    }
    const binding = {
      version: 2,
      kind: 'project-closeout-v2-profile-binding',
      acceptanceClass: ACCEPTANCE_CLASS,
      mode: MODE,
      validationRunId: evidence.validationRunId,
      qualificationId: evidence.qualificationId,
      repository: evidence.repository,
      boot: evidence.boot,
      startedAt: evidence.times.startedAt,
      head: evidence.head,
      tree: evidence.tree,
      comparisonBase: evidence.comparisonBase,
      baseTree: evidence.baseTree,
      fingerprint: evidence.fingerprint,
      componentDigests: {
        sourceDigest: evidence.componentDigests.sourceDigest,
        policyDigest: evidence.componentDigests.policyDigest,
        checkerDigest: evidence.componentDigests.checkerDigest,
        dependencyDigest: evidence.componentDigests.dependencyDigest,
        toolchainDigest: evidence.componentDigests.toolchainDigest,
        environmentDigest: evidence.componentDigests.environmentDigest
      },
      commands: evidence.commands
    };
    validateProjectCloseoutBinding(binding, { candidate: {
      head: freshCandidate.head, candidateTree: freshCandidate.candidateTree,
      comparisonBase: freshCandidate.comparisonBase, fingerprint: freshCandidate.fingerprint,
      checkerDigest: evidence.componentDigests.checkerDigest,
      sourceDigest: freshCandidate.sourceDigest, policyDigest: freshCandidate.policyDigest,
      dependencyDigest: freshCandidate.dependencyDigest, toolchainDigest: freshCandidate.toolchainDigest,
      environmentDigest: freshCandidate.environmentDigest
    } });
    if (validateCandidate !== undefined && !observeOnly) {
      if (typeof validateCandidate !== 'function') fail('validateCandidate must be a synchronous function.');
      const callbackResult = validateCandidate(freshCandidate);
      if (callbackResult && typeof callbackResult.then === 'function') fail('validateCandidate must not return a promise.');
      if (callbackResult === false || callbackResult?.ok === false || callbackResult?.valid === false) {
        fail('Outgoing candidate validation refused project closeout v2 acceptance.');
      }
    }
    const finalCandidate = captureCandidateImpl({ cwd });
    if (finalCandidate && typeof finalCandidate.then === 'function') fail('Final project closeout capture must be synchronous.');
    if (!sameCandidate(freshCandidate, finalCandidate)) {
      fail('Project closeout v2 candidate changed at the source admission fence.', 'candidate-drift');
    }
    const finalEvidence = store.readEvidence(evidenceId);
    const finalQualification = store.readQualification(evidence.qualificationId);
    if (canonicalJsonString(finalEvidence) !== canonicalJsonString(evidence) ||
        canonicalJsonString(finalQualification) !== canonicalJsonString(qualification)) {
      fail('Project closeout v2 evidence or checker qualification changed during the outgoing-context fence.');
    }
    assertCandidateState({ git, cwd, candidate: finalCandidate, expectedBase: evidence.comparisonBase });
    checkCancelled(signal);
    verifyNativeQualification({ qualification: finalQualification, repository: repositoryName, cwd,
      baseCommit: evidence.comparisonBase, baseTree, git, commonDir, fsImpl });
    checkCancelled(signal);
    const finalBoot = bootIdImpl();
    if (finalBoot !== firstBoot) fail('System boot changed during project closeout v2 source validation.');
    const finalAt = clockValue(now);
    if (finalAt < firstAt) fail('Project closeout v2 source validation clock moved backwards.');
    if (finalAt < evidence.times.endedAt) fail('Project closeout v2 evidence is not yet complete.');
    if (finalAt > evidence.times.expiresAt) fail('Project closeout v2 evidence expired during final source validation.', 'evidence-expired');
    checkCancelled(signal);
    return observeOnly
      ? { candidate: finalCandidate, evidence, authority: false }
      : { valid: true, evidence, qualification, verifiedCandidate: finalCandidate, authority: false };
}

function verifyProjectCloseoutAcceptanceInternal(options = {}, observeOnly = false) {
  const cwd = fs.realpathSync(options.cwd || process.cwd());
  const { candidate, evidenceId, captureCandidateImpl = defaultCaptureCandidate,
    fsImpl = fs, gitImpl, now = () => Date.now(), bootIdImpl = defaultBootId,
    receiptStoreImpl = defaultReceiptStore, signal, validateCandidate } = options;
  checkCancelled(signal);
  if (!candidate || !HASH_64.test(evidenceId || '')) fail('A captured candidate and project closeout v2 evidence ID are required.');
  const git = makeGit(cwd, gitImpl);
  const commonDir = path.resolve(git.text(['rev-parse', '--path-format=absolute', '--git-common-dir']));
  const store = createProjectCloseoutStore({ commonDir, fsImpl });
  let unlock;
  if (!observeOnly) {
    try { unlock = receiptStoreImpl(cwd).lock({ reclaim: false }); }
    catch (_) { fail('Project closeout v2 gate lock is unavailable.', 'gate-busy-or-unavailable'); }
  }
  try {
    return captureRegisteredCloseout({ cwd, candidate, evidenceId, captureCandidateImpl, git, commonDir,
      store, fsImpl, now, bootIdImpl, signal, validateCandidate, observeOnly });
  } finally { if (unlock) unlock(); }
}

function verifyProjectCloseoutAcceptance(options = {}) {
  return verifyProjectCloseoutAcceptanceInternal(options, false);
}

function observeProjectCloseoutForRecovery(options = {}) {
  return verifyProjectCloseoutAcceptanceInternal(options, true);
}

module.exports = {
  validateProjectCloseoutCandidate,
  verifyProjectCloseoutAcceptance,
  observeProjectCloseoutForRecovery,
  assertCandidateState,
  closedRemote,
  MAX_PROJECT_CLOSEOUT_LIFETIME_MS
};
