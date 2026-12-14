'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { ensureFullGate } = require('../scripts/local-ci/full-gate');
const { HEADROOM_BYTES, resourceReadinessRefusal } = require('../scripts/local-ci/resource-readiness');
const { digest, EXECUTION_POLICY_ID, isDesignReviewedOnlyEnvironmentDrift } = require('../scripts/local-ci/candidate-inputs');

let root, receipt, store;
const environmentDigest = environment => digest(JSON.stringify({ environment,
  scratchPolicy: 'private-per-run-v1', executionPolicy: EXECUTION_POLICY_ID }));
const candidate = reviewed => {
  const environment = { PATH: '/usr/bin:/bin' };
  if (reviewed) environment.DESIGN_REVIEWED = '1';
  return { fingerprint: reviewed ? 'reviewed' : 'ordinary', candidateTree: 'tree', sourceDigest: 'source',
    policyDigest: 'policy', dependencyDigest: 'deps', toolchainDigest: 'tools',
    comparisonBase: 'base', environmentDigest: environmentDigest(environment), environment };
};
const observers = {
  capacity: () => ({ disk: { freeBytes: 10 ** 10 }, inodes: { freeInodes: 100000 } }),
  storage: () => ({ status: 'available', performanceClass: 'solid-state' }),
  quota: () => ({ visibility: 'mount-options', status: 'within-limit' }),
  admission: () => ({ status: 'clear' }),
  processObserver: () => ({ status: 'clear' })
};
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-order-'));
  receipt = { ...candidate(false), version: 1, status: 'passed', runId: 'old', bootId: 'boot',
    startedAt: 100, endedAt: 101, commands: [{ id: 'test', status: 'pass' }] };
  delete receipt.environment;
  const unlock = jest.fn();
  unlock.token = 'token';
  store = { read: () => receipt, lock: () => unlock, invalidate: jest.fn(() => { receipt = null; }),
    recordRun: jest.fn(), setPhase: jest.fn(), assertOwned: jest.fn(), publish: jest.fn() };
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
function runGate(current, extra = {}) {
  return ensureFullGate({ cwd: root, scratchParent: root, leasePath: path.join(root, 'lease'),
    now: () => 200, getBootId: () => 'boot', capture: () => current, commands: ['test'],
    storeFactory: () => store, resourceObservers: observers, ...extra });
}

test.each(['sourceDigest', 'environmentDigest'])('blocked admission preserves receipt on %s drift', async field => {
  const before = receipt;
  const result = await runGate({ ...candidate(false), [field]: 'changed', fingerprint: 'changed' },
    { resourceObservers: { ...observers, admission: () => ({ status: 'active' }) } });
  expect(result.success).toBe(false);
  expect(receipt).toBe(before);
  expect(store.invalidate).not.toHaveBeenCalled();
});

test.each([[true, false], [false, true]])('review drift receipt=%s current=%s is actionable and preserved', async (old, current) => {
  receipt = { ...receipt, ...candidate(old) };
  delete receipt.environment;
  const before = receipt;
  const warning = jest.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    for (const resourceObservers of [
      { ...observers, admission: () => ({ status: 'active' }) },
      { ...observers, storage: () => ({ status: 'unavailable', performanceClass: 'unknown' }) }
    ]) {
      const result = await runGate(candidate(current), { resourceObservers });
      expect(result.error).toContain('DESIGN_REVIEWED');
      expect(result.error).toContain('reuse the existing receipt');
      expect(receipt).toBe(before);
    }
    expect(warning).toHaveBeenCalledTimes(2);
    expect(store.invalidate).not.toHaveBeenCalled();
  } finally { warning.mockRestore(); }
});

test('qualified cache miss revokes before snapshot execution', async () => {
  const snapshot = jest.fn(() => {
    expect(receipt).toBeNull();
    throw new Error('snapshot stopped');
  });
  const result = await runGate({ ...candidate(false), sourceDigest: 'changed' }, {
    snapshot, evidenceFactory: () => ({ preserve: () => null })
  });
  expect(result.success).toBe(false);
  expect(snapshot).toHaveBeenCalled();
  expect(store.invalidate).toHaveBeenCalled();
});

