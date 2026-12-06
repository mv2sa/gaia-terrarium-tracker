'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

let mockCommon, mockLockFails;
jest.mock('../scripts/local-ci/ae02/store', () => ({
  createAdmissionStore: () => ({ directory: `${mockCommon}/ae02-dagu-v1` }),
}));
jest.mock('../scripts/delivery/source-native-directory-lock', () => ({
  withSourceDirectoryLock: (_directory, action) => {
    if (mockLockFails) throw new Error('lock unavailable');
    return action();
  },
}));
const { createPilotStore } = require('../scripts/local-ci/ae03/store');
const { createCli } = require('../scripts/local-ci/ae03/cli');
const { createTransport } = require('../scripts/local-ci/ae03/transport');
const { templates } = require('../scripts/local-ci/ae03/profile');
const { nativeHostView, validateHostView } = require('../scripts/local-ci/ae03/host-binding');

const id = 'a'.repeat(32);
const candidate = Object.fromEntries(['head', 'candidateTree', 'comparisonBase', 'sourceDigest', 'policyDigest',
  'dependencyDigest', 'toolchainDigest', 'environmentDigest', 'fingerprint'].map(k => [k, 'a'.repeat(40)]));
const grant = () => ({ id, queueItem: 'opaque_1', candidate, expiresAt: 7000000, runtimeMs: 3600000 });
let time, profile, store;
beforeEach(() => {
  mockLockFails = false;
  const common = mockCommon = fs.mkdtempSync(path.join(os.tmpdir(), 'ae03-'));
  fs.chmodSync(common, 0o700);
  fs.mkdirSync(path.join(common, 'ae03-dagu-v1'), { mode: 0o700 });
  time = { boot: 'boot-1', wall: 1000000, monotonic: 1000 };
  profile = { identity: 'b'.repeat(64), workerCheckout: '/work', scratchParent: '/scratch' };
  store = createPilotStore({ cwd: common, clock: () => ({ ...time }), loadProfile: () => profile });
});
afterEach(() => fs.rmSync(mockCommon, { recursive: true, force: true }));
const result = { outcome: 'passed', nativeRunId: 'native-1', cleanup: 'confirmed' };
function authorize(challenge = store.requestStart(id)) {
  time.wall++; time.monotonic++;
  store.confirmStart(id, { nonce: challenge.nonce, comparisonBase: challenge.comparisonBase, observedAt: time.wall });
  return challenge.nonce;
}

test('start watcher reads confirmed durable proof even while writer lock is unavailable', () => {
  store.reserve(grant(), 'b'.repeat(64)); store.confirm(id);
  const nonce = authorize();
  mockLockFails = true;
  expect(store.startStatus(id, nonce)).toBe('confirmed');
  expect(() => store.claim(id, nonce)).toThrow('lock unavailable');
  mockLockFails = false;
  expect(store.claim(id, nonce)).toBe(true);
});

test('challenge requires exact fresh coordinator proof and cannot be replayed', () => {
  store.reserve(grant(), 'b'.repeat(64)); store.confirm(id);
  expect(store.claim(id, 'a'.repeat(32))).toBe(false);
  const challenge = store.requestStart(id);
  expect(challenge).toEqual({ nonce: expect.stringMatching(/^[a-f0-9]{32}$/),
    comparisonBase: candidate.comparisonBase, readyAt: time.wall });
  expect(store.startInput(id)).toEqual(challenge);
  expect(store.startStatus(id, challenge.nonce)).toBe('waiting');
  expect(store.status(id)).toMatchObject({ phase: 'queued', start: 'awaiting-live-base', observedAt: null });
  expect(store.status(id)).not.toHaveProperty('nonce');
  expect(() => store.requestStart(id)).toThrow('START_EXISTS');
  time.wall++; time.monotonic++;
  const proof = { nonce: challenge.nonce, comparisonBase: challenge.comparisonBase, observedAt: time.wall };
  expect(() => store.confirmStart(id, { ...proof, nonce: 'b'.repeat(32) })).toThrow('PROOF_REFUSED');
  expect(() => store.confirmStart(id, { ...proof, comparisonBase: 'b'.repeat(40) })).toThrow('PROOF_REFUSED');
  expect(() => store.confirmStart(id, { ...proof, observedAt: challenge.readyAt })).toThrow('PROOF_REFUSED');
  expect(() => store.confirmStart(id, { ...proof, observedAt: -1 })).toThrow('PROOF_REFUSED');
  expect(() => store.confirmStart(id, { ...proof, observedAt: time.wall + 1 })).toThrow('PROOF_REFUSED');
  store.confirmStart(id, proof);
  expect(store.startStatus(id, challenge.nonce)).toBe('confirmed');
  expect(store.startStatus(id, 'b'.repeat(32))).toBe('refused');
  expect(() => store.startInput(id)).toThrow('START_REFUSED');
  expect(() => store.confirmStart(id, proof)).toThrow('PROOF_REFUSED');
  expect(store.claim(id, 'b'.repeat(32))).toBe(false);
  expect(store.claim(id, challenge.nonce)).toBe(true);
});

