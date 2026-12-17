'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createQueueStore } = require('../scripts/local-ci/queue/store');
const s = require('../scripts/local-ci/queue/state');

let dir, time, store;
const id = n => String(n).padStart(32, '0');
const sha = 'a'.repeat(40);
const sourcePin = { head: sha, candidateTree: sha, comparisonBase: sha, sourceDigest: sha, policyDigest: sha };
const candidatePin = { ...sourcePin, dependencyDigest: sha, toolchainDigest: sha, environmentDigest: sha, fingerprint: sha };
const worker = { pid: 2, pgid: 2, startTicks: '1', bootId: 'boot-1' };
const result = { outcome: 'passed', nativeRunId: 'run-1', reused: false, cleanup: 'confirmed',
  deliveryAuthoritative: false, liveBaseMatchedAtEnd: null, observedRemoteMaster: null,
  toolsetPrepared: false, toolsetPartial: false, drift: [] };
const spec = n => ({ id: id(n), kind: 'validate', checkout: '/checkout', expectedBase: sha, sourcePin, candidatePin });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-test-'));
  time = { boot: 'boot-1', monotonic: 100, wall: 1000 };
  store = createQueueStore({ commonDir: dir, clock: () => ({ ...time }), inspectAdmission: () => ({ status: 'busy', lease: 'present' }) });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

test('reserves, orders, claims, stops and finishes requests', () => {
  expect(store.status().requests).toEqual([]);
  store.reserve(spec(1));
  expect(() => store.reserve(spec(2))).toThrow('GAIA_QUEUE_SUBMISSION_UNRESOLVED');
  store.confirm(id(1)); store.reserve(spec(2)); store.confirm(id(2));
  expect(store.beginExecution(id(2), { worker }).status).toBe('fifo-blocked');
  expect(store.beginExecution(id(1), { worker, phase: 'preparing-toolset' }).status).toBe('claimed');
  store.updateExecution(id(1), { worker, phase: 'running' });
  store.requestStop(id(1));
  expect(store.getRequest(id(1)).stopRequestedAt).toBe(time.wall);
  expect(() => store.finishExecution(id(1), { phase: 'completed', result, worker })).toThrow('GAIA_QUEUE_STOP_REQUESTED');
  store.finishExecution(id(1), { phase: 'aborted', result: { ...result, outcome: 'aborted' }, worker });
  expect(store.beginExecution(id(2), { worker }).status).toBe('claimed');
  expect(store.beginExecution(id(2), { worker }).status).toBe('not-eligible');
});

test('cancels and records dequeue without allowing invalid transitions', () => {
  store.reserve(spec(1)); store.cancel(id(1), { reason: 'stale-base' });
  store.noteDequeue(id(1), 'confirmed');
  expect(store.getRequest(id(1))).toMatchObject({ phase: 'stale-base', dequeue: 'confirmed' });
  expect(() => store.confirm(id(1))).toThrow('GAIA_QUEUE_INVALID_TRANSITION');
});

test('expires earlier queued work before claiming', () => {
  store.reserve({ ...spec(1), maxWaitMs: s.MIN_MAX_WAIT_MS }); store.confirm(id(1));
  time.monotonic += 1; store.reserve(spec(2)); store.confirm(id(2));
  time.monotonic += s.MIN_MAX_WAIT_MS;
  expect(store.beginExecution(id(2), { worker }).status).toBe('claimed');
  expect(store.getRequest(id(1)).phase).toBe('expired');
});

test('reboot status fences in memory and preserves a lease block', () => {
  store.reserve(spec(1)); store.confirm(id(1)); store.beginExecution(id(1), { worker });
  const file = path.join(store.directory, 'state.json'), before = fs.readFileSync(file, 'utf8');
  time = { boot: 'boot-2', monotonic: 1, wall: 2000 };
  expect(store.status().blocked.reason).toBe('reboot-lease-present');
  expect(store.getRequest(id(1)).phase).toBe('fenced-reboot');
  expect(fs.readFileSync(file, 'utf8')).toBe(before);
  expect(() => store.reserve(spec(2))).toThrow('GAIA_QUEUE_QUEUE_BLOCKED');
});

test('blocks crashes and reconciles them', () => {
  store.reserve(spec(1)); store.confirm(id(1)); store.beginExecution(id(1), { worker });
  store.markBlockedOnCrash(id(1));
  expect(store.status().queueHealth).toBe('blocked-on-unsettled-run');
  store.applyReconcile(id(1), { result: { ...result, outcome: 'aborted' } });
  expect(store.getRequest(id(1)).phase).toBe('aborted-crashed');
  expect(store.status().blocked).toBeNull();
});

