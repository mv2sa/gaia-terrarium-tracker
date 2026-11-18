'use strict';

const { ADMIN_CLASSES, PROJECT_CLOSEOUT_V2_CLASS, RELEASE_RESERVATION_V2_CLASS } = require('./admin-change-policy');

const EVIDENCE_ID = /^[a-f0-9]{64}$/;
const ACCEPTANCE_KEYS = Object.freeze(['runId', 'fingerprint', 'candidateTree', 'comparisonBase']);
const ADMIN_ACCEPTANCE_KEYS = Object.freeze([...ACCEPTANCE_KEYS, 'policy', 'receiptId']);

function refusal() {
  throw Object.assign(new Error('Source acceptance refused.'), { sourceCategory: 'receipt' });
}

function checkCloseoutRecoveryEvidence(options = {}) {
  const { mode, cwd, candidate, evidenceId, now, fsImpl, gitImpl, bootIdImpl,
    captureCandidateImpl, signal } = options;
  const reject = reason => {
    throw Object.assign(new Error('Closeout recovery evidence refused.'), {
      sourceCategory: 'receipt', closeoutRecoveryReason: reason
    });
  };
  if (!['plan', 'execute'].includes(mode) || !candidate || typeof evidenceId !== 'string' ||
      !EVIDENCE_ID.test(evidenceId) || Object.keys(options).some(key =>
        !['mode', 'cwd', 'candidate', 'evidenceId', 'now', 'fsImpl', 'gitImpl', 'bootIdImpl',
          'captureCandidateImpl', 'signal'].includes(key))) reject('evidence-unavailable');
  let verified;
  try {
    const closeout = require('./project-closeout-acceptance');
    verified = mode === 'plan'
      ? closeout.observeProjectCloseoutForRecovery({ cwd, candidate, evidenceId, now, fsImpl, gitImpl,
        bootIdImpl, captureCandidateImpl, signal })
      : closeout.verifyProjectCloseoutAcceptance({ cwd, candidate, evidenceId, now, fsImpl, gitImpl,
        bootIdImpl, captureCandidateImpl, signal });
  } catch (error) {
    reject(signal?.aborted ? 'cancelled' : error?.closeoutRecoveryReason || 'evidence-unavailable');
  }
  const evidence = verified?.evidence;
  const actual = verified?.candidate || verified?.verifiedCandidate;
  if (mode === 'plan' ? verified?.authority !== false || Object.hasOwn(verified, 'valid')
    : verified?.valid !== true || verified?.authority !== false) reject('evidence-unavailable');
  if (!evidence || evidence.evidenceId !== evidenceId ||
      evidence.acceptanceClass !== PROJECT_CLOSEOUT_V2_CLASS ||
      evidence.kind !== 'project-closeout-v2-evidence' ||
      !actual || !sameCloseoutCandidate(actual, candidate) ||
      evidence.head !== candidate.head || evidence.tree !== candidate.candidateTree ||
      evidence.comparisonBase !== candidate.comparisonBase || evidence.fingerprint !== candidate.fingerprint ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(evidence.validationRunId || '') ||
      !Number.isSafeInteger(evidence.times?.expiresAt)) reject('evidence-unavailable');
  const accepted = {
    runId: evidence.validationRunId,
    fingerprint: evidence.fingerprint,
    candidateTree: evidence.tree,
    comparisonBase: evidence.comparisonBase,
    policy: evidence.acceptanceClass,
    receiptId: evidence.evidenceId
  };
  return { candidate: actual, accepted, expiresAt: evidence.times.expiresAt };
}

function sameCloseoutCandidate(a, b) {
  return Boolean(a && b && a.head === b.head && a.candidateTree === b.candidateTree &&
    a.comparisonBase === b.comparisonBase && a.fingerprint === b.fingerprint &&
    ['sourceDigest', 'policyDigest', 'dependencyDigest', 'toolchainDigest', 'environmentDigest']
      .every(key => a[key] === b[key]));
}

