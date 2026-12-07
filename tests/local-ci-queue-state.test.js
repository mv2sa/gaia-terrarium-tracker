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