test('rejects incomplete and unsafe storage', () => {
  expect(() => store.status('bad')).toThrow('GAIA_QUEUE_ID_INVALID');
  expect(() => store.getRequest(id(1))).toThrow('GAIA_QUEUE_REQUEST_NOT_FOUND');
  fs.mkdirSync(path.join(dir, 'gaia-ci-queue-v1-anchor'), { mode: 0o700 });
  expect(() => store.status()).toThrow('GAIA_QUEUE_STATE_INCOMPLETE');
});

test('active completion requires the worker and matching expected phase', () => {
  store.reserve(spec(1)); store.confirm(id(1)); store.beginExecution(id(1), { worker });
  expect(() => store.finishExecution(id(1), { phase: 'completed', result })).toThrow('GAIA_QUEUE_INVALID_TRANSITION');
  expect(() => store.finishExecution(id(1), { phase: 'completed', result, worker, expectedPhase: 'preparing-toolset' }))
    .toThrow('GAIA_QUEUE_INVALID_TRANSITION');
  store.finishExecution(id(1), { phase: 'completed', result, worker, expectedPhase: 'running' });
  expect(store.getRequest(id(1)).phase).toBe('completed');
});

test('reconcile fences before invoking the locked quarantine hook and aborts on hook failure', () => {
  let lease = 'present';
  store = createQueueStore({ commonDir: dir, clock: () => ({ ...time }),
    inspectAdmission: () => ({ status: lease === 'none' ? 'clear' : 'busy', lease }) });
  store.reserve(spec(1)); store.confirm(id(1)); store.beginExecution(id(1), { worker });
  time = { boot: 'boot-2', monotonic: 1, wall: 2000 };
  const file = path.join(store.directory, 'state.json'), before = fs.readFileSync(file, 'utf8');
  expect(() => store.applyReconcile(id(1), { result: { ...result, outcome: 'aborted' },
    beforeCommit: () => { throw new Error('quarantine failed'); } })).toThrow('quarantine failed');
  expect(fs.readFileSync(file, 'utf8')).toBe(before);
  store.applyReconcile(id(1), { result: { ...result, outcome: 'aborted' }, beforeCommit: snapshot => {
    expect(snapshot.request.phase).toBe('fenced-reboot');
    expect(snapshot.state.blocked.requestId).toBe(id(1));
    expect(() => store.confirm(id(1))).toThrow('Source directory lock unavailable.');
    lease = 'none';
  } });
  expect(store.getRequest(id(1)).phase).toBe('aborted-crashed');
  expect(store.status().blocked).toBeNull();
});

test('lock-free status retries a state file replacement during reading', () => {
  store.reserve(spec(1));
  const file = path.join(store.directory, 'state.json'), original = fs.readSync;
  let replaced = false;
  const spy = jest.spyOn(fs, 'readSync').mockImplementation((fd, ...args) => {
    const count = original(fd, ...args);
    if (!replaced && fs.readlinkSync(`/proc/self/fd/${fd}`) === file) {
      replaced = true;
      const tmp = `${file}.replacement`;
      fs.writeFileSync(tmp, fs.readFileSync(file), { mode: 0o600 });
      fs.renameSync(tmp, file);
    }
    return count;
  });
  try { expect(store.status(id(1)).requests[0].id).toBe(id(1)); expect(replaced).toBe(true); }
  finally { spy.mockRestore(); }
});

test('lock-free status retries a file changed while opening', () => {
  store.reserve(spec(1));
  const file = path.join(store.directory, 'state.json'), original = fs.fstatSync;
  let changed = false;
  const spy = jest.spyOn(fs, 'fstatSync').mockImplementation((fd, ...args) => {
    const stat = original(fd, ...args);
    if (!changed && fs.readlinkSync(`/proc/self/fd/${fd}`) === file) {
      changed = true;
      return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { size: stat.size + 1 });
    }
    return stat;
  });
  try { expect(store.status(id(1)).requests[0].id).toBe(id(1)); expect(changed).toBe(true); }
  finally { spy.mockRestore(); }
});

