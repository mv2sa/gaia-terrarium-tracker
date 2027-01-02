'use strict';

const nodeFs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { fsyncDirectory } = require('../atomic-write');
const { acquireRestoreLock, readRestoreLock, RestoreLockedError, isValidRegistryPlan } = require('../restore-jobs');

// Only the exclusive creator can offer descriptor custody. An injected
// implementation must provide its own evidence, never a reopened pathname.
function acquireCapturedRestoreLock(acquire, file, jobId, operationToken, onCreate) {
  if (acquire !== acquireRestoreLock || operationToken || !onCreate) {
    return acquire(file, jobId, operationToken, onCreate);
  }
  const existing = readRestoreLock(file);
  if (existing && existing.jobId !== jobId) throw new RestoreLockedError(existing.jobId);
  if (existing) return existing;
  const lock = { jobId, pid: process.pid, token: randomBytes(24).toString('hex'), startedAt: Date.now() };
  const { O_CREAT, O_EXCL, O_WRONLY, O_NOFOLLOW } = nodeFs.constants;
  const fd = nodeFs.openSync(file, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW, 0o600);
  let retained = false;
  try {
    retained = onCreate(lock, fd) === true;
    nodeFs.writeFileSync(fd, JSON.stringify(lock));
    nodeFs.fsyncSync(fd);
  } finally { if (!retained) nodeFs.closeSync(fd); }
  fsyncDirectory(nodeFs, path.dirname(file));
  return lock;
}

// One Node writer can have several live route maps for the same directory.
// Neither a pathname alone nor a router object identifies that directory.
function stagingIdentity(fs, dir) {
  const stat = fs.lstatSync(path.resolve(dir), { bigint: true });
  if (!stat.isDirectory()) throw new Error('Invalid staging directory');
  return JSON.stringify([fs.realpathSync(dir), String(stat.dev), String(stat.ino), String(stat.birthtimeNs)]);
}

function pinStaging(fs, dir, key = stagingIdentity(fs, dir)) {
  const [root, dev, ino] = JSON.parse(key);
  return fd => {
    const opened = fd == null ? null : fs.fstatSync(fd, { bigint: true });
    if (stagingIdentity(fs, dir) !== key || (opened && (String(opened.dev) !== dev || String(opened.ino) !== ino))) {
      throw new Error('Restore staging directory changed');
    }
    return root;
  };
}

const mounts = new Map();
const unmounted = new FinalizationRegistry(({ staging, ref }) => {
  const listeners = mounts.get(staging);
  if (listeners?.delete(ref) && !listeners.size) mounts.delete(staging);
});

// Route registration may precede directory creation. Operations still require
// the actual physical key, including the first operation that binds listeners.
function stagingObservers(fs, dir) {
  let key;
  const pending = new Set();
  function stagingKey() {
    key ??= stagingIdentity(fs, dir);
    if (pending.size) {
      const listeners = mounts.get(key) ?? new Set();
      for (const handler of pending) {
        const ref = new WeakRef(handler);
        listeners.add(ref);
        unmounted.register(handler, { staging: key, ref });
      }
      mounts.set(key, listeners);
      pending.clear();
    }
    return key;
  }
  function observe(handler) {
    pending.add(handler);
    try { stagingKey(); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const listeners = () => mounts.get(stagingKey()) ?? [];
  return { stagingKey, observe, listeners };
}

const clocks = new Map();
const unusedClocks = new FinalizationRegistry(({ key, ref }) => {
  if (clocks.get(key) === ref) clocks.delete(key);
});

function writerClock(fs, dir) {
  const key = stagingIdentity(fs, dir);
  const existing = clocks.get(key)?.deref();
  if (existing) return existing;
  const clock = { generation: 0n, active: 0 };
  const ref = new WeakRef(clock);
  clocks.set(key, ref);
  unusedClocks.register(clock, { key, ref });
  return clock;
}

// A fresh continuity Apply yields between records. Never carry a clean
// inventory across an intervening writer, directory change or lost claim.
async function scanStaging(fs, root, check) {
  let count = 0;
  for await (const entry of await fs.promises.opendir(root)) {
    if (++count % 32 === 0) await new Promise(resolve => setImmediate(resolve));
    check();
    if (entry.name.startsWith('restore.lock')) return false;
    if (!/^restore-job-[a-f0-9-]+\.json$/.test(entry.name)) continue;
    if (!entry.isFile()) return false;
    const bytes = await fs.promises.readFile(path.join(root, entry.name), 'utf8');
    check();
    const record = JSON.parse(bytes);
    if (record.continuityRelease !== undefined || (record.registryPlan !== undefined && !isValidRegistryPlan(record.registryPlan))) return false;
  }
  check();
  return true;
}

function physicalIdentity(stat, logical) {
  return { dev: String(stat.dev), ino: String(stat.ino), birth: String(stat.birthtimeNs), digest: logical };
}

// The slot spans exclusive creation, even if the write or sync throws.
// Returning true takes custody from the creator. A later path inspection
// can compare with this evidence, never supply the missing evidence.
const captures = new Map();
function captureSlot(fs, stagingKey, uncertain) {
  function reserve(create) {
    const key = stagingKey();
    if (captures.has(key)) uncertain();
    const slot = {};
    captures.set(key, slot);
    try {
      return create((claim, fd) => {
        try {
          claim.proof = physicalIdentity(fs.fstatSync(fd, { bigint: true }), claim.logical);
          return false;
        } catch {
          slot.claim = claim;
          slot.fd = fd;
          return true;
        }
      });
    } finally {
      if (slot.fd === undefined) captures.delete(key);
    }
  }
  function finish(claim, shutdown = false) {
    const key = stagingKey();
    const slot = captures.get(key);
    if (!slot || slot.fd === undefined || slot.claim !== claim) return;
    try {
      claim.proof = physicalIdentity(fs.fstatSync(slot.fd, { bigint: true }), claim.logical);
    } finally {
      if (claim.proof || shutdown) {
        const { fd } = slot;
        delete slot.fd;
        // Shutdown can end descriptor custody without resolving identity.
        // Keep the veto visible to every later cleanup observer.
        try { fs.closeSync(fd); }
        finally { if (claim.proof) captures.delete(key); }
      }
    }
  }
  function retry(shutdown = false) {
    const claim = captures.get(stagingKey())?.claim;
    if (!claim) return;
    try { finish(claim, shutdown); }
    catch (error) { if (shutdown) throw error; }
  }
  return { reserve, finish, retry, incomplete: () => captures.has(stagingKey()) };
}

module.exports = { writerClock, physicalIdentity, captureSlot, acquireCapturedRestoreLock, stagingObservers, pinStaging, scanStaging };
