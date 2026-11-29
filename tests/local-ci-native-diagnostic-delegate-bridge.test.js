'use strict';

jest.mock('child_process', () => ({ ...jest.requireActual('child_process'), spawn: jest.fn() }));
jest.mock('../scripts/local-ci/candidate-inputs', () => ({ sourceIdentity: jest.fn() }));
jest.mock('../scripts/local-ci/delivery-supervision', () => ({
  currentSupervision: jest.fn(() => null), groupAlive: jest.fn(() => false), identity: jest.fn(), POLICY: { killMs: 3000 }
}));

const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { spawn } = require('child_process');
const { sourceIdentity } = require('../scripts/local-ci/candidate-inputs');
const supervision = require('../scripts/local-ci/delivery-supervision');
const { FRAME } = require('../scripts/local-ci/native-diagnostic-terminal');
const { DIAGNOSTIC_COMMANDS } = require('../scripts/local-ci/native-qualification-profile');
const { validateNativeDiagnosticResult } = require('../scripts/local-ci/native-qualification-profile');
const { runSnapshotProcess } = require('../scripts/local-ci/snapshot-process');
const { nativeDelegateFailureProof, nativeDelegatePassProof } = require('../scripts/local-ci/native-diagnostic-delegate-transport');

let parent, root, candidate, origin, released, controller;
beforeEach(() => {
  parent = fs.mkdtempSync(path.join(os.tmpdir(), 'delegate-bridge-'));
  root = path.join(parent, 'checkout');
  origin = path.join(parent, 'origin');
  const tool = path.join(parent, 'toolset');
  for (const dir of [root, tool, path.join(tool, 'node/bin'), path.join(tool, 'venv/bin'),
    path.join(tool, 'launchers'), path.join(root, 'scripts/local-ci')]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const node = path.join(tool, 'node/bin/node');
  fs.writeFileSync(node, 'inert', { mode: 0o700 });
  fs.writeFileSync(path.join(tool, 'venv/bin/python'), 'inert', { mode: 0o700 });
  fs.writeFileSync(path.join(root, 'scripts/local-ci/native-diagnostic-delegate.py'), 'inert', { mode: 0o600 });
  candidate = { candidateTree: 'a'.repeat(40), sourceDigest: 'b'.repeat(64),
    execution: { node, launcherDir: path.join(tool, 'launchers'), browserRoot: path.join(tool, 'browsers') },
    environment: { PATH: '/usr/bin:/bin' } };
  fs.writeFileSync(path.join(parent, 'python-source.json'), JSON.stringify({
    version: 1, root, origin, tree: candidate.candidateTree
  }));
  jest.clearAllMocks();
  sourceIdentity.mockReturnValue({ candidateTree: candidate.candidateTree, sourceDigest: candidate.sourceDigest });
  supervision.groupAlive.mockReturnValue(false);
  supervision.identity.mockImplementation(pid => pid === 4200
    ? { pid, parent: process.pid, group: pid, start: '123', state: 'S' }
    : { pid, parent: 4200, group: pid, start: '456', state: 'S' });
  jest.spyOn(process, 'kill').mockImplementation(() => true);
  released = jest.fn();
  controller = new AbortController();
});
afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); fs.rmSync(parent, { recursive: true, force: true }); });