test('lock-free status samples clock after coherent read when writer advances monotonic', () => {
  let mono = 10;
  const s2 = createQueueStore({ commonDir: dir, clock: () => ({ boot: 'b1', monotonic: mono, wall: 1000 + mono }) });
  s2.reserve(spec(1));
  const file = path.join(s2.directory, 'state.json'), original = fs.openSync;
  let advanced = false;
  const spy = jest.spyOn(fs, 'openSync').mockImplementation((target, ...args) => {
    if (!advanced && target === file) {
      advanced = true; mono = 500;
      const current = JSON.parse(fs.readFileSync(file, 'utf8'));
      current.monotonic = 500;
      const tmp = `${file}.advance`;
      fs.writeFileSync(tmp, JSON.stringify(current), { mode: 0o600 });
      fs.renameSync(tmp, file);
    }
    return original(target, ...args);
  });
  try { expect(s2.status(id(1)).requests[0].id).toBe(id(1)); expect(advanced).toBe(true); }
  finally { spy.mockRestore(); }
});

test('all admitted pending tickets can be settled with full pins and terminal results at the headroom cap', () => {
  const longPath = `/${'x'.repeat(511)}`;
  const toolset = { nodeDistribution: longPath, nodeDistributionSha256: 'a'.repeat(64),
    shellcheck: { path: longPath, sha256: 'a'.repeat(64) },
    hadolint: { path: longPath, sha256: 'a'.repeat(64) } };
  const fullPin = { ...sourcePin, dependencyDigest: 'd'.repeat(64), toolchainDigest: 'e'.repeat(64),
    environmentDigest: 'f'.repeat(64), fingerprint: '0'.repeat(64) };
  const workerId = { pid: 123456, pgid: 123456, startTicks: '9999999999', bootId: 'b1' };
  const fullResult = { outcome: 'passed', nativeRunId: 'r'.repeat(64), reused: false, cleanup: 'confirmed',
    deliveryAuthoritative: true, liveBaseMatchedAtEnd: true, observedRemoteMaster: sha,
    toolsetPrepared: true, toolsetPartial: false, drift: [] };
  let count = 0;
  for (let n = 1; n <= s.LIMIT; n++) {
    const ticket = { ...spec(n), kind: 'prepare-and-validate', candidatePin: null, checkout: longPath, toolset };
    try { store.reserve(ticket); }
    catch (error) {
      expect(error.code).toBe('GAIA_QUEUE_STATE_LIMIT');
      break;
    }
    store.confirm(id(n)); count++;
  }
  expect(count).toBeGreaterThan(100);
  expect(count).toBeLessThan(s.LIMIT);
  for (let n = 1; n <= count; n++) {
    expect(store.beginExecution(id(n), { phase: 'preparing-toolset', worker: workerId }).ok).toBe(true);
    store.updateExecution(id(n), { phase: 'running', worker: workerId, candidatePin: fullPin });
    store.finishExecution(id(n), { phase: 'completed', worker: workerId, result: fullResult });
  }
  expect(store.status().requests.every(r => r.phase === 'completed' && r.candidatePin !== null)).toBe(true);
}, 120000);