function registeredEvidenceKinds({ cwd, evidenceId, fsImpl, gitImpl, commonDir } = {}) {
  const resolvedCommon = commonDir || require('../local-ci/candidate-inputs')
    .git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim();
  const v1 = require('./admin-store').createAdminStore({ commonDir: resolvedCommon, cwd, fsImpl, gitImpl });
  const v2 = require('./project-closeout-store').createProjectCloseoutStore({
    commonDir: resolvedCommon, cwd, fsImpl, gitImpl
  });
  const reservationV2 = require('./release-reservation-v2-store').createReleaseReservationV2Store({
    commonDir: resolvedCommon, cwd, fsImpl, gitImpl
  });
  return { v1: v1.hasEvidence(evidenceId), v2: v2.hasEvidence(evidenceId),
    reservationV2: reservationV2.hasEvidence(evidenceId) };
}

function verifyProjectCloseoutEvidence({ cwd, candidate, evidenceId, now, fsImpl, gitImpl, commonDir,
  bootIdImpl, captureCandidateImpl, validateCandidate, signal, verifyProjectCloseoutAcceptanceImpl,
  verifyAdminAcceptanceImpl } = {}) {
  let verified;
  try {
    const verify = verifyProjectCloseoutAcceptanceImpl || verifyAdminAcceptanceImpl ||
      require('./project-closeout-acceptance').verifyProjectCloseoutAcceptance;
    verified = verify({ cwd, candidate, evidenceId, now, fsImpl, gitImpl, commonDir,
      bootIdImpl, captureCandidateImpl, validateCandidate, signal });
  } catch (_) { refusal(); }
  const evidence = verified?.evidence;
  const qualification = verified?.qualification;
  const actual = verified?.verifiedCandidate;
  if (verified?.valid !== true || verified.authority !== false || !evidence ||
      evidence.evidenceId !== evidenceId || evidence.acceptanceClass !== PROJECT_CLOSEOUT_V2_CLASS ||
      evidence.kind !== 'project-closeout-v2-evidence' || !actual ||
      actual.head !== candidate.head || actual.candidateTree !== candidate.candidateTree ||
      actual.comparisonBase !== candidate.comparisonBase || actual.fingerprint !== candidate.fingerprint ||
      evidence.head !== candidate.head || evidence.tree !== candidate.candidateTree ||
      evidence.comparisonBase !== candidate.comparisonBase || evidence.fingerprint !== candidate.fingerprint ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(evidence.validationRunId || '') ||
      !qualification || qualification.qualificationId !== evidence.qualificationId ||
      qualification.checkerClosureDigest !== evidence.checkerClosureDigest) refusal();
  return {
    candidate: actual,
    evidence,
    qualification,
    acceptanceIdentity: {
      runId: evidence.validationRunId,
      fingerprint: evidence.fingerprint,
      candidateTree: evidence.tree,
      comparisonBase: evidence.comparisonBase,
      policy: evidence.acceptanceClass,
      receiptId: evidence.evidenceId
    }
  };
}

