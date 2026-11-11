'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createSourceJournal } = require('../scripts/delivery/source-journal');
const { createSourcePushRecoveryStore } = require('../scripts/delivery/source-push-recovery-store');
const { verifyCurrentPushTermination, verifyTransferredPushTermination } = require('../scripts/delivery/source-supervision-evidence');
const policy = require('../scripts/delivery/source-push-recovery-policy');
const { startNativeProofFixture } = require('./helpers/source-push-recovery-native-proof-fixture');
const { startNativeRecoveryTransition, retainBaseFailureStage, setBaseFailureStage } =
  require('./helpers/source-push-recovery-native-transition-fixture');
const { waitForChildClose } = require('./helpers/delivery-waits');

// Every case builds durable Git/proof fixtures and starts real Node supervisors. Allow
// integration headroom without changing the helpers' IPC or production cleanup deadlines.
const INTEGRATION_TEST_TIMEOUT_MS = 15000;
jest.setTimeout(INTEGRATION_TEST_TIMEOUT_MS);

const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const randomId = () => crypto.randomBytes(16).toString('hex');
const oid = value => value.repeat(40);
const privateDirectory = directory => fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
const repositoryName = 'owner/repo';
const oldBranch = 'old-source';
const oldBase = 'master';
let base, transition;

function treeBytes(directory) {
  const found = {};
  const visit = target => {
    for (const entry of fs.readdirSync(target).sort()) {
      const file = path.join(target, entry);
      if (fs.lstatSync(file).isDirectory()) visit(file);
      else found[path.relative(directory, file)] = fs.readFileSync(file).toString('base64');
    }
  };
  visit(directory);
  return found;
}
function git(root, args, input) {
  return execFileSync('/usr/bin/git', args, { cwd: root, input, encoding: 'utf8' }).trim();
}
function createCanaryCommit(root) {
  const tree = git(root, ['hash-object', '-w', '-t', 'tree', '--stdin'], Buffer.alloc(0));
  const baseContent = Buffer.from(`tree ${tree}\nauthor Fixture <fixture@example.invalid> 1 +0000\n` +
    `committer Fixture <fixture@example.invalid> 1 +0000\n\nbase canary\n`);
  const baseCommit = git(root, ['hash-object', '-w', '-t', 'commit', '--stdin'], baseContent);
  const headContent = Buffer.from(`tree ${tree}\nparent ${baseCommit}\n` +
    `author Fixture <fixture@example.invalid> 2 +0000\ncommitter Fixture <fixture@example.invalid> 2 +0000\n` +
    '\npredecessor ref canary\n');
  const headCommit = git(root, ['hash-object', '-w', '-t', 'commit', '--stdin'], headContent);
  execFileSync('/usr/bin/git', ['update-ref', `refs/heads/${oldBase}`, baseCommit], { cwd: root });
  execFileSync('/usr/bin/git', ['update-ref', `refs/heads/${oldBranch}`, headCommit], { cwd: root });
  return { tree, baseCommit, headCommit };
}