function invoke(options = {}) {
  const register = jest.fn(async () => {
    if (options.registryError) throw new Error('registry');
    return options.noRelease ? undefined : async () => {
      if (options.releaseError) throw new Error('release');
      released();
      if (options.releaseAbort) controller.abort();
    };
  });
  spawn.mockImplementation((_exe, args) => {
    const child = new EventEmitter();
    child.pid = 4200;
    child.stdio = [null, null, null, new PassThrough(), new PassThrough(), new PassThrough()];
    const nonce = args[6];
    const first = { version: 1, kind: 'runner-started', nonce, runnerPid: 4300, startTicks: '456', runnerPgid: 4300 };
    const last = { ...first, kind: 'runner-drained', exitCode: options.runnerCode ?? 1,
      signal: null, adoptedCount: 0, terminal: 'echild' };
    const pass = { commands: [...DIAGNOSTIC_COMMANDS[FRAME.mode]], results: [{ id: FRAME.mode,
      status: 'pass', exitCode: 0, signal: null, durationMs: 1 }], wallTimeMs: 1,
    fullRun: false, receiptPublished: false, authority: false, selectedCoverageOnly: true };
    const send = item => child.stdio[5].write(JSON.stringify(item) + '\n');
    child.stdio[4].on('finish', () => setImmediate(() => {
      if (options.abort) controller.abort();
      if (options.pipeError) child.stdio[3].emit('error', new Error('pipe'));
      if (options.badAck) child.stdio[4].emit('error', new Error('admission'));
      if (options.pressure) child.stdio[3].write('x'.repeat(1024 * 1024 + 1));
      else if (!options.earlyOutput) child.stdio[3].write(options.badOutput
        ? JSON.stringify(FRAME).replace('"version":1', '"version":1,"version":1')
        : JSON.stringify(options.runnerCode === 0 ? pass : FRAME) + (options.noncanonicalPass ? '\n' : ''));
      if (!options.missingSeal) send(options.badSeal ? { ...last, startTicks: '457' }
        : options.badNonce ? { ...last, nonce: 'f'.repeat(32) } : last);
      if (options.duplicateSeal) send(last);
      if (options.groupAlive) supervision.groupAlive.mockReturnValue(true);
      if (!options.missingOutputEof) child.stdio[3].end();
      if (!options.missingEof) child.stdio[5].end();
      setImmediate(() => child.emit('close', options.delegateCode ?? 0, options.delegateSignal ?? null));
    }));
    queueMicrotask(() => {
      child.emit('spawn');
      if (options.earlyOutput) child.stdio[3].write(JSON.stringify(FRAME));
      if (options.badFirst) send({ ...first, runnerPgid: 4301 });
      else if (!options.missingFirst) send(first);
      if (options.missingFirst || options.badFirst || options.registryError || options.noRelease || options.badIdentity) {
        child.stdio[5].end();
        setImmediate(() => child.emit('close', 0, null));
      }
    });
    return child;
  });
  if (options.badIdentity) supervision.identity.mockImplementation(pid => pid === 4200
    ? { pid, parent: process.pid, group: pid, start: '123', state: 'S' }
    : { pid, parent: 9999, group: pid, start: '456', state: 'S' });
  const promise = runSnapshotProcess({ cwd: root, origin, candidate, signal: controller.signal,
    mode: 'diagnostic-native-closeout-v2', registerConsumer: register, settledNativeDiagnostic: true });
  return { promise, register };
}

test('settled normal failed runner rejects with separate non-authorizing observation', async () => {
  const { promise, register } = invoke();
  const error = await promise.catch(value => value);
  expect(error).toMatchObject({ message: 'Snapshot runner failed.', cleanupUnknown: false,
    nativeDiagnosticObservation: FRAME, nativeDelegateSettlement: 'delegate-echild' });
  expect(register).toHaveBeenCalledWith({ pid: 4300 });
  expect(released).toHaveBeenCalledTimes(1);
  const [exe, args, options] = spawn.mock.calls[0];
  expect(exe).toBe(path.join(parent, 'toolset/venv/bin/python'));
  expect(args.slice(0, 6)).toEqual(['-I', '-S', '-B', path.join(root, 'scripts/local-ci/native-diagnostic-delegate.py'),
    '--closeout-v2', candidate.execution.node]);
  expect(args[6]).toMatch(/^[a-f0-9]{32}$/);
  expect(options).toMatchObject({ detached: true, stdio: ['ignore', 'inherit', 'inherit', 'pipe', 'pipe', 'pipe'] });
  const proof = nativeDelegateFailureProof(error);
  expect(nativeDelegatePassProof(error)).toBeNull();
  expect(proof).toEqual({ nativeDiagnosticObservation: FRAME, nativeDelegateSettlement: 'delegate-echild',
    terminal: { path: 'delegate-normal-failed', runnerExit: 1, runnerSignal: null, transport: 'frame-and-eof',
      delegateExit: 0, delegateSignal: null, delegateTransport: 'bound-frame-and-eof', admissionAck: true,
      actualRunnerRegistered: true, allEnrolledReleased: true, allDescendantsSettled: true,
      unexpectedForce: false, interrupted: false, aborted: false, releaseTerminated: false,
      runnerPid: 4300, runnerStart: '456', runnerPgid: 4300, delegatePid: 4200, delegateStart: '123', nonce: args[6] } });
  expect(Object.isFrozen(proof)).toBe(true);
  expect(Object.isFrozen(proof.terminal)).toBe(true);
  expect(Object.isFrozen(proof.nativeDiagnosticObservation)).toBe(true);
  expect(nativeDelegateFailureProof(error)).toBe(proof);
  expect(nativeDelegateFailureProof({ ...error })).toBeNull();
  expect(nativeDelegateFailureProof(Object.assign(new Error(error.message), error))).toBeNull();
  expect(nativeDelegateFailureProof(Object.assign(new Error('Snapshot runner failed.'), {
    nativeDiagnosticObservation: FRAME, nativeDelegateSettlement: 'delegate-echild', cleanupUnknown: false
  }))).toBeNull();
  expect(nativeDelegateFailureProof(null)).toBeNull();
  expect(error).not.toHaveProperty('runnerPid');
  expect(error).not.toHaveProperty('nonce');
  expect(() => { proof.terminal.runnerPid = 1; }).toThrow(TypeError);
});

