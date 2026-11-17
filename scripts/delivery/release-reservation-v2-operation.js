'use strict';

const fs = require('fs');
const path = require('path');
const { captureCandidate: defaultCaptureCandidate } = require('../local-ci/candidate-inputs');
const { bootId: defaultBootId } = require('../local-ci/gate-receipt');
const { createSourceCommand } = require('./source-command');
const { makeGit, checkReleaseAvailability: defaultCheckReleaseAvailability } = require('./admin-acceptance-private');
const { verifyLocalReview: defaultVerifyLocalReview } = require('./source-local-review');
const { createReleaseReservationV2Store, ACCEPTANCE_CLASS, canonicalJsonString } = require('./release-reservation-v2-store');
const { verifyReleaseReservationV2, sameCandidate, captureSynchronously, validateAvailability } = require('./release-reservation-v2-core');
const { readHistoricalReservationRoot, canonicalRepository, refuse, OID_40, UUID } = require('./release-reservation-v2-provenance');
const { assertReservationLineageAvailable } = require('./release-reservation-v2-lineage');
const { repository, ref } = require('./source-state');

const PROSPECTIVE_KINDS = Object.freeze(['push', 'pr', 'merge']);

function fail(category, message) {
  refuse(category, message || 'Inactive release-reservation-v2 operation observation refused.');
}

