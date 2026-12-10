'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { git } = require('./candidate-inputs');
const { writeFileAtomicDurable, fsyncDirectory } = require('../../lib/atomic-write');
const { groupAlive, identity, POLICY } = require('./delivery-supervision');

const PHASES = new Set(['verifying', 'revoking', 'running', 'terminal']);
const STATUSES = new Set(['running', 'passed', 'failed', 'reused', 'aborted', 'unknown']);
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const TICKS = /^(?:0|[1-9]\d{0,19})$/;
const IDENTITIES = ['fingerprint', 'candidateTree', 'sourceDigest', 'policyDigest', 'dependencyDigest', 'toolchainDigest', 'environmentDigest', 'comparisonBase'];

function bootId() { return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); }
function startTicks(pid) { return identity(pid).start; }
function exactKeys(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).sort().join(',') === [...keys].sort().join(',');
}
function validProcess(value) {
  return Number.isSafeInteger(value?.pid) && value.pid >= 2 && typeof value.startTicks === 'string' && TICKS.test(value.startTicks);
}
function validateOwner(owner) {
  if (!owner || typeof owner !== 'object' || !Number.isSafeInteger(owner.pid) || owner.pid < 2) throw new Error('Invalid full-gate lock owner.');
  if (owner?.version !== 1) throw new Error('Legacy full-gate lock owner blocks recovery.');
  if (owner.role === 'lifecycle' || owner.kind === 'lifecycle') {
    throw new Error('Lifecycle full-gate lock blocks recovery.');
  }
  if (owner.role !== 'full-gate' && owner.kind !== 'full-gate') throw new Error('Unknown full-gate lock role blocks recovery.');
  if (owner.role !== 'full-gate' || owner.kind !== 'full-gate') throw new Error('Conflicting full-gate lock role blocks recovery.');
  if (!PHASES.has(owner.phase)) throw new Error('Unknown lock phase blocks recovery.');
  if (!exactKeys(owner, ['version', 'role', 'kind', 'phase', 'pid', 'startTicks', 'bootId', 'token', 'consumers']) ||
      !validProcess(owner) || !UUID.test(owner.bootId) || !UUID.test(owner.token)) throw new Error('Invalid full-gate lock owner.');
  if (!Array.isArray(owner.consumers) || owner.consumers.length > POLICY.groups || owner.consumers.some(consumer =>
    !exactKeys(consumer, ['pid', 'startTicks']) || !validProcess(consumer))) throw new Error('Malformed gate consumer blocks recovery.');
  return owner;
}
function processAlive(processIdentity) {
  try { const found = identity(processIdentity.pid); return found.start === processIdentity.startTicks && !['Z', 'X'].includes(found.state); }
  catch (error) { if (['ENOENT', 'ESRCH'].includes(error.code)) return false; throw error; }
}
function consumerAlive(consumer) { return groupAlive(consumer.pid) || processAlive(consumer); }
function readPrivateJson(file, maxBytes = 65536) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.nlink !== 1 || stat.size > maxBytes) throw new Error('Unsafe private gate record.');
    const bytes = fs.readFileSync(fd);
    if (bytes.length !== stat.size || !Buffer.from(bytes.toString('utf8')).equals(bytes)) throw new Error('Invalid private gate record.');
    return JSON.parse(bytes.toString('utf8'));
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function receiptStore(cwd) {
  const directory = path.join(git(cwd, ['rev-parse', '--absolute-git-dir']).trim(), 'ex02-full-gate');
  if (fs.existsSync(directory)) {
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw new Error('Unsafe gate evidence directory.');
  } else fs.mkdirSync(directory, { mode: 0o700 });
  const receiptPath = path.join(directory, 'current.json');
  const lockPath = path.join(directory, 'lock');
  const ownerPath = path.join(lockPath, 'owner.json');
  const runPath = path.join(directory, 'run.json');
  const claimPath = path.join(lockPath, 'reclaim');
  let activeState = null;
  const write = (file, value) => writeFileAtomicDurable(fs, file, JSON.stringify(value));
  function invalidate() { fs.rmSync(receiptPath, { force: true }); fsyncDirectory(fs, directory); }
  function read() { try { return readPrivateJson(receiptPath); } catch (_) { return null; } }
  function publish(receipt) {
    if (!receipt || typeof receipt !== 'object' ||
      (receipt.startedAt !== undefined && (!Number.isSafeInteger(receipt.startedAt) || receipt.startedAt < 0)) ||
      (receipt.endedAt !== undefined && (!Number.isSafeInteger(receipt.endedAt) || receipt.endedAt < 0)) ||
      (receipt.startedAt !== undefined && receipt.endedAt !== undefined && receipt.startedAt > receipt.endedAt)) throw new Error('Invalid receipt timestamps.');
    write(receiptPath, receipt);
  }
  function assertOwned() {
    if (!activeState || fs.existsSync(claimPath)) throw new Error('Gate lock ownership lost.');
    const current = validateOwner(readPrivateJson(ownerPath));
    if (current.token !== activeState.owner.token) throw new Error('Gate lock ownership lost.');
    return current;
  }
  function writeOwner() { assertOwned(); write(ownerPath, activeState.owner); }
  function lock({ reclaim = true } = {}) {
    const owner = { version: 1, role: 'full-gate', kind: 'full-gate', phase: 'verifying',
      pid: process.pid, startTicks: startTicks(process.pid), bootId: bootId(), token: crypto.randomUUID(), consumers: [] };
    let created = false;
    try { fs.mkdirSync(lockPath, { mode: 0o700 }); fsyncDirectory(fs, directory); created = true; }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    if (!created) {
      if (!reclaim) {
        throw new Error('A gate run or lock is already active for this worktree.');
      }
      const stat = fs.lstatSync(lockPath);
      if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw new Error('Unsafe full-gate lock.');
      if (fs.existsSync(claimPath)) throw new Error('Unfinished gate reclaim blocks recovery.');
      let prior;
      try { prior = readPrivateJson(ownerPath); } catch (_) { throw new Error('Invalid full-gate lock owner.'); }
      validateOwner(prior);
      if (prior.bootId === owner.bootId && processAlive(prior)) throw new Error('A full gate is already running for this worktree.');
      if (prior.phase === 'terminal') throw new Error('Unknown lock phase blocks recovery.');
      if (prior.bootId === owner.bootId && prior.consumers.some(consumerAlive)) throw new Error('Surviving gate consumer blocks recovery.');
      // Keep lock/ continuously present. A durable exclusive claim serializes
      // stale adoption; interrupted claims remain blocking, never force-cleared.
      fs.mkdirSync(claimPath, { mode: 0o700 });
      write(path.join(claimPath, 'owner.json'), { pid: owner.pid, startTicks: owner.startTicks, bootId: owner.bootId, token: owner.token });
      fsyncDirectory(fs, lockPath);
      const current = validateOwner(readPrivateJson(ownerPath));
      if (JSON.stringify(current) !== JSON.stringify(prior) ||
          (current.bootId === owner.bootId && (processAlive(current) || current.consumers.some(consumerAlive)))) throw new Error('Gate lock owner changed during reclaim.');
      if (current.phase !== 'verifying') invalidate();
      write(ownerPath, owner);
      fs.rmSync(claimPath, { recursive: true }); fsyncDirectory(fs, lockPath);
    } else write(ownerPath, owner);
    activeState = { owner };
    const unlock = () => {
      const current = assertOwned();
      if (current.consumers.length || activeState.owner.consumers.length) throw new Error('Gate consumer cleanup unconfirmed.');
      fs.rmSync(lockPath, { recursive: true }); fsyncDirectory(fs, directory); activeState = null;
    };
    Object.assign(unlock, { token: owner.token, setPhase, registerConsumer, recordRun });
    return unlock;
  }
  function setPhase(phase) {
    if (!PHASES.has(phase)) throw new Error('Unknown lock phase blocks recovery.');
    assertOwned(); activeState.owner.phase = phase; writeOwner();
  }
  function registerConsumer({ pid }) {
    assertOwned();
    if (!Number.isSafeInteger(pid) || pid < 2 || activeState.owner.consumers.length >= POLICY.groups) throw new Error('Invalid consumer pid.');
    let ticks;
    try { ticks = startTicks(pid); } catch (_) { throw new Error('Missing consumer process start id.'); }
    const record = { pid, startTicks: ticks };
    activeState.owner.consumers.push(record); writeOwner();
    return () => {
      assertOwned();
      if (consumerAlive(record)) throw new Error('Gate consumer cleanup unconfirmed.');
      activeState.owner.consumers = activeState.owner.consumers.filter(value => value !== record);
      writeOwner();
    };
  }
  function recordRun(record, token) {
    assertOwned();
    if (token !== undefined && token !== activeState.owner.token) throw new Error('Gate lock ownership required to record run.');
    const run = { version: 1, runId: record.runId, phase: PHASES.has(record.phase) ? record.phase : 'terminal',
      status: STATUSES.has(record.status) ? record.status : 'unknown', startedAt: record.startedAt, endedAt: record.endedAt,
      terminal: record.terminal === true, owner: { pid: activeState.owner.pid, startTicks: activeState.owner.startTicks,
        bootId: activeState.owner.bootId, token: activeState.owner.token }, candidate: record.candidate || null,
      cleanupState: ['clean', 'unknown', 'running'].includes(record.cleanupState) ? record.cleanupState : 'unknown' };
    write(runPath, run);
  }
  function readRun() { try { return readPrivateJson(runPath); } catch (_) { return null; } }
  return { read, publish, invalidate, lock, assertOwned, setPhase, registerConsumer, recordRun, readRun,
    getPhase: () => activeState?.owner.phase || 'none', directory };
}

