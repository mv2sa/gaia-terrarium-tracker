'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { fsyncDirectory } = require('../../lib/atomic-write');
const { ALL_STAGE_COMMANDS, commandIdentity } = require('../local-ci/command-manifest');
const { adminProfileCommandTokens } = require('../local-ci/admin-profile');
const { DUAL_IMAGE_REPOSITORIES, isStrictSemver, isFullRevision } = require('../../lib/services/release-ledger');
const { assertReleasePublishable } = require('../release-ci/quarantined-releases');
const {
  trustedDirectory,
  ensurePrivateDirectory,
  readPrivateRegularFile,
  assertExclusiveTarget,
  writeExclusivePrivateFile
} = require('./admin-store-private');

const HASH_64 = /^[a-f0-9]{64}$/;
const OID_40 = /^[a-f0-9]{40}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const IDENTITY = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,199}$/;
const CLASSES = Object.freeze(['release-reservation-v1', 'project-closeout-v1']);
const MAX_COMPONENT_BYTES = 65536;
const MAX_RECORD_BYTES = 160000;
const MAX_MARKER_BYTES = 4096;
const MAX_RECORDS = 256;
const MAX_STORE_BYTES = 32 * 1024 * 1024;
const CANONICAL_FULL_COMMANDS = Object.freeze(ALL_STAGE_COMMANDS.map(commandIdentity));
const PASS_COMMANDS = JSON.stringify(CANONICAL_FULL_COMMANDS.map(id => ({ id, status: 'pass' })));
// Registered history only. Manifest blob -> SHA-256 of JSON.stringify(receipt.commands),
// including the exact ordered command identities and every pass status. Never load old JS.
const HISTORICAL_MANIFESTS = new Map([
  ['300828539f591a803fa248e74fc7685aae11053d', 'dee76674c7909e259363b5e82b315e73fa693f875693406e15ccd5bb7b1cc778'], // a5b6dae
  ['d6e059696b1bab4a286283a0efa3d835f1cf284f', 'e17c9827900794de42d7b77491675125e5cf7612f1160d07b9fa0d898be735d3'], // 7cd7f17
  ['b16bbe0aa12bd3a973d317f27bad4807452a8fa8', 'e17c9827900794de42d7b77491675125e5cf7612f1160d07b9fa0d898be735d3'], // eed1aae through #50
  ['ece157d7f24ee55ce2d7f8f09637d19467e21957', 'cfb1be16d9898763f6cb62ceda26181acff4a298e57ba32508ef8815fef3990b'] // #51 through #59
]);
const ANCHOR_KEYS = Object.freeze([
  'version', 'kind', 'anchorId', 'mergeOperationId', 'sourceCommit', 'sourceTree', 'baseOid',
  'repo', 'branch', 'base', 'rootReceipt', 'sourceAcceptance', 'review', 'proof', 'originContext'
]);
const RECEIPT_KEYS = Object.freeze([
  'version', 'status', 'runId', 'fingerprint', 'candidateTree', 'sourceDigest', 'policyDigest',
  'dependencyDigest', 'toolchainDigest', 'environmentDigest', 'comparisonBase', 'startedAt',
  'endedAt', 'bootId', 'commands'
]);
const ROOT_KEYS = Object.freeze([
  'receiptSha256', 'rawReceipt', 'startedAt', 'endedAt', 'runId', 'bootId', 'fingerprint',
  'head', 'candidateTree', 'comparisonBase', 'sourceDigest', 'policyDigest', 'dependencyDigest',
  'toolchainDigest', 'environmentDigest'
]);
const COMPONENT_KEYS = Object.freeze([
  'sourceDigest', 'policyDigest', 'dependencyDigest', 'toolchainDigest', 'environmentDigest'
]);
const ACCEPTANCE_KEYS = Object.freeze(['runId', 'fingerprint', 'candidateTree', 'comparisonBase']);
const REVIEW_KEYS = Object.freeze([
  'artifactSha256', 'artifactContents', 'reviewerIdentity', 'reviewerSession', 'operatorIdentity',
  'operatorSession', 'authorIdentity', 'authorSession'
]);
const REVIEW_ARTIFACT_KEYS = Object.freeze([
  'version', 'policy', 'status', 'disposition', 'report', 'repo', 'head', 'tree', 'baseOid',
  'fingerprint', 'runId', 'reviewerIdentity', 'reviewerSession', 'operatorIdentity',
  'operatorSession', 'authorIdentity', 'authorSession'
]);
const PROOF_KEYS = Object.freeze([
  'repo', 'head', 'tree', 'branch', 'base', 'baseOid', 'number', 'mergedCommit', 'mergedTree', 'parent'
]);
const ORIGIN_KEYS = Object.freeze(['cwd', 'gitDir', 'commonDir', 'bootId', 'createdAt']);
const EVIDENCE_KEYS = Object.freeze([
  'version', 'kind', 'evidenceId', 'validationRunId', 'anchorId', 'acceptanceClass',
  'predecessorOperationId', 'predecessorEvidenceId', 'predecessorProof', 'head', 'tree',
  'comparisonBase', 'fingerprint', 'componentDigests', 'classification', 'commands',
  'outcomes', 'availability', 'status', 'times', 'boot'
]);
const CLASSIFICATION_KEYS = Object.freeze(['version', 'acceptanceClass', 'baseTree', 'candidateTree', 'changedPaths']);
const PREDECESSOR_PROOF_KEYS = Object.freeze([
  'operationId', 'evidenceId', 'repo', 'head', 'tree', 'branch', 'base', 'baseOid',
  'number', 'mergedCommit', 'mergedTree', 'parent'
]);
const OUTCOME_KEYS = Object.freeze(['id', 'status', 'exitCode', 'signal', 'durationMs']);
const MARKER_KEYS = Object.freeze([
  'version', 'kind', 'recordKind', 'recordId', 'recordSha256', 'markerSha256'
]);

