'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { setInterval: interval } = require('timers/promises');
const { superviseGate } = require('../scripts/local-ci/ae03/supervise');
const { groupAlive, identity } = require('../scripts/local-ci/delivery-supervision');
const { waitForJsonFile } = require('./helpers/delivery-waits');

let dir, npm, scratchParent;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae03-supervise-'));
  npm = path.join(dir, 'npm');
  scratchParent = path.join(dir, 'scratch');
  fs.writeFileSync(npm, `#!${process.execPath}
const fs = require('fs');
const { spawn } = require('child_process');
fs.writeFileSync(process.env.RESULT + '.leader', String(process.pid));
if (process.env.MODE === 'wait') setInterval(() => {}, 1000);
if (process.env.MODE === 'ignore') {
  process.on('SIGTERM', () => {});
  setInterval(() => {}, 1000);
}
if (process.env.MODE === 'clean-exit') {
  process.on('SIGTERM', () => process.exit(0));
  setInterval(() => {}, 1000);
}
if (process.env.MODE === 'descendant') {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore' });
  fs.writeFileSync(process.env.RESULT + '.pid', String(child.pid));
  child.unref();
}
fs.writeFileSync(process.env.RESULT, JSON.stringify(process.argv.slice(2)));
`, { mode: 0o700 });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function options(mode, extra = {}) {
  return { cwd: dir, scratchParent, npm, env: { RESULT: path.join(dir, 'result'), MODE: mode },
    runtimeMs: 5000, cleanupGraceMs: 300, ...extra };
}
function ready() {
  return waitForJsonFile(path.join(dir, 'result'), { timeoutMs: 3000, message: 'Fixture did not start' });
}

async function waitForGroupGone(group) {
  if (!groupAlive(group)) return;
  try {
    for await (const _ of interval(20, undefined, { signal: AbortSignal.timeout(3000) })) {
      if (!groupAlive(group)) return;
    }
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('Fixture group did not settle');
    throw error;
  }
}

test('runs fixed argv and proves normal close and group absence', async () => {
  const result = await superviseGate(options('exit'));
  expect(JSON.parse(fs.readFileSync(path.join(dir, 'result')))).toEqual([
    'run', 'ci:all', '--', '--scratch-parent', scratchParent,
  ]);
  expect(result).toMatchObject({ code: 0, signal: null, stopped: false, timedOut: false, closed: true, groupGone: true });
  expect(Number.isSafeInteger(result.startedAt)).toBe(true);
  expect(Number.isSafeInteger(result.exitedAt)).toBe(true);
  expect(result.exitedAt).toBeGreaterThanOrEqual(result.startedAt);
});

test('abort terminates the owned group without reporting success', async () => {
  const controller = new AbortController();
  const pending = superviseGate(options('wait', { signal: controller.signal }));
  await ready();
  controller.abort();
  expect(await pending).toMatchObject({ code: null, signal: 'SIGTERM', stopped: true, timedOut: false, closed: true, groupGone: true });
});

test('monotonic execution deadline stops the owned group', async () => {
  const result = await superviseGate(options('wait', { runtimeMs: 400 }));
  expect(result).toMatchObject({ code: null, signal: 'SIGTERM', stopped: true, timedOut: true, closed: true, groupGone: true });
});

test('a zero exit after timeout is still a timed-out stop', async () => {
  const result = await superviseGate(options('clean-exit', { runtimeMs: 400 }));
  expect(result).toMatchObject({ code: 0, signal: null, stopped: true, timedOut: true, closed: true, groupGone: true });
});

test('unclosed child after grace remains unknown with no exit timestamp', async () => {
  const controller = new AbortController();
  const pending = superviseGate(options('ignore', { signal: controller.signal }));
  await ready();
  const pid = Number(fs.readFileSync(path.join(dir, 'result.leader'), 'utf8'));
  try {
    controller.abort();
    const result = await pending;
    expect(result).toMatchObject({ stopped: true, timedOut: false, closed: false, groupGone: false, exitedAt: null });
  } finally {
    process.kill(pid, 'SIGKILL');
    await waitForGroupGone(pid);
  }
});

test('a surviving group member prevents a cleanup claim after leader exit', async () => {
  let pid;
  try {
    const result = await superviseGate(options('descendant'));
    pid = Number(fs.readFileSync(path.join(dir, 'result.pid'), 'utf8'));
    expect(result).toMatchObject({ code: 0, stopped: false, timedOut: false, closed: true, groupGone: false });
  } finally {
    if (pid) {
      const group = identity(pid).group;
      try { process.kill(pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
      await waitForGroupGone(group);
    }
  }
});

test('unknown group state fails closed', async () => {
  jest.resetModules();
  jest.doMock('../scripts/local-ci/delivery-supervision', () => {
    const actual = jest.requireActual('../scripts/local-ci/delivery-supervision');
    return { ...actual, groupAlive: () => { throw new Error('unavailable'); } };
  });
  try {
    const mocked = require('../scripts/local-ci/ae03/supervise');
    const result = await mocked.superviseGate(options('exit'));
    expect(result).toMatchObject({ code: 0, closed: true, groupGone: false });
  } finally {
    jest.dontMock('../scripts/local-ci/delivery-supervision');
    jest.resetModules();
  }
});

test('pre-aborted requests do not spawn', async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(superviseGate(options('exit', { signal: controller.signal }))).rejects.toThrow('already aborted');
  expect(fs.existsSync(path.join(dir, 'result'))).toBe(false);
});
