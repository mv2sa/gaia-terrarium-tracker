'use strict';

const { createAdminStore } = require('./admin-store');
const { createSourceJournal } = require('./source-journal');
const {
  ACCEPTANCE_CLASS,
  canonicalJsonString,
  domainHash,
  validateQualificationSchema,
  createProjectCloseoutStore
} = require('./project-closeout-store');
const { CHECKER_ROOTS, deriveCheckerClosure } = require('./project-closeout-dependencies');

const OID_40 = /^[a-f0-9]{40}$/;

function fail(message) {
  throw new Error(message || 'A native project closeout v2 checker qualification is unavailable.');
}

function sameClosure(first, second) {
  return first.digest === second.digest && canonicalJsonString(first) === canonicalJsonString(second);
}

function sameProofPin(anchor, operation) {
  const proof = anchor.proof;
  const pin = operation.pin;
  return operation.operationId === anchor.mergeOperationId && operation.kind === 'merge' && operation.outcome === 'verified' &&
    operation.number === proof.number && pin.repo === proof.repo && pin.head === proof.head && pin.tree === proof.tree &&
    pin.branch === proof.branch && pin.base === proof.base && pin.baseOid === proof.baseOid;
}

function verifyOperationAndReview(anchor, operation) {
  const terminal = operation.phases?.at(-1)?.data;
  if (!sameProofPin(anchor, operation) || operation.reviewIdentity?.policy !== 'local-independent-v1' ||
      operation.reviewIdentity?.artifactDigest !== anchor.review.artifactSha256 ||
      !Array.isArray(operation.phases) || operation.phases.at(-1)?.phase !== 'terminal' ||
      terminal?.mergedCommit !== anchor.sourceCommit ||
      terminal.mergedTree !== undefined && terminal.mergedTree !== anchor.sourceTree ||
      terminal.parent !== undefined && terminal.parent !== anchor.baseOid) {
    fail('Registered checker qualification source merge is missing or contradictory.');
  }
  const accepted = operation.acceptanceIdentity;
  const root = anchor.rootReceipt;
  if (accepted?.runId !== root.runId || accepted?.fingerprint !== root.fingerprint ||
      accepted?.candidateTree !== root.candidateTree || accepted?.comparisonBase !== root.comparisonBase ||
      accepted.policy !== undefined || accepted.receiptId !== undefined ||
      accepted.reviewId !== undefined || accepted.artifactDigest !== undefined) {
    fail('Historical full-gate and source-merge identities do not match.');
  }
  let receipt;
  try { receipt = JSON.parse(root.rawReceipt); } catch (_) { fail('Historical full-gate record is malformed.'); }
  if (JSON.stringify(receipt) !== root.rawReceipt || receipt.version !== 1 || receipt.status !== 'passed' ||
      receipt.runId !== root.runId || receipt.fingerprint !== root.fingerprint ||
      receipt.candidateTree !== root.candidateTree || receipt.comparisonBase !== root.comparisonBase ||
      receipt.commands.length < 1 || receipt.commands.some(command => command.status !== 'pass')) {
    fail('Historical full-gate record does not contain terminal passed qualification.');
  }
  const review = JSON.parse(anchor.review.artifactContents);
  if (review.version !== 1 || review.policy !== 'local-independent-v1' || review.status !== 'terminal' ||
      review.disposition !== 'approve' || typeof review.report !== 'string' || !review.report.trim() ||
      review.repo !== anchor.repo || review.head !== anchor.proof.head || review.tree !== anchor.sourceTree ||
      review.baseOid !== anchor.baseOid || review.runId !== root.runId || review.fingerprint !== root.fingerprint ||
      review.reviewerIdentity.toLowerCase() === review.operatorIdentity.toLowerCase() ||
      review.reviewerIdentity.toLowerCase() === review.authorIdentity.toLowerCase() ||
      review.reviewerSession.toLowerCase() === review.operatorSession.toLowerCase() ||
      review.reviewerSession.toLowerCase() === review.authorSession.toLowerCase()) {
    fail('Historical checker source review is missing or mismatched.');
  }
}

