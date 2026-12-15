'use strict';

const fs = require('fs');
const path = require('path');
const { createPushRecoveryJournal } = require('../scripts/delivery/source-push-recovery-journal');
const { createTransitionFixture } = require('./helpers/source-push-recovery-transition-fixture');
const { canonicalBytes } = require('../scripts/delivery/source-push-recovery-codec');

let fixtures = [];
afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

function fixture(options) {
  const value = createTransitionFixture(options);
  fixtures.push(value);
  return value;
}

function recoveryInput(value, execution, overrides = {}) {
  return { plan: value.boundPlan, approval: value.boundApproval, execution,
    authorize: value.authorizationFor(execution), verifyCurrent: value.verifyCurrent,
    verifyTransferred: value.verifyTransferred, signal: new AbortController().signal, ...overrides };
}

function recoveryFiles(value) {
  return path.join(value.store.pushRecoveryRoot, value.plan.intentId);
}
function lockOwner(value) {
  return JSON.parse(fs.readFileSync(path.join(value.plan.journal.registry.path,
    `${value.plan.journal.scopeId}.lock`, 'owner.json'), 'utf8'));
}
function seedRejectedOperations(value, count) {
  const ids = [];
  const registry = value.plan.journal.registry.path, store = value.plan.journal.store.path;
  const storeStat = fs.statSync(store), owner = value.plan.predecessor.owner;
  for (let index = 0; index < count; index++) {
    const operationId = require('crypto').randomBytes(16).toString('hex');
    const pin = { repo: `capacity-${index}/repo`, head: String(index % 10).repeat(40),
      tree: String((index + 1) % 10).repeat(40), branch: `branch-${index}`, base: 'master',
      baseOid: String((index + 2) % 10).repeat(40) };
    const requestIdentity = `capacity-request-${index}`;
    const acceptanceIdentity = { runId: `capacity-run-${index}`, fingerprint: require('crypto').createHash('sha256')
      .update(`capacity-${index}`).digest('hex'), candidateTree: pin.tree, comparisonBase: pin.baseOid };
    const reviewIdentity = {};
    const location = { version: 1, operationId, stateDir: store, kind: 'push', pin, number: null, requestIdentity,
      acceptanceIdentity, reviewIdentity, owner, storageIdentity: { device: storeStat.dev, inode: storeStat.ino }, generation: 1 };
    const bindingDigest = require('crypto').createHash('sha256').update(JSON.stringify(location)).digest('hex');
    const record = { version: 1, operationId, kind: 'push', pin, number: null, requestIdentity,
      acceptanceIdentity, reviewIdentity, owner, phases: [{ phase: 'created', data: {} }, { phase: 'authorized', data: {} },
        { phase: 'intent', data: {} }, { phase: 'terminal', data: {} }], outcome: 'rejected', bindingDigest, generation: 1 };
    const locatorDirectory = path.join(registry, `${operationId}.locator`);
    fs.mkdirSync(locatorDirectory, { mode: 0o700 });
    fs.writeFileSync(path.join(locatorDirectory, 'binding.json'), JSON.stringify(location), { mode: 0o600 });
    fs.writeFileSync(path.join(store, `${operationId}.json`), JSON.stringify(record), { mode: 0o600 });
    fs.writeFileSync(path.join(registry, `${operationId}.cleanup`), JSON.stringify({ version: 1, operationId,
      bindingDigest, state: 'released' }), { mode: 0o600 });
    ids.push(operationId);
  }
  return ids;
}

test('factory exposes only the typed push-recovery read and begin methods', () => {
  const methods = ['assertCurrentPredecessor', 'assertInputBindings', 'underAllocationGuard', 'prepareSuccessor',
    'claimIntent', 'persistInputs', 'persistSuccessor', 'persistHandoff', 'replaceReservation',
    'readCommittedRecovery', 'makeVerifiedOnlyHandle'];
  const facade = Object.fromEntries(methods.map(name => [name, jest.fn()]));
  expect(Object.keys(createPushRecoveryJournal(facade))).toEqual(['readPushRecovery', 'beginPushRecovery']);
});