function verifyAdminEvidence({ cwd, candidate, evidenceId, expectedClass, now, fsImpl, gitImpl, commonDir, bootIdImpl,
  verifyAdminAcceptanceImpl, verifyProjectCloseoutAcceptanceImpl, verifyReleaseReservationV2Impl,
  captureCandidateImpl, validateCandidate, signal, inFlight } = {}) {
  if (!candidate || typeof evidenceId !== 'string' || !EVIDENCE_ID.test(evidenceId) ||
       expectedClass !== undefined && ![...ADMIN_CLASSES, RELEASE_RESERVATION_V2_CLASS].includes(expectedClass)) refusal();
  if (inFlight !== undefined && expectedClass !== RELEASE_RESERVATION_V2_CLASS) refusal();
  let closeoutV2 = expectedClass === PROJECT_CLOSEOUT_V2_CLASS;
  let reservationV2 = expectedClass === RELEASE_RESERVATION_V2_CLASS;
  if (expectedClass === undefined && !verifyAdminAcceptanceImpl) {
    let kinds;
    try { kinds = registeredEvidenceKinds({ cwd, evidenceId, fsImpl, gitImpl, commonDir }); }
    catch (_) { refusal(); }
    if ([kinds.v1, kinds.v2, kinds.reservationV2].filter(Boolean).length !== 1) refusal();
    closeoutV2 = kinds.v2;
    reservationV2 = kinds.reservationV2;
  }
  if (closeoutV2) return verifyProjectCloseoutEvidence({ cwd, candidate, evidenceId, now, fsImpl, gitImpl, commonDir,
    bootIdImpl, captureCandidateImpl, validateCandidate, signal, verifyProjectCloseoutAcceptanceImpl,
     verifyAdminAcceptanceImpl });
  if (reservationV2) {
    let verified;
    try {
      verified = (verifyReleaseReservationV2Impl || require('./release-reservation-v2-core').verifyReleaseReservationV2)({
        cwd, candidate, evidenceId, now, fsImpl, gitImpl, commonDir, captureCandidateImpl,
         validateCandidate, signal, bootIdImpl, inFlight
      });
    } catch (_) { refusal(); }
    const evidence = verified?.evidence;
    const actual = verified?.verifiedCandidate;
    if (verified?.valid !== true || verified.authority !== false || !evidence ||
        evidence.evidenceId !== evidenceId || evidence.acceptanceClass !== RELEASE_RESERVATION_V2_CLASS ||
        evidence.kind !== 'release-reservation-v2-evidence' || !actual ||
        actual.head !== candidate.head || actual.candidateTree !== candidate.candidateTree ||
        actual.comparisonBase !== candidate.comparisonBase || actual.fingerprint !== candidate.fingerprint ||
        evidence.head !== candidate.head || evidence.tree !== candidate.candidateTree ||
        evidence.comparisonBase !== candidate.comparisonBase || evidence.fingerprint !== candidate.fingerprint ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(evidence.validationRunId || '')) refusal();
    return { candidate: actual, evidence, acceptanceIdentity: { runId: evidence.validationRunId,
      fingerprint: evidence.fingerprint, candidateTree: evidence.tree, comparisonBase: evidence.comparisonBase,
      policy: RELEASE_RESERVATION_V2_CLASS, receiptId: evidence.evidenceId } };
  }
  let verified;
  try {
    const verify = verifyAdminAcceptanceImpl || require('./admin-acceptance').verifyAdminAcceptance;
    verified = verify({ cwd, candidate, evidenceId, now, fsImpl, gitImpl, commonDir, bootIdImpl,
      captureCandidateImpl, validateCandidate, signal });
  } catch (_) {
    refusal();
  }
  const evidence = verified?.evidence;
  const actual = verified?.verifiedCandidate;
  if (verified?.valid !== true || !evidence || evidence.evidenceId !== evidenceId ||
      !actual || actual.head !== candidate.head || actual.candidateTree !== candidate.candidateTree ||
      actual.comparisonBase !== candidate.comparisonBase || actual.fingerprint !== candidate.fingerprint ||
      !ADMIN_CLASSES.includes(evidence.acceptanceClass) || expectedClass !== undefined && evidence.acceptanceClass !== expectedClass ||
      evidence.head !== candidate.head || evidence.tree !== candidate.candidateTree ||
      evidence.comparisonBase !== candidate.comparisonBase || evidence.fingerprint !== candidate.fingerprint ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(evidence.validationRunId || '') ||
      typeof verified.anchor?.anchorId !== 'string' || !EVIDENCE_ID.test(verified.anchor.anchorId) ||
      evidence.anchorId !== verified.anchor.anchorId) refusal();
  return {
    candidate: actual,
    evidence,
    acceptanceIdentity: {
      runId: evidence.validationRunId,
      fingerprint: evidence.fingerprint,
      candidateTree: evidence.tree,
      comparisonBase: evidence.comparisonBase,
      policy: evidence.acceptanceClass,
      receiptId: evidence.evidenceId
    }
  };
}

function isAdminAcceptance(acceptanceIdentity) {
  return Boolean(acceptanceIdentity && Object.hasOwn(acceptanceIdentity, 'policy'));
}

function adminSelection(acceptanceIdentity) {
  if (!isAdminAcceptance(acceptanceIdentity) || ![...ADMIN_CLASSES, RELEASE_RESERVATION_V2_CLASS].includes(acceptanceIdentity.policy) ||
      !EVIDENCE_ID.test(acceptanceIdentity.receiptId || '')) refusal();
  const kind = acceptanceIdentity.policy === PROJECT_CLOSEOUT_V2_CLASS ? 'project-closeout-v2'
    : acceptanceIdentity.policy === RELEASE_RESERVATION_V2_CLASS ? 'release-reservation-v2' : 'admin';
  return { kind, acceptanceClass: acceptanceIdentity.policy, evidenceId: acceptanceIdentity.receiptId };
}

