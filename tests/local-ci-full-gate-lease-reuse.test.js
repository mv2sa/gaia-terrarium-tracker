'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { ensureFullGate } = require('../scripts/local-ci/full-gate');
const { receiptStore, bootId } = require('../scripts/local-ci/gate-receipt');
const { acquireHeavyRunLease } = require('../scripts/local-ci/resource-readiness');

let root, leasePath, candidate, store;
const processObserver = () => ({ status: 'clear' });
const observers = {
  capacity: () => ({ disk: { freeBytes: 100 * 1024 ** 3 }, inodes: { freeInodes: 100000 } }),
  storage: () => ({ status: 'available', performanceClass: 'solid-state' }),
  quota: () => ({ visibility: 'mount-options', status: 'within-limit' }),
  processObserver
};
const options = extra => ({ cwd: root, scratchParent: root, leasePath, resourceObservers: observers,
  capture: () => candidate, commands: ['test'], recordGateRecurrence: () => {}, ...extra });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-reuse-'));
  execFileSync('/usr/bin/git', ['init', '-q', root]);
  leasePath = path.join(root, 'lease');
  candidate = Object.fromEntries(['fingerprint', 'candidateTree', 'sourceDigest', 'policyDigest', 'dependencyDigest',
    'toolchainDigest', 'environmentDigest', 'comparisonBase'].map(key => [key, `${key}-value`]));
  store = receiptStore(root);
  const now = Date.now();
  store.publish({ ...candidate, version: 1, status: 'passed', runId: 'prior', bootId: bootId(),
    startedAt: now - 100, endedAt: now, commands: [{ id: 'test', status: 'pass' }] });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

test('exact reuse asserts worktree ownership without touching an active lease', async () => {
  const release = acquireHeavyRunLease({ leasePath, processObserver });
  const owner = fs.readFileSync(path.join(leasePath, 'owner.json'));
  const acquireLease = jest.fn();
  const assertOwned = jest.spyOn(store, 'assertOwned');
  try {
    const result = await ensureFullGate(options({ acquireLease, storeFactory: () => store }));
    expect(result).toMatchObject({ success: true, reused: true, resourceReadiness: { admission: { status: 'unavailable' } } });
    expect(acquireLease).not.toHaveBeenCalled();
    expect(assertOwned.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(fs.readFileSync(path.join(leasePath, 'owner.json'))).toEqual(owner);
  } finally { release(); }
});

test('receipt verification refuses lost worktree ownership', async () => {
  const original = store.assertOwned;
  let calls = 0;
  jest.spyOn(store, 'assertOwned').mockImplementation(() => {
    if (++calls === 3) throw new Error('fixture ownership lost');
    return original();
  });
  const result = await ensureFullGate(options({ storeFactory: () => store }));
  expect(result.success).toBe(false);
  expect(result.error).toContain('ownership lost');
});

test.each(['sourceDigest', 'dependencyDigest', 'force'])('cache miss %s refuses before inspector, snapshot or gate', async drift => {
  const release = acquireHeavyRunLease({ leasePath, processObserver });
  const inspector = jest.fn(), snapshot = jest.fn(), run = jest.fn();
  if (drift !== 'force') candidate = { ...candidate, [drift]: 'changed' };
  try {
    const result = await ensureFullGate(options({
      commands: undefined, force: drift === 'force', inspector, snapshot, run
    }));
    expect(result.success).toBe(false);
    expect(inspector).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(leasePath, 'owner.json'))).toBe(true);
  } finally { release(); }
});

test('fresh worktree refused by held host lease does not create ex02-full-gate directory', async () => {
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-fresh-'));
  execFileSync('/usr/bin/git', ['init', '-q', fresh]);
  const release = acquireHeavyRunLease({ leasePath, processObserver });
  const capture = jest.fn();
  try {
    const result = await ensureFullGate(options({ cwd: fresh, capture }));
    expect(result.success).toBe(false);
    expect(capture).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(fresh, '.git', 'ex02-full-gate'))).toBe(false);
  } finally {
    release();
    fs.rmSync(fresh, { recursive: true, force: true });
  }
});

test.each(['verified', 'drift', 'cleanup'])('failed files require verified identity and cleanup: %s', async variant => {
  let captures = 0;
  const disposable = { cwd: root, verify: () => {}, cleanup: () => {} };
  const result = await ensureFullGate(options({
    force: true,
    capture: () => ++captures > 1 && variant === 'drift' ? { ...candidate, fingerprint: 'changed', sourceDigest: 'changed' } : candidate,
    snapshot: () => disposable,
    evidenceFactory: () => ({ preserve: () => 'fixture' }),
    run: async () => [{ id: 'test', status: 'fail', exitCode: 1 }],
    readJestEvidence: () => ({ jest: { cases: [
      { status: 'failed', file: 'tests/b.test.js' }, { status: 'failed', file: 'tests/a.test.js' },
      { status: 'failed', file: 'tests/a.test.js' }, { status: 'failed', file: 'tests/../escape.test.js' },
      { status: 'failed', file: '/tests/absolute.test.js' }, { status: 'passed', file: 'tests/pass.test.js' }
    ] } }),
    ...(variant === 'cleanup' ? { snapshot: () => ({ ...disposable, cleanup: () => { throw new Error('cleanup'); } }) } : {})
  }));
  expect(result.success).toBe(false);
  if (variant === 'verified') expect(result.failedFiles).toEqual(['tests/a.test.js', 'tests/b.test.js']);
  else expect(result.failedFiles).toBeUndefined();
});