test('reservation headroom rejects excess while admitted work can settle', () => {
  store.reserve(spec(1)); store.confirm(id(1));
  const file = path.join(store.directory, 'state.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  const template = structuredClone(state.requests[0]);
  const hugeResult = { ...result, outcome: 'cancelled', cleanup: 'not-started', drift: Array(16).fill('x'.repeat(128)) };
  while (Buffer.byteLength(JSON.stringify(state)) < s.STATE_MAX_BYTES - s.BASE_RESERVE_HEADROOM_BYTES -
      2 * s.PER_PENDING_HEADROOM_BYTES - 1500) {
    const sequence = state.next++;
    state.requests.push({ ...template, id: sequence.toString(16).padStart(32, '0'), sequence,
      phase: 'cancelled', terminalAt: time.wall, reason: 'cancelled', result: hugeResult });
  }
  fs.writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
  expect(() => store.reserve(spec(999))).toThrow('GAIA_QUEUE_STATE_LIMIT');
  expect(store.beginExecution(id(1), { worker }).status).toBe('claimed');
  store.finishExecution(id(1), { phase: 'completed', result, worker });
  expect(store.getRequest(id(1)).phase).toBe('completed');
});

test('mixed-version cutover gates readable writes on verified drain and preserves legacy readers until enabled', () => {
  const readable1 = `pr60-live-cutover-${'a'.repeat(12)}`;
  const readable2 = `pr61-post-drain-${'b'.repeat(12)}`;
  const fallback = 'e'.repeat(32);

  // Active legacy 32-hex worker is executing id(1).
  store.reserve(spec(1));
  store.confirm(id(1));
  expect(store.beginExecution(id(1), { worker }).status).toBe('claimed');
  expect(store.readableIdsEnabled()).toBe(false);

  // Direct readable reservation without a legacy fallback fails closed; invalid fallback is rejected.
  expect(() => store.reserve({ ...spec(2), id: readable1, label: 'pr60-live-cutover' }))
    .toThrow('GAIA_QUEUE_LEGACY_RUN_ACTIVE');
  expect(() => store.reserve({ ...spec(2), id: readable1, fallbackId: 'not-legacy' }))
    .toThrow('GAIA_QUEUE_ID_INVALID');
  // Cutover refuses while a run is active.
  expect(() => store.enableReadableIds()).toThrow('GAIA_QUEUE_READABLE_IDS_CUTOVER_REFUSED');

  // With a 32-hex fallbackId, reserve atomically selects the legacy ID so the running legacy worker's
  // 32-hex-only validator can still read and finish state.json without rejecting the store.
  const reserved = store.reserve({ ...spec(2), id: readable1, fallbackId: fallback, label: 'pr60-live-cutover' });
  expect(reserved.requests[0]).toMatchObject({ id: fallback, label: 'pr60-live-cutover', phase: 'submitting' });
  const rawDuringCutover = JSON.parse(fs.readFileSync(path.join(store.directory, 'state.json'), 'utf8'));
  expect(rawDuringCutover.requests.every(r => s.LEGACY_ID.test(r.id))).toBe(true);
  store.confirm(fallback);

  // Active legacy worker settles id(1); cancel leaves dequeue='pending' which STILL blocks cutover & readable writes.
  store.finishExecution(id(1), { phase: 'completed', result, worker });
  store.cancel(fallback, { reason: 'cancelled' });
  expect(() => store.enableReadableIds()).toThrow('GAIA_QUEUE_READABLE_IDS_CUTOVER_REFUSED');
  expect(() => store.reserve({ ...spec(3), id: readable2 })).toThrow('GAIA_QUEUE_LEGACY_RUN_ACTIVE');
  store.noteDequeue(fallback, 'confirmed');

  // Even after all legacy requests are terminal and dequeued, legacy readers (wait/status) may still be polling
  // until explicit verified cutover enables readable IDs.
  expect(() => store.reserve({ ...spec(3), id: readable2 })).toThrow('GAIA_QUEUE_READABLE_IDS_NOT_ENABLED');
  const preCutoverFallback = 'c'.repeat(32);
  expect(store.reserve({ ...spec(3), id: readable2, fallbackId: preCutoverFallback }).requests[0].id).toBe(preCutoverFallback);
  store.cancel(preCutoverFallback, { reason: 'cancelled' });
  store.noteDequeue(preCutoverFallback, 'confirmed');

  // Explicit verified cutover fails closed if beforeCommit rejects, then succeeds atomically and is idempotent.
  expect(() => store.enableReadableIds({ beforeCommit: () => { throw new Error('READER_ALIVE'); } })).toThrow('READER_ALIVE');
  expect(store.readableIdsEnabled()).toBe(false);
  expect(store.enableReadableIds()).toMatchObject({ alreadyEnabled: false, enabled: true });
  expect(store.readableIdsEnabled()).toBe(true);
  expect(store.enableReadableIds()).toMatchObject({ alreadyEnabled: true, enabled: true });

  // After cutover, readable IDs are admitted even with terminal legacy history retained.
  const afterDrain = store.reserve({ ...spec(4), id: readable2, fallbackId: 'd'.repeat(32), label: 'pr61-post-drain' });
  expect(afterDrain.requests[0]).toMatchObject({ id: readable2, label: 'pr61-post-drain', phase: 'submitting' });
  store.confirm(readable2);
  expect(store.beginExecution(readable2, { worker }).status).toBe('claimed');
  store.finishExecution(readable2, { phase: 'completed', result, worker });
  expect(store.getRequest(readable2).phase).toBe('completed');

  // Tampered cutover marker fails closed.
  fs.writeFileSync(path.join(store.directory, 'readable-ids-cutover.json'), JSON.stringify({
    version: 1, enabledAt: 1, scope: { device: 0, inode: 0 }
  }), { mode: 0o600 });
  expect(() => store.readableIdsEnabled()).toThrow('GAIA_QUEUE_STATE_INVALID');
});

test('brand-new empty store auto-enables readable IDs on first readable reservation', () => {
  const readable = `pr99-fresh-${'f'.repeat(12)}`;
  const reserved = store.reserve({ ...spec(1), id: readable, fallbackId: '1'.repeat(32), label: 'pr99-fresh' });
  expect(reserved.requests[0].id).toBe(readable);
  expect(store.readableIdsEnabled()).toBe(true);
});