test('performs one guarded handoff, retains immutable predecessor bytes, and releases only after verified completion', async () => {
  const value = fixture();
  const execution = value.execution(), phases = [];
  let standInEffects = 0;
  const input = recoveryInput(value, execution, {
    authorize: async phase => { phases.push(phase); return {
      authorized: true, operationId: execution.operationId, requestIdentity: execution.requestIdentity,
      runId: value.plan.successor.acceptance.runId, fingerprint: value.plan.successor.acceptance.fingerprint
    }; }
  });
  const handle = await value.journal.beginPushRecovery(input);
  expect(phases).toEqual(['before-guard', 'under-guard', 'under-guard']);
  expect(handle.recovery).toMatchObject({ intentId: value.plan.intentId, planId: value.plan.planId,
    predecessorId: value.predecessorId, successorId: execution.operationId, approvalConsumed: true,
    recoveryState: 'transferred-before-intent', lockState: 'successor-current', cleanupUncertain: false });
  expect(standInEffects).toBe(0);

  const storedPaths = recoveryFiles(value);
  expect(fs.readdirSync(storedPaths).sort()).toEqual(['approval.json', 'claim.json', 'handoff.json', 'plan.json']);
  expect(fs.readFileSync(path.join(storedPaths, 'plan.json'))).toEqual(value.planBytes);
  expect(fs.readFileSync(path.join(storedPaths, 'approval.json'))).toEqual(value.approvalBytes);
  const claim = JSON.parse(fs.readFileSync(path.join(storedPaths, 'claim.json'), 'utf8'));
  const handoff = JSON.parse(fs.readFileSync(path.join(storedPaths, 'handoff.json'), 'utf8'));
  expect(claim).toMatchObject({ intentId: value.plan.intentId, planId: value.plan.planId,
    operationId: execution.operationId, requestId: execution.requestId, requestIdentity: execution.requestIdentity });
  expect(handoff).toMatchObject({ intentId: value.plan.intentId, predecessorId: value.predecessorId,
    successorId: execution.operationId, previousGeneration: value.plan.predecessor.generation,
    generation: value.plan.predecessor.generation + 1, releasePolicy: 'verified-successor-only',
    predecessorEffect: 'unknown', attribution: 'unproven' });

  const ownerPath = path.join(value.plan.journal.registry.path, `${value.plan.journal.scopeId}.lock`, 'owner.json');
  expect(JSON.parse(fs.readFileSync(ownerPath, 'utf8')).operationId).toBe(execution.operationId);
  expect(fs.readFileSync(path.join(value.plan.journal.store.path, `${value.predecessorId}.json`))).toEqual(value.before.operation);
  expect(fs.readFileSync(path.join(value.plan.journal.registry.path, `${value.predecessorId}.locator`, 'binding.json')))
    .toEqual(value.before.locator);
  const committedView = value.journal.readPushRecovery(value.plan.intentId);
  expect(Object.keys(committedView)).toEqual(['plan', 'approval', 'claim', 'handoff', 'successor', 'reservation']);
  expect(canonicalBytes(committedView).length).toBeGreaterThan(0);
  expect(Object.isFrozen(committedView)).toBe(true);
  expect(Object.isFrozen(committedView.plan.successor.pin)).toBe(true);
  expect(Object.isFrozen(committedView.approval.acknowledgments)).toBe(true);
  expect(Object.isFrozen(committedView.claim.owner)).toBe(true);
  expect(Object.isFrozen(committedView.handoff)).toBe(true);
  expect(Object.isFrozen(committedView.successor.phases)).toBe(true);
  expect(committedView.reservation).toMatchObject({ operationId: execution.operationId,
    generation: value.plan.predecessor.generation + 1 });

  await handle.intent({});
  standInEffects += 1; // Synthetic invocation boundary only; this fixture never performs a remote effect.
  expect(standInEffects).toBe(1);
  handle.response({});
  handle.verification({});
  handle.finish('verified');
  expect(handle.close()).toEqual({ released: true });
  expect(handle.recovery).toMatchObject({ recoveryState: 'verified-released', lockState: 'released', cleanupUncertain: false });
  expect(fs.existsSync(path.dirname(ownerPath))).toBe(false);
  expect(fs.readFileSync(path.join(value.plan.journal.store.path, `${value.predecessorId}.json`))).toEqual(value.before.operation);

  const realNow = Date.now;
  fs.rmSync(value.checkout, { recursive: true, force: true });
  Date.now = () => value.plan.expiresAt + 1000;
  try {
    const historical = value.journal.readPushRecovery(value.plan.intentId);
    expect(historical.successor.outcome).toBe('verified');
    expect(historical.reservation).toBeNull();
    expect(historical.handoff.predecessorEffect).toBe('unknown');
    expect(historical.handoff.attribution).toBe('unproven');
  } finally { Date.now = realNow; }
  await expect(value.journal.beginPushRecovery(recoveryInput(value, value.execution()))).rejects.toMatchObject({
    code: 'SOURCE_PUSH_RECOVERY_REFUSED', approvalConsumed: false
  });
  expect(fs.readdirSync(recoveryFiles(value))).toHaveLength(4);
});