function verifyLocalMergeObjects(anchor, git) {
  let commitLine;
  try { commitLine = git.text(['rev-list', '--parents', '-n', '1', anchor.sourceCommit]).split(/\s+/).filter(Boolean); }
  catch (_) { fail('Registered checker source merge object is unavailable.'); }
  let tree;
  try { tree = git.text(['rev-parse', `${anchor.sourceCommit}^{tree}`]); }
  catch (_) { fail('Registered checker source tree is unavailable.'); }
  if (commitLine.length !== 2 || commitLine[0] !== anchor.sourceCommit || commitLine[1] !== anchor.baseOid ||
      tree !== anchor.sourceTree || anchor.proof?.mergedCommit !== anchor.sourceCommit ||
      anchor.proof?.mergedTree !== anchor.sourceTree || anchor.proof?.parent !== anchor.baseOid ||
      anchor.proof?.tree !== anchor.sourceTree || anchor.proof?.head !== anchor.rootReceipt.head) {
    fail('Registered checker merge proof does not match local Git objects.');
  }
}

function sourceOperation(anchor, journal) {
  try { return journal.read(anchor.mergeOperationId); }
  catch (_) { fail('Registered checker source operation is unavailable.'); }
}

function readRegisteredAnchor(anchorId, { store, journal, git, repository }) {
  let anchor;
  try { anchor = store.readHistoricalAnchor(anchorId); }
  catch (_) { fail('Registered historical checker qualification source is unavailable.'); }
  if (anchor.repo !== repository || anchor.proof.repo !== repository || anchor.proof.number < 1) {
    fail('Registered checker qualification belongs to a different source repository.');
  }
  const operation = sourceOperation(anchor, journal);
  verifyOperationAndReview(anchor, operation);
  verifyLocalMergeObjects(anchor, git);
  return { anchor, operation };
}

function buildQualification(anchor, closure) {
  const root = anchor.rootReceipt;
  const body = {
    version: 2,
    kind: 'project-closeout-v2-checker-qualification',
    acceptanceClass: ACCEPTANCE_CLASS,
    sourceAnchorId: anchor.anchorId,
    sourceOperationId: anchor.mergeOperationId,
    repository: anchor.repo,
    sourceCommit: anchor.sourceCommit,
    sourceTree: anchor.sourceTree,
    baseOid: anchor.baseOid,
    sourceHead: root.head,
    sourceCandidateTree: root.candidateTree,
    sourceComparisonBase: root.comparisonBase,
    sourceRunId: root.runId,
    sourceFingerprint: root.fingerprint,
    receiptSha256: root.receiptSha256,
    reviewArtifactSha256: anchor.review.artifactSha256,
    checkerClosureDigest: closure.digest,
    checkerClosure: structuredClone(closure)
  };
  return validateQualificationSchema({ qualificationId: domainHash('qualification', body, 'qualificationId'), ...body });
}

function recordMatchesAnchor(record, anchor, closure) {
  const expected = buildQualification(anchor, closure);
  if (canonicalJsonString(record) === canonicalJsonString(expected)) return true;
  const changed = Object.keys(expected).filter(key => canonicalJsonString(expected[key]) !== canonicalJsonString(record[key]));
  fail(`Registered checker qualification provenance is contradictory: ${changed.join(',')}`);
}

function isAncestor(git, sourceCommit, baseCommit) {
  if (sourceCommit === baseCommit) return true;
  try {
    git.text(['merge-base', '--is-ancestor', sourceCommit, baseCommit]);
    return true;
  } catch (_) {
    return false;
  }
}

