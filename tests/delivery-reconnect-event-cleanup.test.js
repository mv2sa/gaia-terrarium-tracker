'use strict';

const fs = require('fs');
const path = require('path');
const { once } = require('events');
const { spawn } = require('child_process');
const { createSourceRetentionTestRepository } = require('../scripts/delivery/source-history-isolation');
const { createSourceSupervisionEvidence } = require('../scripts/delivery/source-supervision-evidence');
const { bridgeEnvironment, createSupervision, groupAlive } = require('../scripts/local-ci/delivery-supervision');
const sockets = require('./helpers/source-push-recovery-public-native-sockets');
const { exerciseDisconnectedCloseout } = require('./helpers/delivery-project-closeout-v2-reconnect');

// Exercise the first cut and its real finally blocks, not Git setup or a delivery command.
jest.mock('./helpers/delivery-project-closeout-v2', () => ({ gitRun: jest.fn() }));
jest.mock('child_process', () => ({ ...jest.requireActual('child_process'), spawn: jest.fn() }));
jest.mock('./helpers/source-push-recovery-public-native-sockets', () => {
  const actual = jest.requireActual('./helpers/source-push-recovery-public-native-sockets');
  return { ...actual, createEffectBarrier: jest.fn(actual.createEffectBarrier),
    raceWithDeadline: jest.fn(actual.raceWithDeadline) };
});

let repo, supervisor, child, closed, run, barrier, socketDir, schedule, clear;
beforeEach(async () => {
  repo = createSourceRetentionTestRepository();
  const requestId = 'c'.repeat(32), recorder = createSourceSupervisionEvidence({ cwd: repo.cwd, requestId });
  supervisor = await createSupervision({ requestId, rootPid: () => child?.pid, onObservation: recorder.onObservation });
  const bridge = bridgeEnvironment(supervisor.control);
  jest.replaceProperty(process, 'env', { PATH: '/usr/bin:/bin', LC_ALL: 'C', TMPDIR: path.dirname(repo.cwd),
    ...bridge });
  child = jest.requireActual('child_process').spawn(process.execPath, ['-e', `
    const { connectSupervision, bridgeFromEnvironment } = require(${JSON.stringify(require.resolve('../scripts/local-ci/delivery-supervision'))});
    process.on('SIGTERM', () => process.stderr.write('terminating\\n'));
    process.stdin.once('end', () => process.exit(0));
    process.stdin.resume();
    connectSupervision(bridgeFromEnvironment()).then(() => process.stderr.write('ready\\n'),
      () => { process.stderr.write('registration refused\\n'); process.exitCode = 1; });
  `], { cwd: repo.cwd, env: { LC_ALL: 'C', ...bridge }, detached: true, stdio: 'pipe' });
  closed = once(child, 'close');
  const [ready] = await once(child.stderr, 'data', { signal: AbortSignal.timeout(5000) });
  expect(ready.toString()).toBe('ready\n');
  const registry = path.join(repo.common, 'delivery-supervision-v1', requestId, 'registry.json');
  expect(JSON.parse(fs.readFileSync(registry, 'utf8')).owner.pgid).toBe(child.pid);
  spawn.mockReset().mockReturnValueOnce(child);
  sockets.raceWithDeadline.mockClear();
  // Socket I/O, child pipes and the real 'close' are not driven by the fake clock.
  jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate'] });
  schedule = jest.spyOn(global, 'setTimeout');
  clear = jest.spyOn(global, 'clearTimeout');
});

afterEach(async () => {
  try {
    if (child && !child.stdin.writableEnded) child.stdin.end();
    if (closed) await closed;
    if (barrier && fs.existsSync(barrier.socketPath)) await barrier.close();
    if (run) await run.catch(() => {});
    if (socketDir && fs.existsSync(socketDir)) fs.rmdirSync(socketDir);
  } finally {
    await supervisor?.close();
    jest.restoreAllMocks();
    jest.useRealTimers();
    repo?.cleanup();
    repo = supervisor = child = closed = run = barrier = socketDir = undefined;
  }
});