test('expired proof, cancellation, and profile drift refuse watcher and claim', () => {
  store.reserve(grant(), 'b'.repeat(64)); store.confirm(id);
  const nonce = authorize();
  profile = { ...profile, identity: 'c'.repeat(64) };
  expect(store.startStatus(id, nonce)).toBe('refused');
  expect(store.claim(id, nonce)).toBe(false);
  profile = { ...profile, identity: 'b'.repeat(64) };
  time.wall += 30000; time.monotonic += 30000;
  expect(store.startStatus(id, nonce)).toBe('refused');
  expect(store.claim(id, nonce)).toBe(false);
  expect(() => store.requestStart(id)).toThrow('START_EXISTS');
  store.cancel(id);
  expect(store.startStatus(id, nonce)).toBe('refused');
});

test('proof already older than TTL cannot be recorded', () => {
  store.reserve(grant(), 'b'.repeat(64)); store.confirm(id);
  const challenge = store.requestStart(id);
  time.wall += 30001; time.monotonic += 30001;
  expect(() => store.confirmStart(id, { nonce: challenge.nonce, comparisonBase: challenge.comparisonBase,
    observedAt: challenge.readyAt + 1 })).toThrow('PROOF_REFUSED');
  expect(store.claim(id, challenge.nonce)).toBe(false);
});

test('the challenge wait is bounded in the store and a duplicate cannot close it', () => {
  store.reserve(grant(), 'b'.repeat(64)); store.confirm(id);
  const { nonce, comparisonBase } = store.requestStart(id);
  const refusal = { outcome: 'refused', nativeRunId: null, cleanup: 'not-started' };
  expect(store.finish(id, refusal, false)).toBe(false);
  expect(store.status(id)).toMatchObject({ phase: 'queued', start: 'awaiting-live-base' });
  time.wall += 90000; time.monotonic += 90000;
  expect(store.startStatus(id, nonce)).toBe('refused');
  expect(() => store.confirmStart(id, { nonce, comparisonBase, observedAt: time.wall })).toThrow('START_REFUSED');
  expect(store.finish(id, refusal, false, nonce)).toBe(true);
});

test('proof expiring during durable claim cannot be reissued', () => {
  let calls = 0, expire = false;
  store = createPilotStore({ cwd: mockCommon, loadProfile: () => profile, clock: () => {
    calls++;
    return expire && calls === 3
      ? { ...time, wall: time.wall + 30000, monotonic: time.monotonic + 30000 }
      : { ...time };
  } });
  store.reserve(grant(), 'b'.repeat(64)); store.confirm(id);
  const nonce = authorize();
  calls = 0; expire = true;
  expect(() => store.claim(id, nonce)).toThrow('CLAIM_UNCERTAIN');
  expire = false;
  expect(store.claim(id, nonce)).toBe(false);
  expect(store.status(id).phase).toBe('claimed');
});

test('durable one-shot grant, exact ID, competing claim, stop beats success', () => {
  store.reserve(grant(), 'b'.repeat(64));
  expect(() => store.reserve(grant(), 'b'.repeat(64))).toThrow('ALREADY_ARMED');
  expect(store.claim(id)).toBe(false);
  expect(() => store.status('b'.repeat(32))).toThrow('NOT_FOUND');
  store.confirm(id);
  const nonce = authorize();
  expect(store.claim(id, nonce)).toBe(true);
  expect(store.claim(id, nonce)).toBe(false);
  store.stop(id);
  expect(store.finish(id, result, true, nonce)).toBe(true);
  expect(store.status(id)).toMatchObject({ phase: 'finished', stopRequested: true,
    result: { outcome: 'unknown', cleanup: 'confirmed' } });
});

test('tombstone wins cancel race and records unknown dequeue independently', () => {
  store.reserve(grant(), 'b'.repeat(64)); store.confirm(id); store.cancel(id);
  expect(store.claim(id)).toBe(false);
  store.noteDequeue(id, false);
  expect(store.status(id)).toMatchObject({ phase: 'cancelled', dequeue: 'unknown', result: null });
});

