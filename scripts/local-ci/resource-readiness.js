'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readSlot, containsPeer } = require('./ae05/slot-binding');

const HEADROOM_BYTES = 512 * 1024 ** 2;
const MAX_PROCESS_COUNT = 32768;
const PROCESS_READ_BYTES = 8192;
const MAX_PROCESS_ARGUMENT_BYTES = 2 * 1024 ** 2;
// Both observations of every same-UID command share these scan-wide limits.
const MAX_SCAN_BYTES = MAX_PROCESS_COUNT * PROCESS_READ_BYTES;
const MAX_SCAN_READS = MAX_PROCESS_COUNT * 3;
const PF_KTHREAD = 0x00200000; // Linux include/linux/sched.h, /proc/<pid>/stat field 9.
const MAX_LEASE_BYTES = 4096;
const MAX_TREE_ENTRIES = 100000;
const OWNER_TOKEN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

function finiteCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

const RESOURCE_STATES = new Set(['ready', 'conditional', 'blocked']);
const CAPACITY_STATES = new Set(['sufficient', 'insufficient', 'unavailable']);
const ADMISSION_STATES = new Set(['clear', 'owned', 'active', 'unknown', 'unavailable']);
const RESOURCE_REFUSAL_ACTIONS = Object.freeze({
  'disk-capacity-insufficient': 'choose-private-ssd-with-more-space',
  'disk-capacity-unavailable': 'verify-private-scratch-capacity',
  'inode-capacity-insufficient': 'choose-private-scratch-with-more-inodes',
  'inode-capacity-unavailable': 'verify-private-scratch-inodes',
  'scratch-storage-unqualified': 'choose-performance-qualified-ssd',
  'heavy-run-active': 'wait-for-heavy-run-completion',
  'heavy-run-admission-changed': 'inspect-heavy-run-coordination',
  'heavy-run-ownership-unknown': 'inspect-heavy-run-ownership',
  'heavy-run-admission-unavailable': 'inspect-heavy-run-coordination',
  'scratch-parent-invalid': 'choose-private-external-scratch'
});

function resourceReadinessSummary(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1 ||
      !RESOURCE_STATES.has(value.status) || !value.disk || !value.inodes || !value.storage || !value.quota || !value.admission ||
      !CAPACITY_STATES.has(value.disk.status) || !CAPACITY_STATES.has(value.inodes.status) ||
      !['available', 'unavailable'].includes(value.storage.status) ||
      !['solid-state', 'rotational', 'unknown'].includes(value.storage.performanceClass) ||
      !['mount-options', 'unavailable', 'available'].includes(value.quota.visibility) ||
      !['unknown', 'configured-unverified', 'within-limit'].includes(value.quota.status) ||
      !ADMISSION_STATES.has(value.admission.status)) return null;
  const diskBytes = finiteCount(value.disk.freeBytes);
  const requiredBytes = finiteCount(value.disk.requiredBytes);
  const freeInodes = finiteCount(value.inodes.freeInodes);
  const requiredInodes = finiteCount(value.inodes.requiredInodes);
  if (value.disk.freeBytes !== null && value.disk.freeBytes !== undefined && diskBytes === null ||
      value.disk.requiredBytes !== null && value.disk.requiredBytes !== undefined && requiredBytes === null ||
      value.inodes.freeInodes !== null && value.inodes.freeInodes !== undefined && freeInodes === null ||
      value.inodes.requiredInodes !== null && value.inodes.requiredInodes !== undefined && requiredInodes === null) return null;
  const inodes = { status: value.inodes.status, freeInodes, requiredInodes };
  if (value.inodes.estimate !== undefined || value.inodes.basis !== undefined) {
    if (value.inodes.estimate !== 'lower-bound' || typeof value.inodes.basis !== 'string' || value.inodes.basis.length > 160) return null;
    inodes.estimate = 'lower-bound';
    inodes.basis = value.inodes.basis;
  }
  const storage = { status: value.storage.status, performanceClass: value.storage.performanceClass };
  if (value.storage.basis !== undefined) {
    if (typeof value.storage.basis !== 'string' || value.storage.basis.length > 80) return null;
    storage.basis = value.storage.basis;
  }
  const admission = { status: value.admission.status };
  if (value.admission.lease !== undefined) {
    if (!['none', 'owned-by-this-run'].includes(value.admission.lease)) return null;
    admission.lease = value.admission.lease;
  }
  return { version: 1, status: value.status,
    disk: { status: value.disk.status, freeBytes: diskBytes, requiredBytes },
    inodes, storage,
    quota: { visibility: value.quota.visibility, status: value.quota.status }, admission };
}

