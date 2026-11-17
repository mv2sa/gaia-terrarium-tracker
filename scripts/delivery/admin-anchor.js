'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { reusableReceipt, bootId: defaultBootId } = require('../local-ci/gate-receipt');
const { captureCandidate: defaultCaptureCandidate, captureCandidateAtAcceptedBase, compareCandidate } = require('../local-ci/candidate-inputs');
const { ALL_STAGE_COMMANDS, commandIdentity } = require('../local-ci/command-manifest');
const { createSourceJournal: defaultCreateSourceJournal } = require('./source-journal');
const { readHistoricalMergeProof: defaultReadHistoricalMergeProof } = require('./source-reconcile');
const { verifyLocalReview: defaultVerifyLocalReview } = require('./source-local-review');
const {
  createAdminStore,
  contentHash,
  canonicalJsonString,
  validateAnchorSchema,
  MAX_COMPONENT_BYTES
} = require('./admin-store');
const { readPrivateRegularFile } = require('./admin-store-private');

const HASH_64 = /^[a-f0-9]{64}$/;
const OID_40 = /^[a-f0-9]{40}$/;
const CANONICAL_FULL_COMMANDS = Object.freeze(ALL_STAGE_COMMANDS.map(commandIdentity));
const RECEIPT_KEYS = Object.freeze([
  'version', 'status', 'runId', 'fingerprint', 'candidateTree', 'sourceDigest', 'policyDigest',
  'dependencyDigest', 'toolchainDigest', 'environmentDigest', 'comparisonBase', 'startedAt',
  'endedAt', 'bootId', 'commands'
]);

function fail(message, code) {
  throw Object.assign(new Error(message || 'Administrative anchor export/import failed.'), code ? { code } : {});
}

function defaultGit(cwd, args) {
  const env = { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1', GIT_NO_LAZY_FETCH: '1' };
  return String(execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, env, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe']
  })).trim();
}

function makeGit(cwd, gitImpl) {
  return args => gitImpl ? (gitImpl.length === 1 ? gitImpl(args) : gitImpl(cwd, args)) : defaultGit(cwd, args);
}

function checkCancelled(signal) {
  if (signal?.aborted) fail('Administrative anchor export/import cancelled.', 'ADMIN_ANCHOR_CANCELLED');
}

function readReceipt(gitDir, fsImpl, uid, readPrivateFileImpl = readPrivateRegularFile) {
  const file = path.join(gitDir, 'ex02-full-gate', 'current.json');
  const privateFile = readPrivateFileImpl(file, { fsImpl, uid, maxBytes: MAX_COMPONENT_BYTES });
  let receipt;
  try {
    receipt = JSON.parse(privateFile.text);
  } catch (_) {
    fail('Default full-gate receipt is not valid JSON.');
  }
  if (JSON.stringify(receipt) !== privateFile.text || Object.keys(receipt).sort().join('\0') !== [...RECEIPT_KEYS].sort().join('\0')) {
    fail('Default full-gate receipt is noncanonical or has an invalid schema.');
  }
  return { file, bytes: privateFile.bytes, text: privateFile.text, receipt };
}

function checkReceipt(receipt, candidate, boot, now) {
  if (!reusableReceipt(receipt, candidate, {
    now, boot, commands: CANONICAL_FULL_COMMANDS
  })) fail('Default local full-gate receipt is not reusable for this qualified candidate.');
}

function checkReceiptJoin(receipt, candidate, operation) {
  const { pin, acceptanceIdentity: accepted } = operation;
  if (!accepted || !pin || candidate.head !== pin.head || candidate.candidateTree !== pin.tree ||
      candidate.comparisonBase !== pin.baseOid || receipt.candidateTree !== pin.tree ||
      receipt.comparisonBase !== pin.baseOid || accepted.runId !== receipt.runId ||
      accepted.fingerprint !== receipt.fingerprint || accepted.candidateTree !== receipt.candidateTree ||
      accepted.comparisonBase !== receipt.comparisonBase || candidate.fingerprint !== receipt.fingerprint) {
    fail('Full receipt, captured candidate and reviewed source operation do not share one accepted identity.');
  }
  for (const key of ['sourceDigest', 'policyDigest', 'dependencyDigest', 'toolchainDigest', 'environmentDigest']) {
    if (candidate[key] !== receipt[key]) fail(`Root candidate component '${key}' differs from its receipt.`);
  }
}

