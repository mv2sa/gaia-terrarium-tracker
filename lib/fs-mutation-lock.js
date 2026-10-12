'use strict';

// Generic cross-process filesystem mutation lock (issue #238 PR4B0).
//
// A proven, language-agnostic on-disk protocol guarding the per-observation-file mutation lock
// (and mirrored byte-for-byte by the Python writer in vision/observation_lock.py). The protocol is
// intentionally built only from atomic filesystem primitives so Node and Python interoperate on the
// same lock:
//
//   acquire : atomic mkdir(dir) — EEXIST means held. On EEXIST, read owner.json; a lease-bearing
//             owner expires by its `leaseUntil`, a legacy/leaseless owner ages out by dir mtime.
//             An expired lock is reclaimed by renaming it to a private tombstone, re-verifying it is
//             still the same expired owner, removing it, then racing mkdir(dir) again (a contender
//             that won the gap surfaces as busy rather than being stomped).
//   owner   : owner.json = { pid, token, createdAt, leaseUntil, reclaimed? }. The lease is NEVER
//             renewed mid-hold — every critical section is one bounded operation well under the
//             lease — which removes the read-then-write reclamation race a heartbeat would add.
//   release : verify our token, rename dir → tombstone, re-verify the token on the moved copy (so a
//             successor that reclaimed in the race window is restored, never deleted), then remove.
//
// The busy error is INJECTABLE so each caller surfaces its own typed, retryable error code.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_LOCK_STALE_MS = 10 * 60 * 1000;
function processStartTicks(pid, fsImpl = fs) {
  try { return fsImpl.readFileSync(`/proc/${pid}/stat`, 'ascii').trim().split(' ')[21]; } catch (_) { return null; }
}

function lockInfoPath(dir) {
  return path.join(dir, 'owner.json');
}