function fail(message) {
  throw new Error(message || 'Unsafe or invalid administrative storage record.');
}

function canonicalJsonString(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJsonString).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJsonString(value[key])}`).join(',')}}`;
}

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function contentHash(record, omitKey) {
  const body = { ...record };
  if (omitKey) delete body[omitKey];
  return sha256(canonicalJsonString(body));
}

function exactKeys(value, expected) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join('\0') !== [...expected].sort().join('\0')) {
    fail('Administrative record has an invalid field set.');
  }
}

function validText(value, maxLength = 4096) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

function validateComponents(value) {
  exactKeys(value, COMPONENT_KEYS);
  if (Object.values(value).some(item => !HASH_64.test(item || ''))) fail('Invalid root component digest.');
}

function validateReceiptRaw(root) {
  if (Buffer.byteLength(root.rawReceipt, 'utf8') > MAX_COMPONENT_BYTES) fail('Root receipt exceeds its byte limit.');
  const bytes = Buffer.from(root.rawReceipt, 'utf8');
  if (sha256(bytes) !== root.receiptSha256) fail('Root receipt byte hash mismatch.');
  let receipt;
  try {
    receipt = JSON.parse(root.rawReceipt);
  } catch (_) {
    fail('Root receipt is not valid JSON.');
  }
  exactKeys(receipt, RECEIPT_KEYS);
  if (JSON.stringify(receipt) !== root.rawReceipt || receipt.version !== 1 || receipt.status !== 'passed' ||
      !UUID.test(receipt.runId || '') || !UUID.test(receipt.bootId || '') ||
      !Number.isSafeInteger(receipt.startedAt) || !Number.isSafeInteger(receipt.endedAt) ||
      receipt.startedAt < 0 || receipt.startedAt > receipt.endedAt ||
      receipt.endedAt - receipt.startedAt > 86400000) fail('Root receipt schema or lifetime is invalid.');
  if (!HASH_64.test(receipt.fingerprint || '') || !HASH_64.test(receipt.sourceDigest || '') ||
      !HASH_64.test(receipt.policyDigest || '') || !HASH_64.test(receipt.dependencyDigest || '') ||
      !HASH_64.test(receipt.toolchainDigest || '') || !HASH_64.test(receipt.environmentDigest || '') ||
      !OID_40.test(receipt.candidateTree || '') || !OID_40.test(receipt.comparisonBase || '')) {
    fail('Root receipt identity is invalid.');
  }
  if (root.receiptSha256 !== sha256(bytes) || root.startedAt !== receipt.startedAt ||
      root.endedAt !== receipt.endedAt || root.runId !== receipt.runId || root.bootId !== receipt.bootId ||
      root.fingerprint !== receipt.fingerprint || root.candidateTree !== receipt.candidateTree ||
      root.comparisonBase !== receipt.comparisonBase) fail('Root receipt summary does not match its stored bytes.');
  for (const key of COMPONENT_KEYS) if (root[key] !== receipt[key]) fail('Root component summary mismatch.');
  return JSON.stringify(receipt.commands);
}

