'use strict';

const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let mockChild;
jest.mock('child_process', () => ({ fork: () => mockChild }));
const { startWeightFixture } = require('./smoke/ex04-fixture');

class Child extends EventEmitter {
  constructor() {
    super();
    this.stdout = { resume() {} };
    this.stderr = { resume() {} };
    this.exitCode = null;
    this.signalCode = null;
    this.connected = true;
    this.writes = [];
    this.kill = jest.fn();
  }
  send(message, callback) { this.writes.push({ message, callback }); return false; }
  complete(index, error = null) {
    const callback = this.writes[index].callback;
    if (callback) callback(error);
    else if (error) this.emit('error', error);
  }
  exit(code, signal = null) {
    this.exitCode = code;
    this.signalCode = signal;
    this.connected = false;
    this.emit('exit', code, signal);
  }
}

let root;
async function setup() {
  mockChild = new Child();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ex04-browser-ipc-'));
  const started = startWeightFixture();
  mockChild.emit('message', { ready: true, fixtureRoot: root });
  return started;
}
function ready() {
  mockChild.emit('message', { cleanupReady: true, fixtureRoot: root, lifecycleStatus: 'drained', failureCode: null, removeRequested: true });
}
function outcome(overrides = {}) {
  return { stopped: true, fixtureRoot: root, lifecycleStatus: 'drained', rootRemoved: true, rootPreserved: false, failureCode: null, ...overrides };
}
function actions() { return mockChild.writes.map(write => write.message); }
beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

test('repeat retention after an active failure owns deferred EPIPE without resetting deadline', async () => {
  const fixture = await setup();
  const stopped = fixture.stop();
  const first = expect(stopped).rejects.toMatchObject({ code: 'EX04_FIXTURE_STOP_UNCERTAIN' });
  mockChild.emit('error', new Error('synthetic active error'));
  await first;
  expect(jest.getTimerCount()).toBe(1);
  jest.advanceTimersByTime(4000);
  const repeated = fixture.stop({ preserveRoot: true });
  const second = expect(repeated).rejects.toMatchObject({ code: 'EX04_FIXTURE_STOP_UNCERTAIN' });
  expect(jest.getTimerCount()).toBe(1);
  expect(mockChild.listenerCount('error')).toBeGreaterThan(0);
  expect(typeof mockChild.writes[1].callback).toBe('function');
  mockChild.complete(1, Object.assign(new Error('EPIPE'), { code: 'EPIPE' }));
  await second;
  jest.advanceTimersByTime(6000);
  expect(mockChild.kill).toHaveBeenCalledTimes(1);
  expect(mockChild.kill).toHaveBeenCalledWith('SIGKILL');
});

test.each(['outcome-first', 'exit-first'])('verified drain requires completed sends in %s order', async order => {
  const fixture = await setup();
  const stopped = fixture.stop();
  let settled = false;
  stopped.then(() => { settled = true; }, () => { settled = true; });
  ready();
  expect(actions()).toEqual([{ action: 'stop', preserveRoot: false }]);
  mockChild.complete(0);
  expect(actions()[1]).toEqual({ action: 'finalize-stop', preserveRoot: false });
  const result = outcome();
  if (order === 'outcome-first') {
    mockChild.emit('message', result);
    mockChild.exit(0);
  } else {
    mockChild.exit(0);
    mockChild.emit('message', result);
  }
  await Promise.resolve();
  expect(settled).toBe(false);
  mockChild.complete(1);
  await expect(stopped).resolves.toEqual(result);
  expect(mockChild.kill).not.toHaveBeenCalled();
});

test('failed pending stop send and late cleanup-ready cannot authorize deletion', async () => {
  const fixture = await setup();
  const stopped = fixture.stop();
  const rejection = expect(stopped).rejects.toMatchObject({ code: 'EX04_FIXTURE_STOP_UNCERTAIN' });
  ready();
  expect(actions()).toHaveLength(1);
  mockChild.complete(0, new Error('synthetic send failure'));
  await rejection;
  ready();
  expect(actions().filter(message => message.action === 'finalize-stop' && !message.preserveRoot)).toHaveLength(0);
  mockChild.emit('message', outcome());
  mockChild.exit(0);
  expect(fs.existsSync(root)).toBe(true);
});

test('foreign cleanup-ready faults rather than authorizing finalization', async () => {
  const fixture = await setup();
  const stopped = fixture.stop();
  const rejected = expect(stopped).rejects.toMatchObject({ code: 'EX04_FIXTURE_STOP_UNCERTAIN' });
  mockChild.complete(0);
  mockChild.emit('message', { cleanupReady: true, fixtureRoot: '/foreign/ex04-browser-invalid', lifecycleStatus: 'drained', failureCode: null, removeRequested: true });
  await rejected;
  expect(actions().filter(message => message.action === 'finalize-stop')).toHaveLength(0);
  mockChild.exit(1);
  expect(fs.existsSync(root)).toBe(true);
});