test('settled successful runner preserves the exact validated stock pass shape', async () => {
  const { promise } = invoke({ runnerCode: 0 });
  const result = await promise;
  expect(result).toEqual({ commands: [...DIAGNOSTIC_COMMANDS[FRAME.mode]], results: [{ id: FRAME.mode,
    status: 'pass', exitCode: 0, signal: null, durationMs: 1 }], wallTimeMs: 1,
  fullRun: false, receiptPublished: false, authority: false, selectedCoverageOnly: true });
  expect(validateNativeDiagnosticResult(result, FRAME.mode)).toBe(true);
  expect(nativeDelegateFailureProof(result)).toBeNull();
  const proof = nativeDelegatePassProof(result);
  const nonce = spawn.mock.calls[0][1][6];
  expect(proof).toEqual({ nativeDelegateSettlement: 'delegate-echild',
    terminal: { path: 'delegate-normal-pass', runnerExit: 0, runnerSignal: null, transport: 'frame-and-eof',
      delegateExit: 0, delegateSignal: null, delegateTransport: 'bound-frame-and-eof', admissionAck: true,
      actualRunnerRegistered: true, allEnrolledReleased: true, allDescendantsSettled: true,
      unexpectedForce: false, interrupted: false, aborted: false, releaseTerminated: false,
      runnerPid: 4300, runnerStart: '456', runnerPgid: 4300, delegatePid: 4200, delegateStart: '123', nonce } });
  expect(Object.isFrozen(proof)).toBe(true);
  expect(Object.isFrozen(proof.terminal)).toBe(true);
  expect(nativeDelegatePassProof({ ...result })).toBeNull();
  expect(nativeDelegatePassProof(JSON.parse(JSON.stringify(result)))).toBeNull();
  expect(nativeDelegatePassProof(null)).toBeNull();
  expect(() => { proof.terminal.runnerPid = 1; }).toThrow(TypeError);
  expect(result).not.toHaveProperty('nativeDelegateSettlement');
  expect(released).toHaveBeenCalledTimes(1);
});

test('noncanonical valid pass preserves stock success without an annex', async () => {
  const { promise } = invoke({ runnerCode: 0, noncanonicalPass: true });
  const result = await promise;
  expect(validateNativeDiagnosticResult(result, FRAME.mode)).toBe(true);
  expect(nativeDelegatePassProof(result)).toBeNull();
  expect(nativeDelegateFailureProof(result)).toBeNull();
});

