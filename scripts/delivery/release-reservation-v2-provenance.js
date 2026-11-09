'use strict';

const fs = require('fs');
const path = require('path');
const { makeGit } = require('./admin-acceptance-private');
const { repository } = require('./source-state');
const { createAdminStore } = require('./admin-store');
const { createSourceJournal } = require('./source-journal');
const { readRegisteredAnchor } = require('./project-closeout-qualification');

const HASH_64 = /^[a-f0-9]{64}$/;
const OID_40 = /^[a-f0-9]{40}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const REFUSAL_CATEGORIES = Object.freeze([
  'invalid-input', 'historical-root-unavailable', 'checker-closure-unavailable',
  'checker-qualification-unavailable', 'lineage-unavailable', 'lineage-exhausted',
  'candidate-unavailable', 'candidate-mismatch', 'availability-unavailable',
  'profile-unavailable', 'profile-failed', 'cancelled', 'cleanup-unknown',
  'evidence-unavailable', 'evidence-expired', 'operation-kind-unavailable',
  'operation-observation-unavailable', 'source-authorization-unavailable'
]);

function refuse(category, message) {
  if (!REFUSAL_CATEGORIES.includes(category)) category = 'historical-root-unavailable';
  throw Object.assign(new Error(message || 'Inactive release-reservation-v2 observation refused.'), {
    code: 'RELEASE_RESERVATION_V2_REFUSED', category
  });
}

function canonicalRepository(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value)) {
    refuse('historical-root-unavailable', 'Native historical root repository identity is unavailable.');
  }
  return value.toLowerCase();
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

function rootDescriptor(anchor, repositoryName) {
  const receipt = anchor.rootReceipt;
  const proof = anchor.proof;
  return {
    version: 2,
    kind: 'release-reservation-v2-historical-root',
    anchorId: anchor.anchorId,
    sourceOperationId: anchor.mergeOperationId,
    repository: canonicalRepository(repositoryName),
    sourceCommit: anchor.sourceCommit,
    sourceTree: anchor.sourceTree,
    baseOid: anchor.baseOid,
    sourceHead: receipt.head,
    sourceCandidateTree: receipt.candidateTree,
    sourceComparisonBase: receipt.comparisonBase,
    sourceRunId: receipt.runId,
    sourceFingerprint: receipt.fingerprint,
    receiptSha256: receipt.receiptSha256,
    reviewArtifactSha256: anchor.review.artifactSha256,
    proof: {
      repo: canonicalRepository(proof.repo),
      head: proof.head,
      tree: proof.tree,
      branch: proof.branch,
      base: proof.base,
      baseOid: proof.baseOid,
      number: proof.number,
      mergedCommit: proof.mergedCommit,
      mergedTree: proof.mergedTree,
      parent: proof.parent
    }
  };
}

/**
 * Read the original root only from native common-dir registration, native
 * source-journal state and the exact local one-parent squash objects. Historical
 * expiry and the old worktree path are deliberately not admission inputs here.
 */
function readHistoricalReservationRoot(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    refuse('invalid-input', 'Historical root reader options must be a fixed object.');
  }
  const { cwd, anchorId, fsImpl = fs, gitImpl } = options;
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || !HASH_64.test(anchorId || '')) {
    refuse('invalid-input', 'A repository checkout and registered historical anchor ID are required.');
  }
  try {
    const resolvedCwd = fsImpl.realpathSync(cwd);
    const git = makeGit(resolvedCwd, gitImpl);
    if (git.text(['rev-parse', '--show-toplevel']) !== resolvedCwd) {
      refuse('historical-root-unavailable', 'Historical root must be read from its registered repository checkout.');
    }
    const commonDir = path.resolve(git.text(['rev-parse', '--path-format=absolute', '--git-common-dir']));
    if (fsImpl.realpathSync(commonDir) !== commonDir) {
      refuse('historical-root-unavailable', 'Native administrative common scope is not canonical.');
    }
    const repositoryName = repository(git.text(['remote', 'get-url', 'origin']));
    const pushRepositories = git.text(['remote', 'get-url', '--push', '--all', 'origin'])
      .split('\n').map(repository);
    if (pushRepositories.length !== 1 || pushRepositories[0] !== repositoryName) {
      refuse('historical-root-unavailable', 'Native historical root repository binding is ambiguous.');
    }
    const store = createAdminStore({ cwd: resolvedCwd, commonDir, fsImpl });
    const journal = createSourceJournal({ cwd: resolvedCwd, commonDir, fsImpl });
    const { anchor, operation } = readRegisteredAnchor(anchorId, {
      store, journal, git, repository: repositoryName
    });
    if (anchor.originContext.commonDir !== commonDir || anchor.repo !== repositoryName ||
        anchor.proof.repo !== repositoryName || !OID_40.test(anchor.sourceCommit || '') ||
        !OID_40.test(anchor.sourceTree || '') || !OID_40.test(anchor.baseOid || '') ||
        !UUID.test(anchor.rootReceipt.runId || '') || !HASH_64.test(anchor.rootReceipt.fingerprint || '')) {
      refuse('historical-root-unavailable', 'Native historical root registration is contradictory.');
    }
    const root = rootDescriptor(anchor, repositoryName);
    return deepFreeze({
      root,
      anchor: structuredClone(anchor),
      operation: structuredClone(operation),
      repository: root.repository,
      commonDir,
      cwd: resolvedCwd
    });
  } catch (error) {
    if (error?.code === 'RELEASE_RESERVATION_V2_REFUSED') throw error;
    refuse('historical-root-unavailable', 'Native historical full acceptance, review and source merge are unavailable or contradictory.');
  }
}

module.exports = {
  HASH_64,
  OID_40,
  UUID,
  REFUSAL_CATEGORIES,
  refuse,
  canonicalRepository,
  deepFreeze,
  readHistoricalReservationRoot
};
