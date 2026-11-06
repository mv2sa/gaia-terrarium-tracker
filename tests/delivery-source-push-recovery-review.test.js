'use strict';

const fs = require('fs');
const path = require('path');
const { createTransitionFixture } = require('./helpers/source-push-recovery-transition-fixture');
const { createSourceAcceptance } = require('../scripts/delivery/source-acceptance');
const { createSourceLifecycle } = require('../scripts/delivery/source-lifecycle');
const { safeResult } = require('../scripts/delivery/cli-results');
const { readOnlyReceiptStore, reusableReceipt, bootId } = require('../scripts/local-ci/gate-receipt');
const { git } = require('../scripts/local-ci/candidate-inputs');
const { createSourcePushRecoveryOrchestrationFixture } = require('./helpers/source-push-recovery-orchestration-fixture');

let fixtures = [];
function journalFixture() {
  const value = createTransitionFixture(); fixtures.push(value); return value;
}
function recoveryInput(value, execution) {
  return { plan: value.boundPlan, approval: value.boundApproval, execution,
    authorize: value.authorizationFor(execution), verifyCurrent: value.verifyCurrent,
    verifyTransferred: value.verifyTransferred, signal: new AbortController().signal };
}
async function verifiedRecoveryHandle(value) {
  const execution = value.execution();
  const handle = await value.journal.beginPushRecovery(recoveryInput(value, execution));
  await handle.intent({}); handle.response({}); handle.verification({}); handle.finish('verified');
  return { handle, execution };
}
function lockPaths(value, operationId) {
  const registry = value.plan.journal.registry.path, lock = path.join(registry, `${value.plan.journal.scopeId}.lock`);
  return { registry, lock, owner: path.join(lock, 'owner.json'), cleanup: path.join(registry, `${operationId}.cleanup`) };
}

afterEach(() => {
  jest.restoreAllMocks();
  for (const value of fixtures.splice(0)) value.cleanup();
});