function validateReview(review, repo, head, tree, baseOid, sourceAcceptance) {
  exactKeys(review, REVIEW_KEYS);
  if (!HASH_64.test(review.artifactSha256 || '') || !validText(review.artifactContents, MAX_COMPONENT_BYTES)) {
    fail('Review artifact is absent or exceeds its byte limit.');
  }
  const artifactBytes = Buffer.from(review.artifactContents, 'utf8');
  if (artifactBytes.length > MAX_COMPONENT_BYTES || sha256(artifactBytes) !== review.artifactSha256) {
    fail('Stored review artifact hash mismatch.');
  }
  let artifact;
  try {
    artifact = JSON.parse(review.artifactContents);
  } catch (_) {
    fail('Stored review artifact is not valid JSON.');
  }
  exactKeys(artifact, REVIEW_ARTIFACT_KEYS);
  if (JSON.stringify(artifact) !== review.artifactContents.trim() || artifact.version !== 1 ||
      artifact.policy !== 'local-independent-v1' || artifact.status !== 'terminal' ||
      artifact.disposition !== 'approve' || !validText(artifact.report, MAX_COMPONENT_BYTES) ||
      artifact.repo !== repo || artifact.head !== head || artifact.tree !== tree || artifact.baseOid !== baseOid ||
      artifact.runId !== sourceAcceptance.runId || artifact.fingerprint !== sourceAcceptance.fingerprint) {
    fail('Stored review artifact does not bind to the accepted source identity.');
  }
  for (const key of ['reviewerIdentity', 'reviewerSession', 'operatorIdentity', 'operatorSession', 'authorIdentity', 'authorSession']) {
    if (!IDENTITY.test(artifact[key] || '') || review[key] !== artifact[key]) fail('Review identity binding is invalid.');
  }
  const same = (left, right) => left.toLowerCase() === right.toLowerCase();
  if (same(artifact.reviewerIdentity, artifact.operatorIdentity) ||
      same(artifact.reviewerIdentity, artifact.authorIdentity) ||
      same(artifact.reviewerSession, artifact.operatorSession) ||
      same(artifact.reviewerSession, artifact.authorSession)) fail('Reviewer/operator/author separation is invalid.');
}

function validateAnchorRecord(record) {
  exactKeys(record, ANCHOR_KEYS);
  if (record.version !== 1 || record.kind !== 'delivery-admin-anchor' || !HASH_64.test(record.anchorId || '') ||
      !/^[a-f0-9]{32}$/.test(record.mergeOperationId || '') || !OID_40.test(record.sourceCommit || '') ||
      !OID_40.test(record.sourceTree || '') || !OID_40.test(record.baseOid || '') ||
      !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(record.repo || '') ||
      !validText(record.branch, 256) || !validText(record.base, 256)) fail('Invalid anchor identity.');
  exactKeys(record.rootReceipt, ROOT_KEYS);
  validateComponents(Object.fromEntries(COMPONENT_KEYS.map(key => [key, record.rootReceipt[key]])));
  if (!HASH_64.test(record.rootReceipt.receiptSha256 || '') || !validText(record.rootReceipt.rawReceipt, MAX_COMPONENT_BYTES) ||
      !OID_40.test(record.rootReceipt.head || '') || !OID_40.test(record.rootReceipt.candidateTree || '') ||
      !OID_40.test(record.rootReceipt.comparisonBase || '')) fail('Invalid root receipt summary.');
  const commands = validateReceiptRaw(record.rootReceipt);
  validateAnchorBindings(record);
  if (contentHash(record, 'anchorId') !== record.anchorId) fail('Anchor ID content hash mismatch.');
  return commands;
}

function validateAnchorSchema(record) {
  if (validateAnchorRecord(record) !== PASS_COMMANDS) {
    fail('Root receipt does not contain the current canonical full-gate command policy.');
  }
  return record;
}

function verifyHistoricalManifest(common, tree, commands, git = execFileSync) {
  if (typeof tree !== 'string' || typeof commands !== 'string') fail('Invalid historical receipt.');
  const manifest = 'scripts/local-ci/command-manifest.js';
  const entry = git('/usr/bin/git', ['--no-replace-objects', '--git-dir', common, 'ls-tree', '-lz', tree, '--', manifest], {
    cwd: common, encoding: 'utf8', timeout: 5000, maxBuffer: 1024, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1' }
  });
  // -l must report a real size, not "missing". Only an ordinary file at the exact path qualifies.
  const match = /^100644 blob ([a-f0-9]{40}) +\d+\t([^\0]+)\0$/.exec(entry);
  if (!match || match[2] !== manifest || HISTORICAL_MANIFESTS.get(match[1]) !== sha256(commands)) {
    fail('Historical full-gate command policy does not match the stored source tree.');
  }
}