function verifyNativeQualification({
  qualification,
  repository,
  baseCommit,
  baseTree,
  git,
  cwd,
  commonDir,
  fsImpl = require('fs')
} = {}) {
  validateQualificationSchema(qualification);
  if (qualification.repository !== repository || !OID_40.test(baseCommit || '') ||
      !OID_40.test(baseTree || '') || !isAncestor(git, qualification.sourceCommit, baseCommit)) {
    fail('Historical checker qualification is not attributable to the current source base.');
  }
  if (git.text(['rev-parse', `${baseCommit}^{tree}`]) !== baseTree) fail('Current checker base tree is inconsistent.');
  const { closure: currentClosure } = deriveCheckerClosure({ git, tree: baseTree });
  if (!sameClosure(qualification.checkerClosure, currentClosure)) {
    fail('Qualified checker implementation differs from the current checker closure.');
  }
  const store = createAdminStore({ commonDir, fsImpl });
  const journal = createSourceJournal({ cwd, commonDir, fsImpl });
  const { anchor } = readRegisteredAnchor(qualification.sourceAnchorId, { store, journal, git, repository });
  if (anchor.sourceCommit !== qualification.sourceCommit) fail('Registered checker qualification source commit differs.');
  if (anchor.sourceCommit !== baseCommit && !isAncestor(git, anchor.sourceCommit, baseCommit)) {
    fail('Registered checker source merge is not in the current base ancestry.');
  }
  recordMatchesAnchor(qualification, anchor, currentClosure);
  return { qualification, anchor, closure: currentClosure };
}

function issueNativeQualification({
  repository,
  baseCommit,
  baseTree,
  git,
  cwd,
  commonDir,
  fsImpl = require('fs')
} = {}) {
  const { closure: currentClosure } = deriveCheckerClosure({ git, tree: baseTree });
  const qualificationStore = createProjectCloseoutStore({ commonDir, fsImpl });
  const legacyStore = createAdminStore({ commonDir, fsImpl });
  const journal = createSourceJournal({ cwd, commonDir, fsImpl });
  const persisted = qualificationStore.listQualifications()
    .map(id => qualificationStore.readQualification(id))
    .filter(record => record.checkerClosureDigest === currentClosure.digest);
  if (persisted.length) {
    const verified = persisted.map(record => verifyNativeQualification({
      qualification: record, repository, baseCommit, baseTree, git, commonDir, fsImpl
    }));
    const ids = new Set(verified.map(item => item.qualification.qualificationId));
    if (ids.size !== verified.length) fail('Duplicate checker qualification registrations are contradictory.');
    return verified.sort((first, second) => first.qualification.qualificationId.localeCompare(second.qualification.qualificationId))[0];
  }

  const matches = [];
  for (const anchorId of legacyStore.listAnchors()) {
    const anchor = legacyStore.readHistoricalAnchor(anchorId);
    if (anchor.repo !== repository || !isAncestor(git, anchor.sourceCommit, baseCommit)) continue;
    let acceptedClosure;
    try { acceptedClosure = deriveCheckerClosure({ git, tree: anchor.sourceTree }).closure; }
    catch (_) { continue; }
    if (!sameClosure(acceptedClosure, currentClosure)) continue;
    const verified = readRegisteredAnchor(anchorId, { store: legacyStore, journal, git, repository });
    matches.push(buildQualification(verified.anchor, currentClosure));
  }
  if (!matches.length) fail('No registered historical full qualification, independent review and merge matches the current checker.');
  const unique = new Map(matches.map(record => [record.qualificationId, record]));
  const selected = [...unique.values()].sort((first, second) => first.qualificationId.localeCompare(second.qualificationId))[0];
  qualificationStore.writeQualification(selected);
  const reread = qualificationStore.readQualification(selected.qualificationId);
  return verifyNativeQualification({ qualification: reread, repository, baseCommit, baseTree, git, commonDir, fsImpl });
}

function ensureNativeQualification(options = {}) {
  const store = createProjectCloseoutStore({ commonDir: options.commonDir, fsImpl: options.fsImpl });
  const matching = store.listQualifications()
    .map(id => store.readQualification(id))
    .filter(record => record.checkerClosureDigest === options.closureDigest);
  if (matching.length) {
    const verified = matching.map(qualification => verifyNativeQualification({ ...options, qualification }));
    return verified.sort((first, second) => first.qualification.qualificationId.localeCompare(second.qualification.qualificationId))[0];
  }
  return issueNativeQualification(options);
}

module.exports = {
  CHECKER_ROOTS,
  deriveCheckerClosure,
  ensureNativeQualification,
  issueNativeQualification,
  verifyNativeQualification,
  buildQualification,
  verifyOperationAndReview,
  verifyLocalMergeObjects,
  readRegisteredAnchor
};