async function createBaseFixture() {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'source-recovery-native-'));
  const cwd = path.join(outer, 'repository'), inputs = path.join(outer, 'selected-inputs');
  const reviewDirectory = path.join(outer, 'reviews'), implementationCheckout = path.join(outer, 'accepted-checkout');
  for (const directory of [cwd, inputs, reviewDirectory, implementationCheckout]) privateDirectory(directory);
  execFileSync('/usr/bin/git', ['init', '-q', '--initial-branch', oldBase], { cwd });
  const common = path.join(cwd, '.git');
  fs.chmodSync(common, 0o700);
  const canary = createCanaryCommit(cwd);
  const refFile = path.join(common, 'refs', 'heads', oldBranch);
  const oldRefBytes = fs.readFileSync(refFile);
  const pin = { repo: repositoryName, head: canary.headCommit, tree: canary.tree, branch: oldBranch,
    base: oldBase, baseOid: canary.baseCommit };
  const acceptance = { runId: 'old-run', fingerprint: sha(Buffer.from('old acceptance')),
    candidateTree: pin.tree, comparisonBase: pin.baseOid };
  const oldRequestId = randomId();
  const nativeFixture = await startNativeProofFixture({ root: cwd, requestId: oldRequestId, pin, acceptance });
  const journal = createSourceJournal({ cwd });
  const inspection = journal.inspectCurrentPush(nativeFixture.operation.operationId);
  const oldOperationPath = path.join(inspection.journal.store.path, `${nativeFixture.operation.operationId}.json`);
  const oldLocatorPath = path.join(inspection.journal.registry.path,
    `${nativeFixture.operation.operationId}.locator`, 'binding.json');
  const oldOperationBytes = fs.readFileSync(oldOperationPath), oldLocatorBytes = fs.readFileSync(oldLocatorPath);
  const oldNativePath = path.join(common, 'delivery-supervision-v1', oldRequestId);
  const terminal = await nativeFixture.terminate();
  if (terminal.cleanup !== 'confirmed') throw new Error('Old native fixture did not terminate cleanly.');
  // The actual terminal seal exists, but its supervisor is still alive: strict B refuses without creating recovery state.
  expect(() => verifyCurrentPushTermination({ cwd, operationId: nativeFixture.operation.operationId })).toThrow();
  expect(fs.existsSync(path.join(inspection.journal.registry.path, 'push-recovery-v1'))).toBe(false);
  const oldSupervisorClose = waitForChildClose(nativeFixture.child);
  await nativeFixture.close();
  if ((await oldSupervisorClose).code !== 0) throw new Error('Old native supervisor failed to close.');
  setBaseFailureStage('base-fixture-proof');
  const currentProof = verifyCurrentPushTermination({ cwd, operationId: nativeFixture.operation.operationId });
  setBaseFailureStage('base-fixture-setup');
  const journalDetails = currentProof.predecessor.journal;
  const store = createSourcePushRecoveryStore({ commonDir: common, registryDir: journalDetails.registry.path,
    storeDir: journalDetails.store.path });

  const reviewPath = path.join(reviewDirectory, 'independent-review.json');
  const reviewBytes = Buffer.from('{"synthetic":"independent review component fixture"}\n');
  fs.writeFileSync(reviewPath, reviewBytes, { mode: 0o600 });
  const reviewFile = store.readPrivateRecoveryInput(reviewPath, 'review').file;
  const reviewDescriptor = { artifactPath: reviewPath, artifactSha256: sha(reviewBytes),
    reviewerIdentity: 'independent-reviewer', reviewerSession: 'review-session',
    operatorSession: 'owner-session', authorSession: 'author-session' };
  const review = { descriptor: reviewDescriptor, operatorIdentity: 'repository-owner',
    authorIdentity: 'source-author', file: reviewFile };
  const successorPin = { repo: repositoryName, head: oid('4'), tree: oid('5'), branch: 'recovery-successor',
    base: oldBase, baseOid: canary.baseCommit };
  const successorAcceptance = { runId: 'successor-run', fingerprint: sha(Buffer.from('synthetic accepted receipt')),
    candidateTree: successorPin.tree, comparisonBase: successorPin.baseOid };
  const implementation = { checkout: store.directoryMetadata(implementationCheckout),
    gitDir: store.directoryMetadata(common), head: successorPin.head, tree: successorPin.tree,
    sourceDigest: sha(Buffer.from('synthetic implementation source')),
    policyDigest: sha(Buffer.from('synthetic implementation policy')), sha256: '' };
  implementation.sha256 = policy.domainHash('source-push-recovery-implementation-v1', {
    head: implementation.head, tree: implementation.tree, sourceDigest: implementation.sourceDigest,
    policyDigest: implementation.policyDigest
  });
  const createdAt = Date.now() - 2000, unmerged = true;
  const plan = { version: 1, kind: 'source-push-recovery-plan', scope: 'terminated-ambiguous-push-successor-v1',
    planId: '', intentId: randomId(), createdAt, expiresAt: createdAt + 900000,
    bootId: currentProof.proof.bootId, journal: journalDetails,
    predecessor: currentProof.predecessor.predecessor, nativeProof: currentProof.proof,
    successor: { kind: 'push', pin: successorPin, destinationRef: `refs/heads/${successorPin.branch}`,
      expectedRemoteOid: '0'.repeat(40), acceptance: successorAcceptance, review },
    implementation, bootstrap: { unmerged, publicationHead: successorPin.head },
    releasePolicy: 'verified-successor-only' };
  plan.planId = policy.domainHash('source-push-recovery-plan-v1',
    Object.fromEntries(Object.entries(plan).filter(([key]) => key !== 'planId')));
  const planBytes = policy.canonicalBytes(plan);
  const approval = { version: 1, kind: 'source-push-recovery-approval', scope: plan.scope,
    planId: plan.planId, planFileSha256: sha(planBytes), intentId: plan.intentId,
    owner: { identity: review.operatorIdentity, sessionId: reviewDescriptor.operatorSession, attested: true },
    createdAt: createdAt + 200, expiresAt: plan.expiresAt - 100,
    acknowledgments: { predecessorOutcome: 'unknown', predecessorAttribution: 'unproven',
      predecessorNoEffectProven: false, noPredecessorReplay: true, noPredecessorRefWrites: true, oneUse: true,
      postTransferFailure: 'retain-successor-reservation', unmergedBootstrap: unmerged } };
  const approvalBytes = policy.canonicalBytes(approval);
  // Cross-leaf fixture canary: the real stable parser accepts the exact files/modes emitted above.
  expect(policy.parsePlan(planBytes)).toEqual(plan);
  expect(policy.parseApproval(approvalBytes)).toEqual(approval);
  const planPath = path.join(inputs, 'approved-plan.json'), approvalPath = path.join(inputs, 'owner-approval.json');
  fs.writeFileSync(planPath, planBytes, { mode: 0o600 });
  fs.writeFileSync(approvalPath, approvalBytes, { mode: 0o600 });
  const execution = { operationId: randomId(), requestId: randomId(), requestIdentity: `native-execution-${randomId()}` };
  if (execution.requestIdentity === policy.semanticIntent(plan)) throw new Error('Execution identity collision.');
  const oldNativeBytes = treeBytes(oldNativePath);
  const before = { operation: oldOperationBytes, locator: oldLocatorBytes,
    oldNative: oldNativeBytes, oldRef: oldRefBytes };
  return { outer, cwd, common, inputs, reviewPath, implementationCheckout, journal, store, plan, approval,
    planBytes, approvalBytes, planPath, approvalPath, execution, predecessorId: nativeFixture.operation.operationId,
    oldRequestId, oldOperationPath, oldLocatorPath, refFile, oldNativePath, before,
    cleanup() { fs.rmSync(outer, { recursive: true, force: true }); } };
}