function formatResourceReadiness(value) {
  const summary = resourceReadinessSummary(value);
  if (!summary) return 'resource readiness unavailable';
  const bytes = item => item === null ? 'unknown' : String(item);
  const inodeBasis = summary.inodes.estimate === 'lower-bound' ? `, estimate=lower-bound (${summary.inodes.basis})` : '';
  return `resource readiness ${summary.status}: disk=${summary.disk.status}(${bytes(summary.disk.freeBytes)}/${bytes(summary.disk.requiredBytes)} bytes), ` +
    `inodes=${summary.inodes.status}(${bytes(summary.inodes.freeInodes)}/${bytes(summary.inodes.requiredInodes)}${inodeBasis}), ` +
    `storage=${summary.storage.performanceClass}, quota=${summary.quota.status}, heavy-run=${summary.admission.status}`;
}

function resourceReadinessRefusal(readiness, { requireAdmission = true, requireSolidState = true } = {}) {
  const summary = resourceReadinessSummary(readiness);
  if (!summary) return { category: 'disk-capacity-unavailable', action: RESOURCE_REFUSAL_ACTIONS['disk-capacity-unavailable'] };
  if (summary.disk.status === 'insufficient') {
    return { category: 'disk-capacity-insufficient', action: RESOURCE_REFUSAL_ACTIONS['disk-capacity-insufficient'] };
  }
  if (summary.disk.status === 'unavailable') {
    return { category: 'disk-capacity-unavailable', action: RESOURCE_REFUSAL_ACTIONS['disk-capacity-unavailable'] };
  }
  if (summary.inodes.status === 'insufficient') {
    return { category: 'inode-capacity-insufficient', action: RESOURCE_REFUSAL_ACTIONS['inode-capacity-insufficient'] };
  }
  if (summary.inodes.status === 'unavailable') {
    return { category: 'inode-capacity-unavailable', action: RESOURCE_REFUSAL_ACTIONS['inode-capacity-unavailable'] };
  }
  if (requireSolidState && (summary.storage.status !== 'available' || summary.storage.performanceClass !== 'solid-state')) {
    return { category: 'scratch-storage-unqualified', action: RESOURCE_REFUSAL_ACTIONS['scratch-storage-unqualified'] };
  }
  if (requireAdmission && summary.admission.status === 'active') {
    return { category: 'heavy-run-active', action: RESOURCE_REFUSAL_ACTIONS['heavy-run-active'] };
  }
  if (requireAdmission && summary.admission.status === 'unknown') {
    return { category: 'heavy-run-ownership-unknown', action: RESOURCE_REFUSAL_ACTIONS['heavy-run-ownership-unknown'] };
  }
  if (requireAdmission && summary.admission.status === 'unavailable') {
    return { category: 'heavy-run-admission-unavailable', action: RESOURCE_REFUSAL_ACTIONS['heavy-run-admission-unavailable'] };
  }
  return null;
}

function resourcePrerequisiteError(readiness, refusal, message) {
  const error = new Error(message);
  error.code = 'DIAGNOSTIC_RESOURCE_PREREQUISITE_FAILED';
  const summary = resourceReadinessSummary(readiness);
  if (summary) error.resourceReadiness = summary;
  if (refusal && Object.hasOwn(RESOURCE_REFUSAL_ACTIONS, refusal.category) &&
      RESOURCE_REFUSAL_ACTIONS[refusal.category] === refusal.action) error.resourceRefusal = { ...refusal };
  return error;
}

function observeCapacity(target, io = fs) {
  try {
    if (typeof io.statfsSync !== 'function') throw new Error('statfs unavailable');
    const stat = io.statfsSync(target);
    const blocks = finiteCount(stat.bavail), blockSize = finiteCount(stat.bsize);
    const freeBytes = blocks !== null && blockSize !== null && blocks * blockSize <= Number.MAX_SAFE_INTEGER ? blocks * blockSize : null;
    const inodes = finiteCount(stat.favail ?? stat.ffree);
    return {
      disk: { status: freeBytes === null ? 'unavailable' : 'available', freeBytes },
      inodes: { status: inodes === null ? 'unavailable' : 'available', freeInodes: inodes }
    };
  } catch (_) {
    return { disk: { status: 'unavailable', freeBytes: null }, inodes: { status: 'unavailable', freeInodes: null } };
  }
}

function linuxDeviceNumbers(device) {
  if ((typeof device !== 'number' && typeof device !== 'bigint') ||
      (typeof device === 'number' && !Number.isSafeInteger(device)) || device < 0) return null;
  const encoded = typeof device === 'bigint' ? device : BigInt(device);
  const major = Number(((encoded & 0x00000000000fff00n) >> 8n) |
    ((encoded & 0xfffff00000000000n) >> 32n));
  const minor = Number((encoded & 0x00000000000000ffn) |
    ((encoded & 0x00000ffffff00000n) >> 12n));
  return `${major}:${minor}`;
}

