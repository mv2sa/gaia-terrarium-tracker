'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { execFileSync } = require('child_process');
const { createFixtureRequests, startNativeProofFixture } = require('./helpers/source-push-recovery-native-proof-fixture');
const { groupAlive, identity } = require('../scripts/local-ci/delivery-supervision');
const native = require('../scripts/local-ci/delivery-supervision');
const { verifyCurrentPushTermination } = require('../scripts/delivery/source-supervision-evidence');

jest.setTimeout(15000);

const pin = { repo: 'owner/repo', head: 'a'.repeat(40), tree: 'b'.repeat(40), branch: 'fixture',
  base: 'master', baseOid: 'c'.repeat(40) };
const acceptance = { runId: 'fixture-run', fingerprint: 'f'.repeat(64), candidateTree: pin.tree, comparisonBase: pin.baseOid };
let root, fixture;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-proof-lifecycle-'));
  fs.chmodSync(root, 0o700);
  execFileSync('/usr/bin/git', ['init', '-q'], { cwd: root });
  fs.chmodSync(path.join(root, '.git'), 0o700);
});

afterEach(async () => {
  jest.restoreAllMocks();
  jest.useRealTimers();
  if (fixture) await fixture.dispose();
  fixture = undefined;
  fs.rmSync(root, { recursive: true });
});

function start(options = {}) {
  return startNativeProofFixture({ root, requestId: '1'.repeat(32), pin, acceptance, ...options }).catch(error => {
    fixture = error.fixture;
    throw error;
  });
}

function fakeChild(fail = false) {
  const child = new EventEmitter();
  child.send = jest.fn(({ phase }) => queueMicrotask(() => child.emit('message', fail ? { phase: 'failed' }
    : phase === 'terminate' ? { phase: 'terminal', cleanup: 'unknown' } : { phase: 'closed' })));
  return child;
}

async function observeGroupGone(pid) {
  const deadline = Date.now() + native.POLICY.killMs;
  while (groupAlive(pid)) {
    if (Date.now() >= deadline) throw new Error('Owned regression group did not settle.');
    await new Promise(resolve => setImmediate(resolve));
  }
}

test('concurrent and repeated requests share their exact promise and unchanged unknown result', async () => {
  const child = fakeChild(), requests = createFixtureRequests(child);
  const terminal = requests.terminate();
  expect(requests.terminate()).toBe(terminal);
  expect(await terminal).toEqual({ phase: 'terminal', cleanup: 'unknown' });
  expect(requests.terminate()).toBe(terminal);
  const closed = requests.close();
  expect(requests.close()).toBe(closed);
  expect(await closed).toEqual({ phase: 'closed' });
  expect(child.send.mock.calls.map(([message]) => message.phase)).toEqual(['terminate', 'close']);
});

test('rejected terminate and close requests remain memoized without a second unanswered IPC', async () => {
  const child = fakeChild(true), requests = createFixtureRequests(child);
  const terminal = requests.terminate(), closed = requests.close();
  const [terminalError, closeError] = await Promise.all([terminal.catch(error => error), closed.catch(error => error)]);
  expect(terminalError.message).toBe('Native proof fixture terminate failed.');
  expect(closeError.message).toBe('Native proof fixture close failed.');
  expect(requests.terminate()).toBe(terminal);
  expect(requests.close()).toBe(closed);
  expect(await requests.terminate().catch(error => error)).toBe(terminalError);
  expect(await requests.close().catch(error => error)).toBe(closeError);
  expect(child.send).toHaveBeenCalledTimes(2);
});

test('an unknown terminal assertion still fails while finally disposal reaps the actual owned processes', async () => {
  fixture = await start({ reportUnknownCleanup: true });
  const send = jest.spyOn(fixture.child, 'send');
  const terminal = fixture.terminate();
  expect(fixture.terminate()).toBe(terminal);
  const result = await terminal;
  let originalFailure;
  try { expect(result.cleanup).toBe('confirmed'); } catch (error) { originalFailure = error; }
  expect(originalFailure).toBeDefined();
  const received = await (async () => {
    try { throw originalFailure; } finally { await fixture.dispose(); }
  })().catch(error => error);
  expect(received).toBe(originalFailure);
  expect(await fixture.dispose()).toEqual({ cleanup: 'confirmed' });
  expect(await fixture.terminate()).toBe(result);
  expect(result.cleanup).toBe('unknown');
  expect(send.mock.calls.map(([message]) => message.phase)).toEqual(['terminate', 'close']);
  expect(groupAlive(fixture.workerPid)).toBe(false);
  expect(fixture.child.exitCode !== null || fixture.child.signalCode !== null).toBe(true);
});