test.each(['real', 'mock'])('%s snapshot qualifies candidate disk before receipt revocation', async kind => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-scratch-'));
  const before = receipt;
  const snapshot = jest.fn();
  try {
    const current = { ...candidate(false), sourceDigest: 'changed',
      accounting: { depBytes: 1024 ** 3 }, ...(kind === 'real' ? { entries: [] } : {}) };
    const result = await runGate(current, { scratchParent: scratch, ...(kind === 'mock' ? { snapshot } : {}),
      resourceObservers: { ...observers, capacity: () => ({ disk: { freeBytes: 600 * 1024 ** 2 }, inodes: { freeInodes: 100000 } }) } });
    expect(result.success).toBe(false);
    expect(resourceReadinessRefusal(result.resourceReadiness).category).toBe('disk-capacity-insufficient');
    expect(result.resourceReadiness.disk.requiredBytes).toBe(1024 ** 3 + HEADROOM_BYTES);
    expect(receipt).toBe(before);
    expect(store.invalidate).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();
    expect(fs.readdirSync(scratch)).toEqual([]);
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});

test('candidate inode refusal preserves receipt before snapshot', async () => {
  const before = receipt;
  const snapshot = jest.fn();
  const result = await runGate({ ...candidate(false), sourceDigest: 'changed',
    entries: [{ path: 'a' }, { path: 'b' }] }, { snapshot,
    resourceObservers: { ...observers, capacity: () => ({ disk: { freeBytes: 10 ** 10 }, inodes: { freeInodes: 2 } }) } });
  expect(resourceReadinessRefusal(result.resourceReadiness).category).toBe('inode-capacity-insufficient');
  expect(result.resourceReadiness.inodes.requiredInodes).toBeGreaterThan(2);
  expect(receipt).toBe(before);
  expect(store.invalidate).not.toHaveBeenCalled();
  expect(snapshot).not.toHaveBeenCalled();
});

test('candidate disk refusal retains DESIGN_REVIEWED reuse hint', async () => {
  const before = receipt;
  const snapshot = jest.fn();
  const warning = jest.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const result = await runGate({ ...candidate(true), accounting: { depBytes: 1024 ** 3 } }, { snapshot,
      resourceObservers: { ...observers, capacity: () => ({ disk: { freeBytes: 600 * 1024 ** 2 }, inodes: { freeInodes: 100000 } }) } });
    expect(resourceReadinessRefusal(result.resourceReadiness).category).toBe('disk-capacity-insufficient');
    expect(result.error).toContain('DESIGN_REVIEWED');
    expect(result.error).toContain('reuse the existing receipt');
    expect(receipt).toBe(before);
    expect(store.invalidate).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();
  } finally { warning.mockRestore(); }
});

test('force revokes under lock even when validation fails', async () => {
  const result = await runGate(candidate(false), { force: true,
    validateCandidate: () => { throw new Error('refused'); } });
  expect(result.success).toBe(false);
  expect(store.invalidate).toHaveBeenCalled();
  expect(receipt).toBeNull();
});

test('review drift rejects array environments', () => {
  const current = candidate(true);
  expect(isDesignReviewedOnlyEnvironmentDrift(receipt, { ...current, environment: [] })).toBe(false);
});

test.each([
  ['forced', { force: true }],
  ['expired', { now: () => 86400200 }],
  ['wrong boot', { getBootId: () => 'another-boot' }],
  ['non-passing', {}]
])('%s receipt never emits a reuse hint', async (kind, extra) => {
  if (kind === 'non-passing') receipt.status = 'failed';
  const warning = jest.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const result = await runGate(candidate(true), { ...extra,
      validateCandidate: () => { throw new Error('validation refused'); } });
    expect(result.success).toBe(false);
    expect(result.error).not.toContain('DESIGN_REVIEWED');
    expect(warning.mock.calls.flat().join(' ')).not.toContain('DESIGN_REVIEWED');
  } finally { warning.mockRestore(); }
});

test('review drift after revocation never emits a reuse hint', async () => {
  const warning = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const snapshot = jest.fn(() => { throw new Error('snapshot stopped'); });
  try {
    const result = await runGate(candidate(true), {
      snapshot, evidenceFactory: () => ({ preserve: () => null })
    });
    expect(result.success).toBe(false);
    expect(snapshot).toHaveBeenCalled();
    expect(receipt).toBeNull();
    expect(result.error).not.toContain('DESIGN_REVIEWED');
    expect(warning.mock.calls.flat().join(' ')).not.toContain('DESIGN_REVIEWED');
  } finally { warning.mockRestore(); }
});
