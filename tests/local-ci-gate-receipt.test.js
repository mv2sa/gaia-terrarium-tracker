'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { reusableReceipt, receiptStore } = require('../scripts/local-ci/gate-receipt');
const candidate = Object.fromEntries(['fingerprint', 'candidateTree', 'sourceDigest', 'policyDigest', 'dependencyDigest', 'toolchainDigest', 'environmentDigest', 'comparisonBase'].map(key => [key, key]));
const passed = () => ({ ...candidate, version: 1, status: 'passed', runId: 'run', startedAt: 100, endedAt: 200,
  bootId: 'boot', commands: [{ id: 'test', status: 'pass' }] });
const options = { now: 300, boot: 'boot', commands: ['test'] };
const fixtureOwner = overrides => ({ version: 1, role: 'full-gate', kind: 'full-gate', phase: 'verifying',
  pid: 9999999, startTicks: '1', bootId: require('../scripts/local-ci/gate-receipt').bootId(),
  token: require('crypto').randomUUID(), consumers: [], ...overrides });

test('receipt requires exact identities, ordered passes, boot and bounded monotonic time', () => {
  expect(reusableReceipt(passed(), candidate, options)).toBe(true);
  for (const key of Object.keys(candidate)) expect(reusableReceipt({ ...passed(), [key]: 'changed' }, candidate, options)).toBe(false);
  for (const override of [{ version: 2 }, { status: 'warn' }, { bootId: 'old' }, { runId: '' },
    { startedAt: 500 }, { endedAt: 500 }, { startedAt: '100' }, { startedAt: -1 }, { endedAt: -1 },
    { commands: [] }, { commands: [{ id: 'test', status: 'warn' }] }]) expect(reusableReceipt({ ...passed(), ...override }, candidate, options)).toBe(false);
  expect(reusableReceipt(passed(), candidate, { ...options, now: -1 })).toBe(false);
  expect(reusableReceipt(passed(), candidate, { ...options, now: 86400101 })).toBe(false);
  expect(reusableReceipt({ commitSha: 'old', stages: [] }, candidate, options)).toBe(false);
  expect(reusableReceipt(null, candidate, options)).toBe(false);
});