test('refusal at the before-intent authorization fence rejects and retains the successor reservation without effect', async () => {
  const value = fixture(), execution = value.execution();
  let standInEffects = 0;
  const authorize = async phase => ({ authorized: phase !== 'before-intent', operationId: execution.operationId,
    requestIdentity: execution.requestIdentity, runId: value.plan.successor.acceptance.runId,
    fingerprint: value.plan.successor.acceptance.fingerprint });
  const handle = await value.journal.beginPushRecovery(recoveryInput(value, execution, { authorize }));
  await expect(handle.intent({})).rejects.toMatchObject({ code: 'SOURCE_PUSH_RECOVERY_REFUSED',
    approvalConsumed: true, recoveryState: 'rejected-blocked', lockState: 'successor-current', cleanupUncertain: false });
  expect(standInEffects).toBe(0);
  await expect(handle.intent({})).rejects.toMatchObject({ code: 'SOURCE_PUSH_RECOVERY_REFUSED' });
  const ownerPath = path.join(value.plan.journal.registry.path, `${value.plan.journal.scopeId}.lock`, 'owner.json');
  expect(JSON.parse(fs.readFileSync(ownerPath, 'utf8')).operationId).toBe(execution.operationId);
  const committedView = value.journal.readPushRecovery(value.plan.intentId);
  expect(committedView.successor.outcome).toBe('rejected');
  expect(committedView.reservation.operationId).toBe(execution.operationId);
  expect(fs.readFileSync(path.join(value.plan.journal.store.path, `${value.predecessorId}.json`))).toEqual(value.before.operation);
});

test('stale private input bytes refuse before claim allocation or reservation mutation', async () => {
  const value = fixture(), execution = value.execution();
  fs.writeFileSync(value.planPath, Buffer.concat([value.planBytes, Buffer.from(' ', 'utf8')]));
  await expect(value.journal.beginPushRecovery(recoveryInput(value, execution))).rejects.toMatchObject({
    code: 'SOURCE_PUSH_RECOVERY_REFUSED', approvalConsumed: false, lockState: 'unverified', cleanupUncertain: false
  });
  expect(fs.existsSync(value.store.pushRecoveryRoot)).toBe(false);
  expect(fs.readFileSync(path.join(value.plan.journal.registry.path, `${value.plan.journal.scopeId}.lock`, 'owner.json')))
    .toEqual(value.before.reservation);
});

test('a copied Bound input is not a capability and cannot consume the approval', async () => {
  const value = fixture(), execution = value.execution();
  const copiedBoundPlan = Object.freeze({ ...value.boundPlan });
  await expect(value.journal.beginPushRecovery(recoveryInput(value, execution, { plan: copiedBoundPlan })))
    .rejects.toMatchObject({ code: 'SOURCE_PUSH_RECOVERY_REFUSED', approvalConsumed: false });
  expect(fs.existsSync(value.store.pushRecoveryRoot)).toBe(false);
  expect(lockOwner(value).operationId).toBe(value.predecessorId);
});

test('an aborted lifecycle signal refuses before entering the allocation guard', async () => {
  const value = fixture(), execution = value.execution(), controller = new AbortController();
  controller.abort();
  await expect(value.journal.beginPushRecovery(recoveryInput(value, execution, { signal: controller.signal })))
    .rejects.toMatchObject({ code: 'SOURCE_PUSH_RECOVERY_REFUSED', approvalConsumed: false, cleanupUncertain: false });
  expect(fs.existsSync(value.store.pushRecoveryRoot)).toBe(false);
  expect(lockOwner(value).operationId).toBe(value.predecessorId);
});

