'use strict';

const { EventEmitter } = require('events');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runDelivery: runPublicDelivery } = require('../scripts/delivery/cli');
const { sourceFactory } = require('../scripts/delivery/cli-process');
const { installWorker } = require('../scripts/delivery/cli-worker');
const { privateFileIdentity } = require('../scripts/delivery/cli-inputs');
const { POLICY } = require('../scripts/local-ci/delivery-supervision');

const runDelivery = (args, deps = {}) => runPublicDelivery(args, { env: {}, ...deps });
let directories = [];
function privateDirectory() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'recovery-cli-'));
  fs.chmodSync(directory, 0o700); directories.push(directory); return directory;
}
function privateFile(directory, name, value) {
  const file = path.join(directory, name);
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
  return file;
}
afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
  jest.useRealTimers();
});

describe('source push recovery CLI contracts', () => {
  test('maps recovery-plan to the unsupervised planner and returns only its safe summary', async () => {
    const directory = privateDirectory();
    const pinValue = { repo: 'owner/repo', head: 'a'.repeat(40), tree: 'b'.repeat(40), branch: 'topic',
      base: 'master', baseOid: 'c'.repeat(40) };
    const pin = privateFile(directory, 'pin.json', pinValue);
    const artifact = { version: 1, policy: 'local-independent-v1', status: 'terminal', disposition: 'approve',
      report: 'Reviewed the exact recovery candidate.', repo: pinValue.repo, head: pinValue.head, tree: pinValue.tree,
      baseOid: pinValue.baseOid, fingerprint: 'd'.repeat(64), runId: 'accepted-run',
      reviewerIdentity: 'reviewer', reviewerSession: 'reviewer-session', operatorIdentity: 'owner',
      operatorSession: 'owner-session', authorIdentity: 'author', authorSession: 'author-session' };
    const artifactBytes = Buffer.from(JSON.stringify(artifact));
    const artifactPath = privateFile(directory, 'terminal-review.json', artifactBytes.toString());
    const review = privateFile(directory, 'review.json', { artifactPath,
      artifactSha256: crypto.createHash('sha256').update(artifactBytes).digest('hex'),
      reviewerIdentity: 'reviewer', reviewerSession: 'reviewer-session',
      operatorSession: 'owner-session', authorSession: 'author-session' });
    const output = path.join(directory, 'plan.json');
    const recoveryPlan = jest.fn(async options => {
      expect(options).toMatchObject({ pinPath: pin, localReviewPath: review, output });
      expect(options).toHaveProperty('pinInput.sha256', privateFileIdentity(pin, 65536).sha256);
      return { ok: true, planId: 'a'.repeat(64), intentId: 'b'.repeat(32), expiresAt: null,
        authority: false, approvalRequired: false, journalReadOnly: true, planPath: '/private/plan', secret: 'must-not-escape' };
    });
    const createSourceDelivery = jest.fn(() => ({ recoveryPlan }));
    const result = await runDelivery(['source', 'recovery-plan', '--operation-id', 'c'.repeat(32), '--pin', pin,
      '--local-review', review, '--output', output], { createSourceDelivery });
    expect(result).toEqual({ exitCode: 0, result: { ok: true, planId: 'a'.repeat(64), intentId: 'b'.repeat(32),
      expiresAt: null, authority: false, approvalRequired: false, journalReadOnly: true } });
    expect(createSourceDelivery).toHaveBeenCalledTimes(1);
    expect(recoveryPlan).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).not.toContain('private');
    expect(JSON.stringify(result)).not.toContain('must-not-escape');
  });

  test('supports autonomous source recover-push with --pin directly without --plan or --owner-approval', async () => {
    const directory = privateDirectory();
    const pinValue = { repo: 'owner/repo', head: 'a'.repeat(40), tree: 'b'.repeat(40), branch: 'topic',
      base: 'master', baseOid: 'c'.repeat(40) };
    const pin = privateFile(directory, 'pin.json', pinValue);
    const recoverPush = jest.fn(async options => {
      expect(options.pinPath).toBe(pin);
      expect(options.planPath).toBeUndefined();
      expect(options.approvalPath).toBeUndefined();
      expect(options.pinInput.sha256).toBe(privateFileIdentity(pin, 65536).sha256);
      return { ok: true, operationId: 'd'.repeat(32), pushed: true, mutated: true,
        outcome: 'verified', lockState: 'released', cleanupUncertain: false,
        recovery: { mode: 'autonomous', intentId: 'e'.repeat(32), planId: 'f'.repeat(64), predecessorId: '1'.repeat(32),
          successorId: 'd'.repeat(32), approvalConsumed: true, recoveryState: 'verified-released',
          lockState: 'released', cleanupUncertain: false, secret: 'must-not-escape' } };
    });
    const result = await runDelivery(['source', 'recover-push', '--pin', pin], {
      createSourceDelivery: jest.fn(() => ({ recoverPush }))
    });
    expect(result).toEqual({ exitCode: 0, result: { ok: true, operationId: 'd'.repeat(32), outcome: 'verified',
      lockState: 'released', cleanupUncertain: false, recovery: { mode: 'autonomous', intentId: 'e'.repeat(32),
        planId: 'f'.repeat(64), predecessorId: '1'.repeat(32), successorId: 'd'.repeat(32), approvalConsumed: true,
        recoveryState: 'verified-released', lockState: 'released', cleanupUncertain: false } } });
    expect(JSON.stringify(result)).not.toContain('must-not-escape');
  });

  test('supports autonomous source recover-push --plan without --owner-approval and source recovery-plan without --local-review', async () => {
    const directory = privateDirectory();
    const pinValue = { repo: 'owner/repo', head: 'a'.repeat(40), tree: 'b'.repeat(40), branch: 'topic',
      base: 'master', baseOid: 'c'.repeat(40) };
    const pin = privateFile(directory, 'pin.json', pinValue);
    const plan = privateFile(directory, 'plan.json', '{"kind":"source-push-recovery-plan"}');
    const output = path.join(directory, 'out-plan.json');
    const recoveryPlan = jest.fn(async options => {
      expect(options.localReviewPath).toBeUndefined();
      return { ok: true, planId: 'a'.repeat(64), intentId: 'b'.repeat(32), expiresAt: null,
        authority: false, approvalRequired: false, journalReadOnly: true };
    });
    const recoverPush = jest.fn(async options => {
      expect(options.planPath).toBe(plan);
      expect(options.approvalPath).toBeUndefined();
      return { ok: true, operationId: 'd'.repeat(32), pushed: true, mutated: true,
        outcome: 'verified', lockState: 'released', cleanupUncertain: false,
        recovery: { mode: 'autonomous', intentId: 'e'.repeat(32), planId: 'f'.repeat(64), predecessorId: '1'.repeat(32),
          successorId: 'd'.repeat(32), approvalConsumed: true, recoveryState: 'verified-released',
          lockState: 'released', cleanupUncertain: false } };
    });
    const planned = await runDelivery(['source', 'recovery-plan', '--operation-id', 'c'.repeat(32),
      '--pin', pin, '--output', output], { createSourceDelivery: jest.fn(() => ({ recoveryPlan })) });
    expect(planned.exitCode).toBe(0);
    const recovered = await runDelivery(['source', 'recover-push', '--plan', plan], {
      createSourceDelivery: jest.fn(() => ({ recoverPush }))
    });
    expect(recovered.exitCode).toBe(0);
    expect(recovered.result.recovery.mode).toBe('autonomous');
  });

  test('maps recover-push explicitly and allowlists safe lifecycle projection', async () => {
    const directory = privateDirectory(), plan = privateFile(directory, 'plan.json', '{"raw":"secret"}');
    const approval = privateFile(directory, 'owner-approval.json', '{"approval":"secret"}');
    const recoverPush = jest.fn(async options => {
      expect(options.planPath).toBe(plan); expect(options.approvalPath).toBe(approval);
      return { ok: true, operationId: 'd'.repeat(32), pushed: true, mutated: true,
        outcome: 'verified', lockState: 'released', cleanupUncertain: false,
        recovery: { intentId: 'e'.repeat(32), planId: 'f'.repeat(64), predecessorId: '1'.repeat(32), successorId: 'd'.repeat(32),
          approvalConsumed: true, recoveryState: 'verified-released', lockState: 'released', cleanupUncertain: false,
          rawPlan: 'secret path', approval: { token: 'secret' } }, planPath: '/not-public' };
    });
    const result = await runDelivery(['source', 'recover-push', '--plan', plan, '--owner-approval', approval], {
      createSourceDelivery: jest.fn(() => ({ recoverPush }))
    });
    expect(result).toEqual({ exitCode: 0, result: { ok: true, operationId: 'd'.repeat(32), outcome: 'verified',
      lockState: 'released', cleanupUncertain: false, recovery: { intentId: 'e'.repeat(32), planId: 'f'.repeat(64),
        predecessorId: '1'.repeat(32), successorId: 'd'.repeat(32), approvalConsumed: true,
        recoveryState: 'verified-released', lockState: 'released', cleanupUncertain: false } } });
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(JSON.stringify(result)).not.toContain('/not-public');
  });

  test.each([
    ['source', 'recovery-plan', '--operation-id', 'a'.repeat(32), '--pin', '/private/pin', '--local-review', '/private/review', '--output', '/private/out', '--state-dir', '/tmp/state'],
    ['source', 'recover-push'],
    ['source', 'recover-push', '--plan', '/private/plan', '--pin', '/private/pin'],
    ['source', 'recover-push', '--pin', '/private/pin', '--owner-approval', '/private/approval'],
    ['source', 'recover-push', '--plan', '/private/plan', '--owner-approval', '/private/approval', '--after-operation', 'b'.repeat(32)],
    ['source', 'recover-push', '--plan', '/private/plan', '--owner-approval', '/private/approval', '--admin-evidence', 'a'.repeat(64)],
    ['source', 'recover-push', '--plan', '/private/plan', '--owner-approval', '/private/approval', '--force'],
    ['source', 'recover-push', '--pin', '/private/pin', '--after-operation', 'b'.repeat(32)],
    ['source', 'recover-push', '--pin', '/private/pin', '--state-dir', '/tmp/state']
  ])('rejects unsupported recovery flags before source construction: %j', async (...args) => {
    const createSourceDelivery = jest.fn();
    expect((await runDelivery(args, { createSourceDelivery })).exitCode).toBe(2);
    expect(createSourceDelivery).not.toHaveBeenCalled();
  });

  test('refuses HUSKY=0 for recovery execution and rejects cross-checkout cwd', async () => {
    const directory = privateDirectory(), plan = privateFile(directory, 'plan.json', '{}');
    const approval = privateFile(directory, 'approval.json', '{}');
    const createSourceDelivery = jest.fn();
    const disabled = await runPublicDelivery(['source', 'recover-push', '--plan', plan, '--owner-approval', approval],
      { env: { HUSKY: '0' }, createSourceDelivery });
    expect(disabled.exitCode).toBe(2);
    const outside = await runDelivery(['source', 'recovery-plan', '--cwd', directory, '--operation-id', 'a'.repeat(32),
      '--pin', plan, '--local-review', approval, '--output', path.join(directory, 'out')], { createSourceDelivery });
    expect(outside.exitCode).toBe(2);
    expect(createSourceDelivery).not.toHaveBeenCalled();
  });

  test('sourceFactory keeps planning off the worker/supervision path', async () => {
    const fork = jest.fn();
    const source = sourceFactory({ cwd: process.cwd() }, { fork });
    const result = await source.recoveryPlan({ operationId: 'not-an-id' });
    expect(result.ok).toBe(false);
    expect(fork).not.toHaveBeenCalled();
  });

  test('recoverPush uses the fixed supervised IPC mutation frame without state or effect overrides', async () => {
    const directory = privateDirectory(), planPath = privateFile(directory, 'plan.json', '{}');
    const approvalPath = privateFile(directory, 'approval.json', '{}');
    const planInput = privateFileIdentity(planPath, 262144), approvalInput = privateFileIdentity(approvalPath, 16384);
    const child = new EventEmitter(); child.send = jest.fn(); child.pid = 91001;
    const evidence = { onObservation: jest.fn(), bindOperation: jest.fn() };
    const supervision = { control: { socket: '/private/socket', token: 'c'.repeat(64) },
      terminate: jest.fn(async () => ({ cleanup: 'confirmed' })), close: jest.fn(async () => {}) };
    const source = sourceFactory({ cwd: process.cwd() }, { fork: jest.fn(() => child),
      createSourceSupervisionEvidence: jest.fn(() => evidence), createSupervision: async () => supervision });
    const pending = source.recoverPush({ planPath, planInput, approvalPath, approvalInput });
    await Promise.resolve();
    const start = child.send.mock.calls[0][0];
    expect(start.method).toBe('recoverPush');
    expect(start.options).toEqual({ cwd: process.cwd(), planPath, planInput, approvalPath, approvalInput });
    child.emit('message', { version: 1, requestId: start.requestId, type: 'ready' });
    child.emit('message', { version: 1, requestId: start.requestId, type: 'result', value: { ok: false } });
    child.emit('close', 1, null);
    expect(await pending).toMatchObject({ ok: false });
    expect(evidence.bindOperation).not.toHaveBeenCalled();
  });

  test('worker refuses recovery IPC options outside its exact allowlist before connecting', async () => {
    jest.useFakeTimers();
    const channel = new EventEmitter(); channel.connected = true; channel.send = jest.fn();
    channel.disconnect = jest.fn(() => { channel.connected = false; channel.emit('disconnect'); });
    const connectSupervision = jest.fn();
    const worker = installWorker(channel, { connectSupervision });
    channel.emit('message', { version: 1, requestId: 'a'.repeat(32), type: 'start', action: 'source', method: 'recoverPush',
      control: {}, options: { cwd: process.cwd(), planPath: '/tmp/plan', approvalPath: '/tmp/approval',
        planInput: {}, approvalInput: {}, stateDir: '/tmp/forbidden' } });
    expect(connectSupervision).not.toHaveBeenCalled();
    jest.advanceTimersByTime(POLICY.startupMs + 1);
    worker.abort();
  });

  test('worker accepts autonomous direct pin recovery IPC frame and rejects mixed pin+plan frames', async () => {
    const directory = privateDirectory();
    const pinPath = privateFile(directory, 'pin.json', '{"repo":"owner/repo"}');
    const pinInput = privateFileIdentity(pinPath, 65536);
    const channel = new EventEmitter(); channel.connected = true; channel.send = jest.fn();
    channel.disconnect = jest.fn(() => { channel.connected = false; channel.emit('disconnect'); });
    const recoverPush = jest.fn(async options => {
      expect(options).toEqual({ pinPath, pinInput });
      return { ok: true, operationId: 'a'.repeat(32) };
    });
    const supervision = { signal: new AbortController().signal, run: fn => fn(), close: jest.fn() };
    const worker = installWorker(channel, {
      connectSupervision: jest.fn(async () => supervision),
      createSourceDelivery: jest.fn(() => ({ recoverPush }))
    });
    channel.emit('message', { version: 1, requestId: 'a'.repeat(32), type: 'start', action: 'source', method: 'recoverPush',
      control: {}, options: { cwd: process.cwd(), pinPath, pinInput } });
    await new Promise(resolve => setImmediate(resolve));
    expect(recoverPush).toHaveBeenCalledTimes(1);
    worker.abort();
  });
});
