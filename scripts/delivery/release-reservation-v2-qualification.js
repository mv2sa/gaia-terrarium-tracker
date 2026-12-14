'use strict';

const { createAdminStore } = require('./admin-store');
const { readRegisteredAnchor } = require('./project-closeout-qualification');
const { createReleaseReservationV2Store, ACCEPTANCE_CLASS, domainHash,
  validateQualificationSchema } = require('./release-reservation-v2-store');
const { createReservationCheckerReadScope, deriveReservationCheckerClosure, sameReservationCheckerClosure,
  canonicalJsonString } = require('./release-reservation-v2-dependencies');
const { readHistoricalReservationRoot, canonicalRepository, OID_40, refuse, deepFreeze } = require('./release-reservation-v2-provenance');

function fail(category, message) {
  refuse(category, message || 'Genuine release-reservation-v2 checker qualification is unavailable.');
}

function isAncestor(git, ancestor, descendant) {
  if (ancestor === descendant) return true;
  try { git.text(['merge-base', '--is-ancestor', ancestor, descendant]); return true; }
  catch (_) { return false; }
}

function buildReservationQualification(root, closure) {
  const body = {
    version: 2,
    kind: 'release-reservation-v2-checker-qualification',
    acceptanceClass: ACCEPTANCE_CLASS,
    sourceAnchorId: root.anchorId,
    sourceOperationId: root.sourceOperationId,
    repository: root.repository,
    sourceCommit: root.sourceCommit,
    sourceTree: root.sourceTree,
    baseOid: root.baseOid,
    sourceHead: root.sourceHead,
    sourceCandidateTree: root.sourceCandidateTree,
    sourceComparisonBase: root.sourceComparisonBase,
    sourceRunId: root.sourceRunId,
    sourceFingerprint: root.sourceFingerprint,
    receiptSha256: root.receiptSha256,
    reviewArtifactSha256: root.reviewArtifactSha256,
    checkerClosureDigest: closure.digest,
    checkerClosure: structuredClone(closure)
  };
  const record = { qualificationId: domainHash('qualification', body, 'qualificationId'), ...body };
  try { return validateQualificationSchema(record); }
  catch (_) { fail('checker-qualification-unavailable', 'Historical checker qualification identity is malformed.'); }
}

function sameRootQualification(record, root, closure) {
  const expected = buildReservationQualification(root, closure);
  if (canonicalJsonString(record) === canonicalJsonString(expected)) return true;
  fail('checker-qualification-unavailable', 'Stored reservation checker qualification contradicts native source provenance.');
}

function verifyReservationCheckerQualification({ qualification, repository, baseCommit, baseTree, git, cwd,
  commonDir, fsImpl } = {}) {
  git = createReservationCheckerReadScope(git).git;
  try { validateQualificationSchema(qualification); }
  catch (_) { fail('checker-qualification-unavailable', 'Stored reservation checker qualification is malformed.'); }
  if (qualification.repository !== canonicalRepository(repository) || !OID_40.test(baseCommit || '') ||
      !OID_40.test(baseTree || '') || !isAncestor(git, qualification.sourceCommit, baseCommit)) {
    fail('checker-qualification-unavailable', 'Qualified reservation checker source is not attributable to the current base.');
  }
  let actualTree;
  try { actualTree = git.text(['rev-parse', `${baseCommit}^{tree}`]); }
  catch (_) { fail('checker-qualification-unavailable', 'Current checker base tree is unavailable.'); }
  if (actualTree !== baseTree) fail('checker-qualification-unavailable', 'Current checker base tree is inconsistent.');

  let currentClosure, sourceClosure;
  try {
    currentClosure = deriveReservationCheckerClosure({ git, tree: baseTree }).closure;
    sourceClosure = deriveReservationCheckerClosure({ git, tree: qualification.sourceTree }).closure;
  } catch (_) {
    fail('checker-qualification-unavailable', 'Reservation checker dependency closure is not statically qualified.');
  }
  if (!sameReservationCheckerClosure(qualification.checkerClosure, currentClosure) ||
      !sameReservationCheckerClosure(sourceClosure, currentClosure)) {
    fail('checker-qualification-unavailable', 'Current reservation checker bytes differ from genuine accepted source provenance.');
  }

  let native;
  try { native = readHistoricalReservationRoot({ cwd, anchorId: qualification.sourceAnchorId, fsImpl }); }
  catch (_) { fail('checker-qualification-unavailable', 'Native registration for the qualified checker source is unavailable.'); }
  if (native.root.sourceCommit !== qualification.sourceCommit ||
      native.root.sourceTree !== qualification.sourceTree ||
      native.root.repository !== qualification.repository ||
      native.root.sourceOperationId !== qualification.sourceOperationId) {
    fail('checker-qualification-unavailable', 'Registered reservation checker source merge differs from its qualification.');
  }
  sameRootQualification(qualification, native.root, currentClosure);
  return deepFreeze({ qualification: structuredClone(qualification), root: native.root,
    anchor: native.anchor, operation: native.operation, closure: currentClosure });
}

