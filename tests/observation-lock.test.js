'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { withFileMutationLock, withFileMutationLockSync, ownerInfo, processStartTicks } = require('../lib/fs-mutation-lock');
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

const ownerFile = dir => path.join(dir, 'owner.json');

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

  test('covers helpers, release races, fallback removal, and owner write failure', async () => {
    const dir = path.join(root, 'x.lock');
    const racedFs = { ...fs, renameSync: () => { throw new Error('race'); } };
    await expect(withFileMutationLock(dir, async () => 'held', { fsImpl: racedFs })).resolves.toBe('held');
    expect(fs.existsSync(dir)).toBe(true); // failed release does not delete an unverified contender
    fs.rmSync(dir, { recursive: true });
    await withFileMutationLock(dir, async () => {
      expect(ownerInfo(dir).token).toEqual(expect.any(String));
    });
    expect(fs.existsSync(dir)).toBe(false);
    const legacyDir = path.join(root, 'legacy.lock');
    const legacyFs = { ...fs, rmSync: undefined };
    await withFileMutationLock(legacyDir, async () => 'legacy', { fsImpl: legacyFs });
    expect(fs.existsSync(legacyDir)).toBe(false);
    const badFs = { ...fs, writeFileSync: () => { throw new Error('disk full'); } };
    await expect(withFileMutationLock(path.join(root, 'bad.lock'), async () => {}, { fsImpl: badFs })).rejects.toThrow('disk full');
  });

  test('reclaims legacy stale locks, handles tombstone races, and supports sync API', async () => {
    const dir = path.join(root, 'stale.lock'); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'owner.json'), 'not-json');
    const old = new Date(0); fs.utimesSync(dir, old, old);
    await expect(withFileMutationLock(dir, async () => 'ok', { nowMs: () => 100000, staleMs: 1 })).resolves.toBe('ok');
    const syncDir = path.join(root, 'sync.lock');
    expect(withFileMutationLockSync(syncDir, () => 42, { token: 'sync' })).toBe(42);
    expect(fs.existsSync(syncDir)).toBe(false);
    const busyDir = path.join(root, 'busy-sync.lock'); fs.mkdirSync(busyDir);
    expect(() => withFileMutationLockSync(busyDir, () => {}, { timeoutMs: 1 })).toThrow(/Filesystem mutation lock/);
  });

  test('release never removes a successor and restores a raced tombstone through the public lock API', async () => {
    const dir = path.join(root, 'release-successor.lock');
    await withFileMutationLock(dir, async () => {
      fs.writeFileSync(ownerFile(dir), JSON.stringify({ token: 'successor' }));
    });
    expect(ownerInfo(dir).token).toBe('successor');
    fs.rmSync(dir, { recursive: true });
    const racingFs = { ...fs, renameSync(from, to) {
      fs.renameSync(from, to);
      if (from === dir) fs.writeFileSync(ownerFile(to), JSON.stringify({ token: 'new-owner' }));
    } };
    await withFileMutationLock(dir, async () => 'completed', { fsImpl: racingFs });
    expect(ownerInfo(dir).token).toBe('new-owner');
    expect(fs.readdirSync(root)).toEqual(['release-successor.lock']);
  });

  test('covers stale-lock stat, tombstone restore, contender, and sync non-EEXIST failures', async () => {
    const vanishedDir = path.join(root, 'vanished.lock'); fs.mkdirSync(vanishedDir);
    const vanishedFs = { ...fs, statSync: () => { throw Object.assign(new Error('gone'), { code: 'ENOENT' }); } };
    await expect(withFileMutationLock(vanishedDir, async () => {}, { fsImpl: vanishedFs })).rejects.toMatchObject({ code: 'FILE_LOCK_BUSY' });

    const tombDir = path.join(root, 'tomb.lock'); fs.mkdirSync(tombDir); fs.writeFileSync(path.join(tombDir, 'owner.json'), JSON.stringify({ token: 'old', leaseUntil: new Date(0).toISOString() }));
    const raceFs = { ...fs }; let renamed = false;
    raceFs.renameSync = (from, to) => { fs.renameSync(from, to); renamed = true; if (from === tombDir) fs.mkdirSync(tombDir); };
    await expect(withFileMutationLock(tombDir, async () => {}, { fsImpl: raceFs, nowMs: () => 1000, staleMs: 1 })).rejects.toMatchObject({ code: 'FILE_LOCK_BUSY' });
    expect(renamed).toBe(true);

    const badSync = { ...fs, mkdirSync: (...args) => { if (String(args[0]).endsWith('sync-fail.lock')) throw Object.assign(new Error('mkdir denied'), { code: 'EACCES' }); return fs.mkdirSync(...args); } };
    expect(() => withFileMutationLockSync(path.join(root, 'sync-fail.lock'), () => {}, { fsImpl: badSync })).toThrow('mkdir denied');
  });

  test('covers sync defaults, explicit stale timeout, and environments without Atomics.wait', () => {
    const defaultDir = path.join(root, 'sync-default.lock');
    expect(withFileMutationLockSync(defaultDir, () => 'default')).toBe('default');

    const staleDir = path.join(root, 'sync-stale-option.lock');
    expect(withFileMutationLockSync(staleDir, () => 'custom', { staleMs: 1000 })).toBe('custom');

    const retryDir = path.join(root, 'sync-no-atomics.lock');
    let lockAttempts = 0;
    const retryFs = { ...fs, mkdirSync(target, options) {
      if (target === retryDir && lockAttempts++ === 0) throw Object.assign(new Error('held'), { code: 'EEXIST' });
      return fs.mkdirSync(target, options);
    } };
    const wait = Atomics.wait;
    Atomics.wait = undefined;
    try {
      expect(withFileMutationLockSync(retryDir, () => 'retried', { fsImpl: retryFs, timeoutMs: 1000 })).toBe('retried');
    } finally {
      Atomics.wait = wait;
    }
  });

  test('startup recovery reclaims a dead owner, refuses a live owner, and fails closed on malformed ownership', () => {
    const dir = path.join(root, 'startup-recovery.lock');
    fs.mkdirSync(dir); fs.writeFileSync(ownerFile(dir), JSON.stringify({
      pid: 99999, start_ticks: 'dead', token: 'old', leaseUntil: new Date(0).toISOString()
    }));
    expect(withFileMutationLockSync(dir, () => 'reclaimed', {
      startupRecovery: true, nowMs: () => 1000, isOwnerAlive: () => false
    })).toBe('reclaimed');

    const live = path.join(root, 'startup-live.lock');
    fs.mkdirSync(live); fs.writeFileSync(ownerFile(live), JSON.stringify({
      pid: 1, start_ticks: 'ticks', token: 'live', leaseUntil: new Date(0).toISOString()
    }));
    expect(() => withFileMutationLockSync(live, () => {}, {
      startupRecovery: true, isOwnerAlive: () => true
    })).toThrow(/Filesystem mutation lock/);

    const malformed = path.join(root, 'startup-malformed.lock');
    fs.mkdirSync(malformed); fs.writeFileSync(ownerFile(malformed), '{bad');
    expect(() => withFileMutationLockSync(malformed, () => {}, { startupRecovery: true, isOwnerAlive: () => false })).toThrow(/Filesystem mutation lock/);
  });

  test('startup recovery refuses a token/owner race after tombstoning', () => {
    const dir = path.join(root, 'startup-race.lock');
    fs.mkdirSync(dir); fs.writeFileSync(ownerFile(dir), JSON.stringify({
      pid: 9, start_ticks: 'ticks', token: 'old', leaseUntil: new Date(0).toISOString()
    }));
    const raceFs = { ...fs, renameSync(from, to) {
      fs.renameSync(from, to);
      if (from === dir) fs.writeFileSync(ownerFile(to), JSON.stringify({
        pid: 9, start_ticks: 'ticks', token: 'new', leaseUntil: new Date(0).toISOString()
      }));
    } };
    expect(() => withFileMutationLockSync(dir, () => {}, { startupRecovery: true, fsImpl: raceFs, nowMs: () => 1000, isOwnerAlive: () => false })).toThrow(/Filesystem mutation lock/);
    expect(fs.existsSync(dir)).toBe(true);
  });

  test('covers startup recovery defaults, unknown liveness, invalid leases, and canonical contender preservation', () => {
    const invalid = path.join(root, 'invalid-lease.lock'); fs.mkdirSync(invalid);
    fs.writeFileSync(ownerFile(invalid), JSON.stringify({ pid: 1, start_ticks: 'x', token: 'x', leaseUntil: 'bad' }));
    expect(() => withFileMutationLockSync(invalid, () => {}, { startupRecovery: true })).toThrow(/Filesystem mutation lock/);

    const future = path.join(root, 'future-unknown.lock'); fs.mkdirSync(future);
    fs.writeFileSync(ownerFile(future), JSON.stringify({ pid: 1, start_ticks: 'x', token: 'x', leaseUntil: new Date(Date.now() + 60000).toISOString() }));
    expect(() => withFileMutationLockSync(future, () => {}, { startupRecovery: true, nowMs: () => Date.now() })).toThrow(/Filesystem mutation lock/);

    const occupied = path.join(root, 'occupied-canonical.lock'); fs.mkdirSync(occupied);
    fs.writeFileSync(ownerFile(occupied), JSON.stringify({ pid: 1, start_ticks: 'x', token: 'x', leaseUntil: new Date(0).toISOString() }));
    const occupiedFs = { ...fs, renameSync(from, to) {
      fs.renameSync(from, to);
      if (from === occupied) {
        fs.mkdirSync(occupied);
        fs.writeFileSync(ownerFile(to), JSON.stringify({ pid: 1, start_ticks: 'x', token: 'other', leaseUntil: new Date(0).toISOString() }));
      }
    } };
    expect(() => withFileMutationLockSync(occupied, () => {}, { startupRecovery: true, fsImpl: occupiedFs, nowMs: () => 1000, isOwnerAlive: () => false })).toThrow(/Filesystem mutation lock/);

    const busy = path.join(root, 'startup-busy.lock'); fs.mkdirSync(busy);
    fs.writeFileSync(ownerFile(busy), JSON.stringify({ pid: 1, start_ticks: 'x', token: 'x', leaseUntil: 'bad' }));
    expect(() => withFileMutationLockSync(busy, () => {}, { startupRecovery: true })).toThrow(/Filesystem mutation lock/);
  });

  test('startup recovery handles rename failure, owner death despite renewed lease, and Atomics waiting', () => {
    const renameFailure = path.join(root, 'startup-rename-failure.lock'); fs.mkdirSync(renameFailure);
    fs.writeFileSync(ownerFile(renameFailure), JSON.stringify({ pid: 2, start_ticks: 'x', token: 'x', leaseUntil: new Date(0).toISOString() }));
    expect(() => withFileMutationLockSync(renameFailure, () => {}, { startupRecovery: true, fsImpl: { ...fs, renameSync: () => { throw new Error('race'); } }, nowMs: () => 1000, isOwnerAlive: () => false })).toThrow(/Filesystem mutation lock/);

    const renewed = path.join(root, 'startup-renewed-dead.lock'); fs.mkdirSync(renewed);
    fs.writeFileSync(ownerFile(renewed), JSON.stringify({ pid: 3, start_ticks: 'x', token: 'x', leaseUntil: new Date(0).toISOString() }));
    const renewedFs = { ...fs, renameSync(from, to) {
      fs.renameSync(from, to);
      if (from === renewed) fs.writeFileSync(ownerFile(to), JSON.stringify({ pid: 3, start_ticks: 'x', token: 'x', leaseUntil: new Date(60_000).toISOString() }));
    } };
    expect(withFileMutationLockSync(renewed, () => 'reclaimed', { startupRecovery: true, fsImpl: renewedFs, nowMs: () => 1000, isOwnerAlive: () => false })).toBe('reclaimed');

    const retryDir = path.join(root, 'sync-atomics-wait.lock');
    let attempts = 0;
    const retryFs = { ...fs, mkdirSync(target, options) {
      if (target === retryDir && attempts++ === 0) throw Object.assign(new Error('held'), { code: 'EEXIST' });
      return fs.mkdirSync(target, options);
    } };
    expect(withFileMutationLockSync(retryDir, () => 'waited', { fsImpl: retryFs, timeoutMs: 1000 })).toBe('waited');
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
    let markFirstAcquired;
    const firstAcquired = new Promise(resolve => { markFirstAcquired = resolve; });
    let releaseFirst;
    const firstHeld = new Promise(resolve => { releaseFirst = resolve; });
    const first = withObservationLock(obsDir, file, async () => {
      order.push('A-start');
      markFirstAcquired();
      await firstHeld;
      order.push('A-end');
      return 'A';
    });

    await firstAcquired;

    let signalRetryEntered;
    const retryEntered = new Promise(resolve => { signalRetryEntered = resolve; });
    let unblockRetry;
    const retryGate = new Promise(resolve => { unblockRetry = resolve; });
    let retrySignaled = false;

    let secondRan = false;
    const second = withObservationLock(obsDir, file, async () => {
      secondRan = true;
      order.push('B');
      return 'B';
    }, {
      retryBaseMs: 5,
      retryMaxMs: 10,
      sleep: async () => {
        if (!retrySignaled) {
          retrySignaled = true;
          signalRetryEntered();
          await retryGate;
        }
      }
    });

    await retryEntered;
    expect(secondRan).toBe(false);
    releaseFirst();
    unblockRetry();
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
