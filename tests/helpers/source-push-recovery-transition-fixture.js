'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSourceJournal } = require('../../scripts/delivery/source-journal');
const { createSourcePushRecoveryStore } = require('../../scripts/delivery/source-push-recovery-store');
const { canonicalBytes, domainHash } = require('../../scripts/delivery/source-push-recovery-codec');
const { verifySourceRetentionTestRepository } = require('../../scripts/delivery/source-history-isolation');

const hash = seed => crypto.createHash('sha256').update(seed).digest('hex');
const id = () => crypto.randomBytes(16).toString('hex');
const oid = value => value.repeat(40);
const mkdirPrivate = directory => fs.mkdirSync(directory, { recursive: true, mode: 0o700 });

function createTransitionFixture({ oldBranch = 'old-source', successorBranch = 'recovery-successor', unmerged = true,
  closeout = false, fsImpl = fs, repository = null } = {}) {
  if (repository) verifySourceRetentionTestRepository(repository);
  const root = repository ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'source-push-recovery-transition-'));
  const common = repository ? repository.common : path.join(root, 'common');
  const checkout = repository ? repository.cwd : path.join(root, 'checkout');
  const reviewDirectory = path.join(common, 'private-reviews'), inputDirectory = root && path.join(root, 'inputs');
  if (repository) {
    fs.mkdirSync(reviewDirectory, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(common, 'recovery-inputs'), { recursive: true, mode: 0o700 });
  } else for (const directory of [common, checkout, reviewDirectory, inputDirectory]) mkdirPrivate(directory);
  const actualInputDirectory = repository ? path.join(common, 'recovery-inputs') : inputDirectory;
  const journal = createSourceJournal({ commonDir: common, fsImpl });
  const oldPin = { repo: 'example/recovery', head: oid('1'), tree: oid('2'), branch: oldBranch,
    base: 'main', baseOid: oid('3') };
  const typed = closeout ? { policy: 'project-closeout-v2', receiptId: hash('successor-evidence') } : {};
  const oldAcceptance = { runId: 'old-run', fingerprint: hash('old-receipt'),
    candidateTree: oldPin.tree, comparisonBase: oldPin.baseOid, ...typed };
  const oldHandle = journal.begin('push', oldPin, null, `old-request-${id()}`, oldAcceptance, {});
  oldHandle.intent();
  oldHandle.finish('unknown');
  oldHandle.close();
  const predecessorId = oldHandle.operationId;
  const inspected = journal.inspectCurrentPush(predecessorId);
  const storePaths = { commonDir: common, registryDir: inspected.journal.registry.path,
    storeDir: inspected.journal.store.path };
  const store = createSourcePushRecoveryStore(storePaths);

  const requestId = id(), registryId = id();
  const nativeRoot = path.join(common, 'delivery-supervision-v1', requestId);
  mkdirPrivate(path.dirname(nativeRoot)); mkdirPrivate(nativeRoot);
  const nativeFilePaths = ['registry.json', 'binding.json', 'head.json', 'seal.json', '1.json']
    .map(name => path.join(nativeRoot, name));
  nativeFilePaths.forEach((file, index) => fs.writeFileSync(file, `synthetic sealed-chain fixture ${index}\n`, { mode: 0o600 }));
  const manifest = store.captureSnapshot(nativeFilePaths).snapshot;
  const owner = inspected.operation.owner;
  const nativeProof = { policy: 'absent-same-boot-v1', bootId: owner.boot, requestId, registryId,
    registryDigest: hash('synthetic registry digest'),
    supervisor: { pid: process.pid + 100000, pgid: process.pid + 100000, bootId: owner.boot, start: '991' },
    owner: { pid: owner.pid, pgid: owner.pid, bootId: owner.boot, start: owner.ticks },
    groups: [], coordinators: [], manifest, sha256: '' };
  nativeProof.sha256 = domainHash('source-push-recovery-proof-v1', Object.fromEntries(
    Object.entries(nativeProof).filter(([key]) => key !== 'sha256')));

  const reviewPath = path.join(reviewDirectory, 'terminal-review.json');
  const reviewBytes = Buffer.from('{"synthetic":"independent terminal review fixture"}\n');
  fs.writeFileSync(reviewPath, reviewBytes, { mode: 0o600 });
  const descriptor = { artifactPath: reviewPath, artifactSha256: hash(reviewBytes),
    reviewerIdentity: 'independent-reviewer', reviewerSession: 'review-session',
    operatorSession: 'owner-session', authorSession: 'author-session' };
  const review = { descriptor, operatorIdentity: 'repository-owner', authorIdentity: 'source-author',
    file: store.captureSnapshot([reviewPath]).snapshot.files[0] };
  const pin = { repo: oldPin.repo, head: oid('4'), tree: oid('5'), branch: successorBranch,
    base: oldPin.base, baseOid: oldPin.baseOid };
  const implementation = { checkout: store.directoryMetadata(checkout), gitDir: store.directoryMetadata(common),
    head: pin.head, tree: pin.tree, sourceDigest: hash('accepted source digest'),
    policyDigest: hash('accepted policy digest'), sha256: '' };
  implementation.sha256 = domainHash('source-push-recovery-implementation-v1', {
    head: implementation.head, tree: implementation.tree, sourceDigest: implementation.sourceDigest,
    policyDigest: implementation.policyDigest
  });
  const createdAt = Date.now() - 5000;
  const plan = { version: closeout ? 2 : 1, kind: 'source-push-recovery-plan',
    scope: closeout ? 'terminated-ambiguous-push-closeout-v2' : 'terminated-ambiguous-push-successor-v1',
    planId: '', intentId: id(), createdAt, expiresAt: createdAt + 900000, bootId: owner.boot,
    journal: inspected.journal, predecessor: closeout ? { ...inspected.predecessor, acceptanceIdentity: oldAcceptance }
      : inspected.predecessor, nativeProof,
    successor: { kind: 'push', pin, destinationRef: `refs/heads/${pin.branch}`, expectedRemoteOid: '0'.repeat(40),
      acceptance: { runId: 'successor-run', fingerprint: hash('successor acceptance'),
         candidateTree: pin.tree, comparisonBase: pin.baseOid, ...typed }, review },
    implementation, bootstrap: { unmerged, publicationHead: pin.head }, releasePolicy: 'verified-successor-only' };
  plan.planId = domainHash(`source-push-recovery-plan-v${plan.version}`, Object.fromEntries(
    Object.entries(plan).filter(([key]) => key !== 'planId')));
  const planBytes = canonicalBytes(plan);
  const approvalCreatedAt = createdAt + 1000;
  const approval = { version: plan.version, kind: 'source-push-recovery-approval', scope: plan.scope,
    planId: plan.planId, planFileSha256: hash(planBytes), intentId: plan.intentId,
    owner: { identity: review.operatorIdentity, sessionId: descriptor.operatorSession, attested: true },
    createdAt: approvalCreatedAt, expiresAt: plan.expiresAt - 100,
    acknowledgments: { predecessorOutcome: 'unknown', predecessorAttribution: 'unproven',
      predecessorNoEffectProven: false, noPredecessorReplay: true, noPredecessorRefWrites: true, oneUse: true,
      postTransferFailure: 'retain-successor-reservation', unmergedBootstrap: unmerged } };
  const approvalBytes = canonicalBytes(approval);
  const planPath = path.join(actualInputDirectory, 'plan.json'), approvalPath = path.join(actualInputDirectory, 'approval.json');
  fs.writeFileSync(planPath, planBytes, { mode: 0o600 });
  fs.writeFileSync(approvalPath, approvalBytes, { mode: 0o600 });
  const boundPlan = store.readPrivateRecoveryInput(planPath, 'plan');
  const boundApproval = store.readPrivateRecoveryInput(approvalPath, 'approval');
  const before = {
    operation: fs.readFileSync(path.join(inspected.journal.store.path, `${predecessorId}.json`)),
    locator: fs.readFileSync(path.join(inspected.journal.registry.path, `${predecessorId}.locator`, 'binding.json')),
    reservation: fs.readFileSync(path.join(inspected.journal.registry.path, `${inspected.journal.scopeId}.lock`, 'owner.json'))
  };

  function execution() {
    return { operationId: id(), requestId: id(), requestIdentity: `successor-request-${id()}` };
  }
  function authorizationFor(executionValue, mutate) {
    return async phase => {
      mutate?.(phase);
      return { authorized: true, operationId: executionValue.operationId,
        requestIdentity: executionValue.requestIdentity, runId: plan.successor.acceptance.runId,
         fingerprint: plan.successor.acceptance.fingerprint, ...typed };
    };
  }
  function verifyCurrent() {
    return { predecessor: journal.inspectCurrentPush(predecessorId), proof: nativeProof };
  }
  function verifyTransferred() { return { proof: nativeProof,
    ...(closeout ? { acceptanceIdentity: plan.successor.acceptance } : {}) }; }

  return { root, common, checkout, journal, store, plan, approval, planBytes, approvalBytes, boundPlan,
    boundApproval, planPath, approvalPath, predecessorId, before, nativeProof, execution, authorizationFor, verifyCurrent, verifyTransferred,
     cleanup() { if (root) fs.rmSync(root, { recursive: true, force: true }); } };
}

module.exports = { createTransitionFixture };