function ensureReservationCheckerQualification({ repository, baseCommit, baseTree, git, cwd, commonDir,
  fsImpl, closureDigest } = {}) {
  git = createReservationCheckerReadScope(git).git;
  if (!OID_40.test(baseCommit || '') || !OID_40.test(baseTree || '') ||
      typeof repository !== 'string' || typeof cwd !== 'string') {
    fail('checker-qualification-unavailable', 'Reservation checker qualification inputs are incomplete.');
  }
  const repositoryName = canonicalRepository(repository);
  let currentClosure;
  try { currentClosure = deriveReservationCheckerClosure({ git, tree: baseTree }).closure; }
  catch (_) { fail('checker-qualification-unavailable', 'Current reservation checker closure is unavailable.'); }
  if (closureDigest !== undefined && closureDigest !== currentClosure.digest) {
    fail('checker-qualification-unavailable', 'Current reservation checker closure digest changed.');
  }

  const qualificationStore = createReleaseReservationV2Store({ commonDir, fsImpl });
  const prior = qualificationStore.listQualifications()
    .map(id => qualificationStore.readQualification(id))
    .filter(record => record.checkerClosureDigest === currentClosure.digest &&
      record.repository === repositoryName);
  if (prior.length) {
    const verified = prior.map(qualification => verifyReservationCheckerQualification({ qualification,
      repository, baseCommit, baseTree, git, cwd, commonDir, fsImpl }));
    const ids = new Set(verified.map(item => item.qualification.qualificationId));
    if (ids.size !== verified.length) fail('checker-qualification-unavailable', 'Duplicate reservation checker qualifications are contradictory.');
    return verified.sort((first, second) => first.qualification.qualificationId.localeCompare(second.qualification.qualificationId))[0];
  }

  const nativeStore = createAdminStore({ cwd, commonDir, fsImpl });
  const journal = require('./source-journal').createSourceJournal({ cwd, commonDir, fsImpl });
  const matches = [];
  for (const anchorId of nativeStore.listAnchors()) {
    const anchor = nativeStore.readHistoricalAnchor(anchorId);
    if (canonicalRepository(anchor.repo) !== repositoryName || !isAncestor(git, anchor.sourceCommit, baseCommit)) continue;
    let acceptedClosure;
    try { acceptedClosure = deriveReservationCheckerClosure({ git, tree: anchor.sourceTree }).closure; }
    catch (_) { continue; }
    if (!sameReservationCheckerClosure(acceptedClosure, currentClosure)) continue;
    let registered;
    try { registered = readRegisteredAnchor(anchorId, { store: nativeStore, journal, git, repository: anchor.repo }); }
    catch (_) { fail('checker-qualification-unavailable', 'Matching historical reservation checker source is not genuinely registered.'); }
    const native = readHistoricalReservationRoot({ cwd, anchorId, fsImpl });
    if (native.root.sourceCommit !== registered.anchor.sourceCommit ||
        native.root.sourceTree !== registered.anchor.sourceTree) {
      fail('checker-qualification-unavailable', 'Registered reservation checker root changed during qualification.');
    }
    matches.push(buildReservationQualification(native.root, currentClosure));
  }
  const unique = new Map(matches.map(record => [record.qualificationId, record]));
  if (!unique.size) {
    fail('checker-qualification-unavailable', 'No registered full acceptance, independent review and merge qualifies the current reservation checker.');
  }
  const selected = [...unique.values()].sort((first, second) => first.qualificationId.localeCompare(second.qualificationId))[0];
  qualificationStore.writeQualification(selected);
  const reread = qualificationStore.readQualification(selected.qualificationId);
  return verifyReservationCheckerQualification({ qualification: reread, repository, baseCommit,
    baseTree, git, cwd, commonDir, fsImpl });
}

module.exports = {
  buildReservationQualification,
  ensureReservationCheckerQualification,
  verifyReservationCheckerQualification,
  sameRootQualification,
  isAncestor
};