function validateAdminSelection(selection) {
  const expectedKind = selection?.acceptanceClass === PROJECT_CLOSEOUT_V2_CLASS ? 'project-closeout-v2'
    : selection?.acceptanceClass === RELEASE_RESERVATION_V2_CLASS ? 'release-reservation-v2' : 'admin';
  if (!selection || typeof selection !== 'object' || Array.isArray(selection) ||
      Object.keys(selection).sort().join(',') !== 'acceptanceClass,evidenceId,kind' || selection.kind !== expectedKind ||
       ![...ADMIN_CLASSES, RELEASE_RESERVATION_V2_CLASS].includes(selection.acceptanceClass) || !EVIDENCE_ID.test(selection.evidenceId || '')) refusal();
  return selection;
}

function createSourceAcceptance({ captureCandidate, receiptStore, reusableReceipt, now, bootId, commands, cwd,
  fsImpl, gitImpl, commonDir, fail = refusal, verifyAdminAcceptanceImpl, verifyProjectCloseoutAcceptanceImpl,
  verifyReleaseReservationV2Impl } = {}) {
  if ([captureCandidate, receiptStore, reusableReceipt, now, bootId].some(value => typeof value !== 'function') ||
      !Array.isArray(commands)) throw new TypeError('Source acceptance dependencies are incomplete.');
  return function accept(candidate, evidenceId, internalContext) {
    if (!candidate) candidate = captureCandidate();
    let verifyContext = {};
    if (internalContext !== undefined) {
      const allowed = ['expectedClass', 'inFlight', 'signal'];
      if (!internalContext || typeof internalContext !== 'object' || Array.isArray(internalContext) ||
          Object.keys(internalContext).some(key => !allowed.includes(key)) ||
          internalContext.expectedClass !== RELEASE_RESERVATION_V2_CLASS ||
          !internalContext.inFlight || typeof internalContext.inFlight !== 'object' ||
          Array.isArray(internalContext.inFlight) ||
          Object.keys(internalContext.inFlight).sort().join(',') !== 'evidenceId,operationId' ||
          !/^[a-f0-9]{32}$/.test(internalContext.inFlight.operationId || '') ||
          !EVIDENCE_ID.test(internalContext.inFlight.evidenceId || '') ||
          internalContext.inFlight.evidenceId !== evidenceId ||
          internalContext.signal !== undefined && typeof internalContext.signal !== 'object') refusal();
      verifyContext = internalContext;
    }
    if (evidenceId !== undefined) {
      let selected;
      try {
        selected = verifyAdminEvidence({ cwd, candidate, evidenceId, now, fsImpl, gitImpl, commonDir,
          ...verifyContext, verifyReleaseReservationV2Impl,
          bootIdImpl: bootId, verifyAdminAcceptanceImpl, verifyProjectCloseoutAcceptanceImpl,
          captureCandidateImpl: captureCandidate });
      } catch (_) {
        fail('receipt');
      }
      if (!selected) fail('receipt');
      return selected.acceptanceIdentity;
    }
    const receipt = receiptStore(cwd).read();
    if (!reusableReceipt(receipt, candidate, { now: now(), boot: bootId(), commands })) fail('receipt');
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(candidate.comparisonBase || '') || receipt.comparisonBase !== candidate.comparisonBase) fail('receipt');
    return { candidateTree: candidate.candidateTree, fingerprint: candidate.fingerprint,
      comparisonBase: candidate.comparisonBase, runId: receipt.runId };
  };
}

module.exports = {
  ACCEPTANCE_KEYS,
  ADMIN_ACCEPTANCE_KEYS,
  EVIDENCE_ID,
  PROJECT_CLOSEOUT_V2_CLASS,
  checkCloseoutRecoveryEvidence,
  registeredEvidenceKinds,
  verifyProjectCloseoutEvidence,
  verifyAdminEvidence,
  createSourceAcceptance,
  isAdminAcceptance,
  adminSelection,
  validateAdminSelection
};