test('profile drift, expiry, boot and clock changes fail closed', () => {
  store.reserve(grant(), 'b'.repeat(64));
  profile = { ...profile, identity: 'c'.repeat(64) };
  expect(() => store.confirm(id)).toThrow('CONFIRM_REFUSED');
  profile = { ...profile, identity: 'b'.repeat(64) };
  store.confirm(id);
  time.wall += 9000000; time.monotonic += 9000000;
  expect(store.claim(id)).toBe(false);
  time.boot = 'boot-2';
  expect(() => store.status(id)).toThrow('CLOCK_CHANGED');
  time.boot = 'boot-1'; time.wall -= 100000;
  expect(() => store.status(id)).toThrow('CLOCK_CHANGED');
});

test('worker delegates once and only reports success after its own claim', async () => {
  store.reserve(grant(), 'b'.repeat(64)); store.confirm(id);
  const output = [];
  const runPilot = jest.fn(async ({ grant: actual, profile: p, requestStart, claim, signal }) => {
    expect(actual).toEqual(grant()); expect(p.workerCheckout).toBe('/work');
    expect(signal.aborted).toBe(false);
    const nonce = authorize(requestStart());
    expect(await claim(nonce)).toBe(true); expect(await claim(nonce)).toBe(false);
    return result;
  });
  const cli = createCli({ store, runPilot, now: () => time.wall, monotonic: () => time.monotonic,
    stdout: { write: s => output.push(s) }, signals: new EventEmitter() });
  expect(await cli.main(['worker'], { DAG_RUN_ID: id })).toBe(0);
  expect(JSON.parse(output.at(-1))).toMatchObject({ phase: 'finished', result });
});

test('early worker waits read-only for confirmation before invoking runner', async () => {
  store.reserve(grant(), 'b'.repeat(64));
  let ticks = 0;
  const runPilot = jest.fn(async ({ claim, requestStart }) => {
    const nonce = authorize(requestStart());
    expect(await claim(nonce)).toBe(true);
    return result;
  });
  const cli = createCli({ store, runPilot, now: () => time.wall, monotonic: () => time.monotonic,
    sleep: async () => { ticks++; time.wall += 250; time.monotonic += 250; if (ticks === 2) store.confirm(id); },
    stdout: { write: () => {} }, signals: new EventEmitter() });
  expect(await cli.main(['worker'], { DAG_RUN_ID: id })).toBe(0);
  expect(ticks).toBe(2);
  expect(runPilot).toHaveBeenCalledTimes(1);
});

test.each(['timeout', 'cancel'])('early worker exits without runner on %s', async mode => {
  store.reserve(grant(), 'b'.repeat(64));
  const runPilot = jest.fn();
  const cli = createCli({ store, runPilot, now: () => time.wall, monotonic: () => time.monotonic, waitMs: 500,
    sleep: async () => { time.wall += 250; time.monotonic += 250; if (mode === 'cancel') store.cancel(id); },
    stdout: { write: () => {} }, signals: new EventEmitter() });
  expect(await cli.main(['worker'], { DAG_RUN_ID: id })).toBe(1);
  expect(runPilot).not.toHaveBeenCalled();
  expect(store.status(id).phase).toBe(mode === 'cancel' ? 'cancelled' : 'submitting');
});

test('preflight must succeed on the profile that is reserved', async () => {
  const grantFile = path.join(mockCommon, 'grant.json');
  fs.writeFileSync(grantFile, JSON.stringify(grant()), { mode: 0o600 });
  const transport = { submit: jest.fn() };
  const cli = createCli({ store, transport, stdout: { write: () => {} },
    preflight: async ({ grant: checked }) => {
      expect(checked).toEqual(grant());
      profile = { ...profile, identity: 'c'.repeat(64) };
      return true;
    } });
  await expect(cli.main(['submit', grantFile])).rejects.toThrow('PREFLIGHT_DRIFT');
  expect(transport.submit).not.toHaveBeenCalled();
});

test('false preflight never reserves or enqueues', async () => {
  const grantFile = path.join(mockCommon, 'grant.json');
  fs.writeFileSync(grantFile, JSON.stringify(grant()), { mode: 0o600 });
  const transport = { submit: jest.fn() };
  const cli = createCli({ store, transport, preflight: async () => false, stdout: { write: () => {} } });
  await expect(cli.main(['submit', grantFile])).rejects.toThrow('PREFLIGHT_REFUSED');
  expect(transport.submit).not.toHaveBeenCalled();
  expect(() => store.status(id)).toThrow('STATE_MISSING');
});