test('default direct snapshot success never receives a delegate pass proof', async () => {
  const pass = { commands: [...DIAGNOSTIC_COMMANDS[FRAME.mode]], results: [{ id: FRAME.mode,
    status: 'pass', exitCode: 0, signal: null, durationMs: 1 }], wallTimeMs: 1,
  fullRun: false, receiptPublished: false, authority: false, selectedCoverageOnly: true };
  spawn.mockImplementation(() => {
    const child = new EventEmitter();
    child.pid = 4200;
    child.stdio = [null, null, null, new PassThrough(), new PassThrough()];
    child.stdio[4].on('finish', () => setImmediate(() => {
      child.stdio[3].end(JSON.stringify(pass));
      setImmediate(() => child.emit('close', 0, null));
    }));
    return child;
  });
  const result = await runSnapshotProcess({ cwd: root, origin, candidate, signal: controller.signal,
    mode: FRAME.mode, registerConsumer: async () => () => {} });
  expect(result).toEqual(pass);
  expect(nativeDelegatePassProof(result)).toBeNull();
});

test.each([
  ['missing first', { missingFirst: true }], ['bad first', { badFirst: true }], ['missing seal', { missingSeal: true }],
  ['bad seal', { badSeal: true }], ['bad nonce', { badNonce: true }],
  ['duplicate seal', { duplicateSeal: true }], ['missing EOF', { missingEof: true }],
  ['missing fd3 EOF', { missingOutputEof: true }],
  ['delegate failed', { delegateCode: 1 }], ['delegate signal', { delegateSignal: 'SIGKILL' }],
  ['registry failure', { registryError: true }], ['no release', { noRelease: true }], ['release failure', { releaseError: true }],
  ['wrong runner identity', { badIdentity: true }], ['runner group remains', { groupAlive: true }],
  ['abort', { abort: true }], ['pipe failure', { pipeError: true }], ['bad ACK', { badAck: true }],
  ['output pressure', { pressure: true }], ['malformed output frame', { badOutput: true }],
  ['premature output', { earlyOutput: true }]
])('%s cannot authorize settlement', async (_label, options) => {
  const { promise } = invoke(options);
  const error = await promise.catch(value => value);
  expect(error).toBeInstanceOf(Error);
  expect(error.cleanupUnknown).toBe(true);
  expect(error.nativeDelegateSettlement).toBeUndefined();
  expect(error.nativeDiagnosticObservation).toBeUndefined();
  expect(nativeDelegateFailureProof(error)).toBeNull();
  expect(nativeDelegatePassProof(error)).toBeNull();
  expect(released).not.toHaveBeenCalled();
});

test('option is rejected for other modes or missing consumer', () => {
  const args = { cwd: root, origin, candidate, signal: controller.signal, settledNativeDiagnostic: true };
  expect(() => runSnapshotProcess({ ...args, mode: 'inspect', registerConsumer: () => {} })).toThrow('Invalid settled');
  expect(() => runSnapshotProcess({ ...args, mode: 'diagnostic-native-closeout-v2' })).toThrow('Invalid settled');
  expect(spawn).not.toHaveBeenCalled();
});

test('abort during asynchronous release cannot attach a settlement observation', async () => {
  const { promise } = invoke({ releaseAbort: true });
  const error = await promise.catch(value => value);
  expect(released).toHaveBeenCalledTimes(1);
  expect(error).toMatchObject({ cleanupUnknown: true });
  expect(error.nativeDelegateSettlement).toBeUndefined();
  expect(nativeDelegateFailureProof(error)).toBeNull();
  expect(nativeDelegatePassProof(error)).toBeNull();
  expect(error.nativeDiagnosticObservation).toBeUndefined();
  expect(nativeDelegateFailureProof(error)).toBeNull();
});

test('abort during consumer release prevents the subsequent supervision release', async () => {
  const supervisorRelease = jest.fn();
  supervision.currentSupervision.mockReturnValueOnce({ signal: new AbortController().signal,
    registerGroup: jest.fn(async () => supervisorRelease) });
  const { promise } = invoke({ releaseAbort: true });
  const error = await promise.catch(value => value);
  expect(error).toMatchObject({ cleanupUnknown: true });
  expect(supervisorRelease).not.toHaveBeenCalled();
  expect(error.nativeDelegateSettlement).toBeUndefined();
  expect(nativeDelegateFailureProof(error)).toBeNull();
});