// Recovery authorization must inspect an existing full-gate receipt without
// provisioning the evidence directory as a side effect of a read.
function readOnlyReceiptStore(cwd) {
  const gitDir = path.resolve(git(cwd, ['rev-parse', '--absolute-git-dir']).trim());
  const directory = path.join(gitDir, 'ex02-full-gate'), receiptPath = path.join(directory, 'current.json');
  let usable = false;
  try {
    const stat = fs.lstatSync(directory);
    usable = stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === process.getuid() && !(stat.mode & 0o077)
      && fs.realpathSync(directory) === directory;
  } catch (error) { if (error.code !== 'ENOENT') return Object.freeze({ read: () => null, directory }); }
  return Object.freeze({ read() {
    if (!usable) return null;
    try { return readPrivateJson(receiptPath); } catch (_) { return null; }
  }, directory });
}

function reusableReceipt(receipt, candidate, { now, boot, commands }) {
  return !!receipt && !!candidate && typeof boot === 'string' && boot.length > 0 && Array.isArray(commands) && commands.length > 0 &&
    commands.every(command => typeof command === 'string' && command.length > 0) && receipt.version === 1 && receipt.status === 'passed' &&
    typeof receipt.runId === 'string' && receipt.runId.length > 0 && receipt.bootId === boot &&
    Number.isSafeInteger(now) && now >= 0 && Number.isSafeInteger(receipt.startedAt) && receipt.startedAt >= 0 &&
    Number.isSafeInteger(receipt.endedAt) && receipt.endedAt >= 0 && receipt.startedAt <= receipt.endedAt && receipt.endedAt <= now &&
    now - receipt.startedAt <= 86400000 && IDENTITIES.every(key => typeof candidate[key] === 'string' && candidate[key].length > 0 && receipt[key] === candidate[key]) &&
    JSON.stringify(receipt.comparisonBaseBinding || null) === JSON.stringify(candidate.comparisonBaseBinding || null) &&
    JSON.stringify(receipt.commands) === JSON.stringify(commands.map(id => ({ id, status: 'pass' })));
}

module.exports = { receiptStore, readOnlyReceiptStore, reusableReceipt, bootId, startTicks, validateOwner, processAlive, readPrivateJson };