function validatePin(pin, evidence, operationKind) {
  if (!pin || typeof pin !== 'object' || Array.isArray(pin)) {
    fail('invalid-input', 'A candidate-bound prospective source pin is required.');
  }
  const keys = Object.keys(pin).sort();
  const expected = operationKind === 'merge'
    ? ['base', 'baseOid', 'branch', 'head', 'number', 'repo', 'tree']
    : ['base', 'baseOid', 'branch', 'head', 'repo', 'tree'];
  try { ref(pin.branch); }
  catch (_) { fail('candidate-mismatch', 'Prospective source branch ref is invalid.'); }
  if (keys.join('\0') !== expected.sort().join('\0') ||
      !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(pin.repo || '') ||
      !OID_40.test(pin.head || '') || !OID_40.test(pin.tree || '') || !OID_40.test(pin.baseOid || '') ||
      typeof pin.branch !== 'string' || !pin.branch || pin.branch.length > 256 || pin.branch.startsWith('refs/') ||
      /[\s~^:?*\\[\x00-\x1f]/.test(pin.branch) || pin.branch.includes('..') || pin.branch.includes('@{') ||
      pin.branch.endsWith('/') || pin.branch.endsWith('.lock') || pin.base !== 'master' ||
      operationKind === 'merge' && (!Number.isSafeInteger(pin.number) || pin.number < 1 || pin.number > 9999999999) ||
      canonicalRepository(pin.repo) !== evidence.repository || pin.head !== evidence.head ||
      pin.tree !== evidence.tree || pin.baseOid !== evidence.sourceCommit) {
    fail('candidate-mismatch', 'Prospective operation pin does not match the exact current reservation evidence.');
  }
  return pin;
}

function getOnlyRemote(remote, repo, pullNumber) {
  const allowed = new Set([`repos/${repo}/git/ref/heads/master`]);
  if (pullNumber !== undefined) allowed.add(`repos/${repo}/pulls/${pullNumber}`);
  if (typeof remote !== 'function') fail('operation-observation-unavailable', 'Read-only remote observation adapter is unavailable.');
  return request => {
    if (!request || typeof request !== 'object' || Array.isArray(request) ||
        Object.keys(request).some(key => !['method', 'endpoint'].includes(key)) ||
        request.method !== 'GET' || !allowed.has(request.endpoint)) {
      fail('operation-observation-unavailable', 'Operation observation permits only fixed fresh GET requests.');
    }
    return remote({ method: 'GET', endpoint: request.endpoint });
  };
}

function parseRemoteBranch(output, expectedRef) {
  if (typeof output !== 'string') fail('operation-observation-unavailable', 'Remote source ref output is malformed.');
  if (output === '') return null;
  if (output.includes('\n') || output.includes('\r')) fail('operation-observation-unavailable', 'Remote source ref is ambiguous.');
  const separator = output.indexOf('\t');
  if (separator <= 0 || output.indexOf('\t', separator + 1) !== -1 || output.slice(separator + 1) !== expectedRef) {
    fail('operation-observation-unavailable', 'Remote source ref response is not exact.');
  }
  const oid = output.slice(0, separator);
  if (!OID_40.test(oid)) fail('operation-observation-unavailable', 'Remote source ref object identity is malformed.');
  return oid;
}

function assertReviewAcknowledgment(ack, pin) {
  if (!ack || ack.acknowledged !== true || ack.repo !== pin.repo || ack.head !== pin.head ||
      ack.tree !== pin.tree || ack.base !== pin.base || ack.baseOid !== pin.baseOid ||
      typeof ack.owner !== 'string' || typeof ack.session !== 'string' ||
      typeof ack.authorSession !== 'string') {
    fail('operation-observation-unavailable', 'Exact merge review acknowledgment is unavailable.');
  }
}

function verifyMergeReview({ fsImpl, verifyLocalReviewImpl, localReview, operatorAcknowledgment,
  pin, evidence, author, getUidImpl }) {
  assertReviewAcknowledgment(operatorAcknowledgment, pin);
  try {
    return (verifyLocalReviewImpl || defaultVerifyLocalReview)({
      disk: fsImpl,
      review: localReview,
      pin,
      accepted: {
        runId: evidence.validationRunId,
        fingerprint: evidence.fingerprint,
        candidateTree: evidence.tree,
        comparisonBase: evidence.comparisonBase
      },
      ack: operatorAcknowledgment,
      author,
      uid: (getUidImpl || process.getuid)()
    });
  } catch (_) {
    fail('operation-observation-unavailable', 'Actual independent local review is absent or not bound to this exact merge.');
  }
}

function pullMatches(pull, pin) {
  return pull?.state === 'open' && pull.draft !== true && pull.head?.sha === pin.head &&
    pull.head?.repo?.full_name === pin.repo && pull.head?.ref === pin.branch &&
    pull.base?.ref === pin.base && pull.base?.sha === pin.baseOid &&
    pull.base?.repo?.full_name === pin.repo && typeof pull.user?.login === 'string' && pull.user.login.length > 0;
}

function prepareOperationObservation(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    fail('invalid-input', 'Operation observation options must be a fixed object.');
  }
  const { cwd: inputCwd, evidenceId, pin: inputPin, operationKind, signal } = options;
  if (!PROSPECTIVE_KINDS.includes(operationKind)) {
    fail('operation-kind-unavailable', 'Only prospective push, PR and merge observations are supported.');
  }
  if (typeof inputCwd !== 'string' || !path.isAbsolute(inputCwd)) {
    fail('invalid-input', 'A repository checkout is required for operation observation.');
  }
  let cwd;
  try { cwd = fs.realpathSync(inputCwd); }
  catch (_) { fail('invalid-input', 'Operation observation checkout is unavailable.'); }
  if (signal?.aborted) fail('cancelled', 'Release-reservation-v2 operation observation was cancelled.');
  const fsImpl = options.fsImpl || fs;
  const git = makeGit(cwd, options.gitImpl);
  const commonDir = path.resolve(git.text(['rev-parse', '--path-format=absolute', '--git-common-dir']));
  const v2Store = createReleaseReservationV2Store({ commonDir, fsImpl });
  let evidence;
  try { evidence = v2Store.readEvidence(evidenceId); }
  catch (_) { fail('evidence-unavailable', 'Native release-reservation-v2 evidence is unavailable.'); }
  const currentTime = (options.now || (() => Date.now()))();
  const currentBoot = (options.bootIdImpl || defaultBootId)();
  if (!Number.isSafeInteger(currentTime) || currentTime < evidence.times.endedAt ||
      currentTime > evidence.times.expiresAt || currentBoot !== evidence.boot || !UUID.test(currentBoot || '')) {
    fail('evidence-expired', 'Release-reservation-v2 evidence is expired or belongs to another boot.');
  }
  const native = readHistoricalReservationRoot({ cwd, anchorId: evidence.sourceAnchorId, fsImpl, gitImpl: options.gitImpl });
  if (native.root.repository !== evidence.repository || native.root.sourceCommit !== evidence.sourceCommit ||
      native.root.sourceOperationId !== evidence.sourceOperationId) {
    fail('historical-root-unavailable', 'Operation evidence does not join the registered application source root.');
  }
  const pin = validatePin(inputPin, evidence, operationKind);
  const capture = options.captureCandidateImpl || defaultCaptureCandidate;
  const initialCandidate = captureSynchronously(capture, cwd);
  if (!sameCandidate(initialCandidate, {
    head: evidence.head,
    candidateTree: evidence.tree,
    comparisonBase: evidence.comparisonBase,
    fingerprint: evidence.fingerprint,
    ...evidence.componentDigests
  })) fail('candidate-mismatch', 'Current candidate differs from the exact reservation evidence before remote checks.');
  const repositoryRaw = repository(git.text(['remote', 'get-url', 'origin']));
  const pushes = git.text(['remote', 'get-url', '--push', '--all', 'origin']).split('\n').map(repository);
  if (canonicalRepository(repositoryRaw) !== evidence.repository || pushes.length !== 1 || pushes[0] !== repositoryRaw) {
    fail('historical-root-unavailable', 'Operation checkout repository binding is ambiguous.');
  }
  if (git.text(['rev-parse', 'HEAD^{commit}']) !== pin.head ||
      git.text(['rev-parse', 'HEAD^{tree}']) !== pin.tree ||
      git.text(['symbolic-ref', '--short', 'HEAD']) !== pin.branch) {
    fail('candidate-mismatch', 'Prospective source pin differs from the current local head and branch.');
  }

  const home = options.env?.HOME || process.env.HOME;
  const command = options.commandImpl || createSourceCommand({ cwd, home, signal,
    resolveGithubCliImpl: options.resolveGithubCliImpl, runImpl: options.commandRunImpl });
  let remote = options.readRemote;
  if (!remote) {
    const createRemote = options.createReadonlyRemoteImpl || require('./readonly-remote').createReadonlyRemote;
    remote = createRemote({ cwd, signal, home, repository: repositoryRaw, allowHistorical: true,
      resolveGithubCliImpl: options.resolveGithubCliImpl, runImpl: options.remoteRunImpl });
  }
  const readOnly = getOnlyRemote(remote, repositoryRaw, operationKind === 'merge' ? pin.number : undefined);
  return {
    cwd, evidenceId, pin, operationKind, signal, fsImpl, git, v2Store, evidence, currentTime, currentBoot,
    native, capture, initialCandidate, repositoryRaw, command, readOnly
  };
}

