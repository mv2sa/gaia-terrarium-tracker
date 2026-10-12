'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { withFileMutationLock, ownerInfo, processStartTicks } = require('../lib/fs-mutation-lock');
const {
  OBSERVATION_LOCK_STALE_MS,
  OBSERVATION_LOCKS_DIRNAME,
  OBSERVATION_FILE_RE,
  observationLockBusyError,
  assertCanonicalObservationFile,
  observationLockDir,
  withObservationLock
} = require('../lib/observation-lock');

let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'obs-lock-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

function seedHeldLock(dir, { leaseUntil }) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'owner.json'), JSON.stringify({ pid: 999999, token: 'held', createdAt: new Date().toISOString(), leaseUntil }), 'utf8');
}

describe('fs-mutation-lock generic protocol', () => {
  test('runs fn under an exclusive lock and releases it', async () => {
    const dir = path.join(root, 'a.lock');
    const value = await withFileMutationLock(dir, async () => 'ok');
    expect(value).toBe('ok');
    expect(fs.existsSync(dir)).toBe(false);
  });

  test('processStartTicks fails closed when proc stat cannot be read', () => {
    expect(processStartTicks(7, { readFileSync: () => { throw new Error('gone'); } })).toBeNull();
    expect(processStartTicks(process.pid)).toMatch(/^\d+$/);
  });

  test('writes explicit and default owner payloads', async () => {
    const explicit = path.join(root, 'explicit.lock');
    await withFileMutationLock(explicit, async () => {
      expect(ownerInfo(explicit)).toMatchObject({ pid: 77, start_ticks: '88' });
    }, { ownerPayload: { pid: 77, start_ticks: '88' } });
    const defaults = path.join(root, 'default.lock');
    await withFileMutationLock(defaults, async () => {
      expect(ownerInfo(defaults)).toMatchObject({ pid: process.pid, start_ticks: expect.any(String) });
    });
  });

  test('does not reclaim an expired lock while its exact owner remains alive', async () => {
    const dir = path.join(root, 'alive-expired.lock');
    seedHeldLock(dir, { leaseUntil: new Date(0).toISOString() });
    const alive = jest.fn(() => true);
    await expect(withFileMutationLock(dir, async () => 'nope', { isOwnerAlive: alive }))
      .rejects.toMatchObject({ code: 'FILE_LOCK_BUSY' });
    expect(alive).toHaveBeenCalledWith(expect.objectContaining({ token: 'held' }));
    expect(ownerInfo(dir)).toMatchObject({ token: 'held' });
  });

  test('reclaims an expired lock exactly once when its owner is dead', async () => {
    const dir = path.join(root, 'dead-expired.lock');
    seedHeldLock(dir, { leaseUntil: new Date(0).toISOString() });
    const dead = jest.fn(() => false);
    await expect(withFileMutationLock(dir, async () => 'reclaimed', { isOwnerAlive: dead }))
      .resolves.toBe('reclaimed');
    expect(dead).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(dir)).toBe(false);
  });

  test('throws the default FILE_LOCK_BUSY when a live owner holds it and no busyError is injected', async () => {
    const dir = path.join(root, 'b.lock');
    seedHeldLock(dir, { leaseUntil: new Date(Date.now() + 3_600_000).toISOString() });
    await expect(withFileMutationLock(dir, async () => 'nope', { staleMs: 3_600_000 }))
      .rejects.toMatchObject({ code: 'FILE_LOCK_BUSY' });
  });

  test('treats a vanished lock dir (ENOENT on stat during acquisition) as busy so the caller retries', async () => {
    const dir = path.join(root, 'vanish.lock');
    seedHeldLock(dir, { leaseUntil: new Date(Date.now() + 3_600_000).toISOString() });
    const fsImpl = { ...fs, statSync: (p, ...a) => { if (p === dir) throw Object.assign(new Error('gone'), { code: 'ENOENT' }); return fs.statSync(p, ...a); } };
    await expect(withFileMutationLock(dir, async () => 'nope', { fsImpl, staleMs: 3_600_000 }))
      .rejects.toMatchObject({ code: 'FILE_LOCK_BUSY' });
  });

  test('rethrows a non-ENOENT stat error during acquisition', async () => {
    const dir = path.join(root, 'eio.lock');
    seedHeldLock(dir, { leaseUntil: new Date(Date.now() + 3_600_000).toISOString() });
    const fsImpl = { ...fs, statSync: (p, ...a) => { if (p === dir) throw Object.assign(new Error('io'), { code: 'EIO' }); return fs.statSync(p, ...a); } };
    await expect(withFileMutationLock(dir, async () => 'nope', { fsImpl, staleMs: 3_600_000 }))
      .rejects.toMatchObject({ code: 'EIO' });
  });

  test('ownerInfo returns null for missing, unreadable, or non-object owner files', () => {
    const dir = path.join(root, 'c.lock');
    fs.mkdirSync(dir, { recursive: true });
    expect(ownerInfo(dir)).toBeNull();
    fs.writeFileSync(path.join(dir, 'owner.json'), '5', 'utf8');
    expect(ownerInfo(dir)).toBeNull();
    fs.writeFileSync(path.join(dir, 'owner.json'), 'null', 'utf8');
    expect(ownerInfo(dir)).toBeNull();
    fs.writeFileSync(path.join(dir, 'owner.json'), JSON.stringify({ token: 't' }), 'utf8');
    expect(ownerInfo(dir)).toMatchObject({ token: 't' });
  });
});

