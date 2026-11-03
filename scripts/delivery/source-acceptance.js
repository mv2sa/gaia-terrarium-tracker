'use strict';

const { ADMIN_CLASSES } = require('./admin-change-policy');

const EVIDENCE_ID = /^[a-f0-9]{64}$/;
const ACCEPTANCE_KEYS = Object.freeze(['runId', 'fingerprint', 'candidateTree', 'comparisonBase']);
const ADMIN_ACCEPTANCE_KEYS = Object.freeze([...ACCEPTANCE_KEYS, 'policy', 'receiptId']);

function refusal() {
  throw Object.assign(new Error('Source acceptance refused.'), { sourceCategory: 'receipt' });
}

function verifyAdminEvidence({ cwd, candidate, evidenceId, expectedClass, now, fsImpl, gitImpl, commonDir, bootIdImpl,
  verifyAdminAcceptanceImpl, captureCandidateImpl, validateCandidate, signal } = {}) {
  if (!candidate || typeof evidenceId !== 'string' || !EVIDENCE_ID.test(evidenceId) ||
      expectedClass !== undefined && !ADMIN_CLASSES.includes(expectedClass)) refusal();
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
  return { kind: 'admin', acceptanceClass: acceptanceIdentity.policy, evidenceId: acceptanceIdentity.receiptId };
}

function validateAdminSelection(selection) {
  if (!selection || typeof selection !== 'object' || Array.isArray(selection) ||
      Object.keys(selection).sort().join(',') !== 'acceptanceClass,evidenceId,kind' || selection.kind !== 'admin' ||
      !ADMIN_CLASSES.includes(selection.acceptanceClass) || !EVIDENCE_ID.test(selection.evidenceId || '')) refusal();
  return selection;
}

function createSourceAcceptance({ captureCandidate, receiptStore, reusableReceipt, now, bootId, commands, cwd,
  fsImpl, gitImpl, commonDir, fail = refusal, verifyAdminAcceptanceImpl } = {}) {
  if ([captureCandidate, receiptStore, reusableReceipt, now, bootId].some(value => typeof value !== 'function') ||
      !Array.isArray(commands)) throw new TypeError('Source acceptance dependencies are incomplete.');
  return function accept(candidate, evidenceId) {
    if (!candidate) candidate = captureCandidate();
    if (evidenceId !== undefined) {
      let selected;
      try {
        selected = verifyAdminEvidence({ cwd, candidate, evidenceId, now, fsImpl, gitImpl, commonDir,
          bootIdImpl: bootId, verifyAdminAcceptanceImpl, captureCandidateImpl: captureCandidate });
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
  verifyAdminEvidence,
  createSourceAcceptance,
  isAdminAcceptance,
  adminSelection,
  validateAdminSelection
};