describe('source push recovery review corrections', () => {
  test.each([
    ['owner-unlink', 'owner-present'],
    ['lock-rmdir', 'empty-lock'],
    ['registry-fsync', 'lock-removed'],
    ['released-cleanup-receipt', 'lock-removed']
  ])('verified-only close reports uncertain release at %s and preserves physical evidence', async (fault, physical) => {
    const value = journalFixture(), { handle } = await verifiedRecoveryHandle(value), paths = lockPaths(value, handle.operationId);
    if (fault === 'owner-unlink') {
      const unlink = fs.unlinkSync.bind(fs);
      jest.spyOn(fs, 'unlinkSync').mockImplementation((file, ...args) => {
        if (path.resolve(file) === paths.owner) throw Object.assign(new Error('injected unlink fault'), { code: 'EIO' });
        return unlink(file, ...args);
      });
    } else if (fault === 'lock-rmdir') {
      const rmdir = fs.rmdirSync.bind(fs);
      jest.spyOn(fs, 'rmdirSync').mockImplementation((directory, ...args) => {
        if (path.resolve(directory) === paths.lock) throw Object.assign(new Error('injected rmdir fault'), { code: 'EIO' });
        return rmdir(directory, ...args);
      });
    } else if (fault === 'registry-fsync') {
      const opened = new Map(), open = fs.openSync.bind(fs), fsync = fs.fsyncSync.bind(fs), rmdir = fs.rmdirSync.bind(fs);
      let lockRemoved = false;
      jest.spyOn(fs, 'openSync').mockImplementation((target, ...args) => {
        const descriptor = open(target, ...args); opened.set(descriptor, path.resolve(String(target))); return descriptor;
      });
      jest.spyOn(fs, 'rmdirSync').mockImplementation((directory, ...args) => {
        const result = rmdir(directory, ...args);
        if (path.resolve(directory) === paths.lock) lockRemoved = true;
        return result;
      });
      jest.spyOn(fs, 'fsyncSync').mockImplementation(descriptor => {
        if (lockRemoved && opened.get(descriptor) === paths.registry) throw Object.assign(new Error('injected registry fsync fault'), { code: 'EIO' });
        return fsync(descriptor);
      });
    } else {
      const rename = fs.renameSync.bind(fs); let cleanupRenames = 0;
      jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (path.resolve(to) === paths.cleanup && ++cleanupRenames === 2) {
          throw Object.assign(new Error('injected cleanup receipt fault'), { code: 'EIO' });
        }
        return rename(from, to);
      });
    }

    let thrown;
    try { handle.close(); } catch (error) { thrown = error; }
    expect(thrown).toMatchObject({ code: 'SOURCE_PUSH_RECOVERY_REFUSED', recovery: {
      recoveryState: 'verified-current', lockState: 'uncertain', cleanupUncertain: true } });
    expect(handle.recovery).toMatchObject({ lockState: 'uncertain', cleanupUncertain: true });
    expect(fs.readFileSync(paths.cleanup, 'utf8')).toContain('started');
    if (physical === 'owner-present') {
      expect(fs.existsSync(paths.owner)).toBe(true); expect(fs.existsSync(paths.lock)).toBe(true);
    } else if (physical === 'empty-lock') {
      expect(fs.existsSync(paths.owner)).toBe(false); expect(fs.existsSync(paths.lock)).toBe(true);
    } else {
      expect(fs.existsSync(paths.owner)).toBe(false); expect(fs.existsSync(paths.lock)).toBe(false);
    }
    const publicFailure = safeResult({ ok: false, operationId: thrown.recovery.successorId, outcome: 'verified',
      lockState: thrown.recovery.lockState, cleanupUncertain: thrown.recovery.cleanupUncertain, recovery: thrown.recovery }, 'source recover-push');
    expect(publicFailure).toMatchObject({ ok: false, lockState: 'uncertain', cleanupUncertain: true,
      recovery: { lockState: 'uncertain', cleanupUncertain: true, recoveryState: 'verified-current' } });
    expect(publicFailure.lockState).not.toBe('released');
  });

  test('lifecycle and public projection keep close errors uncertain rather than treating cleanup fallback as release', async () => {
    const recovery = { intentId: 'b'.repeat(32), planId: 'c'.repeat(64),
      predecessorId: 'd'.repeat(32), successorId: 'a'.repeat(32), approvalConsumed: true,
      recoveryState: 'verified-current', lockState: 'successor-current', cleanupUncertain: false };
    const record = { operationId: null, owner: {}, outcome: null, phases: [{ phase: 'authorized' }] };
    const handle = { get operationId() { return record.operationId; }, read: () => record,
      intent: () => { record.phases.push({ phase: 'intent' }); }, response() { record.phases.push({ phase: 'response' }); },
      verification() { record.phases.push({ phase: 'verification' }); }, finish(value) { record.outcome = value; },
      get recovery() { return recovery; }, close() { throw Object.assign(new Error('release uncertain'), { cleanupUncertain: true }); } };
    const journal = { beginPushRecovery: async ({ execution }) => { record.operationId = execution.operationId; return handle; },
      read: () => record, status: () => [] };
    const lifecycle = createSourceLifecycle({ cwd: '/checkout', disk: fs, deps: {
      createSourceJournalImpl: () => journal,
      onOperationBinding: async () => {}
    }, readRemote: async () => {}, signal: () => undefined });
    const identity = { runId: 'full-run', fingerprint: 'e'.repeat(64) };
    const result = await lifecycle.run({ kind: 'push', pin: { repo: 'owner/repo', head: 'a'.repeat(40), tree: 'b'.repeat(40),
      branch: 'topic', base: 'master', baseOid: 'c'.repeat(40) }, method: 'PUSH', destination: 'owner/repo:refs/heads/topic',
      checked: { acceptanceIdentity: identity, reviewIdentity: {} }, precheck: async () => ({ acceptanceIdentity: identity,
        reviewIdentity: {} }), recovery: { plan: {}, approval: {}, verifyCurrent() {}, verifyTransferred() {} },
      beforeIntent: async () => {}, effect: async () => ({}), responseMetadata: () => ({}),
      postcheck: async () => ({ verified: true, result: { ok: true, pushed: true, mutated: true } }) });
    expect(result).toMatchObject({ ok: true, operationId: expect.stringMatching(/^[a-f0-9]{32}$/), outcome: 'verified',
      lockState: 'uncertain', cleanupUncertain: true, releaseHandoffBlocked: true,
      recovery: { lockState: 'uncertain', cleanupUncertain: true, recoveryState: 'verified-current' } });
    expect(safeResult(result, 'source recover-push')).toMatchObject({ ok: false, code: 'DELIVERY_OPERATION_REFUSED',
      lockState: 'uncertain', cleanupUncertain: true, recovery: { lockState: 'uncertain', cleanupUncertain: true } });
  });

  test('read-only full-gate receipt acceptance refuses missing or unsafe storage without creating it', async () => {
    const value = createSourcePushRecoveryOrchestrationFixture(); fixtures.push(value); value.enter();
    const gitDir = git(value.cwd, ['rev-parse', '--absolute-git-dir']).trim();
    const directory = path.join(gitDir, 'ex02-full-gate'), before = fs.readdirSync(gitDir).sort();
    const accept = createSourceAcceptance({ cwd: value.cwd, captureCandidate: () => value.candidate,
      receiptStore: readOnlyReceiptStore, reusableReceipt, now: Date.now, bootId, commands: ['synthetic-full-command'],
      fsImpl: fs, fail(category) { throw Object.assign(new Error('receipt refused'), { sourceCategory: category }); } });
    expect(readOnlyReceiptStore(value.cwd).read()).toBeNull();
    expect(() => accept(value.candidate)).toThrow(expect.objectContaining({ sourceCategory: 'receipt' }));
    expect(fs.existsSync(directory)).toBe(false);
    expect(fs.readdirSync(gitDir).sort()).toEqual(before);

    const orchestration = value.orchestration(undefined, { acceptance: candidate => accept(candidate) });
    await expect(orchestration.recoveryPlan(value.planOptions())).rejects.toMatchObject({ sourceCategory: 'receipt' });
    expect(fs.existsSync(directory)).toBe(false);
    expect(fs.existsSync(value.outputPath)).toBe(false);
    expect(fs.readdirSync(gitDir).sort()).toEqual(before);

    const target = path.join(value.parent, 'unsafe-gate-target'); fs.mkdirSync(target, { mode: 0o700 });
    fs.symlinkSync(target, directory);
    expect(readOnlyReceiptStore(value.cwd).read()).toBeNull();
    expect(() => accept(value.candidate)).toThrow(expect.objectContaining({ sourceCategory: 'receipt' }));
    await expect(value.orchestration(undefined, { acceptance: candidate => accept(candidate) })
      .recoveryPlan(value.planOptions())).rejects.toMatchObject({ sourceCategory: 'receipt' });
    expect(fs.readdirSync(target)).toEqual([]);
  });

});
