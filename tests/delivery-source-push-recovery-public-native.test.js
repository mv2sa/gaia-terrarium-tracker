'use strict';

const fs = require('fs');
const path = require('path');
const { waitForJsonFile } = require('./helpers/delivery-waits');
const { createSourcePushRecoveryPublicNativeFixture } = require('./helpers/source-push-recovery-public-native-fixture');
const { UNIX_SOCKET_PATH_SAFE_BYTES } = require('./helpers/source-push-recovery-public-native-sockets');

jest.setTimeout(30000);

const fixtures = new Set();
const barriers = new Set();
const usedSocketDirectories = new Set();
function expectOwnedShortSocketPaths(value, sockets) {
  const paths = sockets.map(socket => socket.socketPath);
  expect(new Set(paths).size).toBe(paths.length);
  for (const socketPath of paths) {
    expect(socketPath.startsWith(`${value.socketDirectory}${path.sep}`)).toBe(true);
    expect(Buffer.byteLength(socketPath)).toBeLessThanOrEqual(UNIX_SOCKET_PATH_SAFE_BYTES);
  }
}
function boundedRecoveryFailure(value, intentId, successorHead) {
  let history;
  try { history = value.history(intentId); } catch (_) { /* Preserve only the fixed fallback below. */ }
  const allowedPhases = new Set(['created', 'authorized', 'intent', 'response', 'verification', 'terminal']);
  const phases = Array.isArray(history?.successor?.phases)
    ? history.successor.phases.slice(0, 8).map(item => allowedPhases.has(item.phase) ? item.phase : 'other')
    : [];
  const successorId = history?.successor?.operationId;
  return { workers: value.workerStatus(), phases,
    outcome: ['verified', 'rejected', 'unknown'].includes(history?.successor?.outcome) ? history.successor.outcome : null,
    hasClaim: Boolean(history?.claim), hasHandoff: Boolean(history?.handoff),
    reservationOwnedBySuccessor: Boolean(successorId && history?.reservation?.operationId === successorId),
    attempts: value.attempts().length, executedPush: value.executedPush() !== null,
    destinationAdvanced: value.destination() === successorHead,
    witnessPresent: fs.existsSync(path.join(value.outer, 'hook-witness.json')),
    nativeVerifier: value.nativeFailureDiagnostics() };
}
function emitFailedNativeObservation(value) {
  try {
    process.stderr.write(`[native-verifier-failed-test] ${JSON.stringify(value.nativeFailureDiagnostics())}\n`);
  } catch (_) { /* Diagnostic transport must not mask the primary barrier or cut failure. */ }
}
async function fixture() {
  const value = await createSourcePushRecoveryPublicNativeFixture();
  expect(usedSocketDirectories.has(value.socketDirectory)).toBe(false);
  usedSocketDirectories.add(value.socketDirectory);
  const socketStat = fs.lstatSync(value.socketDirectory);
  expect(socketStat.uid).toBe(process.getuid());
  expect(socketStat.mode & 0o077).toBe(0);
  fixtures.add(value);
  value.enter();
  return value;
}
async function planned(value) {
  const result = await value.plan();
  expect(result).toMatchObject({ exitCode: 0, result: { ok: true, authority: false,
    approvalRequired: false, expiresAt: null, journalReadOnly: true } });
  const bytes = fs.readFileSync(value.planPath);
  const policy = require(path.join(value.checkout, 'scripts/delivery/source-push-recovery-policy'));
  const plan = policy.parsePlan(bytes);
  expect(policy.canonicalBytes(plan)).toEqual(bytes);
  expect(fs.statSync(value.planPath).mode & 0o7777).toBe(0o600);
  value.writeApproval(plan);
  return plan;
}

afterEach(async () => {
  const activeBarriers = [...barriers];
  barriers.clear();
  const activeFixtures = [...fixtures];
  fixtures.clear();
  try { await Promise.all(activeBarriers.map(barrier => barrier.close())); }
  finally { for (const value of activeFixtures) await value.cleanup(); }
});

