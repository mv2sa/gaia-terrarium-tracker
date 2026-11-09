'use strict';

// Test-only native record seeds. They exercise real private stores, Git objects
// and source-journal joins; these synthetic records never qualify production.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { once } = require('events');
const { createAdminStore, contentHash } = require('../../scripts/delivery/admin-store');
const { createSourceJournal } = require('../../scripts/delivery/source-journal');
const { createReleaseReservationV2Store, ACCEPTANCE_CLASS: V2_CLASS, domainHash,
  canonicalJsonString } = require('../../scripts/delivery/release-reservation-v2-store');
const { deriveReservationCheckerClosure } = require('../../scripts/delivery/release-reservation-v2-dependencies');
const { buildReservationQualification } = require('../../scripts/delivery/release-reservation-v2-qualification');
const { readHistoricalReservationRoot } = require('../../scripts/delivery/release-reservation-v2-provenance');
const { formatLedgerEntry, DUAL_IMAGE_REPOSITORIES } = require('../../lib/services/release-ledger');
const { adminProfileCommandTokens, buildAdminProfileBinding } = require('../../scripts/local-ci/admin-profile');
const { bootId: currentBootId } = require('../../scripts/local-ci/gate-receipt');

const sha = value => crypto.createHash('sha256').update(value).digest('hex');

function operationAccepted(evidence) {
  return {
    runId: evidence.validationRunId,
    fingerprint: evidence.fingerprint,
    candidateTree: evidence.tree,
    comparisonBase: evidence.comparisonBase,
    policy: evidence.acceptanceClass,
    receiptId: evidence.evidenceId
  };
}

function sourceOperation(fixture, evidence, candidate = fixture.candidate, { outcome = 'verified', terminal = true,
  wrongParent = false, number = 49 } = {}) {
  if (!candidate) throw new Error('Commit the reservation candidate before writing its source operation.');
  const base = evidence.comparisonBase;
  const branch = 'reservation-source';
  fixture.git(['checkout', '-B', branch, candidate.head]);
  const pin = { repo: 'owner/repo', head: candidate.head, tree: candidate.tree,
    branch, base: 'master', baseOid: base };
  const journal = createSourceJournal({ cwd: fixture.cwd, commonDir: fixture.commonDir });
  const handle = journal.begin('merge', pin, number, 'synthetic-lineage-operation', operationAccepted(evidence),
    { policy: 'local-independent-v1', reviewId: sha('local-review-id'), artifactDigest: sha('local-review') });
  handle.intent();
  handle.response({ number });
  handle.verification({ mergedTree: candidate.tree });
  if (terminal) {
    const parent = wrongParent ? fixture.baseCommit : base;
    const mergedCommit = fixture.git(['commit-tree', candidate.tree, '-p', parent, '-m', 'synthetic source squash']);
    handle.finish(outcome, { mergedCommit, mergedTree: candidate.tree, parent });
  } else if (outcome === 'rejected') {
    handle.finish('rejected');
  }
  if (terminal) handle.close();
  return { operationId: handle.operationId, operation: journal.read(handle.operationId), journal };
}