test('a worker refusing TERM is reaped by the existing bounded KILL escalation', async () => {
  fixture = await start({ ignoreWorkerSigterm: true });
  expect((await fixture.terminate()).cleanup).toBe('confirmed');
  await fixture.dispose();
  expect(groupAlive(fixture.workerPid)).toBe(false);
  expect(fixture.child.exitCode !== null || fixture.child.signalCode !== null).toBe(true);
});

test('supervisor-only close preserves hidden-member refusal before explicit disposal cleans the group', async () => {
  fixture = await start({ leaveUnregisteredMember: true, hideUnregisteredMember: true });
  expect((await fixture.terminate()).cleanup).toBe('confirmed');
  const closed = fixture.close();
  expect(fixture.close()).toBe(closed);
  await closed;
  await fixture.childClosed;
  expect(identity(fixture.unregisteredPid).group).toBe(fixture.workerPid);
  expect(() => verifyCurrentPushTermination({ cwd: root, operationId: fixture.operation.operationId })).toThrow();
  expect(await fixture.dispose()).toEqual({ cleanup: 'confirmed' });
  expect(groupAlive(fixture.workerPid)).toBe(false);
});

test('startup rejection after worker spawn retains ownership until both worker and supervisor settle', async () => {
  const error = await start({ failStartupAfterSpawn: true }).catch(failure => failure);
  expect(error.message).toBe('Native proof fixture failed to start.');
  expect(error.fixtureCleanup).toEqual({ cleanup: 'confirmed' });
  expect(error.fixtureOwnedGroups).toHaveLength(1);
  expect(error.fixtureOwnedGroups.every(pid => !groupAlive(pid))).toBe(true);
  expect(fs.existsSync(root)).toBe(true);
});

test('a failed close remains rejected while identity-anchored fallback disposal reaps resources', async () => {
  fixture = await start({ failClose: true });
  expect((await fixture.terminate()).cleanup).toBe('confirmed');
  const closed = fixture.close();
  const error = await closed.catch(failure => failure);
  expect(error.message).toBe('Native proof fixture close failed.');
  expect(fixture.close()).toBe(closed);
  expect(await fixture.dispose()).toEqual({ cleanup: 'confirmed' });
  expect(await fixture.close().catch(failure => failure)).toBe(error);
  expect(groupAlive(fixture.workerPid)).toBe(false);
  expect(fixture.child.exitCode !== null || fixture.child.signalCode !== null).toBe(true);
});

test('termination IPC allows bounded headroom beyond TERM, KILL and terminal persistence', async () => {
  jest.useFakeTimers();
  const child = new EventEmitter();
  child.send = jest.fn(() => setTimeout(() => child.emit('message', { phase: 'terminal', cleanup: 'unknown' }),
    native.POLICY.termMs + native.POLICY.killMs + 100));
  const requests = createFixtureRequests(child);
  const pending = requests.terminate();
  const settled = pending.then(value => ({ value }), error => ({ error }));
  await jest.advanceTimersByTimeAsync(native.POLICY.termMs + native.POLICY.killMs + 100);
  expect(await settled).toEqual({ value: { phase: 'terminal', cleanup: 'unknown' } });
  expect(requests.terminate()).toBe(pending);
  expect(child.send).toHaveBeenCalledTimes(1);
});