function qualifiedBlockPath(location) {
  const components = location.split(path.sep);
  return !components.includes('virtual') && !components.some(component =>
    /^(?:loop\d+|dm-\d+|md\d+|zram\d+|ram\d+|nbd\d+)$/.test(component));
}

function observeStorage(target, { fsImpl: io = fs, platform = process.platform } = {}) {
  if (platform !== 'linux') return { status: 'unavailable', performanceClass: 'unknown' };
  try {
    const device = linuxDeviceNumbers(io.statSync(target).dev);
    if (!device) throw new Error('device identity unavailable');
    let location = io.realpathSync(`/sys/dev/block/${device}`);
    if (!qualifiedBlockPath(location)) return { status: 'unavailable', performanceClass: 'unknown', basis: 'virtual-or-stacked-device' };
    for (let depth = 0; depth < 16; depth++) {
      try {
        const rotational = String(io.readFileSync(path.join(location, 'queue/rotational'), 'utf8')).trim();
        if (rotational === '0') return { status: 'available', performanceClass: 'solid-state', basis: 'sysfs-queue-rotational=0' };
        if (rotational === '1') return { status: 'available', performanceClass: 'rotational', basis: 'sysfs-queue-rotational=1' };
        return { status: 'unavailable', performanceClass: 'unknown' };
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
      }
      const parent = path.dirname(location);
      if (parent === location) break;
      location = parent;
    }
  } catch (_) { /* Overlay, network, virtual and unobservable devices stay unknown. */ }
  return { status: 'unavailable', performanceClass: 'unknown' };
}

function observeQuota(target, { fsImpl: io = fs, platform = process.platform } = {}) {
  if (platform !== 'linux') return { visibility: 'unavailable', status: 'unknown' };
  try {
    const device = linuxDeviceNumbers(io.statSync(target).dev);
    const lines = String(io.readFileSync('/proc/self/mountinfo', 'utf8')).split('\n');
    const matching = lines.filter(line => line.split(' ').includes(device));
    if (!matching.length) return { visibility: 'unavailable', status: 'unknown' };
    // Mount options can show that quota handling is configured, but their absence does
    // not establish that user/project limits are absent or unlimited.
    const configured = matching.some(line => /(?:^|,)(?:usr|grp|prj)?quota(?:=|,|$)|(?:^|,)(?:usrjquota|grpjquota|jqfmt)=/.test(line));
    return { visibility: 'mount-options', status: configured ? 'configured-unverified' : 'unknown' };
  } catch (_) { return { visibility: 'unavailable', status: 'unknown' }; }
}

function defaultLeasePath({ tmpdir = process.platform === 'linux' ? '/tmp' : os.tmpdir(),
  uid = typeof process.getuid === 'function' ? process.getuid() : 'unknown' } = {}) {
  return path.join(tmpdir, `.terrarium-local-ci-heavy-run-${uid}`);
}

function safeLeaseParent(leasePath, io = fs) {
  const parent = path.dirname(leasePath);
  if (!path.isAbsolute(leasePath) || path.resolve(leasePath) !== leasePath || io.realpathSync(parent) !== parent || !io.lstatSync(parent).isDirectory()) return false;
  for (let ancestor = parent; ; ancestor = path.dirname(ancestor)) {
    const stat = io.lstatSync(ancestor);
    if ((stat.mode & 0o022) && !(stat.mode & 0o1000)) return false;
    if (ancestor === path.dirname(ancestor)) break;
  }
  return true;
}

function readBoundedFile(file, limit, io = fs) {
  let fd;
  try {
    fd = io.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const buffer = Buffer.alloc(limit + 1);
    const size = io.readSync(fd, buffer, 0, buffer.length, 0);
    if (size > limit) throw new Error('bounded read exceeded');
    return buffer.subarray(0, size).toString('utf8');
  } finally { if (fd !== undefined) io.closeSync(fd); }
}

function processStartTicks(pid, { procRoot = '/proc', fsImpl: io = fs } = {}) {
  const stat = readBoundedFile(path.join(procRoot, String(pid), 'stat'), 4096, io);
  const close = stat.lastIndexOf(')');
  if (close < 0) throw new Error('process identity unavailable');
  const fields = stat.slice(close + 2).trim().split(/\s+/);
  const start = fields[19]; // Linux /proc/<pid>/stat field 22.
  if (!/^(?:0|[1-9]\d{0,19})$/.test(start || '')) throw new Error('process identity invalid');
  return start;
}

function processIsAlive(owner, { procRoot = '/proc', fsImpl: io = fs } = {}) {
  try {
    if (processStartTicks(owner.pid, { procRoot, fsImpl: io }) !== owner.startTicks) return false;
    return true;
  } catch (error) {
    if (['ENOENT', 'ESRCH'].includes(error.code)) return false;
    throw error;
  }
}