function ownerInfo(dir, fsImpl = fs) {
  try {
    const parsed = JSON.parse(fsImpl.readFileSync(lockInfoPath(dir), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_) {
    return null;
  }
}

function removeTree(dir, fsImpl) {
  try {
    if (typeof fsImpl.rmSync === 'function') fsImpl.rmSync(dir, { recursive: true, force: true });
    else {
      if (fsImpl.existsSync(lockInfoPath(dir))) fsImpl.unlinkSync(lockInfoPath(dir));
      if (fsImpl.existsSync(dir)) fsImpl.rmdirSync(dir);
    }
  } catch (_) {}
}

function tombstonePath(dir, token) {
  return `${dir}.releasing-${token}`;
}

function detachOwnedLock(dir, token, fsImpl) {
  // Release only our own lock: verify the token first, and after moving it to a tombstone verify the
  // moved copy is still ours. If a competitor reclaimed it in the race window, restore it rather than
  // deleting a successor's lock (best-effort; never orphans a live successor).
  const current = ownerInfo(dir, fsImpl);
  if (!current || current.token !== token) return false;
  const tombstone = tombstonePath(dir, `${token}-${crypto.randomBytes(6).toString('hex')}`);
  try {
    fsImpl.renameSync(dir, tombstone);
  } catch (_) {
    return false;
  }
  const owner = ownerInfo(tombstone, fsImpl);
  if (!owner || owner.token !== token) {
    try { fsImpl.renameSync(tombstone, dir); } catch (_) {}
    return false;
  }
  removeTree(tombstone, fsImpl);
  return true;
}

function reclaimStartupLockSync(dir, options) {
  const fsImpl = options.fsImpl || fs;
  const nowMs = options.nowMs || Date.now;
  const owner = ownerInfo(dir, fsImpl);
  if (!owner || !Number.isSafeInteger(owner.pid) || typeof owner.start_ticks !== 'string' || !owner.start_ticks
    || typeof owner.token !== 'string' || !owner.token) return false;
  const leaseExpiry = Date.parse(owner.leaseUntil);
  if (!Number.isFinite(leaseExpiry)) return false;
  const alive = typeof options.isOwnerAlive === 'function' ? options.isOwnerAlive(owner) : null;
  if (alive === true || (alive !== false && leaseExpiry > nowMs())) return false;
  const tombstone = tombstonePath(dir, `startup-${owner.token}-${crypto.randomBytes(6).toString('hex')}`);
  try { fsImpl.renameSync(dir, tombstone); } catch (_) { return false; }
  const moved = ownerInfo(tombstone, fsImpl);
  const movedLease = moved && Date.parse(moved.leaseUntil);
  const reclaimable = moved && moved.token === owner.token && moved.pid === owner.pid
    && moved.start_ticks === owner.start_ticks && Number.isFinite(movedLease)
    && (movedLease <= nowMs() || alive === false);
  if (!reclaimable) {
    try { if (!fsImpl.existsSync(dir)) fsImpl.renameSync(tombstone, dir); } catch (_) {}
    return false;
  }
  removeTree(tombstone, fsImpl);
  return true;
}

function defaultBusyError() {
  return Object.assign(new Error('Filesystem mutation lock is held by another process.'), { code: 'FILE_LOCK_BUSY' });
}

// Acquire the directory lock at `dir`, run `fn` under it, and always release our own lock. `dir` is
// the exact lock directory (callers derive it from whatever they are protecting). This performs a
// SINGLE acquisition attempt: it throws the (injectable) busy error immediately when the lock is
// held by a live owner. Retry/backoff belongs in the caller so the wait can be async.
async function withFileMutationLock(dir, fn, options = {}) {
  const fsImpl = options.fsImpl || fs;
  const nowMs = options.nowMs || Date.now;
  const staleMs = Number.isFinite(Number(options.staleMs)) ? Number(options.staleMs) : DEFAULT_LOCK_STALE_MS;
  const token = options.token || crypto.randomBytes(24).toString('hex');
  const busy = typeof options.busyError === 'function' ? options.busyError : defaultBusyError;
  const ownerPayload = options.ownerPayload || { pid: process.pid, start_ticks: processStartTicks(process.pid, fsImpl) };
  const isOwnerAlive = typeof options.isOwnerAlive === 'function' ? options.isOwnerAlive : () => false;
  fsImpl.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  let acquired = false;
  const writeOwner = reclaimed => {
    const now = nowMs();
    try {
      fsImpl.writeFileSync(lockInfoPath(dir), JSON.stringify({
        ...ownerPayload,
        token,
        createdAt: new Date(now).toISOString(),
        leaseUntil: new Date(now + staleMs).toISOString(),
        ...(reclaimed ? { reclaimed: true } : {})
      }), { encoding: 'utf8', mode: 0o600 });
    } catch (writeErr) {
      // Never leave an ownerless lock directory: drop it so it does not wedge every future caller.
      removeTree(dir, fsImpl);
      throw writeErr;
    }
  };
  try {
    try {
      fsImpl.mkdirSync(dir, { mode: 0o700 });
      writeOwner(false);
      acquired = true;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (options.startupRecovery) {
        if (!reclaimStartupLockSync(dir, options)) throw busy();
        fsImpl.mkdirSync(dir, { mode: 0o700 });
        writeOwner(true);
        acquired = true;
        return await fn();
      }
      // The directory may vanish between our EEXIST and this stat if a peer releases the lock
      // concurrently (rename-to-tombstone). Treat a vanished lock as busy so the caller retries and
      // races mkdir again, rather than crashing on ENOENT under contention.
      let stat;
      try {
        stat = fsImpl.statSync(dir);
      } catch (statErr) {
        if (statErr.code === 'ENOENT') throw busy();
        throw statErr;
      }
      const owner = ownerInfo(dir, fsImpl);
      // A lease-bearing owner expires by its lease; a legacy/leaseless owner (or none) ages out by
      // the directory mtime so a pre-upgrade lock can never wedge acquisition forever.
      const leaseExpiry = owner && owner.leaseUntil ? Date.parse(owner.leaseUntil) : NaN;
      const expired = Number.isFinite(leaseExpiry) ? leaseExpiry <= nowMs() : nowMs() - stat.mtimeMs > staleMs;
      if (!expired) throw busy();
      if (owner && isOwnerAlive(owner)) throw busy();
      const staleToken = owner?.token || `unknown-${crypto.randomBytes(6).toString('hex')}`;
      const tombstone = tombstonePath(dir, `stale-${staleToken}-${crypto.randomBytes(6).toString('hex')}`);
      try { fsImpl.renameSync(dir, tombstone); } catch (_) { throw busy(); }
      const tombstoneOwner = ownerInfo(tombstone, fsImpl);
      const tombstoneLease = tombstoneOwner && tombstoneOwner.leaseUntil ? Date.parse(tombstoneOwner.leaseUntil) : NaN;
      const tombstoneExpired = Number.isFinite(tombstoneLease)
        ? tombstoneOwner.token === owner?.token && tombstoneLease <= nowMs()
        : nowMs() - fsImpl.statSync(tombstone).mtimeMs > staleMs;
      if (!tombstoneExpired) {
        try { fsImpl.renameSync(tombstone, dir); } catch (_) {}
        throw busy();
      }
      removeTree(tombstone, fsImpl);
      // A contender may have created the canonical lock in the window since we tombstoned the stale
      // one; treat that as busy rather than stomping their fresh lock.
      try {
        fsImpl.mkdirSync(dir, { mode: 0o700 });
      } catch (mkdirErr) {
        if (mkdirErr.code === 'EEXIST') throw busy();
        throw mkdirErr;
      }
      writeOwner(true);
      acquired = true;
    }
    return await fn();
  } finally {
    if (acquired) detachOwnedLock(dir, token, fsImpl);
  }
}

// Synchronous counterpart for the few legacy mutation APIs which are intentionally synchronous.
// It uses the identical on-disk directory/owner protocol and therefore cannot race the async
// implementation. Waiting is bounded and cooperative rather than silently falling back to an
// unlocked write.
function withFileMutationLockSync(dir, fn, options = {}) {
  const fsImpl = options.fsImpl || fs;
  const staleMs = Number.isFinite(Number(options.staleMs)) ? Number(options.staleMs) : DEFAULT_LOCK_STALE_MS;
  const deadline = Date.now() + (options.timeoutMs || staleMs);
  const token = options.token || crypto.randomBytes(24).toString('hex');
  fsImpl.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  let acquired = false;
  while (!acquired) {
    try {
      fsImpl.mkdirSync(dir, { mode: 0o700 });
      fsImpl.writeFileSync(lockInfoPath(dir), JSON.stringify({ pid: process.pid,
        start_ticks: processStartTicks(process.pid, fsImpl), token,
        createdAt: new Date().toISOString(), leaseUntil: new Date(Date.now() + staleMs).toISOString() }));
      acquired = true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (options.startupRecovery && reclaimStartupLockSync(dir, options)) continue;
      if (options.startupRecovery) throw defaultBusyError();
      if (Date.now() >= deadline) throw defaultBusyError();
      // Atomics.wait provides a synchronous sleep without spinning the CPU.
      if (typeof Atomics?.wait === 'function') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try { return fn(); } finally { detachOwnedLock(dir, token, fsImpl); }
}

module.exports = {
  ownerInfo,
  processStartTicks,
  withFileMutationLockSync,
  withFileMutationLock
};