function validateAnchorBindings(record) {
  exactKeys(record.sourceAcceptance, ACCEPTANCE_KEYS);
  for (const key of ['runId', 'fingerprint', 'candidateTree', 'comparisonBase']) {
    if (record.sourceAcceptance[key] !== record.rootReceipt[key]) fail('Source acceptance identity does not match root receipt.');
  }
  const root = record.rootReceipt;
  if (root.head !== record.proof?.head || root.candidateTree !== record.sourceTree ||
      root.candidateTree !== record.proof?.tree || root.comparisonBase !== record.baseOid ||
      root.comparisonBase !== record.proof?.baseOid) fail('Root candidate is not the reviewed merge source.');
  exactKeys(record.proof, PROOF_KEYS);
  if (record.proof.repo !== record.repo || record.proof.branch !== record.branch || record.proof.base !== record.base ||
      record.proof.head !== record.rootReceipt.head || record.proof.tree !== record.sourceTree ||
      record.proof.baseOid !== record.baseOid || record.proof.mergedCommit !== record.sourceCommit ||
      record.proof.mergedTree !== record.sourceTree || record.proof.parent !== record.baseOid ||
      !Number.isSafeInteger(record.proof.number) || record.proof.number < 1) fail('Merge proof binding is invalid.');
  validateReview(record.review, record.repo, record.proof.head, record.sourceTree, record.baseOid, record.sourceAcceptance);
  exactKeys(record.originContext, ORIGIN_KEYS);
  for (const key of ['cwd', 'gitDir', 'commonDir']) {
    if (!path.isAbsolute(record.originContext[key] || '') || path.resolve(record.originContext[key]) !== record.originContext[key]) {
      fail('Anchor origin path is not canonical.');
    }
  }
  if (!UUID.test(record.originContext.bootId || '') || record.originContext.bootId !== root.bootId ||
      !Number.isSafeInteger(record.originContext.createdAt) || record.originContext.createdAt < root.startedAt ||
      record.originContext.createdAt > root.startedAt + 86400000) fail('Anchor origin context is invalid.');
}

function validateProfileOutcomes(tokens, outcomes) {
  if (!Array.isArray(outcomes) || outcomes.length !== tokens.length) fail('Administrative outcomes are incomplete.');
  outcomes.forEach((outcome, index) => {
    exactKeys(outcome, OUTCOME_KEYS);
    if (outcome.id !== tokens[index] || outcome.status !== 'pass' || outcome.exitCode !== 0 ||
        outcome.signal !== null || !Number.isFinite(outcome.durationMs) ||
        outcome.durationMs < 0 || outcome.durationMs > 3600000) {
      fail('Administrative outcomes must be ordered successful profile results.');
    }
  });
}

function validateClassification(record) {
  const classification = record.classification;
  exactKeys(classification, CLASSIFICATION_KEYS);
  if (classification.version !== 1 || classification.acceptanceClass !== record.acceptanceClass ||
      !OID_40.test(classification.baseTree || '') || classification.candidateTree !== record.tree ||
      !Array.isArray(classification.changedPaths) || new Set(classification.changedPaths).size !== classification.changedPaths.length) {
    fail('Administrative tree classification is invalid.');
  }
  const paths = classification.changedPaths;
  if (record.acceptanceClass === 'release-reservation-v1') {
    if (paths.length !== 1 || paths[0] !== 'release-ledger.jsonl') fail('Release classification changed unauthorized paths.');
    return;
  }
  const trackers = paths.filter(file => /^docs\/projects\/project-[a-z0-9-]+\.md$/.test(file));
  if (trackers.length !== 1 || paths.length < 1 || paths.length > 2 ||
      paths.some(file => file !== trackers[0] && file !== 'docs/projects/README.md')) {
    fail('Project closeout classification changed unauthorized paths.');
  }
}

function validateAvailability(record) {
  if (record.acceptanceClass === 'project-closeout-v1') {
    if (record.availability !== null) fail('Project closeout must not claim release availability.');
    return;
  }
  exactKeys(record.availability, ['version', 'releaseVersion', 'releaseRevision', 'checkedAt', 'boot', 'gitTagExists', 'imageResults']);
  if (record.availability.version !== 1 || !Number.isSafeInteger(record.availability.checkedAt) ||
      record.availability.checkedAt < record.times.startedAt || record.availability.checkedAt > record.times.endedAt ||
      !isStrictSemver(record.availability.releaseVersion) || record.availability.boot !== record.boot ||
      !isFullRevision(record.availability.releaseRevision) ||
      record.availability.gitTagExists !== false ||
      !Array.isArray(record.availability.imageResults) || record.availability.imageResults.length !== DUAL_IMAGE_REPOSITORIES.length) {
    fail('Release availability result is incomplete or collided.');
  }
  try { assertReleasePublishable(record.availability.releaseVersion); }
  catch (_) { fail('Release availability cannot attest a quarantined version.'); }
  record.availability.imageResults.forEach((result, index) => {
    exactKeys(result, ['repository', 'exists']);
    if (result.repository !== DUAL_IMAGE_REPOSITORIES[index] || result.exists !== false) {
      fail('Release availability result is unknown, collided, or out of order.');
    }
  });
}