test.each([
  ['plan', 'before-guard', 0, false, false, 'not-started', 'unverified'],
  ['approval', 'under-guard', 1, false, false, 'predecessor-current', 'predecessor-current'],
  ['plan', 'under-guard', 2, false, true, 'consumed-before-transfer', 'predecessor-current'],
  ['approval', 'before-intent', 0, true, true, 'rejected-blocked', 'successor-current']
])('rechecks the original bound %s bytes at the %s fence (%s)', async (document, phase, underGuardCall,
  hasHandle, consumed, expectedState, expectedLock) => {
  const value = fixture(), execution = value.execution();
  let underGuardCalls = 0, handle, failure;
  const authorize = async currentPhase => {
    const matches = phase === currentPhase && (phase !== 'under-guard' || ++underGuardCalls === underGuardCall);
    if (matches) fs.appendFileSync(document === 'plan' ? value.planPath : value.approvalPath, Buffer.from(' ', 'utf8'));
    return { authorized: true, operationId: execution.operationId, requestIdentity: execution.requestIdentity,
      runId: value.plan.successor.acceptance.runId, fingerprint: value.plan.successor.acceptance.fingerprint };
  };
  try {
    handle = await value.journal.beginPushRecovery(recoveryInput(value, execution, { authorize }));
    if (phase === 'before-intent') await handle.intent({});
  } catch (error) { failure = error; }
  expect(failure).toMatchObject({ code: 'SOURCE_PUSH_RECOVERY_REFUSED', approvalConsumed: consumed });
  expect(Boolean(handle)).toBe(hasHandle);
  expect(lockOwner(value).operationId).toBe(hasHandle ? execution.operationId : value.predecessorId);
  expect(fs.readFileSync(path.join(value.plan.journal.store.path, `${value.predecessorId}.json`)))
    .toEqual(value.before.operation);
  expect(failure.recovery).toMatchObject({ recoveryState: expectedState, lockState: expectedLock, cleanupUncertain: false });
  expect(fs.existsSync(value.store.pushRecoveryRoot)).toBe(consumed);
  const artifacts = consumed ? fs.readdirSync(recoveryFiles(value)).sort() : [];
  expect(artifacts).toEqual(consumed ? ['approval.json', 'claim.json', 'handoff.json', 'plan.json'] : []);
  const history = consumed ? value.journal.readPushRecovery(value.plan.intentId) : null;
  expect(history?.successor.outcome).toBe(consumed ? (hasHandle ? 'rejected' : null) : undefined);
  expect(history?.reservation?.operationId).toBe(hasHandle ? execution.operationId : undefined);
  expect(consumed ? fs.readFileSync(path.join(recoveryFiles(value), 'plan.json')) : null)
    .toEqual(consumed ? value.planBytes : null);
  expect(consumed ? fs.readFileSync(path.join(recoveryFiles(value), 'approval.json')) : null)
    .toEqual(consumed ? value.approvalBytes : null);
});

test('rejects fresh authorization when successor-base checks change under the allocation guard', async () => {
  const value = fixture(), execution = value.execution();
  let underGuardCalls = 0;
  const authorize = async phase => ({ authorized: !(phase === 'under-guard' && ++underGuardCalls === 2),
    operationId: execution.operationId, requestIdentity: execution.requestIdentity,
    runId: value.plan.successor.acceptance.runId, fingerprint: value.plan.successor.acceptance.fingerprint });
  let failure;
  try { await value.journal.beginPushRecovery(recoveryInput(value, execution, { authorize })); }
  catch (error) { failure = error; }
  expect(failure).toMatchObject({ code: 'SOURCE_PUSH_RECOVERY_REFUSED', approvalConsumed: true,
    recoveryState: 'consumed-before-transfer', lockState: 'predecessor-current', cleanupUncertain: false });
  expect(fs.existsSync(value.store.pushRecoveryRoot)).toBe(true);
  expect(fs.readdirSync(recoveryFiles(value)).sort()).toEqual(['approval.json', 'claim.json', 'handoff.json', 'plan.json']);
  expect(lockOwner(value).operationId).toBe(value.predecessorId);
  expect(value.journal.readPushRecovery(value.plan.intentId).reservation).toBeNull();
  expect(fs.readFileSync(path.join(value.plan.journal.store.path, `${value.predecessorId}.json`)))
    .toEqual(value.before.operation);
});

test('rejects changed predecessor record bytes at the guarded proof fence without rewriting them', async () => {
  const value = fixture(), execution = value.execution();
  const operationPath = path.join(value.plan.journal.store.path, `${value.predecessorId}.json`);
  const changedBytes = Buffer.concat([value.before.operation, Buffer.from(' ', 'utf8')]);
  let changed = false;
  const authorize = async phase => {
    if (phase === 'under-guard' && !changed) {
      changed = true;
      fs.writeFileSync(operationPath, changedBytes);
    }
    return { authorized: true, operationId: execution.operationId, requestIdentity: execution.requestIdentity,
      runId: value.plan.successor.acceptance.runId, fingerprint: value.plan.successor.acceptance.fingerprint };
  };
  await expect(value.journal.beginPushRecovery(recoveryInput(value, execution, { authorize }))).rejects.toMatchObject({
    code: 'SOURCE_PUSH_RECOVERY_REFUSED', approvalConsumed: false, cleanupUncertain: false
  });
  expect(fs.readFileSync(operationPath)).toEqual(changedBytes);
  expect(lockOwner(value).operationId).toBe(value.predecessorId);
  expect(fs.existsSync(value.store.pushRecoveryRoot)).toBe(false);
});