function startSilentCut() {
  let armed;
  const waiting = new Promise(resolve => { armed = resolve; });
  const actual = jest.requireActual('./helpers/source-push-recovery-public-native-sockets');
  sockets.createEffectBarrier.mockImplementationOnce(async (file, dir) => {
    socketDir = dir;
    barrier = await actual.createEffectBarrier(file, dir);
    const wait = barrier.wait;
    barrier.wait = (...args) => {
      const index = schedule.mock.calls.length;
      const effect = wait(...args);
      armed({ effect, timer: schedule.mock.results[index].value, budget: schedule.mock.calls[index][1] });
      return effect;
    };
    return barrier;
  });
  run = exerciseDisconnectedCloseout({
    fixture: { rootDir: repo.cwd, repoDir: repo.cwd, commonDir: repo.common, git: jest.fn() },
    evidence: { evidenceId: 'unused-fixture-id' }, review: {}, bareDir: path.join(repo.cwd, 'unused-local-seed')
  });
  return Promise.race([waiting, run]);
}

test('an early client close cancels the exact unobserved socket deadline without reporting an effect', async () => {
  const { effect, timer } = await startSilentCut();
  let effectState = 'pending', stateAtClose;
  effect.then(() => { effectState = 'observed'; }, () => { effectState = 'rejected'; });
  child.prependOnceListener('close', () => { stateAtClose = effectState; });
  expect(fs.lstatSync(barrier.socketPath).isSocket()).toBe(true);
  child.stdin.end();
  expect(await closed).toEqual([0, null]);
  await expect(run).rejects.toMatchObject({ matcherResult: { actual: { stoppedBefore: 'before-intent', code: 0 } } });
  expect(stateAtClose).toBe('pending');
  expect(clear).toHaveBeenCalledWith(timer);
  await expect(effect).rejects.toThrow(/closed before observation/i);
  expect(jest.getTimerCount()).toBe(0);
  expect(fs.existsSync(socketDir)).toBe(false);
  expect(spawn).toHaveBeenCalledTimes(1);
});

test('a missing event fails, but even an expired client deadline does not settle cleanup before actual close', async () => {
  const { effect, budget } = await startSilentCut();
  const workBudget = sockets.raceWithDeadline.mock.calls[0][1], work = sockets.raceWithDeadline.mock.results[0].value;
  expect(budget).toBeLessThan(workBudget);
  const order = [], registryRoot = path.join(repo.common, 'delivery-supervision-v1');
  child.once('close', () => order.push('child close'));
  const readdir = fs.readdirSync;
  jest.spyOn(fs, 'readdirSync').mockImplementation((dir, ...args) => {
    if (dir === registryRoot) order.push('group scan');
    return readdir(dir, ...args);
  });
  run.then(() => order.push('unexpected success'), () => order.push('failure returned'));
  const stopping = once(child.stderr, 'data', { signal: AbortSignal.timeout(5000) });
  // Expire both business timers before their promise continuations start teardown.
  // The child deliberately acknowledges SIGTERM and waits for a separate release.
  jest.advanceTimersByTime(workBudget);
  await expect(effect).rejects.toThrow(/barrier deadline/i);
  await expect(work).resolves.toBe(sockets.DEADLINE);
  expect((await stopping)[0].toString()).toBe('terminating\n');
  expect(groupAlive(child.pid)).toBe(true);
  expect(order).toEqual([]);
  expect(fs.existsSync(socketDir)).toBe(true);

  child.stdin.end();
  expect(await closed).toEqual([0, null]);
  await expect(run).rejects.toThrow(/barrier deadline/i);
  expect(order).toEqual(['child close', 'group scan', 'failure returned']);
  expect(jest.getTimerCount()).toBe(0);
  expect(groupAlive(child.pid)).toBe(false);
  expect(fs.existsSync(socketDir)).toBe(false);
  expect(spawn).toHaveBeenCalledTimes(1);
});