async function beginTransition(fault = 'none', faultPid) {
  transition = await startNativeRecoveryTransition({ cwd: base.cwd, planPath: base.planPath,
    approvalPath: base.approvalPath, execution: base.execution, predecessorId: base.predecessorId,
    intentId: base.plan.intentId, fault, faultPid });
  return transition.report;
}
async function stopTransition() {
  if (!transition) return;
  if (transition.child.exitCode === null && transition.child.signalCode === null) {
    try { await transition.terminate(); } catch (_) { /* Fixture teardown is bounded to its child supervisor. */ }
    if (transition.child.exitCode === null && transition.child.signalCode === null) {
      const closed = waitForChildClose(transition.child);
      try { await transition.close(); } catch (_) { /* The controlled child will be reaped below. */ }
      try { await closed; } catch (_) { /* Already closed or a bounded fixture failure. */ }
    }
    if (transition.child.exitCode === null && transition.child.signalCode === null) {
      try { process.kill(transition.child.pid, 'SIGKILL'); } catch (_) { /* The owned child already exited. */ }
    }
  }
  transition = undefined;
}
function assertPredecessorEvidence(baseValue) {
  expect(fs.readFileSync(baseValue.oldOperationPath)).toEqual(baseValue.before.operation);
  expect(fs.readFileSync(baseValue.oldLocatorPath)).toEqual(baseValue.before.locator);
  expect(treeBytes(baseValue.oldNativePath)).toEqual(baseValue.before.oldNative);
  expect(fs.readFileSync(baseValue.refFile)).toEqual(baseValue.before.oldRef);
}
function emitFailedNativeObservation() {
  try {
    const diagnostic = transition?.nativeDiagnostics();
    if (diagnostic) process.stderr.write(`[native-verifier-failed-test] ${JSON.stringify(diagnostic)}\n`, () => {});
  } catch (_) { /* Diagnostic transport must not replace the original assertion or refusal. */ }
}