test.each([
  ['before-guard proof change', 1, false],
  ['under-guard before claim proof change', 2, false],
  ['before-transfer proof change', 3, true]
])('rechecks the native proof at the %s fence', async (_label, changedCall, consumed) => {
  const value = fixture(), execution = value.execution();
  let calls = 0;
  const verifyCurrent = () => {
    const snapshot = value.verifyCurrent();
    if (++calls === changedCall) snapshot.proof.registryDigest = 'f'.repeat(64);
    return snapshot;
  };
  let failure;
  try { await value.journal.beginPushRecovery(recoveryInput(value, execution, { verifyCurrent })); }
  catch (error) { failure = error; }
  expect(failure).toMatchObject({ code: 'SOURCE_PUSH_RECOVERY_REFUSED' });
  expect(lockOwner(value).operationId).toBe(value.predecessorId);
  expect(failure.recovery.approvalConsumed).toBe(consumed);
  expect(fs.existsSync(value.store.pushRecoveryRoot)).toBe(consumed);
  expect(consumed ? fs.readdirSync(recoveryFiles(value)).sort() : []).toEqual(consumed
    ? ['approval.json', 'claim.json', 'handoff.json', 'plan.json'] : []);
  expect(consumed ? failure.recovery.recoveryState : 'not-consumed')
    .toBe(consumed ? 'consumed-before-transfer' : 'not-consumed');
  expect(fs.readFileSync(path.join(value.plan.journal.store.path, `${value.predecessorId}.json`)))
    .toEqual(value.before.operation);
});

test('rollback during an awaited authorization fence refuses before claim allocation', async () => {
  const value = fixture(), execution = value.execution(), realNow = Date.now;
  const initialTime = Date.now();
  const authorize = async phase => {
    if (phase === 'under-guard') Date.now = () => initialTime - 1;
    return { authorized: true, operationId: execution.operationId, requestIdentity: execution.requestIdentity,
      runId: value.plan.successor.acceptance.runId, fingerprint: value.plan.successor.acceptance.fingerprint };
  };
  try {
    await expect(value.journal.beginPushRecovery(recoveryInput(value, execution, { authorize }))).rejects.toMatchObject({
      code: 'SOURCE_PUSH_RECOVERY_REFUSED', approvalConsumed: false, cleanupUncertain: false
    });
  } finally { Date.now = realNow; }
  expect(fs.existsSync(value.store.pushRecoveryRoot)).toBe(false);
  expect(lockOwner(value).operationId).toBe(value.predecessorId);
});

test('typed approval expiring after the last committed-history read does not replace the reservation', async () => {
  let finalFence = false, frozen, approvalEnds;
  const io = { ...fs, readdirSync(directory, ...args) {
    const value = fs.readdirSync(directory, ...args);
    if (finalFence && String(directory).endsWith('/push-recovery-v1/' + frozen.plan.intentId)) {
      approvalEnds = frozen.approval.expiresAt;
    }
    return value;
  } };
  frozen = createTransitionFixture({ closeout: true, fsImpl: io });
  try {
    const execution = frozen.execution();
    let underGuard = 0;
    const authorize = frozen.authorizationFor(execution, phase => {
      if (phase === 'under-guard' && ++underGuard === 2) finalFence = true;
    });
    await expect(frozen.journal.beginPushRecovery(recoveryInput(frozen, execution, { authorize,
      clock: () => approvalEnds ?? frozen.approval.createdAt + 1 }))).rejects.toMatchObject({
      code: 'SOURCE_PUSH_RECOVERY_REFUSED', approvalConsumed: true, closeoutRecoveryReason: 'execution-retained'
    });
    expect(approvalEnds).toBe(frozen.approval.expiresAt);
    expect(frozen.journal.inspectCurrentPush(frozen.predecessorId).operation.outcome).toBe('unknown');
    expect(frozen.journal.read(execution.operationId).phases.map(item => item.phase)).toEqual(['created', 'authorized']);
    expect(frozen.journal.readPushRecovery(frozen.plan.intentId).reservation).toBeNull();
  } finally { frozen.cleanup(); }
});