function validateEvidenceSchema(record) {
  exactKeys(record, EVIDENCE_KEYS);
  if (record.version !== 1 || record.kind !== 'administrative-acceptance' ||
      !HASH_64.test(record.evidenceId || '') || !HASH_64.test(record.anchorId || '') ||
      !UUID.test(record.validationRunId || '') || !CLASSES.includes(record.acceptanceClass) ||
      (record.predecessorOperationId !== null && !/^[a-f0-9]{32}$/.test(record.predecessorOperationId || '')) ||
      (record.predecessorEvidenceId !== null && !HASH_64.test(record.predecessorEvidenceId || '')) ||
      !OID_40.test(record.head || '') || !OID_40.test(record.tree || '') ||
      !OID_40.test(record.comparisonBase || '') || !HASH_64.test(record.fingerprint || '') ||
      record.status !== 'passed' || !UUID.test(record.boot || '')) fail('Invalid administrative evidence identity.');
  if ((record.predecessorOperationId === null) !== (record.predecessorEvidenceId === null) ||
      (record.predecessorEvidenceId === null) !== (record.predecessorProof === null) ||
      (record.acceptanceClass === 'release-reservation-v1' && record.predecessorOperationId !== null)) {
    fail('Administrative evidence predecessor fields are inconsistent.');
  }
  validatePredecessorProofSchema(record);
  validateComponents(record.componentDigests);
  validateClassification(record);
  const tokens = adminProfileCommandTokens(record.acceptanceClass);
  if (JSON.stringify(record.commands) !== JSON.stringify(tokens)) fail('Administrative command policy mismatch.');
  validateProfileOutcomes(tokens, record.outcomes);
  exactKeys(record.times, ['startedAt', 'endedAt', 'durationMs', 'expiresAt']);
  const { startedAt, endedAt, durationMs, expiresAt } = record.times;
  if (![startedAt, endedAt, durationMs, expiresAt].every(Number.isSafeInteger) ||
      startedAt < 0 || startedAt > endedAt || durationMs !== endedAt - startedAt ||
      expiresAt < endedAt || expiresAt > startedAt + 3600000) fail('Invalid administrative evidence lifetime.');
  validateAvailability(record);
  if (contentHash(record, 'evidenceId') !== record.evidenceId) fail('Evidence ID content hash mismatch.');
  return record;
}

function validatePredecessorProofSchema(record) {
  if (record.predecessorProof === null) return;
  const proof = record.predecessorProof;
  exactKeys(proof, PREDECESSOR_PROOF_KEYS);
  if (proof.operationId !== record.predecessorOperationId || proof.evidenceId !== record.predecessorEvidenceId ||
      !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(proof.repo || '') ||
      !OID_40.test(proof.head || '') || !OID_40.test(proof.tree || '') || !OID_40.test(proof.baseOid || '') ||
      !OID_40.test(proof.mergedCommit || '') || proof.mergedTree !== proof.tree || proof.parent !== proof.baseOid ||
      !Number.isSafeInteger(proof.number) || proof.number < 1 || !validText(proof.branch, 256) || !validText(proof.base, 256)) {
    fail('Administrative predecessor squash proof is malformed.');
  }
  if (proof.mergedCommit !== record.comparisonBase) fail('Predecessor squash is not the candidate comparison base.');
}

function validateEvidenceAnchor(record, anchor, predecessor) {
  if (record.boot !== anchor.originContext.bootId || record.times.startedAt < anchor.originContext.createdAt ||
      record.times.expiresAt > Math.min(anchor.originContext.createdAt + 3600000,
        anchor.rootReceipt.startedAt + 86400000)) fail('Administrative evidence does not fit its root-anchor lifetime.');
  for (const key of ['policyDigest', 'dependencyDigest', 'toolchainDigest', 'environmentDigest']) {
    if (record.componentDigests[key] !== anchor.rootReceipt[key]) fail(`Administrative ${key} differs from root acceptance.`);
  }
  if (record.acceptanceClass === 'release-reservation-v1') {
    if (record.comparisonBase !== anchor.sourceCommit || record.availability.releaseRevision !== anchor.sourceCommit) {
      fail('Release reservation must be based on the root squash revision.');
    }
    return;
  }
  if (!record.predecessorEvidenceId) {
    if (record.comparisonBase !== anchor.sourceCommit) fail('Direct closeout must be based on the root squash.');
    return;
  }
  const proof = record.predecessorProof;
  if (!predecessor || predecessor.evidenceId !== record.predecessorEvidenceId ||
      predecessor.anchorId !== record.anchorId || predecessor.acceptanceClass !== 'release-reservation-v1' ||
      proof.repo !== anchor.repo || proof.base !== anchor.base ||
      proof.head !== predecessor.head || proof.tree !== predecessor.tree ||
      proof.baseOid !== predecessor.comparisonBase || proof.baseOid !== anchor.sourceCommit ||
      proof.mergedTree !== predecessor.tree || proof.parent !== anchor.sourceCommit ||
      record.times.startedAt < predecessor.times.endedAt) fail('Closeout predecessor is not the exact local reservation evidence and squash.');
}