function processParents(pid = process.pid, { procRoot = '/proc', fsImpl: io = fs } = {}) {
  const parents = new Set([pid]);
  let current = pid;
  let terminated = false;
  for (let depth = 0; depth < 64; depth++) {
    const stat = readBoundedFile(path.join(procRoot, String(current), 'stat'), 4096, io);
    const close = stat.lastIndexOf(')');
    if (close < 0) throw new Error('process ancestry unavailable');
    const fields = stat.slice(close + 2).trim().split(/\s+/);
    const parent = Number(fields[1]); // Linux /proc/<pid>/stat field 4.
    if (!Number.isSafeInteger(parent) || parent < 0) throw new Error('process ancestry invalid');
    if (parent === 0 || parent === current || parents.has(parent)) { terminated = true; break; }
    parents.add(parent);
    current = parent;
  }
  if (!terminated) throw new Error('process ancestry limit');
  return parents;
}

const HEAVY_SCRIPTS = ['scripts/local-ci.js', 'scripts/local-ci/cli.js', 'scripts/local-ci/full-gate.js',
  'scripts/local-ci/node-tests.js', 'scripts/detect-flaky-tests.js'];
const DELIVERY_SCRIPT = 'scripts/delivery.js';
// Only exact words and path suffixes matter. Include the preceding byte so a
// long argument ending in e.g. "other-scripts/local-ci.js" cannot become a hit.
const ARGUMENT_TAIL = 1 + Math.max(DELIVERY_SCRIPT.length, ...HEAVY_SCRIPTS.map(name => name.length));

function recordArgument(state, arg) {
  const normalized = arg.replaceAll('\\', '/');
  const matches = script => normalized === script || normalized.endsWith('/' + script);
  if (matches(DELIVERY_SCRIPT)) state.delivery = true;
  if (['validate', 'preflight', 'ready'].includes(arg)) state.deliveryAction = true;
  if (HEAVY_SCRIPTS.some(matches) || (state.delivery && state.deliveryAction) || (state.run && arg === 'ci:all')) state.heavy = true;
  state.run = arg === 'run';
}

function scanArguments(state, bytes) {
  let start = 0;
  while (start < bytes.length) {
    const nul = bytes.indexOf(0, start);
    const end = nul < 0 ? bytes.length : nul;
    // Linux arguments are bytes. The signatures are ASCII, so preserve one
    // character per byte even when a read splits a multibyte sequence.
    const tail = bytes.toString('latin1', Math.max(start, end - ARGUMENT_TAIL), end);
    state.tail = (state.tail + tail).slice(-ARGUMENT_TAIL);
    if (nul < 0) return;
    if (state.tail) recordArgument(state, state.tail);
    state.tail = '';
    start = nul + 1;
  }
}

function readCommand(io, fd, budget) {
  const state = { tail: '', heavy: false };
  const hash = crypto.createHash('sha256');
  let position = 0;
  for (;;) {
    if (budget.reads-- === 0) return { status: 'unknown' };
    const remaining = Math.min(MAX_PROCESS_ARGUMENT_BYTES - position, budget.bytes);
    const length = Math.min(PROCESS_READ_BYTES, remaining + 1);
    const size = io.readSync(fd, budget.buffer, 0, length, position);
    if (!Number.isSafeInteger(size) || size < 0 || size > length || size > remaining) return { status: 'unknown' };
    if (size === 0) {
      if (!position) return { status: 'empty' };
      // A single NUL is a complete empty argument. A pending suffix is not.
      if (state.tail) return { status: 'unknown' };
      return { status: state.heavy ? 'active' : 'clear', digest: hash.digest() };
    }
    const bytes = budget.buffer.subarray(0, size);
    hash.update(bytes);
    scanArguments(state, bytes);
    budget.bytes -= size;
    position += size;
  }
}

function scanCommand(io, fd, budget) {
  // The PID, start time and open descriptor can all survive exec. Compare a
  // second complete read from offset zero, including every argument boundary.
  // Never return the command fingerprint or retain it in admission evidence.
  const first = readCommand(io, fd, budget);
  if (!first.digest) return first.status;
  const second = readCommand(io, fd, budget);
  if (second.status === 'empty') return 'empty'; // Still requires positive process-state evidence.
  if (first.status !== second.status || !first.digest.equals(second.digest)) return 'unknown';
  return first.status;
}

function processGone(io, directory, error) {
  if (!['ENOENT', 'ESRCH'].includes(error.code)) return false;
  try { io.statSync(directory); }
  catch (again) { return ['ENOENT', 'ESRCH'].includes(again.code); }
  return false;
}

