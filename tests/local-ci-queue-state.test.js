'use strict';

const s = require('../scripts/local-ci/queue/state');

test('validates clock samples and rejects monotonic regressions', () => {
  const time = s.sample(() => ({ boot: 'boot-1', monotonic: 10, wall: 20 }));
  const state = { version: 1, boot: time.boot, monotonic: 11, wall: 20, next: 1,
    scope: { device: 0, inode: 1 }, blocked: null, requests: [] };
  expect(() => s.validateState(state, time)).toThrow('GAIA_QUEUE_CLOCK_CHANGED');
  expect(() => s.sample(() => null)).toThrow('GAIA_QUEUE_CLOCK_UNAVAILABLE');
});

test('projects an empty capacity-one queue', () => {
  expect(s.projection({ boot: 'boot', blocked: null, requests: [] })).toMatchObject({
    capacity: 1, queueHealth: 'healthy', active: null, requests: []
  });
});

test('enforces terminal outcomes and completed cleanup', () => {
  const sha = 'a'.repeat(40);
  const sourcePin = { head: sha, candidateTree: sha, comparisonBase: sha, sourceDigest: sha, policyDigest: sha };
  const candidatePin = { ...sourcePin, dependencyDigest: sha, toolchainDigest: sha, environmentDigest: sha, fingerprint: sha };
  const result = { outcome: 'passed', nativeRunId: 'run-1', reused: false, cleanup: 'confirmed',
    deliveryAuthoritative: false, liveBaseMatchedAtEnd: null, observedRemoteMaster: null,
    toolsetPrepared: false, toolsetPartial: false, drift: [] };
  const r = { id: '1'.repeat(32), sequence: 1, kind: 'validate', checkout: '/checkout', label: null,
    baseMode: 'live-master', expectedBase: sha, force: true, designReviewed: false, toolset: null,
    sourcePin, candidatePin, phase: 'completed', consumed: true, createdAt: 1, createdMono: 1,
    deadlineAt: 2, deadlineMono: 2, runtimeMs: s.MIN_RUNTIME_MS, boot: 'boot', claimedAt: 1,
    worker: null, stopRequestedAt: null, dequeue: null, terminalAt: 2, reason: null, result };
  expect(() => s.validateRequest(r, 2)).not.toThrow();
  for (const kind of ['validate', 'prepare-and-validate']) {
    expect(() => s.validateRequest({ ...r, kind, result: { ...result, nativeRunId: null } }, 2))
      .toThrow('GAIA_QUEUE_STATE_INVALID');
  }
  expect(() => s.validateRequest({ ...r, kind: 'toolset-prepare', result: { ...result, nativeRunId: null } }, 2))
    .not.toThrow();
  for (const change of [{ result: null }, { result: { ...result, outcome: 'failed' } },
    { result: { ...result, cleanup: 'unknown' } }, { consumed: false },
    { phase: 'cancelled' }, { phase: 'queued', terminalAt: null }]) {
    expect(() => s.validateRequest({ ...r, ...change }, 2)).toThrow('GAIA_QUEUE_STATE_INVALID');
  }
  expect(() => s.validateRequest({ ...r, checkout: `/${'x'.repeat(512)}` }, 2)).toThrow('GAIA_QUEUE_STATE_INVALID');
  const toolset = { nodeDistribution: '/node', nodeDistributionSha256: 'a'.repeat(64),
    shellcheck: null, hadolint: null };
  for (const change of [{ nodeDistribution: `/${'x'.repeat(512)}` },
    { shellcheck: { path: `/${'x'.repeat(512)}`, sha256: 'a'.repeat(64) } },
    { hadolint: { path: `/${'x'.repeat(512)}`, sha256: 'a'.repeat(64) } }]) {
    expect(() => s.validateToolsetSpec({ ...toolset, ...change })).toThrow('GAIA_QUEUE_STATE_INVALID');
  }
});

test('validates readable and legacy run IDs and builds bounded slugs and Dagu labels', () => {
  const hex12 = 'a1b2c3d4e5f6';
  const fixedRandom = size => Buffer.from((size === 6 ? hex12 : 'ab'.repeat(size)).slice(0, size * 2), 'hex');
  expect(s.ID.test('1'.repeat(32))).toBe(true);
  expect(s.ID.test(`pr60-sensor-prune-final-${hex12}`)).toBe(true);
  expect(s.ID.test(`${'x'.repeat(51)}-${hex12}`)).toBe(true);
  expect(s.ID.test(`${'x'.repeat(52)}-${hex12}`)).toBe(false);
  for (const invalid of ['', 'latest', 'bad', `-leading-${hex12}`, `pr60:bad-${hex12}`, `pr60/bad-${hex12}`, `pr60.bad-${hex12}`, 'a'.repeat(31)]) {
    expect(s.ID.test(invalid)).toBe(false);
  }
  expect(s.extractPrNumber('pr60-fix')).toBe(60);
  expect(s.extractPrNumber('PR-123_test')).toBe(123);
  expect(s.extractPrNumber('pr_7/check')).toBe(7);
  expect(s.extractPrNumber('pr60')).toBe(60);
  expect(s.extractPrNumber('pr1vacy')).toBeNull();
  expect(s.extractPrNumber('pr0-bad')).toBeNull();
  expect(s.composeLabel({ pr: 60, label: 'sensor-prune-final' })).toBe('pr60-sensor-prune-final');
  expect(s.composeLabel({ pr: 60, label: 'pr-60-sensor-prune' })).toBe('pr-60-sensor-prune');
  expect(s.composeLabel({ pr: 60, label: 'pr-59-old' })).toBe('pr60-pr-59-old');
  expect(s.composeLabel({ pr: 60, branch: 'feat/sensor-prune' })).toBe('pr60-feat/sensor-prune');
  expect(s.composeLabel({ pr: 60, branch: 'master' })).toBe('pr60');
  expect(s.composeLabel({ branch: 'feat/my+branch@2' })).toBe('feat/my-branch-2');
  expect(s.composeLabel({ branch: 'master' })).toBe('master');
  expect(s.composeLabel({ branch: 'HEAD' })).toBeNull();
  expect(s.composeLabel({ pr: 60, label: 'a'.repeat(120) })).toHaveLength(120);
  expect(s.buildRequestId({ pr: 60, label: 'v3.25:check', randomBytes: fixedRandom })).toBe(`pr60-v3-25-check-${hex12}`);
  expect(s.buildRequestId({ label: 'x'.repeat(80), randomBytes: fixedRandom })).toBe(`${'x'.repeat(51)}-${hex12}`);
  expect(s.buildRequestId({ label: 'latest', randomBytes: fixedRandom })).toBe(`latest-${hex12}`);
  expect(s.buildRequestId({ label: '...', randomBytes: fixedRandom })).toBe('ab'.repeat(16));
  expect(s.buildRequestId({ randomBytes: fixedRandom })).toBe('ab'.repeat(16));
  expect(s.buildDaguLabels({ label: 'pr60-v3.25:Check/Final' })).toEqual(['pr=60', 'label=pr60-v3.25-check/final']);
  expect(s.buildDaguLabels({ pr: 42, label: 'wt-a' })).toEqual(['pr=42', 'label=wt-a']);
  expect(s.buildDaguLabels({ label: '...' })).toEqual([]);
  expect(s.buildDaguLabels({})).toEqual([]);
});