test('a post-fork boot-read exception is preserved while the actual supervisor is reaped', async () => {
  const original = fs.readFileSync.bind(fs), failure = new Error('controlled parent boot read failure');
  let bootReads = 0;
  jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
    if (file === '/proc/sys/kernel/random/boot_id' && ++bootReads === 2) throw failure;
    return original(file, ...args);
  });
  const received = await start().catch(error => error);
  expect(received).toBe(failure);
  expect(received.fixtureCleanup).toEqual({ cleanup: 'confirmed' });
  expect(received.fixture).toBe(fixture);
  expect(fixture.child.exitCode !== null || fixture.child.signalCode !== null).toBe(true);
  expect(fs.existsSync(root)).toBe(true);
});

test('failed startup cleanup retains a reachable owner and does not delete fixture evidence', async () => {
  const original = fs.readFileSync.bind(fs), failure = new Error('controlled startup metadata failure');
  let bootReads = 0;
  jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
    if (file === '/proc/sys/kernel/random/boot_id' && ++bootReads >= 2) throw failure;
    return original(file, ...args);
  });
  const received = await start().catch(error => error);
  expect(received).toBe(failure);
  expect(received.cleanupUnknown).toBe(true);
  expect(received.fixture).toBe(fixture);
  expect(Object.keys(received)).not.toContain('fixture');
  expect(fs.existsSync(root)).toBe(true);
  jest.restoreAllMocks();
  // Fault recovery is explicit and test-owned; the failed disposer remains rejected.
  expect(identity(fixture.child.pid).parent).toBe(process.pid);
  fixture.child.kill('SIGKILL');
  await fixture.childClosed;
  fixture = undefined;
});

test('disposal uses one remaining budget and retains unknown instead of accepting a late close', async () => {
  fixture = await start({ closeDelayMs: 500, disposalTimeoutMs: 100 });
  expect((await fixture.terminate()).cleanup).toBe('confirmed');
  const failure = await fixture.dispose().catch(error => error);
  expect(failure.cleanupUnknown).toBe(true);
  expect(fs.existsSync(root)).toBe(true);
  expect(fixture.dispose()).toBe(fixture.dispose());
  await fixture.childClosed;
  expect(groupAlive(fixture.workerPid)).toBe(false);
  fixture = undefined; // Only the independently observed physical closure permits test-root removal.
});

test('exhausting the first termination budget does not create an unobserved close request', async () => {
  fixture = await start({ ignoreWorkerSigterm: true, disposalTimeoutMs: 100 });
  const owner = fixture;
  const send = jest.spyOn(owner.child, 'send');
  const pending = owner.dispose();
  const failure = await pending.catch(error => error);
  const sentPhases = send.mock.calls.map(([message]) => message.phase);
  await owner.childClosed;
  await observeGroupGone(owner.workerPid);
  fixture = undefined;
  expect(failure.cleanupUnknown).toBe(true);
  expect(owner.dispose()).toBe(pending);
  expect(fs.existsSync(root)).toBe(true);
  expect(sentPhases).toEqual(['terminate']);
});

test.each(['message', 'disposal'])('an early %s deadline cannot authorize close without a terminal response', async kind => {
  fixture = await start({ ignoreWorkerSigterm: true, disposalTimeoutMs: 100 });
  const owner = fixture;
  // Keep the real processes for fallback cleanup but withhold the IPC response.
  const send = jest.spyOn(owner.child, 'send').mockReturnValue(true);
  jest.useFakeTimers({ now: 0, doNotFake: ['nextTick', 'setImmediate'] });
  const timers = jest.spyOn(global, 'setTimeout');
  const pending = owner.dispose();
  const outcome = pending.catch(error => error);
  const deadlines = timers.mock.calls.filter(([, ms]) => ms === 100);
  timers.mockRestore();
  // The child-message timer is armed first, then the enclosing disposal race.
  jest.setSystemTime(99);
  deadlines[kind === 'message' ? 0 : 1][0]();
  await jest.advanceTimersByTimeAsync(100 + native.POLICY.pollMs);
  jest.useRealTimers();
  await owner.childClosed;
  await observeGroupGone(owner.workerPid);
  fixture = undefined;
  expect((await outcome).cleanupUnknown).toBe(true);
  expect(owner.dispose()).toBe(pending);
  expect(send.mock.calls.map(([message]) => message.phase)).toEqual(['terminate']);
});
