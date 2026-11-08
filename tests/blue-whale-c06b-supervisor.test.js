'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { runC06bWorker } = require('./helpers/blue-whale-c06b-supervisor');
const { BUDGETS, runWorker } = require('./helpers/blue-whale-c05b');

const CASE_ID = 'entries-5000';
const SUCCESS = Object.freeze({ id: CASE_ID, passed: true, milestone: 'C06-b', peakNodeRssBytes: 1234 });

let root;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'c06b-supervisor-unit-'));
  fs.chmodSync(root, 0o700);
  jest.spyOn(fs, 'statfsSync').mockReturnValue({ bavail: 2_000_000, bsize: 4096 });
});
afterEach(() => { jest.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

function makeChildFrame() {
  const child = new EventEmitter();
  child.pid = 41321;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const spawnImpl = jest.fn(() => child);
  const killGroup = jest.fn();
  const groupProbe = jest.fn(() => []);
  return { child, spawnImpl, killGroup, groupProbe, groupPause: async () => {} };
}

function baseOptions(overrides = {}) {
  return {
    id: CASE_ID,
    artifactRoot: root,
    workspace: root,
    ...makeChildFrame(),
    ...overrides
  };
}

test('exact-5000 success requires one valid IPC result, a closed leader, and repeated quiet-group probes', async () => {
  const frame = makeChildFrame();
  let timerCallback;
  let timerDelay;
  const supervisedTimes = [0n, 620_000_000_000n];
  const groupProbe = jest.fn(() => []);
  const clearTimeoutFn = jest.fn();
  const promise = runC06bWorker({
    id: CASE_ID,
    artifactRoot: root,
    workspace: root,
    ...frame,
    groupProbe,
    supervisedNow: () => supervisedTimes.shift(),
    setTimeoutFn: (callback, delay) => { timerCallback = callback; timerDelay = delay; return 'owned-timer'; },
    clearTimeoutFn
  });
  const [binary, args, spawnOptions] = frame.spawnImpl.mock.calls[0];
  expect(binary).toBe('/bin/bash');
  expect(args[1]).toBe('ulimit -n 64 || exit $?; exec "$@"');
  expect(args[2]).toBe('c05b-worker');
  expect(args[3]).toBe(process.execPath);
  expect(args[4]).toBe('--max-old-space-size=128');
  expect(args[5]).toBe(require.resolve('./helpers/blue-whale-c05b-worker'));
  expect(args.slice(6)).toEqual([CASE_ID, root, root]);
  expect(spawnOptions).toMatchObject({ cwd: root, shell: false, detached: true,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  expect(Object.keys(spawnOptions.env).sort()).toEqual(['HOME', 'LANG', 'LC_ALL', 'PATH', 'TMPDIR', 'TZ']);
  expect(spawnOptions.env).toEqual({ PATH: '/usr/bin:/bin', HOME: root, TMPDIR: root,
    LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TZ: 'Etc/UTC' });
  expect(timerDelay).toBe(1200000);

  frame.child.emit('message', SUCCESS);
  frame.child.emit('close', 0, null);
  const result = await promise;
  expect(result).toMatchObject({ id: CASE_ID, passed: true, ownedGroupQuiescent: true,
    supervisedElapsedMs: 620000, effectiveCaseLimitMs: 1200000,
    supervisionPolicyRevision: 'owner-approved-exact-5000-apply-900s-case-1200s' });
  expect(groupProbe).toHaveBeenCalledTimes(2);
  expect(clearTimeoutFn).toHaveBeenCalledWith('owned-timer');
});

test('all other cases delegate to unchanged C05 supervisor with its 600-second case budget', async () => {
  const frame = makeChildFrame();
  let delay;
  const setTimeoutSpy = jest.spyOn(global, 'setTimeout').mockImplementation((_callback, value) => {
    delay = value;
    return 'c05-timer';
  });
  const clearTimeoutSpy = jest.spyOn(global, 'clearTimeout').mockImplementation(() => {});
  try {
    const promise = runC06bWorker({ id: 'baseline', artifactRoot: root, workspace: root, ...frame,
      groupProbe: jest.fn(() => []), groupPause: async () => {} });
    expect(frame.spawnImpl).toHaveBeenCalledTimes(1);
    expect(delay).toBe(600000);
    frame.child.emit('message', { id: 'baseline', passed: true });
    frame.child.emit('close', 0, null);
    expect((await promise).id).toBe('baseline');
    expect(runWorker).toBeDefined();
    expect(BUDGETS.caseMs).toBe(600000);
    const late = makeChildFrame();
    const times = [0n, 620_000_000_000n];
    const lateRun = runC06bWorker({ id: 'baseline', artifactRoot: root, workspace: root, ...late,
      supervisedNow: () => times.shift(), groupProbe: () => [], groupPause: async () => {} });
    late.child.emit('message', { id: 'baseline', passed: true });
    late.child.emit('close', 0, null);
    await expect(lateRun).rejects.toMatchObject({ code: 'C05_RESOURCE_BUDGET',
      groupQuiescent: true, supervisedElapsedMs: 620000 });
  } finally {
    setTimeoutSpy.mockRestore();
    clearTimeoutSpy.mockRestore();
  }
});

test('the 1200-second timer kills only the owned negative process group and waits for close/quiescence', async () => {
  const frame = makeChildFrame();
  let timerCallback;
  const probes = jest.fn(() => []);
  const pause = jest.fn(() => new Promise(resolve => setImmediate(resolve)));
  const promise = runC06bWorker({
    id: CASE_ID,
    artifactRoot: root,
    workspace: root,
    ...frame,
    groupProbe: probes,
    groupPause: pause,
    supervisedNow: (() => { const values = [0n, 1000000000n]; return () => values.shift(); })(),
    setTimeoutFn: (callback, delay) => { expect(delay).toBe(1200000); timerCallback = callback; return 1; },
    clearTimeoutFn() {}
  });
  timerCallback();
  expect(frame.killGroup).toHaveBeenCalledWith(-frame.child.pid, 'SIGKILL');
  frame.child.emit('close', null, 'SIGKILL');
  await expect(promise).rejects.toMatchObject({ code: 'C05_CASE_TIMEOUT', groupQuiescent: true,
    supervisedElapsedMs: 1000, effectiveCaseLimitMs: 1200000 });
  expect(probes).toHaveBeenCalledTimes(2);
  expect(pause).toHaveBeenCalledTimes(1);
});

test('late worker refusal cannot override an elapsed whole-case budget', async () => {
  const frame = makeChildFrame();
  const times = [0n, 1200001000000n];
  const promise = runC06bWorker({
    id: CASE_ID,
    artifactRoot: root,
    workspace: root,
    ...frame,
    groupProbe: jest.fn(() => []),
    groupPause: async () => {},
    supervisedNow: () => times.shift(),
    setTimeoutFn: () => 1,
    clearTimeoutFn() {}
  });
  frame.child.emit('message', { id: CASE_ID, passed: false, code: 'C06B_EXPECTED_REFUSAL' });
  frame.child.emit('close', 1, null);
  await expect(promise).rejects.toMatchObject({ code: 'C05_RESOURCE_BUDGET', originalCode: 'C06B_EXPECTED_REFUSAL',
    groupQuiescent: true, supervisedElapsedMs: 1200001, effectiveCaseLimitMs: 1200000,
    measurements: { phase: { name: 'owned-group-supervision', limitMs: 1200000, budgetMs: 1200000 } } });
});

test.each(['stdout', 'stderr', 'duplicate', 'wrong-id', 'circular', 'oversize', 'unicode-oversize', 'bad-milestone'])(
  'malformed evidence or unexpected %s remains a fail-closed owned-group failure', async mode => {
    const frame = makeChildFrame();
    const promise = runC06bWorker({ id: CASE_ID, artifactRoot: root, workspace: root, ...frame,
      groupProbe: jest.fn(() => []), groupPause: () => new Promise(resolve => setImmediate(resolve)),
      setTimeoutFn: () => 1, clearTimeoutFn() {} });
    const valid = { ...SUCCESS };
    if (mode === 'stdout') frame.child.stdout.emit('data', Buffer.from('unexpected output'));
    else if (mode === 'stderr') frame.child.stderr.emit('data', Buffer.from('unexpected output'));
    else if (mode === 'duplicate') {
      frame.child.emit('message', valid);
      frame.child.emit('message', valid);
    } else if (mode === 'wrong-id') frame.child.emit('message', { ...valid, id: 'other-job' });
    else if (mode === 'circular') {
      valid.self = valid;
      frame.child.emit('message', valid);
    } else if (mode === 'oversize') {
      frame.child.emit('message', { ...valid, extra: 'x'.repeat(BUDGETS.ipcBytes + 1) });
    } else if (mode === 'unicode-oversize') {
      const message = { ...valid, extra: 'π'.repeat(BUDGETS.ipcBytes / 2) };
      expect(JSON.stringify(message).length).toBeLessThan(BUDGETS.ipcBytes);
      frame.child.emit('message', message);
    } else frame.child.emit('message', { ...valid, milestone: 'wrong' });
    frame.child.emit('close', null, 'SIGKILL');
    const error = await promise.catch(value => value);
    expect(error.code).toBe(mode === 'stdout' || mode === 'stderr'
      ? 'C05_UNEXPECTED_WORKER_OUTPUT' : 'C05_INVALID_EVIDENCE');
    expect(error.groupQuiescent).toBe(true);
    expect(frame.killGroup).toHaveBeenCalledWith(-frame.child.pid, 'SIGKILL');
  }
);

test('missing evidence, child faults, and synchronous spawn refusal cannot qualify the case', async () => {
  const missing = makeChildFrame();
  const waiting = runC06bWorker({ id: CASE_ID, artifactRoot: root, workspace: root, ...missing,
    groupProbe: jest.fn(() => []), groupPause: async () => {}, setTimeoutFn: () => 1, clearTimeoutFn() {} });
  missing.child.emit('close', 0, null);
  await expect(waiting).rejects.toMatchObject({ code: 'C05_WORKER_REJECTED', groupQuiescent: true });

  const faulty = makeChildFrame();
  const asynchronous = runC06bWorker({ id: CASE_ID, artifactRoot: root, workspace: root, ...faulty,
    groupProbe: jest.fn(() => []), groupPause: async () => {}, setTimeoutFn: () => 1, clearTimeoutFn() {} });
  faulty.child.emit('error', new Error('private child error'));
  faulty.child.emit('close', null, 'SIGKILL');
  await expect(asynchronous).rejects.toMatchObject({ code: 'C05_PROFILE_BLOCKED', groupQuiescent: true });

  const blocked = runC06bWorker({ id: CASE_ID, artifactRoot: root, workspace: root,
    spawnImpl() { throw new Error('private spawn error'); } });
  await expect(blocked).rejects.toHaveProperty('code', 'C05_PROFILE_BLOCKED');
  await expect(runC06bWorker({ id: CASE_ID, artifactRoot: root, workspace: root }))
    .rejects.toHaveProperty('code', 'C05_PROFILE_BLOCKED');
});

test('surviving consumers are killed/rejected and inaccessible groups never certify cleanup', async () => {
  const survivor = makeChildFrame();
  const states = [[{ pid: 41322, state: 'S' }], [{ pid: 41322, state: 'Z' }], [{ pid: 41322, state: 'Z' }]];
  const survivorRun = runC06bWorker({ id: CASE_ID, artifactRoot: root, workspace: root, ...survivor,
    groupProbe: () => states.shift() || [], groupPause: async () => {}, setTimeoutFn: () => 1, clearTimeoutFn() {} });
  survivor.child.emit('message', SUCCESS);
  survivor.child.emit('close', 0, null);
  await expect(survivorRun).rejects.toMatchObject({ code: 'C05_GROUP_SURVIVOR',
    orphanedConsumersTerminated: true, groupQuiescent: true });
  expect(survivor.killGroup).toHaveBeenCalledWith(-survivor.child.pid, 'SIGKILL');

  const inaccessible = makeChildFrame();
  let elapsed = 0;
  const inaccessibleRun = runC06bWorker({ id: CASE_ID, artifactRoot: root, workspace: root, ...inaccessible,
    groupProbe() { throw new Error('private procfs failure'); }, groupPause: async () => { elapsed += 2500; },
    groupNow: () => elapsed, setTimeoutFn: () => 1, clearTimeoutFn() {} });
  inaccessible.child.emit('message', SUCCESS);
  inaccessible.child.emit('close', 0, null);
  await expect(inaccessibleRun).rejects.toMatchObject({ code: 'C05_GROUP_UNCONFIRMED', groupQuiescent: false });

  const noLeaderClose = makeChildFrame();
  let fireDeadline;
  const missingLeader = runC06bWorker({ id: CASE_ID, artifactRoot: root, workspace: root, ...noLeaderClose,
    groupProbe: jest.fn(() => []), groupPause: async () => {}, setTimeoutFn: callback => { fireDeadline = callback; return 1; },
    clearTimeoutFn() {} });
  noLeaderClose.child.emit('message', SUCCESS);
  fireDeadline();
  await expect(missingLeader).rejects.toMatchObject({ code: 'C05_CASE_TIMEOUT', groupQuiescent: false });
});