test('uncertain clock after durable claim never reissues claim', () => {
  let calls = 0, failAfterCommit = false;
  store = createPilotStore({ cwd: mockCommon, clock: () => {
    calls++;
    return { ...time, boot: failAfterCommit && calls === 3 ? 'other-boot' : time.boot };
  }, loadProfile: () => profile });
  store.reserve(grant(), 'b'.repeat(64)); store.confirm(id);
  const nonce = authorize();
  calls = 0; failAfterCommit = true;
  expect(() => store.claim(id, nonce)).toThrow('CLAIM_UNCERTAIN');
  failAfterCommit = false;
  expect(store.claim(id, nonce)).toBe(false);
  expect(store.status(id).phase).toBe('claimed');
});

test('native Linux host view is valid and stable for the current process', () => {
  const first = nativeHostView();
  expect(validateHostView(first)).toEqual(first);
  expect(nativeHostView()).toEqual(first);
  expect(first.uid).toBe(process.getuid());
  expect(() => validateHostView({ uid: first.uid })).toThrow('HOST_INVALID');
  expect(() => validateHostView({ ...first, extra: 1 })).toThrow('HOST_INVALID');
});

test.each(['uid', 'tmpDevice', 'tmpInode', 'pidDevice', 'pidInode', 'mountDevice', 'mountInode'])(
  'changed %s refuses worker and claim without native launch, while status remains observable', async key => {
    let host = nativeHostView();
    store = createPilotStore({ cwd: mockCommon, clock: () => ({ ...time }),
      loadProfile: () => profile, hostView: () => ({ ...host }) });
    store.reserve(grant(), 'b'.repeat(64)); store.confirm(id);
    host = { ...host, [key]: host[key] + 1 };
    const runPilot = jest.fn();
    const cli = createCli({ store, runPilot, now: () => time.wall,
      stdout: { write: () => {} }, signals: new EventEmitter() });
    await expect(cli.main(['worker'], { DAG_RUN_ID: id })).rejects.toThrow('HOST_CHANGED');
    expect(() => store.claim(id)).toThrow('HOST_CHANGED');
    expect(store.status(id)).toMatchObject({ phase: 'queued', result: null });
    expect(runPilot).not.toHaveBeenCalled();
  });

test('changed host after durable claim cannot reissue or launch', () => {
  const host = nativeHostView();
  let calls = 0, active = false;
  store = createPilotStore({ cwd: mockCommon, clock: () => ({ ...time }), loadProfile: () => profile,
    hostView: () => (active && ++calls === 2 ? { ...host, pidInode: host.pidInode + 1 } : host) });
  store.reserve(grant(), 'b'.repeat(64)); store.confirm(id);
  const nonce = authorize();
  active = true;
  expect(() => store.claim(id, nonce)).toThrow('CLAIM_UNCERTAIN');
  expect(store.claim(id, nonce)).toBe(false);
  expect(store.status(id).phase).toBe('claimed');
});

test('missing or partial host view refuses reservation and a later claim', () => {
  let host = null;
  store = createPilotStore({ cwd: mockCommon, clock: () => ({ ...time }),
    loadProfile: () => profile, hostView: () => host });
  expect(() => store.reserve(grant(), 'b'.repeat(64))).toThrow('HOST_INVALID');
  host = nativeHostView();
  store.reserve(grant(), 'b'.repeat(64)); store.confirm(id);
  host = { uid: process.getuid() };
  expect(() => store.workerInput(id)).toThrow('HOST_INVALID');
  expect(() => store.claim(id)).toThrow('HOST_INVALID');
  expect(store.status(id).phase).toBe('queued');
});

test('runner preclaim callback notices cancellation while readiness waits', async () => {
  store.reserve(grant(), 'b'.repeat(64)); store.confirm(id);
  const runPilot = jest.fn(async ({ eligibleState, claim }) => {
    expect(eligibleState()).toBe(true);
    store.cancel(id);
    expect(eligibleState()).toBe(false);
    expect(await claim()).toBe(false);
    return { outcome: 'refused', nativeRunId: null, cleanup: 'not-started' };
  });
  const cli = createCli({ store, runPilot, now: () => time.wall,
    stdout: { write: () => {} }, signals: new EventEmitter() });
  expect(await cli.main(['worker'], { DAG_RUN_ID: id })).toBe(1);
  expect(store.status(id)).toMatchObject({ phase: 'cancelled', result: null, dequeue: 'pending' });
});