test('one per-worktree receipt is atomic, lock rejects concurrent calls and stale boot invalidates pass', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    const store = receiptStore(root);
    const unlock = store.lock(); store.publish(passed());
    expect(store.read()).toEqual(passed());
    expect(() => store.lock()).toThrow('already running');
    unlock();
    const directory = path.join(root, '.git', 'ex02-full-gate');

    // Stale owner in phase 'verifying' preserves current receipt bytes upon reclaim
    fs.mkdirSync(path.join(directory, 'lock'), { mode: 0o700 });
    fs.writeFileSync(path.join(directory, 'lock', 'owner.json'), JSON.stringify(fixtureOwner({
      phase: 'verifying', bootId: '00000000-0000-0000-0000-000000000000'
    })), { mode: 0o600 });
    const releaseVerifying = store.lock();
    expect(store.read()).toEqual(passed());
    releaseVerifying();

    // Stale owner in phase 'running' invalidates pass upon reclaim
    fs.mkdirSync(path.join(directory, 'lock'), { mode: 0o700 });
    fs.writeFileSync(path.join(directory, 'lock', 'owner.json'), JSON.stringify(fixtureOwner({
      phase: 'running', bootId: '00000000-0000-0000-0000-000000000000'
    })), { mode: 0o600 });
    const releaseRunning = store.lock();
    expect(store.read()).toBeNull();
    releaseRunning();

    fs.writeFileSync(path.join(directory, 'current.json'), '{bad'); expect(store.read()).toBeNull();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('legacy, lifecycle, unknown role and surviving consumer lock owners block recovery; dead owner PID reuse reclaims', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-roles-'));
  const { spawn } = require('child_process');
  let survivingChild;
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    const store = receiptStore(root);
    const directory = path.join(root, '.git', 'ex02-full-gate');
    const lockDir = path.join(directory, 'lock');
    const writeOwner = data => {
      fs.rmSync(lockDir, { recursive: true, force: true });
      fs.mkdirSync(lockDir, { mode: 0o700 });
      if (data.version === 1) {
        data = fixtureOwner(data);
        if (data.bootId === 'old') data.bootId = '00000000-0000-0000-0000-000000000000';
        if (data.token === 'old') data.token = require('crypto').randomUUID();
      }
      fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify(data), { mode: 0o600 });
    };

    // Legacy owner (missing version) blocks recovery
    writeOwner({ pid: process.pid, startTicks: 'old', bootId: 'old', token: 'old' });
    expect(() => store.lock()).toThrow(/Legacy full-gate lock owner blocks recovery/);

    // Lifecycle owner blocks automatic reclaim
    writeOwner({ version: 1, role: 'lifecycle', kind: 'lifecycle', phase: 'retiring', pid: 9999999, startTicks: '1', bootId: 'old', token: 'old' });
    expect(() => store.lock()).toThrow(/Lifecycle full-gate lock blocks recovery/);

    // Unknown role blocks recovery
    writeOwner({ version: 1, role: 'unknown-service', kind: 'unknown', phase: 'running', pid: 9999999, startTicks: '1', bootId: 'old', token: 'old' });
    expect(() => store.lock()).toThrow(/Unknown full-gate lock role blocks recovery/);

    // Conflicting role and kind blocks recovery
    writeOwner({ version: 1, role: 'full-gate', kind: 'other-kind', phase: 'running', pid: 9999999, startTicks: '1', bootId: 'old', token: 'old' });
    expect(() => store.lock()).toThrow(/Conflicting full-gate lock role blocks recovery/);

    // Malformed consumer entry blocks recovery
    writeOwner({
      version: 1, role: 'full-gate', kind: 'full-gate', phase: 'running',
      pid: 9999999, startTicks: '1', bootId: require('../scripts/local-ci/gate-receipt').bootId(), token: 'old',
      consumers: [{ pid: 12345 }] // Missing startTicks
    });
    expect(() => store.lock()).toThrow(/Malformed gate consumer blocks recovery/);

    // Surviving consumer process blocks recovery
    survivingChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore' });
    const childTicks = require('../scripts/local-ci/gate-receipt').startTicks(survivingChild.pid);
    writeOwner({
      version: 1, role: 'full-gate', kind: 'full-gate', phase: 'running',
      pid: 9999999, startTicks: '1', bootId: require('../scripts/local-ci/gate-receipt').bootId(), token: 'old',
      consumers: [{ pid: survivingChild.pid, startTicks: childTicks }]
    });
    expect(() => store.lock()).toThrow(/Surviving gate consumer blocks recovery/);

    // After surviving consumer is killed and exited, lock can be reclaimed
    const exitPromise = new Promise(resolve => survivingChild.once('exit', resolve));
    survivingChild.kill('SIGKILL');
    await exitPromise;

    const reclaimed = store.lock();
    expect(reclaimed).toBeDefined();
    reclaimed();

    // PID reuse: dead owner recorded a PID that happens to match current process, but different startTicks
    writeOwner({
      version: 1, role: 'full-gate', kind: 'full-gate', phase: 'verifying',
      pid: process.pid, startTicks: '1',
      bootId: require('../scripts/local-ci/gate-receipt').bootId(), token: 'old'
    });
    const pidReusedUnlock = store.lock();
    expect(pidReusedUnlock).toBeDefined();
    pidReusedUnlock();
  } finally {
    if (survivingChild) {
      try { survivingChild.kill('SIGKILL'); } catch (_) {}
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('emptyowner race: empty or partial owner file fails closed with Invalid owner', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-empty-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    const store = receiptStore(root);
    const directory = path.join(root, '.git', 'ex02-full-gate');
    const lockDir = path.join(directory, 'lock');
    fs.mkdirSync(lockDir, { mode: 0o700 });

    // Empty file
    fs.writeFileSync(path.join(lockDir, 'owner.json'), '');
    expect(() => store.lock()).toThrow(/Invalid full-gate lock owner/);

    // Partial JSON
    fs.writeFileSync(path.join(lockDir, 'owner.json'), '{"pid":123');
    expect(() => store.lock()).toThrow(/Invalid full-gate lock owner/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('livegroup withdeadleader: leader PID is dead but process group has live child blocking recovery', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-group-'));
  const { spawn } = require('child_process');
  let leaderChild, groupChild;
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    const store = receiptStore(root);
    const directory = path.join(root, '.git', 'ex02-full-gate');
    const lockDir = path.join(directory, 'lock');

    // Spawn a detached leader process that immediately spawns a sibling and exits,
    // leaving a process running inside that same process group (PGID)
    groupChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
      detached: true,
      stdio: 'ignore'
    });
    // groupChild is detached so groupChild.pid is a PGID
    const groupPgid = groupChild.pid;

    fs.mkdirSync(lockDir, { mode: 0o700 });
    fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify(fixtureOwner({
      version: 1,
      role: 'full-gate',
      kind: 'full-gate',
      phase: 'running',
      pid: 9999999, // Dead leader PID
      startTicks: '1',
      bootId: require('../scripts/local-ci/gate-receipt').bootId(),
      consumers: [{ pid: groupPgid, startTicks: '1' }]
    })), { mode: 0o600 });

    // Because process group is alive, recovery must block
    expect(() => store.lock()).toThrow(/Surviving gate consumer blocks recovery/);

    // Terminate group child
    const exitPromise = new Promise(resolve => groupChild.once('exit', resolve));
    try { process.kill(-groupPgid, 'SIGKILL'); } catch (_) {}
    await exitPromise;

    const reclaimed = store.lock();
    expect(reclaimed).toBeDefined();
    reclaimed();
  } finally {
    if (groupChild) {
      try { process.kill(-groupChild.pid, 'SIGKILL'); } catch (_) {}
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('consumer recordpersistence failures throw without admitting process', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-persist-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    const store = receiptStore(root);
    const unlock = store.lock();

    // Register with non-existent PID where startTicks cannot be read
    expect(() => unlock.registerConsumer({ pid: 9999999 })).toThrow(/startTicks|Missing consumer/);

    unlock();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('malformed lock owner and symlinked evidence fail closed', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-unsafe-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    const store = receiptStore(root);
    const directory = path.join(root, '.git', 'ex02-full-gate');
    fs.mkdirSync(path.join(directory, 'lock'), { mode: 0o700 });
    fs.writeFileSync(path.join(directory, 'lock', 'owner.json'), '{}');
    expect(() => store.lock()).toThrow('Invalid');
    fs.rmSync(directory, { recursive: true });
    fs.symlinkSync(root, directory);
    expect(() => receiptStore(root)).toThrow('Unsafe');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