function seedV1Evidence(fixture, { anchor = fixture.anchor, acceptanceClass = 'release-reservation-v1', candidate = fixture.candidate } = {}) {
  if (!candidate) throw new Error('Commit the reservation candidate before seeding evidence.');
  const now = Date.now();
  const start = Math.max(now - 100, anchor.originContext.createdAt);
  const commands = adminProfileCommandTokens(acceptanceClass);
  const current = fixture.captureCandidateImpl();
  const body = {
    version: 1,
    kind: 'administrative-acceptance',
    validationRunId: crypto.randomUUID(),
    anchorId: anchor.anchorId,
    acceptanceClass,
    predecessorOperationId: null,
    predecessorEvidenceId: null,
    predecessorProof: null,
    head: candidate.head,
    tree: candidate.tree,
    comparisonBase: fixture.sourceCommit,
    fingerprint: current.fingerprint,
    componentDigests: {
      sourceDigest: current.sourceDigest,
      policyDigest: fixture.components.policyDigest,
      dependencyDigest: fixture.components.dependencyDigest,
      toolchainDigest: fixture.components.toolchainDigest,
      environmentDigest: fixture.components.environmentDigest
    },
    classification: {
      version: 1,
      acceptanceClass,
      baseTree: fixture.sourceTree,
      candidateTree: candidate.tree,
      changedPaths: acceptanceClass === 'release-reservation-v1'
        ? ['release-ledger.jsonl'] : ['docs/projects/project-fixture.md']
    },
    commands,
    outcomes: commands.map(id => ({ id, status: 'pass', exitCode: 0, signal: null, durationMs: 1 })),
    availability: acceptanceClass === 'release-reservation-v1' ? {
      version: 1,
      releaseVersion: candidate.entry.version,
      releaseRevision: fixture.sourceCommit,
      checkedAt: now,
      boot: fixture.rootBoot,
      gitTagExists: false,
      imageResults: DUAL_IMAGE_REPOSITORIES.map(repositoryName => ({ repository: repositoryName, exists: false }))
    } : null,
    status: 'passed',
    times: { startedAt: start, endedAt: now, durationMs: now - start,
      expiresAt: Math.min(start + 3600000, anchor.originContext.createdAt + 3600000,
        anchor.rootReceipt.startedAt + 86400000) },
    boot: fixture.rootBoot
  };
  const record = { evidenceId: contentHash(body), ...body };
  fixture.store.writeEvidence(record);
  return fixture.store.readEvidence(record.evidenceId);
}

function seedV2Evidence(fixture, { anchor = fixture.anchor, candidate = fixture.candidate } = {}) {
  if (!candidate) throw new Error('Commit the reservation candidate before seeding evidence.');
  const native = readHistoricalReservationRoot({ cwd: fixture.cwd, anchorId: anchor.anchorId });
  const closure = deriveReservationCheckerClosure({ git: fixture.makeGit(), tree: fixture.sourceTree }).closure;
  const qualification = buildReservationQualification(native.root, closure);
  const store = createReleaseReservationV2Store({ commonDir: fixture.commonDir, fsImpl: fs });
  store.writeQualification(qualification);
  const now = Date.now();
  const startedAt = now - 100;
  const endedAt = now;
  const currentBoot = currentBootId();
  const currentCandidate = fixture.captureCandidateImpl();
  const binding = buildAdminProfileBinding({ acceptanceClass: 'release-reservation-v1',
    anchorId: anchor.anchorId, validationRunId: crypto.randomUUID(), rootReceiptSha256: native.root.receiptSha256,
    boot: currentBoot, startedAt, candidate: currentCandidate });
  const commands = adminProfileCommandTokens('release-reservation-v1');
  const validationRunId = binding.validationRunId;
  const version = candidate.entry.version;
  const body = {
    version: 2,
    kind: 'release-reservation-v2-evidence',
    acceptanceClass: V2_CLASS,
    qualificationId: qualification.qualificationId,
    sourceAnchorId: native.root.anchorId,
    sourceOperationId: native.root.sourceOperationId,
    repository: native.root.repository,
    sourceCommit: native.root.sourceCommit,
    sourceTree: native.root.sourceTree,
    baseOid: native.root.baseOid,
    sourceRunId: native.root.sourceRunId,
    sourceFingerprint: native.root.sourceFingerprint,
    validationRunId,
    head: candidate.head,
    tree: candidate.tree,
    comparisonBase: fixture.sourceCommit,
    baseTree: fixture.sourceTree,
    fingerprint: currentCandidate.fingerprint,
    componentDigests: {
      sourceDigest: currentCandidate.sourceDigest,
      policyDigest: currentCandidate.policyDigest,
      dependencyDigest: currentCandidate.dependencyDigest,
      toolchainDigest: currentCandidate.toolchainDigest,
      environmentDigest: currentCandidate.environmentDigest,
      checkerDigest: closure.digest
    },
    checkerClosureDigest: closure.digest,
    classification: {
      version: 2,
      acceptanceClass: V2_CLASS,
      baseTree: fixture.sourceTree,
      candidateTree: candidate.tree,
      changedPaths: ['release-ledger.jsonl'],
      releaseVersion: version,
      releaseRevision: fixture.sourceCommit
    },
    executionProfile: {
      acceptanceClass: 'release-reservation-v1',
      mode: 'admin-release-reservation-v1',
      bindingSha256: sha(canonicalJsonString(binding))
    },
    commands,
    outcomes: commands.map(id => ({ id, status: 'pass', exitCode: 0, signal: null, durationMs: 1 })),
    availability: {
      version: 1,
      releaseVersion: version,
      releaseRevision: fixture.sourceCommit,
      checkedAt: endedAt,
      boot: currentBoot,
      gitTagExists: false,
      imageResults: DUAL_IMAGE_REPOSITORIES.map(repositoryName => ({ repository: repositoryName, exists: false }))
    },
    status: 'passed',
    times: { startedAt, endedAt, durationMs: endedAt - startedAt, expiresAt: startedAt + 3600000 },
    boot: currentBoot,
    fullRun: false,
    receiptPublished: false,
    authority: false,
    admissionEnabled: false
  };
  const record = { evidenceId: domainHash('evidence', body, 'evidenceId'), ...body };
  store.writeEvidence(record);
  return { evidence: store.readEvidence(record.evidenceId), qualification, store };
}