test('reentrant predicate cannot finalize before its retention write completes', async () => {
  const fixture = await setup();
  let invoked = false;
  const stopped = fixture.stop({ preserveRootIf: () => {
    if (!invoked) {
      invoked = true;
      fixture.stop({ preserveRoot: true });
    }
    return false;
  } });
  mockChild.complete(0);
  ready();
  expect(actions()[1]).toEqual({ action: 'retain-root' });
  expect(actions()).toHaveLength(2);
  mockChild.complete(1);
  expect(actions()[2]).toEqual({ action: 'finalize-stop', preserveRoot: true });
  mockChild.complete(2);
  const result = outcome({ rootRemoved: false, rootPreserved: true });
  mockChild.emit('message', result);
  mockChild.exit(0);
  await expect(stopped).resolves.toEqual(result);
});

test.each([
  ['foreign', { fixtureRoot: '/foreign/ex04-browser-not-ours' }, 0, null, 'EX04_FIXTURE_STOP_UNCERTAIN'],
  ['non-drained', { lifecycleStatus: 'unknown' }, 0, null, 'EX04_FIXTURE_STOP_UNCERTAIN'],
  ['signal', {}, null, 'SIGTERM', 'EX04_FIXTURE_STOP_FAILED']
])('%s result cannot settle successfully', async (_label, overrides, code, signal, expectedCode) => {
  const fixture = await setup();
  const stopped = fixture.stop();
  const rejected = expect(stopped).rejects.toMatchObject({ code: expectedCode });
  mockChild.complete(0);
  mockChild.emit('message', outcome(overrides));
  mockChild.emit('message', outcome());
  mockChild.exit(code, signal);
  await rejected;
  expect(fs.existsSync(root)).toBe(true);
});

test('missing outcome and expired live child remain uncertain', async () => {
  const fixture = await setup();
  const stopped = fixture.stop();
  const rejected = expect(stopped).rejects.toMatchObject({ code: 'EX04_FIXTURE_STOP_UNCERTAIN' });
  mockChild.complete(0);
  jest.advanceTimersByTime(10000);
  await rejected;
  expect(mockChild.kill).toHaveBeenCalledWith('SIGKILL');
  expect(fs.existsSync(root)).toBe(true);
});

test('missing outcome after exit and close is uncertain and does not kill exited child', async () => {
  const fixture = await setup();
  const stopped = fixture.stop();
  const rejected = expect(stopped).rejects.toMatchObject({ code: 'EX04_FIXTURE_STOP_UNCERTAIN' });
  mockChild.complete(0);
  mockChild.exit(0);
  mockChild.emit('close', 0, null);
  await rejected;
  jest.advanceTimersByTime(10000);
  expect(mockChild.kill).not.toHaveBeenCalled();
  expect(fs.existsSync(root)).toBe(true);
});

test('v2 late predicate after deletion ACK cannot resolve as removed', async () => {
  const fixture = await setup();
  const stopped = fixture.stop();
  const rejected = expect(stopped).rejects.toBeDefined();
  mockChild.complete(0);
  ready();
  expect(actions()[1]).toEqual({ action: 'finalize-stop', preserveRoot: false });
  const predicate = jest.fn(() => true);
  const repeated = fixture.stop({ preserveRootIf: predicate });
  const repeatedRejected = expect(repeated).rejects.toBeDefined();
  expect(predicate).toHaveBeenCalledTimes(1);
  expect(actions().filter(m => m.action === 'finalize-stop' && !m.preserveRoot)).toHaveLength(1);
  if (mockChild.writes[2]) mockChild.complete(2);
  mockChild.complete(1);
  mockChild.emit('message', outcome());
  mockChild.exit(0);
  await rejected;
  await repeatedRejected;
});

test.each([
  ['false', () => false, false],
  ['unknown', () => undefined, true],
  ['throw', () => { throw new Error('synthetic predicate error'); }, true]
])('v2 late %s predicate is evaluated once and fails closed when uncertain', async (_label, decision, preserve) => {
  const fixture = await setup();
  const stopped = fixture.stop();
  mockChild.complete(0);
  ready();
  const predicate = jest.fn(decision);
  const repeated = fixture.stop({ preserveRootIf: predicate });
  expect(predicate).toHaveBeenCalledTimes(1);
  const result = outcome();
  if (preserve) mockChild.complete(2);
  mockChild.complete(1);
  mockChild.emit('message', result);
  mockChild.exit(0);
  if (preserve) {
    await expect(stopped).rejects.toBeDefined();
    await expect(repeated).rejects.toBeDefined();
  } else {
    await expect(stopped).resolves.toEqual(result);
    await expect(repeated).resolves.toEqual(result);
  }
  expect(actions().filter(m => m.action === 'finalize-stop' && !m.preserveRoot)).toHaveLength(1);
});

test.each(['predicate', 'boolean'])('v2 cached removal rejects late %s retention', async kind => {
  const fixture = await setup();
  const stopped = fixture.stop();
  mockChild.complete(0);
  ready();
  mockChild.complete(1);
  mockChild.emit('message', outcome());
  mockChild.exit(0);
  await stopped;
  const predicate = jest.fn(() => true);
  const options = kind === 'predicate' ? { preserveRootIf: predicate } : { preserveRoot: true };
  await expect(fixture.stop(options)).rejects.toMatchObject({ code: 'EX04_RETENTION_TOO_LATE' });
  expect(predicate).toHaveBeenCalledTimes(kind === 'predicate' ? 1 : 0);
});