function manualBridge(registerConsumer = async () => released) {
  let child, nonce;
  spawn.mockImplementation((_exe, args) => {
    nonce = args[6];
    child = new EventEmitter();
    child.pid = 4200;
    child.stdio = [null, null, null, new PassThrough(), new PassThrough(), new PassThrough()];
    return child;
  });
  const promise = runSnapshotProcess({ cwd: root, origin, candidate, signal: controller.signal,
    mode: FRAME.mode, registerConsumer, settledNativeDiagnostic: true });
  return { child, nonce, promise };
}

test('a hung delegate is refused at the stop deadline with only its exact verified group signalled', async () => {
  jest.useFakeTimers();
  const { child, promise } = manualBridge();
  const observed = promise.catch(error => error);
  child.emit('spawn');
  controller.abort();
  await jest.advanceTimersByTimeAsync(2999);
  expect(process.kill).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(1);
  const error = await observed;
  expect(error).toMatchObject({ cleanupUnknown: true });
  expect(error.nativeDelegateSettlement).toBeUndefined();
  expect(process.kill).toHaveBeenCalledTimes(1);
  expect(process.kill).toHaveBeenCalledWith(-4200, 'SIGKILL');
  expect([3, 4, 5].every(fd => child.stdio[fd].destroyed)).toBe(true);
  child.stdio[3].emit('error', new Error('late'));
  child.stdio[5].emit('data', Buffer.from('{}\n'));
  child.emit('close', 0, null);
  expect(process.kill).toHaveBeenCalledTimes(1);
  expect(released).not.toHaveBeenCalled();
});

test.each(['unbound', 'reused', 'zombie'])('stop deadline never guesses a %s delegate identity', async variant => {
  jest.useFakeTimers();
  const { child, promise } = manualBridge();
  const observed = promise.catch(error => error);
  if (variant !== 'unbound') child.emit('spawn');
  if (variant !== 'unbound') supervision.identity.mockReturnValue({
    pid: 4200, parent: process.pid, group: 4200, start: variant === 'reused' ? '999' : '123',
    state: variant === 'zombie' ? 'Z' : 'S'
  });
  controller.abort();
  await jest.advanceTimersByTimeAsync(3000);
  expect(await observed).toMatchObject({ cleanupUnknown: true });
  expect(process.kill).not.toHaveBeenCalled();
});

test('closed delegate with stalled registration refuses on deadline and ignores late admission', async () => {
  jest.useFakeTimers();
  let complete;
  const register = jest.fn(() => new Promise(resolve => { complete = resolve; }));
  const { child, nonce, promise } = manualBridge(register);
  const observed = promise.catch(error => error);
  const finished = jest.fn();
  child.stdio[4].on('finish', finished);
  child.emit('spawn');
  child.stdio[5].write(JSON.stringify({ version: 1, kind: 'runner-started', nonce,
    runnerPid: 4300, startTicks: '456', runnerPgid: 4300 }) + '\n');
  await Promise.resolve();
  expect(register).toHaveBeenCalledTimes(1);
  child.emit('close', 0, null);
  await jest.advanceTimersByTimeAsync(3000);
  expect(await observed).toMatchObject({ cleanupUnknown: true });
  expect(process.kill).not.toHaveBeenCalled();
  complete(released);
  await Promise.resolve();
  await Promise.resolve();
  expect(finished).not.toHaveBeenCalled();
  expect(released).not.toHaveBeenCalled();
  child.emit('close', 0, null);
});

test('graceful refusal before deadline cancels watchdog', async () => {
  jest.useFakeTimers();
  const { child, promise } = manualBridge();
  const observed = promise.catch(error => error);
  child.emit('spawn');
  controller.abort();
  child.emit('close', 0, null);
  expect(await observed).toMatchObject({ cleanupUnknown: true });
  expect(jest.getTimerCount()).toBe(0);
  await jest.advanceTimersByTimeAsync(3000);
  expect(process.kill).not.toHaveBeenCalled();
});