function sourcePin(fixture, evidence, { number = 51 } = {}) {
  return { repo: 'owner/repo', head: evidence.head, tree: evidence.tree,
    branch: 'admin-reservation', base: 'master', baseOid: fixture.sourceCommit, number };
}

function localReview(fixture, evidence, pin, { author = 'author-user' } = {}) {
  const artifact = {
    version: 1,
    policy: 'local-independent-v1',
    status: 'terminal',
    disposition: 'approve',
    report: 'Reviewed exact reservation candidate and merge context.',
    repo: pin.repo,
    head: pin.head,
    tree: pin.tree,
    baseOid: pin.baseOid,
    fingerprint: evidence.fingerprint,
    runId: evidence.validationRunId,
    reviewerIdentity: 'reviewer-user',
    reviewerSession: 'reviewer-session',
    operatorIdentity: 'operator-user',
    operatorSession: 'operator-session',
    authorIdentity: author,
    authorSession: 'author-session'
  };
  const bytes = Buffer.from(JSON.stringify(artifact));
  const artifactPath = path.join(fixture.root, `review-${crypto.randomUUID()}.json`);
  fs.writeFileSync(artifactPath, bytes, { flag: 'wx', mode: 0o600 });
  return {
    review: {
      artifactPath,
      artifactSha256: sha(bytes),
      reviewerIdentity: artifact.reviewerIdentity,
      reviewerSession: artifact.reviewerSession,
      operatorSession: artifact.operatorSession,
      authorSession: artifact.authorSession
    },
    acknowledgment: {
      acknowledged: true,
      repo: pin.repo,
      head: pin.head,
      tree: pin.tree,
      base: pin.base,
      baseOid: pin.baseOid,
      owner: 'operator-user',
      session: 'operator-session',
      authorSession: 'author-session'
    }
  };
}

async function passingProfile(request) {
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], {
    detached: true, stdio: ['pipe', 'ignore', 'ignore']
  });
  const release = request.registerConsumer({ pid: child.pid });
  child.stdin.end();
  await once(child, 'close');
  release();
  return {
    acceptanceClass: request.adminBinding.acceptanceClass,
    commands: [...request.adminBinding.commands],
    results: request.adminBinding.commands.map(id => ({
      id, status: 'pass', exitCode: 0, signal: null, durationMs: 1
    })),
    wallTimeMs: request.adminBinding.commands.length,
    fullRun: false,
    receiptPublished: false,
    authority: false
  };
}

module.exports = {
  operationAccepted,
  sourceOperation,
  seedV1Evidence,
  seedV2Evidence,
  sourcePin,
  localReview,
  passingProfile
};