test('cancel during submitting never reports a confirmed dequeue', async () => {
  store.reserve(grant(), 'b'.repeat(64));
  const cli = createCli({ store, transport: { dequeue: jest.fn().mockResolvedValue({ ok: true }) },
    stdout: { write: () => {} } });
  expect(await cli.main(['cancel', id])).toBe(1);
  expect(store.status(id).dequeue).toBe('unknown');
});

test('transport profile binding and two-hour deadline fail closed', () => {
  expect(() => store.reserve({ ...grant(), expiresAt: time.wall + 7200001 }, 'b'.repeat(64))).toThrow('EXPIRED');
  store.reserve(grant(), 'b'.repeat(64));
  profile = { ...profile, identity: 'c'.repeat(64) };
  expect(() => store.transportProfile(id, 'submitting')).toThrow('PROFILE_DRIFT');
  expect(() => store.transportProfile(id, 'claimed')).toThrow('TRANSPORT_PHASE');
});

test('lost enqueue leaves submitting, no retry or native admission', async () => {
  const grantFile = path.join(mockCommon, 'grant.json');
  fs.writeFileSync(grantFile, JSON.stringify(grant()), { mode: 0o600 });
  const transport = { submit: jest.fn().mockResolvedValue({ ok: false }) };
  const cli = createCli({ store, transport, preflight: async () => true, stdout: { write: () => {} } });
  expect(await cli.main(['submit', grantFile])).toBe(1);
  expect(store.status(id).phase).toBe('submitting');
  expect(store.claim(id)).toBe(false);
  await expect(cli.main(['submit', grantFile])).rejects.toThrow('ALREADY_ARMED');
  expect(transport.submit).toHaveBeenCalledTimes(1);
});

test('lost confirmation stays unknown and cannot claim; status never queries Dagu', async () => {
  const grantFile = path.join(mockCommon, 'grant.json');
  fs.writeFileSync(grantFile, JSON.stringify(grant()), { mode: 0o600 });
  const transport = { submit: jest.fn().mockResolvedValue({ ok: true }), status: jest.fn() };
  const wrapped = { ...store, confirm: () => { throw new Error('lost confirmation'); } };
  const output = [];
  const cli = createCli({ store: wrapped, transport, preflight: async () => true, stdout: { write: value => output.push(value) } });
  expect(await cli.main(['submit', grantFile])).toBe(1);
  expect(JSON.parse(output[0]).outcome).toBe('unknown');
  expect(store.claim(id)).toBe(false);
  expect(await cli.main(['status', id])).toBe(0);
  expect(JSON.parse(output[1])).toMatchObject({ phase: 'submitting', result: null });
  expect(transport.status).not.toHaveBeenCalled();
});

test('transport uses fixed exact-ID commands and confirms enqueue locally', async () => {
  const calls = [];
  const transport = createTransport({ store: { transportProfile: () => ({ binary: '/dagu', dir: '/private',
    config: '/private/config', workflow: '/private/ci-all.yaml' }) },
  execute: (binary, args, options, callback) => { calls.push({ binary, args, options }); callback(null); } });
  expect(await transport.submit(id)).toEqual({ ok: true });
  await transport.dequeue(id); await transport.stop(id);
  expect(calls.map(c => c.args[0])).toEqual(['enqueue', 'status', 'dequeue', 'stop']);
  expect(calls[0].args).toContain(`--run-id=${id}`);
  expect(calls[2].args).toContain(`--dag-run=ci-all:${id}`);
  expect(calls.every(c => c.args.includes('local'))).toBe(true);
  calls.length = 0;
  expect(await transport.status(id)).toEqual({ ok: true });
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ binary: '/dagu',
    args: ['status', '--config', '/private/config', '--context', 'local', `--run-id=${id}`, '/private/ci-all.yaml'],
    options: { cwd: '/private', env: { HOME: '/private', PATH: '/usr/bin:/bin', LANG: 'C', DAGU_HOME: '/private' } } });
  await expect(transport.status('invalid')).rejects.toThrow('AE03_INVALID_ID');
  expect(calls).toHaveLength(1);
});

test('fixed template has no schedule, retry or alternative command', () => {
  const p = { binary: '/usr/bin/dagu', workerCheckout: '/worker', scratchParent: '/scratch',
    port: 4040, username: 'u'.repeat(16), password: 'p'.repeat(16),
    sha256: require('../scripts/local-ci/ae02/profile').PIN };
  const t = templates('/private', p);
  expect(t.workflow).toContain('/worker/scripts/local-ci/ae03/cli.js worker');
  expect(t.workflow).not.toMatch(/schedule|retry|params/i);
});
