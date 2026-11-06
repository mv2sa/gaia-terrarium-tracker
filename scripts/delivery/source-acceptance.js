'use strict';

const { ADMIN_CLASSES, PROJECT_CLOSEOUT_V2_CLASS } = require('./admin-change-policy');

const EVIDENCE_ID = /^[a-f0-9]{64}$/;
const ACCEPTANCE_KEYS = Object.freeze(['runId', 'fingerprint', 'candidateTree', 'comparisonBase']);
const ADMIN_ACCEPTANCE_KEYS = Object.freeze([...ACCEPTANCE_KEYS, 'policy', 'receiptId']);

function refusal() {
  throw Object.assign(new Error('Source acceptance refused.'), { sourceCategory: 'receipt' });
}

function registeredEvidenceKinds({ cwd, evidenceId, fsImpl, gitImpl, commonDir } = {}) {
  const resolvedCommon = commonDir || require('../local-ci/candidate-inputs')
    .git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim();
  const v1 = require('./admin-store').createAdminStore({ commonDir: resolvedCommon, cwd, fsImpl, gitImpl });
  const v2 = require('./project-closeout-store').createProjectCloseoutStore({
    commonDir: resolvedCommon, cwd, fsImpl, gitImpl
  });
  return { v1: v1.hasEvidence(evidenceId), v2: v2.hasEvidence(evidenceId) };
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
  verifyAdminAcceptanceImpl, verifyProjectCloseoutAcceptanceImpl, captureCandidateImpl, validateCandidate, signal } = {}) {
  if (!candidate || typeof evidenceId !== 'string' || !EVIDENCE_ID.test(evidenceId) ||
      expectedClass !== undefined && !ADMIN_CLASSES.includes(expectedClass)) refusal();
  let closeoutV2 = expectedClass === PROJECT_CLOSEOUT_V2_CLASS;
  if (expectedClass === undefined && !verifyAdminAcceptanceImpl) {
    let kinds;
    try { kinds = registeredEvidenceKinds({ cwd, evidenceId, fsImpl, gitImpl, commonDir }); }
    catch (_) { refusal(); }
    if (kinds.v1 === kinds.v2) refusal();
    closeoutV2 = kinds.v2;
  }
  if (closeoutV2) return verifyProjectCloseoutEvidence({ cwd, candidate, evidenceId, now, fsImpl, gitImpl, commonDir,
    bootIdImpl, captureCandidateImpl, validateCandidate, signal, verifyProjectCloseoutAcceptanceImpl,
    verifyAdminAcceptanceImpl });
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
  if (!isAdminAcceptance(acceptanceIdentity) || !ADMIN_CLASSES.includes(acceptanceIdentity.policy) ||
      !EVIDENCE_ID.test(acceptanceIdentity.receiptId || '')) refusal();
  const kind = acceptanceIdentity.policy === PROJECT_CLOSEOUT_V2_CLASS ? 'project-closeout-v2' : 'admin';
  return { kind, acceptanceClass: acceptanceIdentity.policy, evidenceId: acceptanceIdentity.receiptId };
}

function validateAdminSelection(selection) {
  const expectedKind = selection?.acceptanceClass === PROJECT_CLOSEOUT_V2_CLASS ? 'project-closeout-v2' : 'admin';
  if (!selection || typeof selection !== 'object' || Array.isArray(selection) ||
      Object.keys(selection).sort().join(',') !== 'acceptanceClass,evidenceId,kind' || selection.kind !== expectedKind ||
      !ADMIN_CLASSES.includes(selection.acceptanceClass) || !EVIDENCE_ID.test(selection.evidenceId || '')) refusal();
  return selection;
}

function createSourceAcceptance({ captureCandidate, receiptStore, reusableReceipt, now, bootId, commands, cwd,
  fsImpl, gitImpl, commonDir, fail = refusal, verifyAdminAcceptanceImpl, verifyProjectCloseoutAcceptanceImpl } = {}) {
  if ([captureCandidate, receiptStore, reusableReceipt, now, bootId].some(value => typeof value !== 'function') ||
      !Array.isArray(commands)) throw new TypeError('Source acceptance dependencies are incomplete.');
  return function accept(candidate, evidenceId) {
    if (!candidate) candidate = captureCandidate();
    if (evidenceId !== undefined) {
      let selected;
      try {
        selected = verifyAdminEvidence({ cwd, candidate, evidenceId, now, fsImpl, gitImpl, commonDir,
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
  registeredEvidenceKinds,
  verifyProjectCloseoutEvidence,
  verifyAdminEvidence,
  createSourceAcceptance,
  isAdminAcceptance,
  adminSelection,
  validateAdminSelection
};