function validateEvidenceLineage(records) {
  const groups = new Map();
  for (const item of records) {
    if (item.kind !== 'evidence') continue;
    const list = groups.get(item.record.anchorId) || [];
    list.push(item.record);
    groups.set(item.record.anchorId, list);
  }
  for (const evidence of groups.values()) {
    const reservationIds = new Set(evidence
      .filter(item => item.acceptanceClass === 'release-reservation-v1').map(item => item.evidenceId));
    for (const closeout of evidence.filter(item => item.acceptanceClass === 'project-closeout-v1')) {
      if (closeout.predecessorEvidenceId && !reservationIds.has(closeout.predecessorEvidenceId)) {
        fail('Closeout predecessor evidence is not locally recorded for this root.');
      }
    }
  }
}

function resolveGitCommonDir(cwd = process.cwd(), gitImpl = execFileSync) {
  const raw = gitImpl('/usr/bin/git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', GIT_OPTIONAL_LOCKS: '0' }
  });
  return String(raw).trim();
}

function safeReadJson(filePath, maxBytes, disk, uid, inodeMap) {
  const { text } = readPrivateRegularFile(filePath, { fsImpl: disk, uid, maxBytes, inodeMap });
  let value;
  try {
    value = JSON.parse(text);
  } catch (_) {
    fail('Administrative record is not valid JSON.');
  }
  if (canonicalJsonString(value) !== text) fail('Administrative record is not canonical JSON.');
  return { value, bytes: Buffer.from(text, 'utf8') };
}

function makeMarker(recordKind, recordId, recordBytes) {
  const body = { version: 1, kind: 'delivery-admin-completion', recordKind,
    recordId, recordSha256: sha256(recordBytes) };
  return { ...body, markerSha256: sha256(canonicalJsonString(body)) };
}

function validateMarker(marker, recordKind, recordId, recordBytes) {
  exactKeys(marker, MARKER_KEYS);
  const expected = makeMarker(recordKind, recordId, recordBytes);
  if (canonicalJsonString(marker) !== canonicalJsonString(expected)) fail('Administrative completion marker binding mismatch.');
}

function parseIdFiles(entries) {
  const ids = new Set();
  for (const entry of entries) {
    const match = /^([a-f0-9]{64})\.(json|complete)$/.exec(entry);
    if (!match) fail('Administrative store contains an unknown filename.');
    ids.add(match[1]);
  }
  for (const id of ids) {
    if (!entries.includes(`${id}.json`) || !entries.includes(`${id}.complete`)) {
      fail('Administrative store contains an incomplete record.');
    }
  }
  return [...ids];
}