test('v2 removed outcome without deletion ACK cannot succeed', async () => {
  const fixture = await setup();
  const stopped = fixture.stop();
  const rejected = expect(stopped).rejects.toBeDefined();
  mockChild.complete(0);
  mockChild.emit('message', outcome());
  mockChild.exit(0);
  await rejected;
});

test('v2 failed deletion ACK cannot validate a removed outcome', async () => {
  const fixture = await setup();
  const stopped = fixture.stop();
  const rejected = expect(stopped).rejects.toMatchObject({ code: 'EX04_FIXTURE_STOP_UNCERTAIN' });
  mockChild.complete(0);
  ready();
  mockChild.emit('message', outcome());
  mockChild.exit(0);
  mockChild.complete(1, new Error('synthetic failed ACK'));
  await rejected;
});

test('v2 terminal failure blocks a later deletion ACK', async () => {
  const fixture = await setup();
  const stopped = fixture.stop();
  const rejected = expect(stopped).rejects.toBeDefined();
  mockChild.complete(0);
  mockChild.emit('message', outcome({ lifecycleStatus: 'failed', rootRemoved: false, rootPreserved: true, failureCode: 'EX04_RUNTIME_SHUTDOWN_FAILED' }));
  ready();
  expect(actions().filter(m => m.action === 'finalize-stop' && !m.preserveRoot)).toHaveLength(0);
  mockChild.exit(1);
  await rejected;
});

test.each(['before-stop', 'after-stop'])('v2 fork error and close %s leave no timers or kill', async ordering => {
  mockChild = new Child();
  const started = startWeightFixture();
  const rejected = expect(started).rejects.toBeDefined();
  mockChild.emit('error', new Error('synthetic fork error'));
  if (ordering === 'after-stop') {
    await Promise.resolve();
    await Promise.resolve();
  }
  expect(jest.getTimerCount()).toBe(ordering === 'after-stop' ? 1 : 0);
  mockChild.connected = false;
  mockChild.emit('close', -1, null);
  await rejected;
  expect(jest.getTimerCount()).toBe(0);
  jest.advanceTimersByTime(30000);
  expect(mockChild.kill).not.toHaveBeenCalled();
});

test('v3 reused predicate rechecks retention while deletion ACK is pending', async () => {
  const fixture = await setup();
  let preserve = false;
  const predicate = jest.fn(() => preserve);
  const stopped = fixture.stop({ preserveRootIf: predicate });
  mockChild.complete(0);
  ready();
  expect(actions()[1]).toEqual({ action: 'finalize-stop', preserveRoot: false });

  preserve = true;
  const repeated = fixture.stop({ preserveRootIf: predicate });
  const verdicts = Promise.allSettled([stopped, repeated]);
  if (mockChild.writes[2]) mockChild.complete(2);
  mockChild.complete(1);
  mockChild.emit('message', outcome());
  mockChild.exit(0);

  expect((await verdicts).map(verdict => verdict.status)).toEqual(['rejected', 'rejected']);
  expect(predicate).toHaveBeenCalledTimes(2);
  expect(actions().slice(1)).toEqual([
    { action: 'finalize-stop', preserveRoot: false }, { action: 'retain-root' }
  ]);
});

test('v3 reused predicate cannot accept cached removal after its intent changes', async () => {
  const fixture = await setup();
  const predicate = jest.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
  const stopped = fixture.stop({ preserveRootIf: predicate });
  mockChild.complete(0);
  ready();
  mockChild.complete(1);
  const removed = outcome();
  mockChild.emit('message', removed);
  mockChild.exit(0);
  await expect(stopped).resolves.toEqual(removed);

  await expect(fixture.stop({ preserveRootIf: predicate })).rejects.toMatchObject({ code: 'EX04_RETENTION_TOO_LATE' });
  expect(predicate).toHaveBeenCalledTimes(2);
  expect(actions()).toHaveLength(2);
});

test.each([{ ready: true }, { error: 'EX04_STARTUP_FAILED' }])('v3 contradictory startup record %j cannot transfer the ACK to another root', async message => {
  const fixture = await setup();
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'ex04-browser-other-ipc-'));
  const stopped = fixture.stop();
  mockChild.complete(0);
  ready();
  mockChild.complete(1);
  expect(actions()[1]).toEqual({ action: 'finalize-stop', preserveRoot: false });

  mockChild.emit('message', { ...message, fixtureRoot: other });
  mockChild.emit('message', outcome({ fixtureRoot: other }));
  mockChild.exit(0);

  await expect(stopped).rejects.toMatchObject({ code: 'EX04_FIXTURE_STOP_UNCERTAIN', fixtureRoot: root });
  expect(actions()).toHaveLength(2);
  expect(fs.existsSync(root)).toBe(true);
  expect(fs.existsSync(other)).toBe(true);
});