function readReview(review, fsImpl, uid, readPrivateFileImpl = readPrivateRegularFile) {
  if (!review || !path.isAbsolute(review.artifactPath || '') || path.resolve(review.artifactPath) !== review.artifactPath ||
      !HASH_64.test(review.artifactSha256 || '')) fail('A canonical private terminal review artifact is required.');
  const artifactFile = readPrivateFileImpl(review.artifactPath, { fsImpl, uid, maxBytes: MAX_COMPONENT_BYTES });
  if (crypto.createHash('sha256').update(artifactFile.bytes).digest('hex') !== review.artifactSha256) {
    fail('Review artifact bytes do not match the journal-bound digest.');
  }
  let artifact;
  try {
    artifact = JSON.parse(artifactFile.text);
  } catch (_) {
    fail('Review artifact is not valid JSON.');
  }
  if (JSON.stringify(artifact) !== artifactFile.text.trim() || artifact.version !== 1 ||
      artifact.policy !== 'local-independent-v1' || artifact.status !== 'terminal' ||
      artifact.disposition !== 'approve' || typeof artifact.report !== 'string' || !artifact.report.trim()) {
    fail('Review artifact is not an actual terminal independent local review.');
  }
  return { bytes: artifactFile.bytes, text: artifactFile.text, artifact };
}

function verifyReview(review, saved, operation, verifyImpl, fsImpl, uid) {
  if (operation.reviewIdentity?.policy !== 'local-independent-v1' ||
      operation.reviewIdentity?.artifactDigest !== review.artifactSha256) {
    fail('Source journal does not bind this local independent review artifact.');
  }
  const artifact = saved.artifact;
  const ack = { owner: artifact.operatorIdentity, session: artifact.operatorSession,
    authorSession: artifact.authorSession };
  try {
    verifyImpl({ disk: fsImpl, review, pin: operation.pin, accepted: operation.acceptanceIdentity,
      ack, author: artifact.authorIdentity, uid });
  } catch (_) {
    fail('Source-local independent review verification failed.');
  }
}

function assertOriginContext(git, cwd, expectedBase, pin) {
  const branch = git(['symbolic-ref', '--short', 'HEAD']);
  if (branch !== pin.branch) fail('Current source branch differs from the reviewed source pin.');
  let originBase;
  try {
    originBase = git(['rev-parse', '--verify', 'origin/master^{commit}']);
  } catch (_) {
    fail('The existing origin/master comparison ref is unavailable.');
  }
  if (originBase !== expectedBase || originBase !== pin.baseOid) {
    fail('The existing origin/master comparison ref has moved from the accepted base.');
  }
  if (git(['rev-parse', '--show-toplevel']) !== cwd) fail('Active source checkout root changed.');
}

function observeAcceptedSharedBase(git, acceptedBase, mergedCommit) {
  let current;
  try { current = git(['rev-parse', '--verify', 'origin/master^{commit}']); }
  catch (_) { fail('Accepted comparison ref is unavailable.', 'ADMIN_ANCHOR_SHARED_BASE_DIVERGED'); }
  if (current === acceptedBase) return;
  try { git(['merge-base', '--is-ancestor', mergedCommit, current]); }
  catch (_) { fail('Shared comparison ref diverged from the accepted merge.', 'ADMIN_ANCHOR_SHARED_BASE_DIVERGED'); }
}

function deriveFrozenContext(receipt, operation) {
  const terminal = operation.phases?.at(-1);
  const data = terminal?.data;
  const base = receipt.comparisonBase;
  if (operation.kind !== 'merge' || operation.outcome !== 'verified' || operation.number < 1 ||
      terminal?.phase !== 'terminal' || !data || !OID_40.test(base || '') || !OID_40.test(data.mergedCommit || '') ||
      data.mergedTree !== operation.pin.tree || data.parent !== base ||
      operation.pin.baseOid !== base || operation.acceptanceIdentity?.comparisonBase !== base) {
    fail('Accepted root and verified native merge operation contradict each other.', 'ADMIN_ANCHOR_CONTEXT_CONTRADICTORY');
  }
  return Object.freeze({ base, mergedCommit: data.mergedCommit, tree: data.mergedTree });
}

