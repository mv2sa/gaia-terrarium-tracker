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

test('receipt requires exact identities, ordered passes, boot and bounded monotonic time', () => {
  expect(reusableReceipt(passed(), candidate, options)).toBe(true);
  for (const key of Object.keys(candidate)) expect(reusableReceipt({ ...passed(), [key]: 'changed' }, candidate, options)).toBe(false);
  for (const override of [{ version: 2 }, { status: 'warn' }, { bootId: 'old' }, { runId: '' },
    { startedAt: 500 }, { endedAt: 500 }, { startedAt: '100' }, { commands: [] },
    { commands: [{ id: 'test', status: 'warn' }] }]) expect(reusableReceipt({ ...passed(), ...override }, candidate, options)).toBe(false);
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
    fs.mkdirSync(path.join(directory, 'lock'));
    fs.writeFileSync(path.join(directory, 'lock', 'owner.json'), JSON.stringify({ pid: process.pid, startTicks: 'old', bootId: 'old', token: 'old' }));
    const release = store.lock(); expect(store.read()).toBeNull(); release();
    fs.writeFileSync(path.join(directory, 'current.json'), '{bad'); expect(store.read()).toBeNull();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('malformed lock owner and symlinked evidence fail closed', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-unsafe-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    const store = receiptStore(root);
    const directory = path.join(root, '.git', 'ex02-full-gate');
    fs.mkdirSync(path.join(directory, 'lock'));
    fs.writeFileSync(path.join(directory, 'lock', 'owner.json'), '{}');
    expect(() => store.lock()).toThrow('Invalid');
    fs.rmSync(directory, { recursive: true });
    fs.symlinkSync(root, directory);
    expect(() => receiptStore(root)).toThrow('Unsafe');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