test.each(['reservation', 'intent'])('expiry during typed %s temporary-file fsync refuses the atomic rename', async cut => {
  let frozen, expires, fsyncReached = false, cutPath, cutFd;
  const io = { ...fs, openSync(file, ...args) {
    const fd = fs.openSync(file, ...args);
    if (cutPath && String(file).startsWith(`${cutPath}.`) && String(file).endsWith('.tmp')) cutFd = fd;
    return fd;
  }, fsyncSync(fd) {
    fs.fsyncSync(fd);
    if (fd === cutFd) {
      cutFd = undefined;
      expires = frozen.approval.expiresAt;
      fsyncReached = true;
    }
  } };
  frozen = createTransitionFixture({ closeout: true, fsImpl: io });
  try {
    const execution = frozen.execution();
    const start = () => frozen.journal.beginPushRecovery(recoveryInput(frozen, execution, {
      clock: () => expires ?? frozen.approval.createdAt + 1
    }));
    const reservation = path.join(frozen.plan.journal.registry.path, `${frozen.plan.journal.scopeId}.lock`, 'owner.json');
    const operation = path.join(frozen.plan.journal.store.path, `${execution.operationId}.json`);
    const refuseAtomic = async () => {
      if (cut === 'reservation') { cutPath = reservation; return start(); }
      const handle = await start();
      cutPath = operation;
      return handle.intent();
    };
    await expect(refuseAtomic()).rejects.toMatchObject({ code: 'SOURCE_PUSH_RECOVERY_REFUSED', approvalConsumed: true });
    expect(fsyncReached).toBe(true);
    expect(lockOwner(frozen).operationId).toBe(cut === 'reservation' ? frozen.predecessorId : execution.operationId);
    expect(frozen.journal.read(execution.operationId).phases.map(item => item.phase)).not.toContain('intent');
    expect(fs.readdirSync(path.dirname(cutPath)).some(name => name.endsWith('.tmp'))).toBe(false);
  } finally { frozen.cleanup(); }
});

test('expiry at a fresh authority fence refuses before durable claim allocation', async () => {
  const value = fixture(), execution = value.execution(), realNow = Date.now;
  const authorize = value.authorizationFor(execution, phase => {
    if (phase === 'under-guard') Date.now = () => value.plan.expiresAt;
  });
  try {
    await expect(value.journal.beginPushRecovery(recoveryInput(value, execution, { authorize }))).rejects.toMatchObject({
      code: 'SOURCE_PUSH_RECOVERY_REFUSED', approvalConsumed: false, cleanupUncertain: false
    });
  } finally { Date.now = realNow; }
  expect(fs.existsSync(value.store.pushRecoveryRoot)).toBe(false);
  expect(lockOwner(value).operationId).toBe(value.predecessorId);
});

test.each([
  ['promise', () => Promise.resolve()],
  ['missing proof', () => ({ predecessor: null, proof: {} })]
])('refuses non-native current proof seam result (%s) before allocation', async (_label, result) => {
  const value = fixture(), execution = value.execution();
  const verifyCurrent = () => result();
  await expect(value.journal.beginPushRecovery(recoveryInput(value, execution, { verifyCurrent }))).rejects.toMatchObject({
    code: 'SOURCE_PUSH_RECOVERY_REFUSED', approvalConsumed: false, cleanupUncertain: false
  });
  expect(fs.existsSync(value.store.pushRecoveryRoot)).toBe(false);
  expect(fs.readFileSync(path.join(value.plan.journal.registry.path, `${value.plan.journal.scopeId}.lock`, 'owner.json')))
    .toEqual(value.before.reservation);
});

test('requires a successor branch distinct from the actual predecessor branch before writes', async () => {
  const value = fixture({ oldBranch: 'same-branch', successorBranch: 'same-branch' }), execution = value.execution();
  await expect(value.journal.beginPushRecovery(recoveryInput(value, execution))).rejects.toMatchObject({
    code: 'SOURCE_PUSH_RECOVERY_REFUSED', approvalConsumed: false, cleanupUncertain: false
  });
  expect(fs.existsSync(value.store.pushRecoveryRoot)).toBe(false);
  expect(fs.readFileSync(path.join(value.plan.journal.registry.path, `${value.plan.journal.scopeId}.lock`, 'owner.json')))
    .toEqual(value.before.reservation);
});

