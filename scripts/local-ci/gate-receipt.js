'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { git } = require('./candidate-inputs');

function bootId() { return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); }
function startTicks(pid) {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
}
function receiptStore(cwd) {
  const gitDir = git(cwd, ['rev-parse', '--absolute-git-dir']).trim();
  const directory = path.join(gitDir, 'ex02-full-gate');
  if (fs.existsSync(directory) && fs.lstatSync(directory).isSymbolicLink()) throw new Error('Unsafe gate evidence directory.');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const receiptPath = path.join(directory, 'current.json');
  const lockPath = path.join(directory, 'lock');
  function invalidate() { fs.rmSync(receiptPath, { force: true }); }
  function read() {
    try {
      if (!fs.lstatSync(receiptPath).isFile()) return null;
      return JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    } catch (_) { return null; }
  }
  function publish(receipt) {
    const temp = path.join(directory, `${crypto.randomUUID()}.tmp`);
    const fd = fs.openSync(temp, 'wx', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(receipt)); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    try { fs.renameSync(temp, receiptPath); } finally { fs.rmSync(temp, { force: true }); }
  }
  function lock() {
    const token = crypto.randomUUID();
    const owner = { pid: process.pid, startTicks: startTicks(process.pid), bootId: bootId(), token };
    try { fs.mkdirSync(lockPath, { mode: 0o700 }); } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (fs.lstatSync(lockPath).isSymbolicLink()) throw new Error('Unsafe full-gate lock.');
      const raw = fs.readFileSync(path.join(lockPath, 'owner.json'), 'utf8');
      const prior = JSON.parse(raw);
      if (!Number.isSafeInteger(prior.pid) || prior.pid < 1 || !prior.startTicks || !prior.bootId || !prior.token) throw new Error('Invalid full-gate lock owner.');
      let alive = prior.bootId === owner.bootId;
      if (alive) {
        try { alive = startTicks(prior.pid) === prior.startTicks; } catch (err) { if (err.code === 'ENOENT') alive = false; else throw err; }
      }
      if (alive) throw new Error('A full gate is already running for this worktree.');
      const tomb = path.join(directory, `stale-${token}`);
      fs.renameSync(lockPath, tomb);
      if (fs.readFileSync(path.join(tomb, 'owner.json'), 'utf8') !== raw) {
        if (!fs.existsSync(lockPath)) fs.renameSync(tomb, lockPath);
        throw new Error('Gate lock owner changed during reclaim.');
      }
      fs.rmSync(tomb, { recursive: true });
      invalidate();
      fs.mkdirSync(lockPath, { mode: 0o700 });
    }
    fs.writeFileSync(path.join(lockPath, 'owner.json'), JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
    return () => {
      const current = JSON.parse(fs.readFileSync(path.join(lockPath, 'owner.json'), 'utf8'));
      if (current.token !== token) throw new Error('Gate lock ownership lost.');
      fs.rmSync(lockPath, { recursive: true });
    };
  }
  return { read, invalidate, publish, lock };
}

function reusableReceipt(receipt, candidate, { now, boot, commands }) {
  return !!receipt && receipt.version === 1 && receipt.status === 'passed' &&
    typeof receipt.runId === 'string' && receipt.runId.length > 0 && receipt.bootId === boot &&
    Number.isSafeInteger(receipt.startedAt) && Number.isSafeInteger(receipt.endedAt) &&
    receipt.startedAt <= receipt.endedAt && receipt.endedAt <= now && now - receipt.startedAt <= 86400000 &&
    ['fingerprint', 'candidateTree', 'sourceDigest', 'policyDigest', 'dependencyDigest', 'toolchainDigest', 'environmentDigest', 'comparisonBase']
      .every(key => receipt[key] === candidate[key]) &&
    JSON.stringify(receipt.commands) === JSON.stringify(commands.map(id => ({ id, status: 'pass' })));
}

module.exports = { receiptStore, reusableReceipt, bootId };
