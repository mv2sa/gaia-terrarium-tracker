'use strict';

const fs = require('fs');

function bootIdentity() {
  const value = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  if (!/^[0-9a-f-]{36}$/.test(value)) throw new Error('Unverifiable boot identity');
  return value;
}

function startTicks(pid) {
  const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  const value = raw.slice(raw.lastIndexOf(')') + 2).split(' ')[19];
  if (!/^\d+$/.test(value || '')) throw new Error('Unverifiable process incarnation');
  return value;
}

function currentProcessIdentity() {
  return { pid: process.pid, bootId: bootIdentity(), startTicks: startTicks(process.pid) };
}

function isKnownDeadOwner(owner) {
  if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0 ||
      !/^[0-9a-f-]{36}$/.test(owner.owner_boot_id || '') ||
      !/^\d+$/.test(owner.owner_start_ticks || '')) return false;
  let currentBoot;
  try { currentBoot = bootIdentity(); } catch { return false; }
  if (owner.owner_boot_id !== currentBoot) return true;
  try {
    return owner.owner_start_ticks !== startTicks(owner.pid);
  } catch (error) {
    return error.code === 'ENOENT' || error.code === 'ESRCH';
  }
}

module.exports = { currentProcessIdentity, isKnownDeadOwner };