describe('observation-lock', () => {
  test('exposes the frozen constants and canonical-file guard', () => {
    expect(OBSERVATION_LOCK_STALE_MS).toBe(60 * 1000);
    expect(OBSERVATION_LOCKS_DIRNAME).toBe('.locks');
    expect(OBSERVATION_FILE_RE.test('2026-07-19-observations.jsonl')).toBe(true);
    expect(observationLockBusyError()).toMatchObject({ code: 'OBSERVATION_LOCK_BUSY' });
    expect(assertCanonicalObservationFile('2026-07-19-observations.jsonl')).toBe('2026-07-19-observations.jsonl');
    expect(() => assertCanonicalObservationFile('nope.jsonl')).toThrow(/canonical observation filename/);
    expect(() => assertCanonicalObservationFile()).toThrow(/canonical observation filename/);
    expect(() => observationLockDir(root, 'evil/../x.jsonl')).toThrow(/canonical/);
    expect(observationLockDir(root, '2026-07-19-observations.jsonl'))
      .toBe(path.join(path.resolve(root), '.locks', '2026-07-19-observations.jsonl.lock'));
  });

  test('runs the critical section under the lock and creates the sibling .locks dir', async () => {
    const obsDir = path.join(root, 'observations');
    fs.mkdirSync(obsDir, { recursive: true });
    let ran = false;
    const out = await withObservationLock(obsDir, '2026-07-19-observations.jsonl', async () => { ran = true; return 42; });
    expect(ran).toBe(true);
    expect(out).toBe(42);
    expect(fs.existsSync(path.join(obsDir, '.locks'))).toBe(true);
  });

  test('serializes contending writers via async retry (real timers)', async () => {
    const obsDir = path.join(root, 'observations');
    fs.mkdirSync(obsDir, { recursive: true });
    const file = '2026-07-19-observations.jsonl';
    const order = [];
    let releaseFirst;
    const firstHeld = new Promise(resolve => { releaseFirst = resolve; });
    const first = withObservationLock(obsDir, file, async () => {
      order.push('A-start');
      await firstHeld;
      order.push('A-end');
      return 'A';
    });
    // Give A time to acquire, then start B which must retry until A releases.
    await new Promise(r => setTimeout(r, 20));
    const second = withObservationLock(obsDir, file, async () => { order.push('B'); return 'B'; }, { retryBaseMs: 5, retryMaxMs: 10 });
    await new Promise(r => setTimeout(r, 20));
    releaseFirst();
    await expect(first).resolves.toBe('A');
    await expect(second).resolves.toBe('B');
    expect(order).toEqual(['A-start', 'A-end', 'B']);
  });

  test('rejects with OBSERVATION_LOCK_BUSY when the acquire timeout is exhausted', async () => {
    const obsDir = path.join(root, 'observations');
    fs.mkdirSync(obsDir, { recursive: true });
    const file = '2026-07-19-observations.jsonl';
    seedHeldLock(observationLockDir(obsDir, file), { leaseUntil: new Date(Date.now() + 3_600_000).toISOString() });
    let clock = 1_000_000;
    const nowMs = () => clock;
    const sleep = ms => { clock += ms; return Promise.resolve(); };
    await expect(withObservationLock(obsDir, file, async () => 'never', {
      staleMs: 3_600_000, timeoutMs: 200, nowMs, sleep, retryBaseMs: 20, retryMaxMs: 40
    })).rejects.toMatchObject({ code: 'OBSERVATION_LOCK_BUSY' });
  });

  test('propagates a critical-section error without retrying it', async () => {
    const obsDir = path.join(root, 'observations');
    fs.mkdirSync(obsDir, { recursive: true });
    const fn = jest.fn(async () => { throw Object.assign(new Error('boom'), { code: 'OBSERVATION_LOCK_BUSY' }); });
    await expect(withObservationLock(obsDir, '2026-07-19-observations.jsonl', fn, { timeoutMs: 500 }))
      .rejects.toThrow('boom');
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