function verifyProof(proof, operation) {
  const pin = operation.pin;
  if (!proof || proof.repo !== pin.repo || proof.head !== pin.head || proof.tree !== pin.tree ||
      proof.branch !== pin.branch || proof.base !== pin.base || proof.baseOid !== pin.baseOid ||
      proof.number !== operation.number || !OID_40.test(proof.mergedCommit || '') ||
      proof.mergedTree !== pin.tree || proof.parent !== pin.baseOid) {
    fail('Fresh GET-only merge proof does not exactly match the reviewed one-parent squash.');
  }
}

function verifyLocalCommit(git, proof) {
  try { git(['cat-file', '-e', `${proof.mergedCommit}^{commit}`]); }
  catch (_) {
    const error = new Error('The verified post-squash commit is unavailable in the local immutable object database.');
    error.code = 'ADMIN_ANCHOR_IMMUTABLE_OBJECT_UNAVAILABLE';
    throw error;
  }
  let commitLine;
  try {
    commitLine = git(['rev-list', '--parents', '-n', '1', proof.mergedCommit]).split(/\s+/).filter(Boolean);
  } catch (_) {
    fail('Local post-squash Git objects do not corroborate the exact remote merge proof.');
  }
  const tree = git(['rev-parse', `${proof.mergedCommit}^{tree}`]);
  if (commitLine.length !== 2 || commitLine[0] !== proof.mergedCommit || commitLine[1] !== proof.parent || tree !== proof.mergedTree) {
    fail('Local post-squash Git objects do not corroborate the exact remote merge proof.');
  }
}

function getOnlyRemote(readRemote, operation) {
  const pin = operation.pin;
  const pullEndpoint = `repos/${pin.repo}/pulls/${operation.number}`;
  const commitPrefix = `repos/${pin.repo}/git/commits/`;
  return request => {
    if (!request || request.method !== 'GET' || Object.keys(request).some(key => !['method', 'endpoint'].includes(key)) ||
        (request.endpoint !== pullEndpoint &&
         !(request.endpoint.startsWith(commitPrefix) && OID_40.test(request.endpoint.slice(commitPrefix.length))))) {
      fail('Administrative anchor proof adapter permits only fixed historical GET requests.');
    }
    return readRemote(request);
  };
}

function buildAnchor({ operation, proof, receiptFile, receipt, candidate, review, savedReview, cwd, gitDir, commonDir, boot, createdAt }) {
  const rootReceipt = {
    receiptSha256: crypto.createHash('sha256').update(receiptFile.bytes).digest('hex'),
    rawReceipt: receiptFile.text,
    startedAt: receipt.startedAt,
    endedAt: receipt.endedAt,
    runId: receipt.runId,
    bootId: receipt.bootId,
    fingerprint: receipt.fingerprint,
    head: candidate.head,
    candidateTree: receipt.candidateTree,
    comparisonBase: receipt.comparisonBase,
    sourceDigest: receipt.sourceDigest,
    policyDigest: receipt.policyDigest,
    dependencyDigest: receipt.dependencyDigest,
    toolchainDigest: receipt.toolchainDigest,
    environmentDigest: receipt.environmentDigest
  };
  const body = {
    version: 1,
    kind: 'delivery-admin-anchor',
    mergeOperationId: operation.operationId,
    sourceCommit: proof.mergedCommit,
    sourceTree: proof.mergedTree,
    baseOid: proof.parent,
    repo: operation.pin.repo,
    branch: operation.pin.branch,
    base: operation.pin.base,
    rootReceipt,
    sourceAcceptance: {
      runId: operation.acceptanceIdentity.runId,
      fingerprint: operation.acceptanceIdentity.fingerprint,
      candidateTree: operation.acceptanceIdentity.candidateTree,
      comparisonBase: operation.acceptanceIdentity.comparisonBase
    },
    review: {
      artifactSha256: review.artifactSha256,
      artifactContents: savedReview.text,
      reviewerIdentity: review.reviewerIdentity,
      reviewerSession: review.reviewerSession,
      operatorIdentity: savedReview.artifact.operatorIdentity,
      operatorSession: savedReview.artifact.operatorSession,
      authorIdentity: savedReview.artifact.authorIdentity,
      authorSession: savedReview.artifact.authorSession
    },
    proof: {
      repo: proof.repo,
      head: proof.head,
      tree: proof.tree,
      branch: proof.branch,
      base: proof.base,
      baseOid: proof.baseOid,
      number: proof.number,
      mergedCommit: proof.mergedCommit,
      mergedTree: proof.mergedTree,
      parent: proof.parent
    },
    originContext: { cwd, gitDir, commonDir, bootId: boot, createdAt }
  };
  return { anchorId: contentHash(body), ...body };
}