function buildOperationObservationResult({ evidenceId, operationKind, evidence, branchOutput, pin, availability }) {
  return {
    kind: 'release-reservation-v2-operation-observation',
    acceptanceClass: ACCEPTANCE_CLASS,
    evidenceId,
    operationKind,
    sourceAuthorizationUnavailable: true,
    authorizationAvailable: false,
    remoteObservation: {
      baseOid: evidence.sourceCommit,
      branchOid: parseRemoteBranch(String(branchOutput), `refs/heads/${pin.branch}`),
      ...(operationKind === 'merge' ? { pullRequestNumber: pin.number, reviewObserved: true } : {})
    },
    availability,
    fullRun: false,
    receiptPublished: false,
    authority: false,
    admissionEnabled: false
  };
}

async function checkReleaseReservationV2Operation(options = {}) {
  const {
    cwd, evidenceId, pin, operationKind, signal, fsImpl, git, v2Store, evidence, currentTime, currentBoot,
    native, capture, initialCandidate, repositoryRaw, command, readOnly
  } = prepareOperationObservation(options);
  let baseResponse, branchOutput, pull, reviewIdentity;
  try {
    baseResponse = await readOnly({ method: 'GET', endpoint: `repos/${repositoryRaw}/git/ref/heads/master` });
    if (signal?.aborted) fail('cancelled', 'Release-reservation-v2 operation observation was cancelled.');
    const baseOid = baseResponse?.object?.sha;
    if (baseOid !== evidence.sourceCommit) fail('operation-observation-unavailable', 'Fresh remote master no longer equals F.');
    const refName = `refs/heads/${pin.branch}`;
    branchOutput = await command.git(['ls-remote', '--refs', 'origin', refName]);
    if (signal?.aborted) fail('cancelled', 'Release-reservation-v2 operation observation was cancelled.');
    const branchOid = parseRemoteBranch(String(branchOutput), refName);
    if (operationKind !== 'push' && branchOid !== pin.head) {
      fail('operation-observation-unavailable', 'Remote candidate branch does not match the exact reviewed head.');
    }
    if (operationKind === 'push' && branchOid && branchOid !== pin.head) {
      fail('operation-observation-unavailable', 'Remote candidate branch has a conflicting head.');
    }
    if (operationKind === 'merge') {
      pull = await readOnly({ method: 'GET', endpoint: `repos/${repositoryRaw}/pulls/${pin.number}` });
      if (signal?.aborted) fail('cancelled', 'Release-reservation-v2 operation observation was cancelled.');
      if (!pullMatches(pull, pin) || options.author !== undefined && options.author !== pull.user.login) {
        fail('operation-observation-unavailable', 'Fresh pull request does not match the exact prospective merge pin.');
      }
      reviewIdentity = verifyMergeReview({ fsImpl, verifyLocalReviewImpl: options.verifyLocalReviewImpl,
        localReview: options.localReview, operatorAcknowledgment: options.operatorAcknowledgment,
        pin, evidence, author: pull.user.login, getUidImpl: options.getUidImpl });
    }
  } catch (error) {
    if (error?.code === 'RELEASE_RESERVATION_V2_REFUSED') throw error;
    if (signal?.aborted) fail('cancelled', 'Release-reservation-v2 operation observation was cancelled.');
    fail('operation-observation-unavailable', 'Fresh read-only source operation observations are unavailable.');
  }

  const startedAt = (options.now || (() => Date.now()))();
  if (!Number.isSafeInteger(startedAt) || startedAt < currentTime) {
    fail('evidence-expired', 'Operation observation clock moved backwards.');
  }
  let availability;
  try {
    availability = await (options.checkAvailabilityImpl || defaultCheckReleaseAvailability)({
      candidate: initialCandidate,
      version: evidence.classification.releaseVersion,
      revision: evidence.sourceCommit,
      anchorRevision: evidence.sourceCommit,
      cwd,
      now: options.now || (() => Date.now()),
      boot: currentBoot,
      signal,
      execImpl: options.availabilityExecImpl,
      fsImpl
    });
  } catch (_) {
    if (signal?.aborted) fail('cancelled', 'Release-reservation-v2 operation observation was cancelled.');
    fail('availability-unavailable', 'Fresh release tag and both image namespace observations are unavailable.');
  }
  if (signal?.aborted) fail('cancelled', 'Release-reservation-v2 operation observation was cancelled.');
  const checkedAt = (options.now || (() => Date.now()))();
  if (!Number.isSafeInteger(checkedAt) || checkedAt < startedAt) {
    fail('evidence-expired', 'Operation availability clock moved backwards.');
  }
  validateAvailability(availability, evidence.classification.releaseVersion, evidence.sourceCommit,
    currentBoot, startedAt, checkedAt);

  const beforeFence = captureSynchronously(capture, cwd);
  const verified = verifyReleaseReservationV2({
    cwd,
    evidenceId,
    candidate: beforeFence,
    captureCandidateImpl: capture,
    fsImpl,
    gitImpl: options.gitImpl,
    now: options.now,
    bootIdImpl: options.bootIdImpl,
    receiptStoreImpl: options.receiptStoreImpl,
    signal,
    inFlight: options.inFlight
  });
  if (!sameCandidate(beforeFence, verified.verifiedCandidate) ||
      canonicalJsonString(verified.evidence) !== canonicalJsonString(evidence)) {
    fail('candidate-mismatch', 'Fresh native reservation evidence or current candidate changed during operation observation.');
  }
  if (operationKind === 'merge') {
    const finalReview = verifyMergeReview({ fsImpl, verifyLocalReviewImpl: options.verifyLocalReviewImpl,
      localReview: options.localReview, operatorAcknowledgment: options.operatorAcknowledgment,
      pin, evidence, author: pull.user.login, getUidImpl: options.getUidImpl });
    if (finalReview.sha256 !== reviewIdentity.sha256 || finalReview.dev !== reviewIdentity.dev ||
        finalReview.ino !== reviewIdentity.ino) {
      fail('operation-observation-unavailable', 'Independent local review artifact changed during operation observation.');
    }
  }
  const finalEvidence = v2Store.readEvidence(evidenceId);
  const finalRoot = readHistoricalReservationRoot({ cwd, anchorId: evidence.sourceAnchorId, fsImpl,
    gitImpl: options.gitImpl });
  if (canonicalJsonString(finalEvidence) !== canonicalJsonString(evidence) ||
      canonicalJsonString(finalRoot.root) !== canonicalJsonString(native.root)) {
    fail('evidence-unavailable', 'Native reservation evidence or historical root changed at the operation fence.');
  }
  assertReservationLineageAvailable({ cwd, anchorId: evidence.sourceAnchorId, fsImpl, gitImpl: options.gitImpl,
    inFlight: options.inFlight });
  const finalCandidate = captureSynchronously(capture, cwd);
  if (!sameCandidate(verified.verifiedCandidate, finalCandidate) ||
      git.text(['rev-parse', 'HEAD^{commit}']) !== pin.head ||
      git.text(['symbolic-ref', '--short', 'HEAD']) !== pin.branch) {
    fail('candidate-mismatch', 'Local source identity changed at the final operation fence.');
  }
  if (signal?.aborted) fail('cancelled', 'Release-reservation-v2 operation observation was cancelled.');
  const endedAt = (options.now || (() => Date.now()))();
  const endedBoot = (options.bootIdImpl || defaultBootId)();
  if (!Number.isSafeInteger(endedAt) || endedAt < checkedAt || endedAt > evidence.times.expiresAt ||
      endedBoot !== currentBoot || endedBoot !== evidence.boot) {
    fail('evidence-expired', 'Reservation evidence expired or its local clock/boot fence changed.');
  }
  if (signal?.aborted) fail('cancelled', 'Release-reservation-v2 operation observation was cancelled.');
  return buildOperationObservationResult({ evidenceId, operationKind, evidence, branchOutput, pin, availability });
}

module.exports = {
  PROSPECTIVE_KINDS,
  validatePin,
  getOnlyRemote,
  parseRemoteBranch,
  verifyMergeReview,
  checkReleaseReservationV2Operation
};