test.each([
  ['wrong proof', ({ nativeProof }) => ({ proof: { ...nativeProof, registryDigest: 'f'.repeat(64) } })],
  ['thenable proof', ({ nativeProof }) => Promise.resolve({ proof: nativeProof })]
])('retains the transferred reservation when before-intent transferred proof is refused (%s)', async (_label, build) => {
  const value = fixture(), execution = value.execution();
  const handle = await value.journal.beginPushRecovery(recoveryInput(value, execution, {
    verifyTransferred: () => build(value)
  }));
  await expect(handle.intent({})).rejects.toMatchObject({ code: 'SOURCE_PUSH_RECOVERY_REFUSED',
    approvalConsumed: true, recoveryState: 'rejected-blocked', lockState: 'successor-current' });
  const ownerPath = path.join(value.plan.journal.registry.path, `${value.plan.journal.scopeId}.lock`, 'owner.json');
  expect(JSON.parse(fs.readFileSync(ownerPath, 'utf8')).operationId).toBe(execution.operationId);
  const committedView = value.journal.readPushRecovery(value.plan.intentId);
  expect(committedView.successor.outcome).toBe('rejected');
  expect(committedView.reservation.operationId).toBe(execution.operationId);
});

test('an accepted claim cannot be replayed as a second transfer after history commits', async () => {
  const value = fixture(), firstExecution = value.execution();
  const first = await value.journal.beginPushRecovery(recoveryInput(value, firstExecution));
  expect(first.recovery.approvalConsumed).toBe(true);
  const secondExecution = value.execution();
  await expect(value.journal.beginPushRecovery(recoveryInput(value, secondExecution))).rejects.toMatchObject({
    code: 'SOURCE_PUSH_RECOVERY_REFUSED'
  });
  expect(fs.readdirSync(recoveryFiles(value))).toHaveLength(4);
  expect(JSON.parse(fs.readFileSync(path.join(value.plan.journal.registry.path, `${value.plan.journal.scopeId}.lock`, 'owner.json')))
    .operationId).toBe(firstExecution.operationId);
  expect(value.journal.readPushRecovery(value.plan.intentId).reservation.operationId).toBe(firstExecution.operationId);
});

test('a full 256-record registry refuses before approval consumption and stays readable', async () => {
  const value = fixture(), created = seedRejectedOperations(value, 255), execution = value.execution();
  const ownerPath = path.join(value.plan.journal.registry.path, `${value.plan.journal.scopeId}.lock`, 'owner.json');
  await expect(value.journal.beginPushRecovery(recoveryInput(value, execution))).rejects.toMatchObject({
    code: 'SOURCE_PUSH_RECOVERY_REFUSED', approvalConsumed: false, recoveryState: 'predecessor-current',
    lockState: 'predecessor-current', cleanupUncertain: false
  });
  expect(created).toHaveLength(255);
  expect(value.journal.status()).toHaveLength(256);
  expect(value.journal.read(value.predecessorId).operationId).toBe(value.predecessorId);
  expect(fs.readFileSync(ownerPath)).toEqual(value.before.reservation);
  expect(fs.existsSync(value.store.pushRecoveryRoot)).toBe(false);
  expect(fs.existsSync(path.join(value.plan.journal.store.path, `${execution.operationId}.json`))).toBe(false);
});

test('a colliding successor operation ID refuses before claim allocation or journal mutation', async () => {
  const value = fixture(), [existingId] = seedRejectedOperations(value, 1), execution = value.execution();
  execution.operationId = existingId;
  await expect(value.journal.beginPushRecovery(recoveryInput(value, execution))).rejects.toMatchObject({
    code: 'SOURCE_PUSH_RECOVERY_REFUSED', approvalConsumed: false
  });
  expect(value.journal.status()).toHaveLength(2);
  expect(fs.existsSync(value.store.pushRecoveryRoot)).toBe(false);
  expect(lockOwner(value).operationId).toBe(value.predecessorId);
  expect(fs.readFileSync(path.join(value.plan.journal.store.path, `${existingId}.json`))).not.toHaveLength(0);
});