function emptyCommandIsInactive(io, directory, pid, uid) {
  // A zero-byte cmdline alone is inconclusive, even for UID 0.
  try {
    const stat = readBoundedFile(path.join(directory, 'stat'), 4096, io);
    const close = stat.lastIndexOf(')');
    if (!stat.startsWith(`${pid} (`) || close < 0 || stat[close + 1] !== ' ') return false;
    const fields = stat.slice(close + 2).trim().split(/\s+/);
    if (!/^\d+$/.test(fields[19] || '')) return false;
    if (['Z', 'X'].includes(fields[0])) return true;
    const flags = Number(fields[6]);
    return uid === 0 && /^[RSDTtWPI]$/.test(fields[0]) && /^\d+$/.test(fields[6]) &&
      Number.isSafeInteger(flags) && flags <= 0xffffffff && (flags & PF_KTHREAD) !== 0;
  } catch (error) { return processGone(io, directory, error); }
}

function scanHeavyProcesses({ fsImpl: io = fs, procRoot = '/proc', currentPid = process.pid, uid = process.getuid?.(), qualificationSlot } = {}) {
  // Best-effort visibility for legacy entrypoints only; this scan is not an authority
  // proof. New top-level runs serialize through the exclusive lease below.
  try {
    const parents = processParents(currentPid, { procRoot, fsImpl: io });
    const pids = io.readdirSync(procRoot).filter(name => /^\d+$/.test(name));
    if (pids.length > MAX_PROCESS_COUNT) return { status: 'unknown' };
    const budget = { buffer: Buffer.alloc(PROCESS_READ_BYTES), bytes: MAX_SCAN_BYTES, reads: MAX_SCAN_READS };
    for (const name of pids) {
      const pid = Number(name);
      if (!Number.isSafeInteger(pid) || parents.has(pid)) continue;
      const directory = path.join(procRoot, name);
      let fd;
      try {
        const stat = io.statSync(directory);
        if (uid !== undefined && stat.uid !== uid) continue;
        fd = io.openSync(path.join(directory, 'cmdline'), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      } catch (error) {
        if (processGone(io, directory, error)) continue;
        return { status: 'unknown' };
      }
      let status;
      try { status = scanCommand(io, fd, budget); }
      catch (error) {
        if (processGone(io, directory, error)) continue;
        return { status: 'unknown' };
      }
      finally { budget.buffer.fill(0); io.closeSync(fd); }
      if (status === 'active') {
        if (!qualificationSlot || !containsPeer(qualificationSlot, pid)) return { status: 'active' };
      } else if (status !== 'clear' && !(status === 'empty' && emptyCommandIsInactive(io, directory, pid, uid))) {
        return { status: 'unknown' };
      }
    }
    return { status: 'clear' };
  } catch (_) { return { status: 'unknown' }; }
}

function validateLeaseOwner(owner) {
  return Boolean(owner && !Array.isArray(owner) && typeof owner === 'object' &&
    Object.keys(owner).sort().join(',') === 'pid,startTicks,token,version' && owner.version === 1 &&
    Number.isSafeInteger(owner.pid) && owner.pid >= 2 &&
    typeof owner.startTicks === 'string' && /^(?:0|[1-9]\d{0,19})$/.test(owner.startTicks) &&
    typeof owner.token === 'string' && OWNER_TOKEN.test(owner.token));
}

function readLeaseOwner(leasePath, io = fs) {
  const directory = io.lstatSync(leasePath);
  if (!directory.isDirectory() || directory.isSymbolicLink() ||
      (typeof process.getuid === 'function' && directory.uid !== process.getuid()) || (directory.mode & 0o077)) {
    throw new Error('unsafe lease');
  }
  const file = path.join(leasePath, 'owner.json');
  let fd;
  try {
    fd = io.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const stat = io.fstatSync(fd);
    if (!stat.isFile() || (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
        (stat.mode & 0o077) || stat.nlink !== 1 || stat.size > MAX_LEASE_BYTES) throw new Error('unsafe lease owner');
    const bytes = Buffer.alloc(MAX_LEASE_BYTES + 1);
    const size = io.readSync(fd, bytes, 0, bytes.length, 0);
    if (size !== stat.size || size > MAX_LEASE_BYTES) throw new Error('invalid lease owner size');
    const raw = bytes.subarray(0, size).toString('utf8');
    const owner = JSON.parse(raw);
    if (!validateLeaseOwner(owner)) throw new Error('invalid lease owner');
    return owner;
  } finally { if (fd !== undefined) io.closeSync(fd); }
}

function inspectLease(leasePath, { fsImpl: io = fs, procRoot = '/proc', currentPid = process.pid } = {}) {
  try { if (!safeLeaseParent(leasePath, io)) return { status: 'unknown' }; }
  catch (_) { return { status: 'unknown' }; }
  let stat;
  try { stat = io.lstatSync(leasePath); }
  catch (error) { if (error.code === 'ENOENT') return { status: 'clear' }; return { status: 'unknown' }; }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return { status: 'unknown' };
  try {
    const owner = readLeaseOwner(leasePath, io);
    const parents = processParents(currentPid, { procRoot, fsImpl: io });
    if (parents.has(owner.pid) && processIsAlive(owner, { procRoot, fsImpl: io })) {
      return { status: 'owned' };
    }
    return { status: processIsAlive(owner, { procRoot, fsImpl: io }) ? 'active' : 'unknown' };
  } catch (_) { return { status: 'unknown' }; }
}

function inspectHeavyRunAdmission({ fsImpl: io = fs, leasePath = defaultLeasePath(), procRoot = '/proc', currentPid = process.pid,
  processObserver = scanHeavyProcesses } = {}) {
  const lease = inspectLease(leasePath, { fsImpl: io, procRoot, currentPid });
  if (lease.status === 'active' || lease.status === 'unknown') return { status: lease.status };
  let processes;
  try { processes = processObserver({ fsImpl: io, procRoot, currentPid }); }
  catch (_) { return { status: 'unknown' }; }
  if (!processes || !['clear', 'active', 'unknown'].includes(processes.status)) return { status: 'unknown' };
  if (processes.status === 'active') return { status: 'active' };
  if (processes.status === 'unknown') return { status: 'unknown' };
  return { status: 'clear', lease: lease.status === 'owned' ? 'owned-by-this-run' : 'none' };
}

function assessResourceReadiness({ target, requiredBytes = 0, requiredInodes = 0, headroomBytes = HEADROOM_BYTES,
  fsImpl: io = fs, observers = {}, includeAdmission = true, leasePath = defaultLeasePath(), procRoot = '/proc' } = {}) {
  const capacity = (() => {
    try { return (observers.capacity || ((where) => observeCapacity(where, io)))(target); }
    catch (_) { return null; }
  })();
  const freeBytes = finiteCount(capacity?.disk?.freeBytes);
  const freeInodes = finiteCount(capacity?.inodes?.freeInodes);
  const totalRequiredBytes = Number.isSafeInteger(requiredBytes + headroomBytes) ? requiredBytes + headroomBytes : null;
  const disk = totalRequiredBytes === null || freeBytes === null
    ? { status: 'unavailable', freeBytes, requiredBytes: totalRequiredBytes }
    : { status: freeBytes < totalRequiredBytes ? 'insufficient' : 'sufficient', freeBytes, requiredBytes: totalRequiredBytes };
  const inodes = freeInodes === null || !Number.isSafeInteger(requiredInodes) || requiredInodes < 0
    ? { status: 'unavailable', freeInodes, requiredInodes: Number.isSafeInteger(requiredInodes) ? requiredInodes : null }
    : { status: freeInodes < requiredInodes ? 'insufficient' : 'sufficient', freeInodes, requiredInodes };
  const observe = (name, fallback, defaultValue) => {
    try {
      const value = (observers[name] || fallback)(target);
      return value && typeof value === 'object' ? value : defaultValue;
    } catch (_) { return defaultValue; }
  };
  const storage = observe('storage', where => observeStorage(where, { fsImpl: io }), { status: 'unavailable', performanceClass: 'unknown' });
  const quota = observe('quota', where => observeQuota(where, { fsImpl: io }), { visibility: 'unavailable', status: 'unknown' });
  let admission = { status: 'unavailable' };
  if (includeAdmission) {
    try {
      admission = (observers.admission || (() => inspectHeavyRunAdmission({ fsImpl: io, leasePath, procRoot,
        processObserver: observers.processObserver })))(target);
      if (!admission || !['clear', 'owned', 'active', 'unknown'].includes(admission.status)) admission = { status: 'unknown' };
    } catch (_) { admission = { status: 'unknown' }; }
  }
  const capacityBlocked = ['insufficient', 'unavailable'].includes(disk.status) || ['insufficient', 'unavailable'].includes(inodes.status);
  const admissionBlocked = includeAdmission && ['active', 'unknown', 'unavailable'].includes(admission.status);
  const uncertainOptional = storage.status !== 'available' || storage.performanceClass !== 'solid-state' ||
    quota.status === 'unknown' || quota.status === 'configured-unverified' || quota.visibility === 'unavailable';
  const status = capacityBlocked || admissionBlocked ? 'blocked' : uncertainOptional ? 'conditional' : 'ready';
  return { version: 1, status, disk, inodes, storage, quota, admission };
}

function assertSnapshotReadiness(readiness, { requireAdmission = true, requireSolidState = true } = {}) {
  if (!readiness || ['insufficient', 'unavailable'].includes(readiness.disk?.status)) {
    const category = readiness?.disk?.status === 'insufficient' ? 'disk-capacity-insufficient' : 'disk-capacity-unavailable';
    throw resourcePrerequisiteError(readiness, { category, action: RESOURCE_REFUSAL_ACTIONS[category] },
      'Snapshot resource readiness is unknown or has insufficient disk capacity; use --scratch-parent /absolute/private/disk-backed-directory. No snapshot was created.');
  }
  if (['insufficient', 'unavailable'].includes(readiness.inodes?.status)) {
    const category = readiness.inodes.status === 'insufficient' ? 'inode-capacity-insufficient' : 'inode-capacity-unavailable';
    throw resourcePrerequisiteError(readiness, { category, action: RESOURCE_REFUSAL_ACTIONS[category] },
      'Snapshot resource readiness is unknown or has insufficient inode capacity; choose scratch with more free inodes. No snapshot was created.');
  }
  if (requireSolidState && (readiness.storage?.status !== 'available' || readiness.storage.performanceClass !== 'solid-state')) {
    const category = 'scratch-storage-unqualified';
    throw resourcePrerequisiteError(readiness, { category, action: RESOURCE_REFUSAL_ACTIONS[category] },
      'Snapshot scratch is not verified solid-state storage; choose performance-qualified SSD scratch.');
  }
  if (requireAdmission && ['active', 'unknown', 'unavailable'].includes(readiness.admission?.status)) {
    const category = readiness.admission.status === 'active' ? 'heavy-run-active'
      : readiness.admission.status === 'unavailable' ? 'heavy-run-admission-unavailable' : 'heavy-run-ownership-unknown';
    throw resourcePrerequisiteError(readiness, { category, action: RESOURCE_REFUSAL_ACTIONS[category] },
      'Another or unknown local-CI heavy run blocks snapshot admission; no shared data was changed.');
  }
}

function acquireHeavyRunLease({ fsImpl: io = fs, leasePath = defaultLeasePath(), procRoot = '/proc', processObserver = scanHeavyProcesses,
  admissionObserver, target } = {}) {
  try { if (!safeLeaseParent(leasePath, io)) throw new Error('unsafe lease parent'); }
  catch (_) { throw new Error('Local-CI heavy-run coordination is unavailable; snapshot admission is blocked.'); }
  const existing = inspectLease(leasePath, { fsImpl: io, procRoot });
  if (existing.status !== 'clear') {
    throw new Error('Another local-CI heavy run is already running or ownership is unknown and blocks snapshot admission; no shared data was changed.');
  }
  const observedAdmission = admissionObserver ? admissionObserver(target) : processObserver({ fsImpl: io, procRoot, currentPid: process.pid });
  if (!observedAdmission || observedAdmission.status !== 'clear') {
    throw new Error('Another local-CI heavy run is already running or ownership is unknown and blocks snapshot admission; no shared data was changed.');
  }
  const token = crypto.randomUUID();
  const owner = { version: 1, pid: process.pid, startTicks: processStartTicks(process.pid, { procRoot, fsImpl: io }), token };
  try { io.mkdirSync(leasePath, { mode: 0o700 }); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('Another local-CI heavy run is already running or ownership is unknown and blocks snapshot admission; no shared data was changed.');
    throw error;
  }
  const createdDirectory = io.lstatSync(leasePath);
  if (!createdDirectory.isDirectory() || createdDirectory.isSymbolicLink() ||
      (typeof process.getuid === 'function' && createdDirectory.uid !== process.getuid()) || (createdDirectory.mode & 0o077)) {
    throw new Error('Local-CI heavy-run lease ownership is unknown; snapshot admission is blocked.');
  }
  try {
    io.writeFileSync(path.join(leasePath, 'owner.json'), JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    // The exclusive directory was created here; remove only that still-empty owned directory.
    try {
      const current = io.lstatSync(leasePath);
      if (current.isDirectory() && current.dev === createdDirectory.dev && current.ino === createdDirectory.ino &&
          current.uid === createdDirectory.uid && io.readdirSync(leasePath).length === 0) io.rmdirSync(leasePath);
    } catch (_) { /* Unknown ownership remains blocking. */ }
    throw error;
  }
  const admission = Object.freeze({});
  const state = { leasePath, owner, token, directory: { dev: createdDirectory.dev, ino: createdDirectory.ino }, released: false };
  activeAdmissions.set(admission, state);
  const release = () => {
    if (state.released) return;
    assertHeavyRunAdmission(admission, { fsImpl: io, procRoot });
    io.unlinkSync(path.join(leasePath, 'owner.json'));
    io.rmdirSync(leasePath);
    state.released = true;
  };
  Object.defineProperty(release, 'admission', { value: admission });
  return release;
}

const activeAdmissions = new WeakMap();

function qualificationLease(qualificationSlot) {
  const { master, leasePath } = readSlot(qualificationSlot);
  if (activeAdmissions.get(master)?.leasePath !== defaultLeasePath() || leasePath === defaultLeasePath()) {
    throw new Error('AE05_MASTER_LEASE_REQUIRED');
  }
  assertHeavyRunAdmission(master);
  const processObserver = options => {
    assertHeavyRunAdmission(master);
    return scanHeavyProcesses({ ...options, qualificationSlot });
  };
  return { leasePath, master, processObserver };
}

function observeQualificationAdmission(qualificationSlot) {
  return inspectHeavyRunAdmission(qualificationLease(qualificationSlot));
}

function acquireQualificationLease(qualificationSlot) {
  const options = qualificationLease(qualificationSlot);
  const release = acquireHeavyRunLease(options);
  activeAdmissions.get(release.admission).master = options.master;
  return release;
}

// This observes only an exact local capability, never a PID, path or token
// reported by a scheduler. Failed or interrupted release remains unconfirmed.
function heavyRunAdmissionReleased(admission) {
  return activeAdmissions.get(admission)?.released === true;
}

function assertHeavyRunAdmission(admission, { fsImpl: io = fs, procRoot = '/proc' } = {}) {
  const state = admission && typeof admission === 'object' ? activeAdmissions.get(admission) : null;
  if (!state || state.released) throw new Error('Local-CI heavy-run admission is unavailable or released.');
  if (state.master) assertHeavyRunAdmission(state.master);
  let directory;
  try { directory = io.lstatSync(state.leasePath); }
  catch (_) { throw new Error('Local-CI heavy-run lease ownership changed; admission was refused.'); }
  if (!directory.isDirectory() || directory.isSymbolicLink() || directory.dev !== state.directory.dev ||
      directory.ino !== state.directory.ino || (typeof process.getuid === 'function' && directory.uid !== process.getuid()) ||
      (directory.mode & 0o077)) {
    throw new Error('Local-CI heavy-run lease ownership changed; admission was refused.');
  }
  let owner;
  try { owner = readLeaseOwner(state.leasePath, io); }
  catch (_) { throw new Error('Local-CI heavy-run lease ownership changed; admission was refused.'); }
  if (owner.token !== state.token || owner.pid !== state.owner.pid || owner.startTicks !== state.owner.startTicks) {
    throw new Error('Local-CI heavy-run lease ownership changed; admission was refused.');
  }
  try {
    if (processStartTicks(owner.pid, { procRoot, fsImpl: io }) !== owner.startTicks) throw new Error('process identity changed');
  } catch (_) { throw new Error('Local-CI heavy-run lease ownership changed; admission was refused.'); }
  return true;
}

function countTreeEntries(root, io = fs) {
  let count = 0;
  const rootStat = io.lstatSync(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || io.realpathSync(root) !== root) throw new Error('Unsafe resource tree.');
  function walk(directory) {
    const names = io.readdirSync(directory);
    for (const name of names) {
      if (!name || name === '.' || name === '..' || /[/\\\0]/.test(name)) throw new Error('Unsafe resource entry.');
      if (++count > MAX_TREE_ENTRIES) throw new Error('Resource entry limit.');
      const file = path.join(directory, name);
      if (io.lstatSync(file).isDirectory()) walk(file);
    }
  }
  walk(root);
  return count;
}

function candidateInodeEstimate(candidate, io = fs) {
  if (!Array.isArray(candidate.entries) || candidate.entries.length > MAX_TREE_ENTRIES) throw new Error('Candidate resource entry limit.');
  const directories = new Set();
  for (const entry of candidate.entries) {
    if (!entry || typeof entry.path !== 'string' || path.isAbsolute(entry.path) || entry.path.split(/[\\/]/).includes('..')) {
      throw new Error('Invalid candidate resource entry.');
    }
    let directory = path.posix.dirname(entry.path);
    while (directory !== '.' && directory !== '') { directories.add(directory); directory = path.posix.dirname(directory); }
  }
  const dependencies = candidate.dependencyRoot ? countTreeEntries(candidate.dependencyRoot, io) : null;
  const knownEntries = candidate.entries.length + directories.size + (dependencies ?? 0) + 2; // Private snapshot and checkout roots.
  return { requiredInodes: knownEntries, basis: 'known source and dependency tree entries (lower bound; excludes Git metadata)' };
}

module.exports = {
  HEADROOM_BYTES,
  assessResourceReadiness,
  assertSnapshotReadiness,
  acquireHeavyRunLease,
  observeQualificationAdmission,
  acquireQualificationLease,
  assertHeavyRunAdmission,
  heavyRunAdmissionReleased,
  candidateInodeEstimate,
  defaultLeasePath,
  formatResourceReadiness,
  resourceReadinessRefusal,
  resourcePrerequisiteError,
  RESOURCE_REFUSAL_ACTIONS,
  inspectHeavyRunAdmission,
  observeCapacity,
  observeQuota,
  observeStorage,
  resourceReadinessSummary,
  scanHeavyProcesses
};