async function exportAnchor(options = {}) {
  const cwd = fs.realpathSync(options.cwd || process.cwd());
  const {
    mergeOperationId, review, output, signal, readRemote, fsImpl = fs, gitImpl, fetchObjectImpl,
    captureCandidateImpl,
    createSourceJournalImpl = defaultCreateSourceJournal,
    readHistoricalMergeProofImpl = defaultReadHistoricalMergeProof,
    verifyLocalReviewImpl = defaultVerifyLocalReview,
    readPrivateFileImpl: customReadPrivateFileImpl,
    now = () => Date.now(), bootIdImpl = defaultBootId,
    getuidImpl = () => process.getuid()
  } = options;
  checkCancelled(signal);
  if (!mergeOperationId || !/^[a-f0-9]{32}$/.test(mergeOperationId) || !readRemote || typeof readRemote !== 'function') {
    fail('A registered merge operation and trusted historical GET adapter are required.');
  }
  if (!CANONICAL_FULL_COMMANDS.length) fail('Canonical full-gate command policy is empty.');
  const git = makeGit(cwd, gitImpl);
  const gitDir = path.resolve(git(['rev-parse', '--absolute-git-dir']));
  const commonDir = path.resolve(git(['rev-parse', '--path-format=absolute', '--git-common-dir']));
  const adminStore = createAdminStore({ commonDir, fsImpl });
  const readPrivateFileImpl = customReadPrivateFileImpl || ((file, options) => adminStore.readPrivateFile(file, options.maxBytes));
  const outputPath = output === undefined ? null : adminStore.assertExclusiveTarget(output);
  const uid = getuidImpl();
  const receiptFile = readReceipt(gitDir, fsImpl, uid, readPrivateFileImpl);
  const receipt = receiptFile.receipt;
  const journal = createSourceJournalImpl({ cwd, commonDir, fsImpl });
  const operation = journal.read(mergeOperationId);
  if (operation.kind !== 'merge' || operation.outcome !== 'verified' || operation.number < 1) {
    fail('Source journal does not contain a verified terminal merge operation.');
  }
  const frozen = deriveFrozenContext(receipt, operation);
  if (receipt.comparisonBase !== operation.pin.baseOid ||
      git(['symbolic-ref', '--short', 'HEAD']) !== operation.pin.branch ||
      git(['rev-parse', '--show-toplevel']) !== cwd) fail('Accepted root and source operation context disagree.');
  const origin = git(['remote', 'get-url', 'origin']);
  const pushUrls = git(['remote', 'get-url', '--push', '--all', 'origin']).split('\n');
  const { repository } = require('./source-state');
  if (repository(origin) !== operation.pin.repo || pushUrls.length !== 1 ||
      repository(pushUrls[0]) !== operation.pin.repo) fail('Canonical origin does not match the verified source operation.');
  try { git(['cat-file', '-e', `${frozen.mergedCommit}^{commit}`]); }
  catch (_) {
    try {
      if (fetchObjectImpl) await fetchObjectImpl(frozen.mergedCommit, signal);
      else await require('./source-command').createSourceCommand({ cwd, signal }).fetchObject(frozen.mergedCommit);
      checkCancelled(signal);
      git(['cat-file', '-e', `${frozen.mergedCommit}^{commit}`]);
    } catch (_) {
      checkCancelled(signal);
      fail('Verified post-squash commit is unavailable.', 'ADMIN_ANCHOR_IMMUTABLE_OBJECT_UNAVAILABLE');
    }
  }
  checkCancelled(signal);
  const observeSharedBase = () => observeAcceptedSharedBase(git, frozen.base, frozen.mergedCommit);
  const capture = captureCandidateImpl || (captureOptions => captureCandidateAtAcceptedBase(captureOptions, {
    acceptedBase: frozen.base, observeSharedBase
  }));
  const captureOptions = options.captureOptions === undefined ? { cwd }
    : (JSON.stringify(Object.keys(options.captureOptions).sort()) === JSON.stringify(['env']) &&
      options.captureOptions.env?.DESIGN_REVIEWED === '1' && Object.keys(options.captureOptions.env).length === 1
      ? { cwd, ...options.captureOptions } : fail('Unsupported frozen capture options.'));
  const candidate = await capture(captureOptions);
  checkCancelled(signal);
  const boot = bootIdImpl();
  const capturedAt = now();
  checkReceipt(receipt, candidate, boot, capturedAt);
  observeSharedBase();
  checkReceiptJoin(receipt, candidate, operation);
  const reviewHash = operation.reviewIdentity?.artifactDigest;
  if (!HASH_64.test(reviewHash || '') || reviewHash !== review?.artifactSha256) {
    fail('Review artifact digest does not match the recorded source journal binding.');
  }
  const savedReview = readReview(review, fsImpl, uid, readPrivateFileImpl);
  verifyReview(review, savedReview, operation, verifyLocalReviewImpl, fsImpl, uid);
  const get = getOnlyRemote(readRemote, operation);
  let proof;
  try {
    proof = await readHistoricalMergeProofImpl({ operation, readRemote: get });
  } catch (_) {
    fail('Fresh historical merge proof could not be verified using GET-only requests.');
  }
  checkCancelled(signal);
  verifyProof(proof, operation);
  if (proof.mergedCommit !== frozen.mergedCommit) {
    fail('Remote proof contradicts the native merged commit.', 'ADMIN_ANCHOR_CONTEXT_CONTRADICTORY');
  }
  verifyLocalCommit(git, proof);
  const anchor = await finalizeExport({
    cwd, git, gitDir, commonDir, operation, journal, mergeOperationId, proof, receiptFile, receipt,
    candidate, review, savedReview, signal, captureCandidateImpl: capture, captureOptions, observeSharedBase,
    readPrivateFileImpl, verifyLocalReviewImpl,
    fsImpl, uid, bootIdImpl, now, firstObservedAt: capturedAt
  });
  if (outputPath) adminStore.writeExclusiveFile(outputPath, canonicalJsonString(anchor), 160000);
  return { anchorId: anchor.anchorId, authority: false };
}