beforeEach(async () => {
  setBaseFailureStage('base-fixture-setup');
  try { base = await createBaseFixture(); }
  catch (error) { retainBaseFailureStage(); throw error; }
});
afterEach(async () => {
  if (transition && transition.child.exitCode === null && transition.child.signalCode === null) {
    try { await transition.terminate(); } catch (_) { /* Teardown only targets this test's supervisor. */ }
    if (transition.child.exitCode === null && transition.child.signalCode === null) {
      const closed = waitForChildClose(transition.child);
      try { await transition.close(); } catch (_) { /* Reap the owned child below if needed. */ }
      try { await closed; } catch (_) { /* It may already have exited. */ }
    }
    if (transition.child.exitCode === null && transition.child.signalCode === null) {
      try { process.kill(transition.child.pid, 'SIGKILL'); } catch (_) { /* Already reaped. */ }
    }
  }
  transition = undefined;
  base?.cleanup();
  base = undefined;
});

test('real C transfer binds successor native supervision, validates transferred proof, then releases verified state', async () => {
  expect(base.execution.requestIdentity).not.toBe(policy.semanticIntent(base.plan));
  const first = await beginTransition();
  expect(first.phase).toBe('transferred');
  const intentMessage = await transition.waitForPhase('intent', 'intent-refused');
  const parsedPlan = policy.parsePlan(base.planBytes);
  const actualPredecessor = base.journal.read(base.predecessorId);
  expect(policy.canonicalBytes(actualPredecessor.owner)).toEqual(policy.canonicalBytes(parsedPlan.predecessor.owner));
  expect(JSON.stringify(actualPredecessor.owner)).not.toBe(JSON.stringify(parsedPlan.predecessor.owner));
  const retained = base.journal.readPushRecovery(base.plan.intentId);
  expect(retained.successor.outcome).toBe(intentMessage.phase === 'intent-refused' ? 'rejected' : null);
  expect(retained.reservation.operationId).toBe(base.execution.operationId);
  assertPredecessorEvidence(base);
  expect(intentMessage).toMatchObject({ phase: 'intent' });
  expect(intentMessage.effects).toBe(0);
  expect(intentMessage.recovery.recoveryState).toBe('intent-persisted');
  expect(intentMessage.proofSha256).toBe(base.plan.nativeProof.sha256);

  const committed = base.journal.readPushRecovery(base.plan.intentId);
  expect(Object.keys(committed)).toEqual(['plan', 'approval', 'claim', 'handoff', 'successor', 'reservation']);
  expect(Object.isFrozen(committed)).toBe(true);
  expect(Object.isFrozen(committed.plan.predecessor.raw.files)).toBe(true);
  expect(committed.claim.requestId).toBe(base.execution.requestId);
  expect(committed.successor.operationId).toBe(base.execution.operationId);
  expect(committed.reservation).toMatchObject({ operationId: base.execution.operationId,
    generation: base.plan.predecessor.generation + 1, bindingDigest: committed.successor.bindingDigest });
  const transferredProof = verifyTransferredPushTermination({ cwd: base.cwd, intentId: base.plan.intentId,
    successorOperationId: base.execution.operationId });
  expect(transferredProof).toEqual(base.plan.nativeProof);
  assertPredecessorEvidence(base);
  expect(fs.existsSync(path.join(base.common, 'refs', 'heads', base.plan.successor.pin.branch))).toBe(false);

  const finishPromise = transition.finishVerified();
  const finished = await finishPromise;
  expect(finished.phase).toBe('finished');
  expect(finished.released).toBe(true);
  expect(finished.effects).not.toBeDefined();
  expect(finished.recovery.recoveryState).toBe('verified-released');
  const terminal = await transition.terminate();
  expect(terminal.phase).toBe('terminal');
  const supervisorClosed = waitForChildClose(transition.child);
  expect((await transition.close()).phase).toBe('closed');
  expect((await supervisorClosed).code).toBe(0);
  transition = undefined;

  const implementationCheckout = base.plan.implementation.checkout.path;
  fs.rmSync(implementationCheckout, { recursive: true, force: true });
  const realNow = Date.now;
  Date.now = () => base.plan.expiresAt + 1;
  try {
    const historical = base.journal.readPushRecovery(base.plan.intentId);
    expect(historical.successor.outcome).toBe('verified');
    expect(historical.reservation).toBeNull();
    expect(historical.handoff.predecessorEffect).toBe('unknown');
    expect(historical.handoff.attribution).toBe('unproven');
    expect(() => verifyTransferredPushTermination({ cwd: base.cwd, intentId: base.plan.intentId,
      successorOperationId: base.execution.operationId })).toThrow();
  } finally { Date.now = realNow; }
  assertPredecessorEvidence(base);
});