function createAdminStore(options = {}) {
  const disk = options.fsImpl || fs;
  const uid = options.uid === undefined ? process.getuid() : options.uid;
  const commonRaw = options.commonDir || resolveGitCommonDir(options.cwd, options.gitImpl);
  const common = path.resolve(commonRaw);
  const inodes = new Map();
  trustedDirectory(common, { fsImpl: disk, uid, inodeMap: inodes });
  const registry = path.join(common, 'delivery-admin-v1');
  const anchorsDir = path.join(registry, 'anchors');
  const evidenceDir = path.join(registry, 'evidence');
  const publisherLock = path.join(registry, 'publisher.lock');

  function validateScopedAnchor(record) {
    validateAnchorSchema(record);
    if (record.originContext.commonDir !== common) fail('Anchor belongs to a different Git common directory.');
    return record;
  }

  // Only readRecord calls this after checking the private file and completion marker.
  // Writes, imports and active acceptance still require validateAnchorSchema.
  function validateRegisteredAnchor(record) {
    const commands = validateAnchorRecord(record);
    if (record.originContext.commonDir !== common) fail('Anchor belongs to a different Git common directory.');
    if (commands !== PASS_COMMANDS) verifyHistoricalManifest(common, record.sourceTree, commands, options.gitImpl);
  }

  function existingDirectory(directory) {
    try {
      trustedDirectory(directory, { fsImpl: disk, uid, privateMode: true, inodeMap: inodes });
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  }

  function readRecord(directory, recordKind, id, validator, allowedToken) {
    if (!HASH_64.test(id || '')) fail('Invalid administrative record ID.');
    if (disk.existsSync(publisherLock)) {
      if (!allowedToken) fail('Administrative store publisher is active or interrupted.');
      const { value: owner } = safeReadJson(path.join(publisherLock, 'owner.json'), MAX_MARKER_BYTES, disk, uid, inodes);
      exactKeys(owner, ['version', 'token']);
      if (owner.version !== 1 || owner.token !== allowedToken) fail('Administrative publisher lock ownership lost.');
    }
    const jsonFile = path.join(directory, `${id}.json`);
    const markerFile = path.join(directory, `${id}.complete`);
    const { value, bytes } = safeReadJson(jsonFile, MAX_RECORD_BYTES, disk, uid, inodes);
    const { value: marker } = safeReadJson(markerFile, MAX_MARKER_BYTES, disk, uid, inodes);
    validateMarker(marker, recordKind, id, bytes);
    validator(value);
    if (value[recordKind === 'anchor' ? 'anchorId' : 'evidenceId'] !== id) fail('Filename and internal record ID mismatch.');
    return value;
  }

  function validateInventoryEvidence(records) {
    const anchors = new Map(records.filter(item => item.kind === 'anchor').map(item => [item.id, item.record]));
    const evidence = records.filter(item => item.kind === 'evidence');
    for (const item of evidence) {
      const record = item.record;
      const anchor = anchors.get(record.anchorId);
      const predecessor = record.predecessorEvidenceId
        ? evidence.find(value => value.id === record.predecessorEvidenceId)?.record : null;
      if (!anchor) fail('Administrative evidence root anchor is missing.');
      validateEvidenceAnchor(record, anchor, predecessor);
    }
    validateEvidenceLineage(records);
  }

  function inventory(allowedToken) {
    if (!existingDirectory(registry)) return { records: [], bytes: 0 };
    const top = disk.readdirSync(registry);
    if (top.some(name => !['anchors', 'evidence', 'publisher.lock'].includes(name))) fail('Unknown administrative store entry.');
    if (top.includes('publisher.lock')) {
      if (!allowedToken) fail('Administrative store publisher is active or interrupted.');
      const { value } = safeReadJson(path.join(publisherLock, 'owner.json'), MAX_MARKER_BYTES, disk, uid, inodes);
      exactKeys(value, ['version', 'token']);
      if (value.version !== 1 || value.token !== allowedToken) fail('Administrative publisher lock ownership lost.');
    }
    const records = [];
    let bytes = 0;
    for (const [directory, kind, validator] of [
      [anchorsDir, 'anchor', validateRegisteredAnchor], [evidenceDir, 'evidence', validateEvidenceSchema]
    ]) {
      if (!existingDirectory(directory)) continue;
      const entries = disk.readdirSync(directory);
      for (const id of parseIdFiles(entries)) {
        const record = readRecord(directory, kind, id, validator, allowedToken);
        const recordPath = path.join(directory, `${id}.json`);
        const markerPath = path.join(directory, `${id}.complete`);
        bytes += disk.lstatSync(recordPath).size + disk.lstatSync(markerPath).size;
        records.push({ id, kind, record });
      }
    }
    validateInventoryEvidence(records);
    if (records.length > MAX_RECORDS || bytes > MAX_STORE_BYTES) fail('Administrative store exceeds persistent bounds.');
    return { records, bytes };
  }

  function acquirePublisher() {
    ensurePrivateDirectory(registry, { fsImpl: disk, uid, inodeMap: inodes });
    disk.mkdirSync(publisherLock, { mode: 0o700 });
    fsyncDirectory(disk, registry);
    const stat = trustedDirectory(publisherLock, { fsImpl: disk, uid, privateMode: true, inodeMap: inodes });
    const token = crypto.randomBytes(32).toString('hex');
    writeExclusivePrivateFile(path.join(publisherLock, 'owner.json'),
      canonicalJsonString({ version: 1, token }), { fsImpl: disk, uid, maxBytes: MAX_MARKER_BYTES, inodeMap: inodes });
    return { path: publisherLock, stat, token };
  }

  function releasePublisher(lock) {
    const current = trustedDirectory(lock.path, { fsImpl: disk, uid, privateMode: true, inodeMap: inodes });
    if (current.dev !== lock.stat.dev || current.ino !== lock.stat.ino) fail('Administrative publisher lock changed.');
    const { value } = safeReadJson(path.join(lock.path, 'owner.json'), MAX_MARKER_BYTES, disk, uid, inodes);
    if (value.token !== lock.token) fail('Administrative publisher lock owner changed.');
    disk.unlinkSync(path.join(lock.path, 'owner.json'));
    disk.rmdirSync(lock.path);
    inodes.delete(lock.path);
    fsyncDirectory(disk, registry);
  }

  function writeRecord(directory, kind, id, record, validator, guard) {
    validator(record);
    if (record[kind === 'anchor' ? 'anchorId' : 'evidenceId'] !== id || !HASH_64.test(id || '')) {
      fail('Record ID does not bind to its requested filename.');
    }
    const recordText = canonicalJsonString(record);
    const recordBytes = Buffer.from(recordText, 'utf8');
    const markerText = canonicalJsonString(makeMarker(kind, id, recordBytes));
    const markerBytes = Buffer.from(markerText, 'utf8');
    if (recordBytes.length > MAX_RECORD_BYTES || markerBytes.length > MAX_MARKER_BYTES) fail('Administrative record exceeds byte limits.');

    const lock = acquirePublisher();
    let safeRelease = false;
    try {
      const current = inventory(lock.token);
      safeRelease = true;
      const prior = current.records.find(item => item.kind === kind && item.id === id);
      if (prior) {
        if (canonicalJsonString(prior.record) !== recordText) fail('Conflicting administrative record already exists.');
        return { id, existing: true };
      }
      guard?.(current.records);
      if (current.records.length + 1 > MAX_RECORDS || current.bytes + recordBytes.length + markerBytes.length > MAX_STORE_BYTES) {
        fail('Administrative store capacity exceeded.');
      }
      ensurePrivateDirectory(directory, { fsImpl: disk, uid, inodeMap: inodes });
      safeRelease = false;
      writeExclusivePrivateFile(path.join(directory, `${id}.json`), recordBytes, {
        fsImpl: disk, uid, maxBytes: MAX_RECORD_BYTES, inodeMap: inodes
      });
      writeExclusivePrivateFile(path.join(directory, `${id}.complete`), markerBytes, {
        fsImpl: disk, uid, maxBytes: MAX_MARKER_BYTES, inodeMap: inodes
      });
      readRecord(directory, kind, id, validator, lock.token);
      safeRelease = true;
      return { id, existing: false };
    } finally {
      if (safeRelease) releasePublisher(lock);
    }
  }

  function readAnchor(id) {
    return readRecord(anchorsDir, 'anchor', id, validateScopedAnchor);
  }

  function readEvidence(id) {
    const evidence = readRecord(evidenceDir, 'evidence', id, validateEvidenceSchema);
    inventory();
    return evidence;
  }

  function listIds(kind) {
    return inventory().records.filter(item => item.kind === kind).map(item => item.id);
  }

  function writeEvidence(record) {
    validateEvidenceSchema(record);
    const anchor = readAnchor(record.anchorId);
    let predecessor = null;
    if (record.predecessorEvidenceId) predecessor = readEvidence(record.predecessorEvidenceId);
    validateEvidenceAnchor(record, anchor, predecessor);
    const guard = records => {
      const currentAnchor = records.find(item => item.kind === 'anchor' && item.id === record.anchorId)?.record;
      const currentPredecessor = record.predecessorEvidenceId
        ? records.find(item => item.kind === 'evidence' && item.id === record.predecessorEvidenceId)?.record : null;
      if (!currentAnchor) fail('Administrative evidence root anchor disappeared before publication.');
      validateEvidenceAnchor(record, currentAnchor, currentPredecessor);
      validateEvidenceLineage([...records, { id: record.evidenceId, kind: 'evidence', record }]);
    };
    return writeRecord(evidenceDir, 'evidence', record.evidenceId, record, validateEvidenceSchema, guard);
  }

  return {
    registryDir: registry,
    anchorsDir,
    evidenceDir,
    readAnchor,
    readHistoricalAnchor: id => readRecord(anchorsDir, 'anchor', id, validateRegisteredAnchor),
    hasAnchor: id => {
      try { readAnchor(id); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    },
    listAnchors: () => listIds('anchor'),
    writeAnchor: record => writeRecord(anchorsDir, 'anchor', record.anchorId, record, validateScopedAnchor),
    readEvidence,
    hasEvidence: id => {
      try { readEvidence(id); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    },
    listEvidence: () => listIds('evidence'),
    writeEvidence,
    validateAnchorSchema,
    validateEvidenceSchema,
    assertPrivatePath: directory => trustedDirectory(directory, { fsImpl: disk, uid, privateMode: true, inodeMap: inodes }),
    readPrivateFile: (file, maxBytes) => readPrivateRegularFile(file, { fsImpl: disk, uid, maxBytes, inodeMap: inodes }),
    assertExclusiveTarget: file => assertExclusiveTarget(file, { fsImpl: disk, uid, inodeMap: inodes }),
    writeExclusiveFile: (file, bytes, maxBytes) => writeExclusivePrivateFile(file, bytes,
      { fsImpl: disk, uid, maxBytes, inodeMap: inodes })
  };
}

module.exports = {
  createAdminStore,
  contentHash,
  canonicalJsonString,
  validateAnchorSchema,
  validateEvidenceSchema,
  MAX_COMPONENT_BYTES,
  MAX_RECORD_BYTES,
  MAX_RECORDS,
  MAX_STORE_BYTES,
  CANONICAL_FULL_COMMANDS
};