async function finalizeExport(input) {
  checkCancelled(input.signal);
  const candidate = await input.captureCandidateImpl(input.captureOptions);
  checkCancelled(input.signal);
  if (!compareCandidate(input.candidate, candidate)) fail('Qualified source candidate changed during remote proof observation.');
  const currentReceipt = readReceipt(input.gitDir, input.fsImpl, input.uid, input.readPrivateFileImpl);
  if (!currentReceipt.bytes.equals(input.receiptFile.bytes)) fail('Default root receipt changed during remote proof observation.');
  const boot = input.bootIdImpl();
  const capturedAt = input.now();
  if (capturedAt < input.firstObservedAt) fail('Clock moved backwards during remote proof observation.');
  checkReceipt(input.receipt, candidate, boot, capturedAt);
  if (input.git(['rev-parse', '--absolute-git-dir']) !== input.gitDir ||
      input.git(['rev-parse', '--path-format=absolute', '--git-common-dir']) !== input.commonDir) {
    fail('Origin Git context changed during remote proof observation.');
  }
  input.observeSharedBase();
  if (input.git(['symbolic-ref', '--short', 'HEAD']) !== input.operation.pin.branch ||
      input.git(['rev-parse', '--show-toplevel']) !== input.cwd) fail('Origin checkout context changed during remote proof observation.');
  const currentOperation = input.journal.read(input.mergeOperationId);
  if (canonicalJsonString(currentOperation) !== canonicalJsonString(input.operation)) {
    fail('Source journal operation changed during remote proof observation.');
  }
  verifyProof(input.proof, currentOperation);
  verifyLocalCommit(input.git, input.proof);
  const currentReview = input.readPrivateFileImpl(input.review.artifactPath, {
    fsImpl: input.fsImpl, uid: input.uid, maxBytes: MAX_COMPONENT_BYTES
  });
  if (!currentReview.bytes.equals(input.savedReview.bytes)) fail('Review artifact changed during remote proof observation.');
  const checkedReview = readReview(input.review, input.fsImpl, input.uid, input.readPrivateFileImpl);
  verifyReview(input.review, checkedReview, currentOperation, input.verifyLocalReviewImpl, input.fsImpl, input.uid);
  checkCancelled(input.signal);
  const anchor = buildAnchor({ operation: currentOperation, proof: input.proof, receiptFile: input.receiptFile,
    receipt: input.receipt, candidate, review: input.review, savedReview: checkedReview, cwd: input.cwd,
    gitDir: input.gitDir, commonDir: input.commonDir, boot, createdAt: capturedAt });
  validateAnchorSchema(anchor);
  const store = createAdminStore({ commonDir: input.commonDir, fsImpl: input.fsImpl });
  store.writeAnchor(anchor);
  return anchor;
}