test('current-proof refusal for a reused recorded supervisor PID leaves approval unconsumed and predecessor current', async () => {
  const result = await beginTransition('none', base.plan.nativeProof.supervisor.pid);
  expect(result.phase).toBe('begin-refused');
  expect(result.approvalConsumed).toBe(false);
  expect(result.effects).toBe(0);
  expect(() => base.journal.readPushRecovery(base.plan.intentId)).toThrow();
  expect(fs.existsSync(path.join(base.store.pushRecoveryRoot, base.plan.intentId))).toBe(false);
  const scopeLock = path.join(base.plan.journal.registry.path, `${base.plan.journal.scopeId}.lock`, 'owner.json');
  expect(JSON.parse(fs.readFileSync(scopeLock, 'utf8')).operationId).toBe(base.predecessorId);
  assertPredecessorEvidence(base);
});

test.each(['missing-binding', 'substitute-binding'])('refused transferred proof retains the successor (%s)', async fault => {
  try {
    const first = await beginTransition(fault);
    expect(first.phase).toBe('transferred');
    const refused = await transition.waitForPhase('intent-refused');
    expect(refused.approvalConsumed).toBe(true);
    expect(refused.effects).toBe(0);
    expect(refused.recovery.recoveryState).toBe('rejected-blocked');
    expect(refused.recovery.lockState).toBe('successor-current');
    const committed = base.journal.readPushRecovery(base.plan.intentId);
    expect(committed.successor.outcome).toBe('rejected');
    expect(committed.reservation.operationId).toBe(base.execution.operationId);
    const ownerPath = path.join(base.plan.journal.registry.path, `${base.plan.journal.scopeId}.lock`, 'owner.json');
    expect(JSON.parse(fs.readFileSync(ownerPath, 'utf8')).operationId).toBe(base.execution.operationId);
    assertPredecessorEvidence(base);
  } catch (error) {
    emitFailedNativeObservation();
    throw error;
  }
});

test.each(['operation-raw-reformat', 'native-chain-reformat'])('changed old proof inputs refuse before claim (%s)', async mutation => {
  if (mutation === 'operation-raw-reformat') {
    const prior = JSON.parse(fs.readFileSync(base.oldOperationPath, 'utf8'));
    fs.writeFileSync(base.oldOperationPath, `${JSON.stringify(prior, null, 2)}\n`, { mode: 0o600 });
  } else {
    const file = path.join(base.oldNativePath, '1.json');
    const prior = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, `${JSON.stringify(prior, null, 2)}\n`, { mode: 0o600 });
  }
  const result = await beginTransition();
  expect(result.phase).toBe('begin-refused');
  expect(result.approvalConsumed).toBe(false);
  expect(fs.existsSync(path.join(base.store.pushRecoveryRoot, base.plan.intentId))).toBe(false);
  const ownerPath = path.join(base.plan.journal.registry.path, `${base.plan.journal.scopeId}.lock`, 'owner.json');
  expect(JSON.parse(fs.readFileSync(ownerPath, 'utf8')).operationId).toBe(base.predecessorId);
  expect(fs.readFileSync(base.oldLocatorPath)).toEqual(base.before.locator);
  expect(fs.readFileSync(base.refFile)).toEqual(base.before.oldRef);
});