describe('public CLI and native source-push recovery composition', () => {
  test('plans read-only, transfers under the real worker, makes one witnessed local push, then releases verified state', async () => {
    const value = await fixture();
    expect(value.hookSetup).toMatchObject({ sourceGeneratedShimsCopied: false, huskyVersion: '9.1.7', verified: true });
    const commonEntries = fs.readdirSync(value.common).sort();
    const registryEntries = fs.readdirSync(value.predecessor.journal.registry.path).sort();
    const plan = await planned(value);
    expect(plan.predecessor.operationId).toBe(value.predecessorId);
    expect(plan.nativeProof).toEqual(value.proof.proof);
    expect(fs.readdirSync(value.common).sort()).toEqual(commonEntries);
    expect(fs.readdirSync(value.predecessor.journal.registry.path).sort()).toEqual(registryEntries);
    expect(fs.existsSync(path.join(value.predecessor.journal.registry.path, 'push-recovery-v1'))).toBe(false);
    expect(fs.readFileSync(value.operationPath)).toEqual(value.before.operation);
    expect(fs.readFileSync(value.locatorPath)).toEqual(value.before.locator);
    expect(fs.readFileSync(value.reservationPath)).toEqual(value.before.reservation);
    expect(value.predecessorEvidenceUnchanged()).toBe(true);
    expect(value.oldRefsUnchanged()).toBe(true);
    expect(value.planningRequests.every(endpoint => endpoint === 'user' || endpoint === `repos/${plan.successor.pin.repo}` ||
      endpoint.endsWith('/git/ref/heads/master') || endpoint.endsWith('/git/ref/heads/recovery-candidate'))).toBe(true);
    expect(value.planningRequests.some(endpoint => endpoint.includes('/commits/'))).toBe(false);
    expect(value.attempts()).toEqual([]);

    const barrier = await value.createBarrier();
    expectOwnedShortSocketPaths(value, [barrier]);
    barriers.add(barrier);
    value.attachBarrier(barrier);
    let pending;
    try {
      pending = value.recover();
      let event;
      try { event = await barrier.wait(); }
      catch (error) {
        emitFailedNativeObservation(value);
        throw new Error(`${error.message} bounded recovery=${JSON.stringify(
          boundedRecoveryFailure(value, plan.intentId, plan.successor.pin.head))}`);
      }
      expect(event.kind).toBe('push');
      const pushArgs = event.args;
      expect(pushArgs).toContain('--no-force');
      expect(pushArgs).toContain('--no-mirror');
      expect(pushArgs).toContain('--no-follow-tags');
      expect(pushArgs.filter(arg => arg.endsWith(':refs/heads/recovery-candidate')))
        .toEqual([`${plan.successor.pin.head}:refs/heads/recovery-candidate`]);
      expect(value.attempts()).toHaveLength(1);
      expect(value.executedPush()).toBeNull();
      expect(value.destination()).toBe('0'.repeat(plan.successor.pin.head.length));
      const prepared = value.history(plan.intentId);
      expect(prepared.successor.phases.map(phase => phase.phase)).toContain('intent');
      expect(prepared.successor.outcome).toBeNull();
      expect(prepared.reservation.operationId).toBe(prepared.successor.operationId);
      expect(value.predecessorEvidenceUnchanged()).toBe(true);
      expect(value.oldRefsUnchanged()).toBe(true);
      const { verifyTransferredPushTermination } = require(path.join(value.checkout,
        'scripts/delivery/source-supervision-evidence'));
      expect(verifyTransferredPushTermination({ cwd: value.checkout, intentId: plan.intentId,
        successorOperationId: prepared.successor.operationId })).toEqual(plan.nativeProof);

      barrier.release();
      const result = await pending;
      expect(result).toMatchObject({ exitCode: 0, result: { ok: true, outcome: 'verified', lockState: 'released',
        recovery: { approvalConsumed: true, recoveryState: 'verified-released', lockState: 'released' } } });
      expect(value.attempts()).toHaveLength(1);
      expect(value.executedPush().args).toEqual(pushArgs);
      expect(value.destination()).toBe(plan.successor.pin.head);
      expect(value.predecessorEvidenceUnchanged()).toBe(true);
      expect(value.oldRefsUnchanged()).toBe(true);

      const history = value.history(plan.intentId);
      expect(history.successor.operationId).toBe(result.result.operationId);
      expect(history.successor.phases.map(phase => phase.phase)).toEqual(
        expect.arrayContaining(['intent', 'response', 'verification', 'terminal']));
      expect(history.successor.outcome).toBe('verified');
      expect(history.handoff).toMatchObject({ predecessorEffect: 'unknown', attribution: 'unproven' });
      expect(history.reservation).toBeNull();
      const witness = JSON.parse(fs.readFileSync(path.join(value.outer, 'hook-witness.json'), 'utf8'));
      expect(witness).toMatchObject({ operationId: history.successor.operationId,
        requestIdentity: history.successor.requestIdentity, destination: `${plan.successor.pin.repo}:refs/heads/recovery-candidate`,
        head: plan.successor.pin.head, tree: plan.successor.pin.tree, baseOid: plan.successor.pin.baseOid,
        runId: plan.successor.acceptance.runId, fingerprint: plan.successor.acceptance.fingerprint });
      expect(witness.checksum).toMatch(/^[a-f0-9]{64}$/);
      expect(fs.readdirSync(path.join(value.checkout, '.git/source-hook-runtime'))).toHaveLength(0);

      const replay = await value.recover();
      expect(replay.exitCode).not.toBe(0);
      expect(value.attempts()).toHaveLength(1);
      expect(value.destination()).toBe(plan.successor.pin.head);
    } finally {
      barrier.abort();
      await barrier.close();
      barriers.delete(barrier);
      if (pending) await pending.catch(() => {});
    }
  });

  test('an in-flight second worker refuses after reservation transfer', async () => {
    const value = await fixture(), plan = await planned(value), barrier = await value.createBarrier();
    expectOwnedShortSocketPaths(value, [barrier]);
    barriers.add(barrier);
    value.attachBarrier(barrier);
    const winner = value.recover();
    let contender;
    try {
      let effect;
      try { effect = await barrier.wait(); }
      catch (error) {
        emitFailedNativeObservation(value);
        throw new Error(`${error.message} worker status=${JSON.stringify(value.workerStatus())}; native verifier=${JSON.stringify(
          value.nativeFailureDiagnostics())}`);
      }
      expect(effect.kind).toBe('push');
      expect(value.attempts()).toHaveLength(1);
      const history = value.history(plan.intentId);
      expect(history.claim.operationId).toBe(history.successor.operationId);
      expect(history.successor.phases.map(phase => phase.phase)).toContain('intent');
      expect(value.predecessorEvidenceUnchanged()).toBe(true);
      contender = value.recover();
      expect((await contender).exitCode).not.toBe(0);
      expect(value.attempts()).toHaveLength(1);
      barrier.release();
      expect((await winner).exitCode).toBe(0);
      expect(value.destination()).toBe(plan.successor.pin.head);
      expect(value.attempts()).toHaveLength(1);
    } finally {
      barrier.abort(); await barrier.close(); barriers.delete(barrier);
      if (contender) await contender.catch(() => {});
      await winner.catch(() => {});
    }
  });

  test('two supervised workers pause after the same authentic before-guard predecessor proof', async () => {
    const value = await fixture(), plan = await planned(value);
    expect(plan.predecessor.operationId).toBe(value.predecessorId);
    const authorization = await value.createAuthorizationBarrier();
    const effect = await value.createBarrier();
    expectOwnedShortSocketPaths(value, [authorization, effect]);
    barriers.add(authorization); barriers.add(effect);
    value.attachAuthorizationBarrier(authorization); value.attachBarrier(effect);
    const workers = [value.recover(), value.recover()];
    const workersDone = Promise.all(workers);
    try {
      // The synthetic identity GET occurs inside each real before-guard check, after native
      // predecessor verification but before the allocation guard or transfer.
      let readers;
      try { readers = await authorization.wait(); }
      catch (error) {
        emitFailedNativeObservation(value);
        throw new Error(`${error.message} worker status=${JSON.stringify(value.workerStatus())}; native verifier=${JSON.stringify(
          value.nativeFailureDiagnostics())}`);
      }
      expect(readers).toHaveLength(2);
      expect(readers.every(item => item.kind === 'before-guard-authorization' && item.endpoint === 'user')).toBe(true);
      expect(new Set(readers.map(item => item.pid)).size).toBe(2);
      const bootId = JSON.parse(fs.readFileSync(value.configPath, 'utf8')).bootId;
      const { identity } = require(path.join(value.checkout, 'scripts/local-ci/delivery-supervision'));
      for (const item of readers) {
        const native = JSON.parse(fs.readFileSync(path.join(value.workerRecords, `worker-${item.pid}.json`), 'utf8'));
        expect(native).toMatchObject({ pid: item.pid, parent: process.pid, group: item.pid, bootId });
        expect(identity(item.pid)).toMatchObject({ start: native.start, group: native.group, parent: process.pid });
      }
      expect(value.attempts()).toEqual([]);
      expect(fs.existsSync(path.join(value.predecessor.journal.registry.path, 'push-recovery-v1'))).toBe(false);
      expect(fs.readFileSync(value.reservationPath)).toEqual(value.before.reservation);
      expect(value.predecessorEvidenceUnchanged()).toBe(true);
      expect(value.oldRefsUnchanged()).toBe(true);

      authorization.release();
      let push;
      try { push = await effect.wait(); }
      catch (error) {
        emitFailedNativeObservation(value);
        throw new Error(`No push event after authorization release: ${error.message}; worker status=${
          JSON.stringify(value.workerStatus())}; native verifier=${JSON.stringify(value.nativeFailureDiagnostics())}`);
      }
      expect(push.kind).toBe('push');
      expect(value.attempts()).toHaveLength(1);
      const transferred = value.history(plan.intentId);
      expect(transferred.claim.operationId).toBe(transferred.successor.operationId);
      expect(transferred.reservation.operationId).toBe(transferred.successor.operationId);
      effect.release();
      const results = await workersDone;
      expect(results.filter(result => result.exitCode === 0)).toHaveLength(1);
      expect(results.filter(result => result.exitCode !== 0)).toHaveLength(1);
      expect(value.attempts()).toHaveLength(1);
      expect(value.executedPush()).not.toBeNull();
      expect(value.destination()).toBe(plan.successor.pin.head);
      expect(value.predecessorEvidenceUnchanged()).toBe(true);
      expect(value.oldRefsUnchanged()).toBe(true);
    } finally {
      authorization.abort(); effect.abort();
      await Promise.all([authorization.close(), effect.close()]);
      barriers.delete(authorization); barriers.delete(effect);
      await Promise.allSettled(workers);
    }
  });

  test.each(['approval-substitution', 'destination-preimage-drift', 'predecessor-binding-absent'])
  ('%s independently refuses before claim or destination effects', async refusal => {
    expect.assertions({ 'approval-substitution': 14, 'destination-preimage-drift': 15, 'predecessor-binding-absent': 26 }[refusal]);
    const value = await fixture(), plan = await planned(value), approval = value.writeApproval(plan);
    let nativeAfterMutation;
    if (refusal === 'approval-substitution') value.replaceApproval({ ...approval, planId: 'f'.repeat(64) });
    if (refusal === 'destination-preimage-drift') value.addDestinationCanary(value.oldPin.head);
    if (refusal === 'predecessor-binding-absent') {
      value.removePredecessorBinding();
      nativeAfterMutation = value.nativeEvidenceSnapshot();
      value.observeNativeProof();
      expect(fs.existsSync(path.join(value.nativePath, 'binding.json'))).toBe(false);
    }
    const result = await value.recover();
    expect(result.exitCode).not.toBe(0);
    expect(value.attempts()).toEqual([]);
    if (refusal === 'destination-preimage-drift') expect(value.destination()).toBe(value.oldPin.head);
    if (refusal === 'predecessor-binding-absent') {
      const config = JSON.parse(fs.readFileSync(value.configPath, 'utf8'));
      if (!Number.isSafeInteger(config.nativeCurrentProofCalls)) {
        throw new Error(`Native proof counter is missing; worker status=${JSON.stringify(value.workerStatus())}; native verifier=${
          JSON.stringify(value.nativeFailureDiagnostics())}`);
      }
      expect(config.nativeCurrentProofCalls).toBeGreaterThan(0);
      expect(config.nativeCurrentProofRefusals).toBeGreaterThan(0);
      expect(value.workerStatus()[0].sourceCategory).toBe('local-state');
      expect(value.failureDiagnostics()).toEqual([{ stage: 'predecessor_native_proof', category: 'unknown', name: 'Error', code: 'unknown' }]);
      const native = value.nativeFailureDiagnostics();
      expect(native.captureComplete).toBe(true);
      expect(native.observations).toEqual(expect.arrayContaining([
        expect.objectContaining({ context: 'cli-worker', operation: 'verify-current', outcome: 'threw',
          fence: expect.objectContaining({ function: 'readVerifiedChain', site: 'readVerifiedChain.chain-match', line: 130 }),
          procObservation: null })
      ]));
      const originFiles = fs.readdirSync(value.workerRecords).filter(name => name.endsWith('-failure.json'));
      expect(originFiles).toHaveLength(1);
      const originBytes = fs.readFileSync(path.join(value.workerRecords, originFiles[0]));
      expect(originBytes.length).toBeLessThanOrEqual(1024);
      expect(Object.keys(JSON.parse(originBytes)).sort()).toEqual(['category', 'code', 'name', 'stage']);
      expect(originBytes.toString()).not.toContain(value.outer);
      expect(originBytes.toString()).not.toContain('Source termination evidence unavailable');
      expect(value.nativeEvidenceSnapshot()).toEqual(nativeAfterMutation);
    } else expect(value.predecessorEvidenceUnchanged()).toBe(true);
    expect(fs.readFileSync(value.operationPath)).toEqual(value.before.operation);
    expect(fs.readFileSync(value.locatorPath)).toEqual(value.before.locator);
    expect(fs.readFileSync(value.reservationPath)).toEqual(value.before.reservation);
    expect(value.oldRefsUnchanged()).toBe(true);
    expect(fs.existsSync(path.join(value.predecessor.journal.registry.path, 'push-recovery-v1'))).toBe(false);
  });

  test.each(['consumption', 'persistence', 'rename-before-directory-fsync', 'before-native-binding',
    'native-binding', 'intent-after-persist', 'before-effect', 'effect-before-response',
    'witness-before-postcondition', 'verification-after-persist'])
  ('SIGKILL at %s preserves the exact boundary and prevents replay', async stage => {
    const value = await fixture(), plan = await planned(value), cutFile = value.armCut(stage);
    const pending = value.recover();
    let cut;
    try { cut = await waitForJsonFile(cutFile, { timeoutMs: 20000, message: `Cut ${stage} was not reached.` }); }
      catch (error) {
      emitFailedNativeObservation(value);
      throw new Error(`${error.message} worker status=${JSON.stringify(value.workerStatus())}; origin=${
          JSON.stringify(value.failureDiagnostics())}; recovery=${JSON.stringify(boundedRecoveryFailure(value, plan.intentId,
            plan.successor.pin.head))}`);
    }
    const intentDirectory = path.join(value.predecessor.journal.registry.path, 'push-recovery-v1', plan.intentId);
    const claim = JSON.parse(fs.readFileSync(path.join(intentDirectory, 'claim.json'), 'utf8'));
    expect(cut).toMatchObject({ stage, pid: claim.owner.pid, start: claim.owner.ticks,
      group: claim.owner.pid, parent: process.pid, bootId: claim.owner.boot });
    const supervision = require(path.join(value.checkout, 'scripts/local-ci/delivery-supervision'));
    expect(supervision.identity(cut.pid)).toMatchObject({ start: cut.start, group: cut.group, parent: cut.parent });
    expect(supervision.groupAlive(cut.group)).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(value.workerRecords, `worker-${cut.pid}.json`), 'utf8')))
      .toMatchObject({ pid: cut.pid, start: cut.start, group: cut.group, parent: cut.parent, bootId: cut.bootId });

    const transferred = !['consumption', 'persistence'].includes(stage);
    const attempted = ['before-effect', 'effect-before-response', 'witness-before-postcondition',
      'verification-after-persist'].includes(stage);
    const effected = ['effect-before-response', 'witness-before-postcondition', 'verification-after-persist'].includes(stage);
    const responded = ['witness-before-postcondition', 'verification-after-persist'].includes(stage);
    if (stage === 'rename-before-directory-fsync') {
      expect(cut).toMatchObject({ boundary: 'pre-directory-fsync', ownerOperationId: claim.operationId });
      expect(value.reservation().operationId).toBe(claim.operationId);
    }
    if (!transferred) expect(fs.readFileSync(value.reservationPath)).toEqual(value.before.reservation);
    expect(value.attempts()).toHaveLength(attempted ? 1 : 0);
    expect(Boolean(value.executedPush())).toBe(effected);
    expect(value.destination()).toBe(effected ? plan.successor.pin.head : '0'.repeat(plan.successor.pin.head.length));

    const files = fs.readdirSync(intentDirectory).sort();
    if (stage === 'consumption') expect(files).toEqual(['claim.json']);
    if (stage === 'persistence') expect(files).toEqual(['approval.json', 'claim.json', 'plan.json']);
    if (transferred) {
      expect(files).toEqual(['approval.json', 'claim.json', 'handoff.json', 'plan.json']);
      const history = value.history(plan.intentId), phases = history.successor.phases.map(item => item.phase);
      expect(history.successor.operationId).toBe(claim.operationId);
      expect(history.successor.outcome).toBeNull();
      expect(history.reservation.operationId).toBe(claim.operationId);
      expect(value.reservation().operationId).toBe(claim.operationId);
      const nativeBinding = path.join(value.common, 'delivery-supervision-v1', claim.requestId, 'binding.json');
      expect(fs.existsSync(nativeBinding)).toBe(!['rename-before-directory-fsync', 'before-native-binding'].includes(stage));
      if (['intent-after-persist', 'before-effect', 'effect-before-response', 'witness-before-postcondition',
        'verification-after-persist'].includes(stage)) expect(phases).toContain('intent');
      else expect(phases).not.toContain('intent');
      if (responded) expect(phases).toContain('response');
      else expect(phases).not.toContain('response');
      if (stage === 'verification-after-persist') expect(phases).toContain('verification');
      else expect(phases).not.toContain('verification');
      expect(phases).not.toContain('terminal');
    }
    if (effected) expect(fs.existsSync(path.join(value.outer, 'hook-witness.json'))).toBe(true);
    if (stage === 'effect-before-response') {
      const phases = value.history(plan.intentId).successor.phases.map(item => item.phase);
      expect(phases).toContain('intent');
      expect(phases).not.toContain('response');
    }
    if (stage === 'witness-before-postcondition') {
      const phases = value.history(plan.intentId).successor.phases.map(item => item.phase);
      expect(phases).toContain('response');
      expect(phases).not.toContain('verification');
    }
    if (stage === 'verification-after-persist') {
      const phases = value.history(plan.intentId).successor.phases.map(item => item.phase);
      expect(phases).toEqual(expect.arrayContaining(['intent', 'response', 'verification']));
      expect(phases).not.toContain('terminal');
    }

    // Confirm the exact recorded worker identity immediately before SIGKILL.
    expect(supervision.identity(cut.pid)).toMatchObject({ start: cut.start, group: cut.group, parent: cut.parent });
    process.kill(cut.pid, 'SIGKILL');
    expect((await pending).exitCode).not.toBe(0);
    expect(supervision.groupAlive(cut.group)).toBe(false);
    expect(value.predecessorEvidenceUnchanged()).toBe(true);
    expect(value.oldRefsUnchanged()).toBe(true);

    const config = JSON.parse(fs.readFileSync(value.configPath, 'utf8'));
    config.cutPhase = null; config.cutFile = null; config.barrierSocket = null;
    if (effected) config.destinationSha = plan.successor.pin.head;
    fs.writeFileSync(value.configPath, JSON.stringify(config), { mode: 0o600 });
    const replay = await value.recover();
    expect(replay.exitCode).not.toBe(0);
    expect(value.attempts()).toHaveLength(attempted ? 1 : 0);
    expect(Boolean(value.executedPush())).toBe(effected);
    expect(value.predecessorEvidenceUnchanged()).toBe(true);
    expect(value.oldRefsUnchanged()).toBe(true);
  });

  test('direct autonomous source recover-push --pin executes without a plan or owner approval file', async () => {
    const value = await fixture();
    const result = await value.recoverAutonomous();
    expect(result).toMatchObject({
      exitCode: 0,
      result: {
        ok: true, outcome: 'verified', lockState: 'released', cleanupUncertain: false,
        recovery: {
          mode: 'autonomous', predecessorId: value.predecessorId,
          approvalConsumed: true, recoveryState: 'verified-released', lockState: 'released', cleanupUncertain: false
        }
      }
    });
    expect(value.attempts()).toHaveLength(1);
    expect(value.destination()).toBe(value.pin.head);
    expect(value.predecessorEvidenceUnchanged()).toBe(true);
    expect(value.oldRefsUnchanged()).toBe(true);
    const intentDir = path.join(value.predecessor.journal.registry.path, 'push-recovery-v1', result.result.recovery.intentId);
    expect(fs.readdirSync(intentDir).sort()).toEqual(['claim.json', 'handoff.json', 'plan.json']);
    const history = value.history(result.result.recovery.intentId);
    expect(history.approval).toBeNull();
    expect(history.claim).toMatchObject({ version: 2, mode: 'autonomous' });
    expect(history.plan.expiresAt).toBeNull();
    expect(history.plan.successor.review).toBeNull();
    expect(history.successor.outcome).toBe('verified');
    expect(history.reservation).toBeNull();
  });

  test('seamless source push --pin autonomously recovers from a verified terminated ambiguous push', async () => {
    const value = await fixture();
    const result = await value.pushSeamless();
    expect(result).toMatchObject({
      exitCode: 0,
      result: {
        ok: true, pushed: true, upToDate: false, mutated: true,
        outcome: 'verified', lockState: 'released',
        recovery: {
          mode: 'autonomous', predecessorId: value.predecessorId,
          approvalConsumed: true, recoveryState: 'verified-released', lockState: 'released'
        }
      }
    });
    expect(value.attempts()).toHaveLength(1);
    expect(value.destination()).toBe(value.pin.head);
    expect(value.predecessorEvidenceUnchanged()).toBe(true);
    expect(value.oldRefsUnchanged()).toBe(true);
    const history = value.history(result.result.recovery.intentId);
    expect(history.approval).toBeNull();
    expect(history.claim).toMatchObject({ version: 2, mode: 'autonomous' });
    expect(history.reservation).toBeNull();
  });

  test('autonomous source recover-push refuses a divergent remote destination commit before claim or transfer', async () => {
    const value = await fixture();
    value.addDestinationCanary(value.oldPin.head);
    const result = await value.recoverAutonomous();
    expect(result.exitCode).not.toBe(0);
    expect(value.attempts()).toEqual([]);
    expect(value.destination()).toBe(value.oldPin.head);
    expect(fs.existsSync(path.join(value.predecessor.journal.registry.path, 'push-recovery-v1'))).toBe(false);
    expect(value.predecessorEvidenceUnchanged()).toBe(true);
    expect(value.oldRefsUnchanged()).toBe(true);
  });
});