async function importAnchor(options = {}) {
  const cwd = fs.realpathSync(options.cwd || process.cwd());
  const {
    input, fsImpl = fs, gitImpl, captureCandidateImpl = defaultCaptureCandidate,
    readPrivateFileImpl: customReadPrivateFileImpl, now = () => Date.now(),
    bootIdImpl = defaultBootId, getuidImpl = () => process.getuid()
  } = options;
  if (typeof input !== 'string' || !path.isAbsolute(input) || path.resolve(input) !== input) {
    fail('Import requires a canonical absolute private anchor file.');
  }
  const uid = getuidImpl();
  const git = makeGit(cwd, gitImpl);
  const gitDir = path.resolve(git(['rev-parse', '--absolute-git-dir']));
  const commonDir = path.resolve(git(['rev-parse', '--path-format=absolute', '--git-common-dir']));
  const store = createAdminStore({ commonDir, fsImpl });
  const readPrivateFileImpl = customReadPrivateFileImpl || ((file, options) => store.readPrivateFile(file, options.maxBytes));
  const { text } = readPrivateFileImpl(input, { fsImpl, uid, maxBytes: 160000 });
  let imported;
  try {
    imported = JSON.parse(text);
  } catch (_) {
    fail('Imported anchor file is not valid JSON.');
  }
  if (canonicalJsonString(imported) !== text) fail('Imported anchor file is not canonical JSON.');
  validateAnchorSchema(imported);
  if (cwd !== imported.originContext.cwd || gitDir !== imported.originContext.gitDir ||
      commonDir !== imported.originContext.commonDir) fail('Original active origin checkout context is unavailable.');
  const receiptFile = readReceipt(gitDir, fsImpl, uid, readPrivateFileImpl);
  if (crypto.createHash('sha256').update(receiptFile.bytes).digest('hex') !== imported.rootReceipt.receiptSha256 ||
      receiptFile.text !== imported.rootReceipt.rawReceipt) fail('Original full-gate receipt is absent or changed.');
  const candidate = await captureCandidateImpl({ cwd });
  const boot = bootIdImpl();
  const nowValue = now();
  if (boot !== imported.originContext.bootId || nowValue < imported.originContext.createdAt ||
      nowValue - imported.originContext.createdAt > 3600000 ||
      nowValue - imported.rootReceipt.startedAt > 86400000) fail('Original anchor context is expired or changed.');
  checkReceipt(receiptFile.receipt, candidate, boot, nowValue);
  if (candidate.head !== imported.rootReceipt.head || candidate.candidateTree !== imported.rootReceipt.candidateTree ||
      candidate.comparisonBase !== imported.rootReceipt.comparisonBase || candidate.fingerprint !== imported.rootReceipt.fingerprint) {
    fail('Qualified origin toolset/source identity no longer matches the registered anchor.');
  }
  assertOriginContext(git, cwd, imported.rootReceipt.comparisonBase, imported.proof);
  let registered;
  try {
    registered = store.readAnchor(imported.anchorId);
  } catch (error) {
    if (error.code === 'ENOENT') fail('Imported anchor is not registered in this Git common scope.');
    throw error;
  }
  if (canonicalJsonString(registered) !== text) fail('Imported anchor is not the exact locally issued complete record.');
  return { anchorId: imported.anchorId, authority: false };
}

module.exports = {
  exportAnchor,
  importAnchor,
  CANONICAL_FULL_COMMANDS
};