test('autonomous recovery commits a 3-file v2 claim without an approval file and has no 15-minute expiry cap', async () => {
  const { domainHash, parsePlan } = require('../scripts/delivery/source-push-recovery-policy');
  const value = fixture();
  const autonomousFields = { ...value.plan, expiresAt: null, successor: { ...value.plan.successor, review: null } };
  delete autonomousFields.planId;
  const autonomousPlan = parsePlan(canonicalBytes({
    ...autonomousFields,
    planId: domainHash('source-push-recovery-plan-v1', autonomousFields)
  }));
  const autonomousPlanBytes = canonicalBytes(autonomousPlan);
  const boundAutonomousPlan = value.store.bindAutonomousRecoveryPlan(autonomousPlanBytes);
  const execution = value.execution();
  const realNow = Date.now;
  // Simulate execution 2 hours after plan creation (far beyond the removed 15-minute TTL).
  Date.now = () => autonomousPlan.createdAt + 2 * 60 * 60 * 1000;
  try {
    const handle = await value.journal.beginPushRecovery({
      plan: boundAutonomousPlan,
      execution,
      authorize: value.authorizationFor(execution),
      verifyCurrent: value.verifyCurrent,
      verifyTransferred: value.verifyTransferred,
      signal: new AbortController().signal
    });
    expect(handle.recovery).toMatchObject({ mode: 'autonomous', intentId: autonomousPlan.intentId,
      planId: autonomousPlan.planId, predecessorId: value.predecessorId, successorId: execution.operationId,
      approvalConsumed: true, recoveryState: 'transferred-before-intent', lockState: 'successor-current' });
    const storedPaths = path.join(value.store.pushRecoveryRoot, autonomousPlan.intentId);
    expect(fs.readdirSync(storedPaths).sort()).toEqual(['claim.json', 'handoff.json', 'plan.json']);
    const claim = JSON.parse(fs.readFileSync(path.join(storedPaths, 'claim.json'), 'utf8'));
    expect(claim).toMatchObject({ version: 2, mode: 'autonomous', intentId: autonomousPlan.intentId,
      planId: autonomousPlan.planId, operationId: execution.operationId });
    expect(Object.hasOwn(claim, 'approvalFileSha256')).toBe(false);
    await handle.intent({});
    handle.response({});
    handle.verification({});
    handle.finish('verified');
    expect(handle.close()).toEqual({ released: true });
    const history = value.journal.readPushRecovery(autonomousPlan.intentId);
    expect(history.approval).toBeNull();
    expect(history.claim.version).toBe(2);
    expect(history.claim.mode).toBe('autonomous');
    expect(history.successor.reviewIdentity).toEqual({});
    expect(history.successor.outcome).toBe('verified');
    expect(history.reservation).toBeNull();
  } finally {
    Date.now = realNow;
  }
});

test('autonomous recovery refuses clock rollback and enforces mathematical closeout-v2 evidence expiry', async () => {
  const value = fixture({ closeout: true });
  const { domainHash, parsePlan } = require('../scripts/delivery/source-push-recovery-policy');
  const fields = { ...value.plan, expiresAt: value.plan.createdAt + 2700000, successor: { ...value.plan.successor, review: null } };
  delete fields.planId;
  const closeoutPlan = parsePlan(canonicalBytes({
    ...fields,
    planId: domainHash('source-push-recovery-plan-v2', fields)
  }));
  const boundCloseout = value.store.bindAutonomousRecoveryPlan(canonicalBytes(closeoutPlan));
  // Clock rollback before plan creation refuses before claim.
  await expect(value.journal.beginPushRecovery({
    plan: boundCloseout, execution: value.execution(),
    authorize: value.authorizationFor(value.execution()),
    verifyCurrent: value.verifyCurrent, verifyTransferred: value.verifyTransferred,
    clock: () => closeoutPlan.createdAt - 1
  })).rejects.toMatchObject({ code: 'SOURCE_PUSH_RECOVERY_REFUSED', approvalConsumed: false });
  // Expired closeout evidence refuses before claim.
  await expect(value.journal.beginPushRecovery({
    plan: boundCloseout, execution: value.execution(),
    authorize: value.authorizationFor(value.execution()),
    verifyCurrent: value.verifyCurrent, verifyTransferred: value.verifyTransferred,
    clock: () => closeoutPlan.expiresAt
  })).rejects.toMatchObject({ code: 'SOURCE_PUSH_RECOVERY_REFUSED', approvalConsumed: false });
  // Within the 45-minute evidence window (at +30m, past the old 15m timer), autonomous closeout succeeds.
  const execution = value.execution();
  const handle = await value.journal.beginPushRecovery({
    plan: boundCloseout, execution,
    authorize: value.authorizationFor(execution),
    verifyCurrent: value.verifyCurrent,
    verifyTransferred: () => ({ proof: value.nativeProof, acceptanceIdentity: closeoutPlan.successor.acceptance }),
    clock: () => closeoutPlan.createdAt + 1800000
  });
  expect(handle.recovery).toMatchObject({ mode: 'autonomous', approvalConsumed: true, lockState: 'successor-current' });
  await handle.intent({});
  handle.finish('verified');
  expect(handle.close()).toEqual({ released: true });
});
