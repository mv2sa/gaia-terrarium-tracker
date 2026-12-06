'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { performance } = require('node:perf_hooks');
const { identity } = require('../delivery-supervision');

const MOUNT = '/sys/fs/cgroup';
const CGROUP2 = 0x63677270;
const scopes = new WeakMap();

function boundedRead(filename, maximum = 4096) {
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const bytes = Buffer.alloc(maximum + 1);
    const length = fs.readSync(fd, bytes, 0, bytes.length, null);
    if (length > maximum) throw new Error('AE05_SCOPE_RECORD_TOO_LARGE');
    return bytes.toString('utf8', 0, length);
  } finally {
    fs.closeSync(fd);
  }
}

function ownedDirectory(directory) {
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || fs.realpathSync(directory) !== directory || stat.uid !== process.getuid() ||
      (stat.mode & 0o022) !== 0 || fs.statfsSync(directory).type !== CGROUP2) {
    throw new Error('AE05_SCOPE_UNSAFE');
  }
  return { dev: stat.dev, ino: stat.ino };
}

function getScope(capability) {
  const scope = scopes.get(capability);
  if (!scope) throw new Error('AE05_SCOPE_UNRECOGNIZED');
  const current = ownedDirectory(scope.directory);
  if (current.dev !== scope.dev || current.ino !== scope.ino) throw new Error('AE05_SCOPE_CHANGED');
  return scope;
}

function createSlotContainment(parent, slot) {
  if (![1, 2].includes(slot) || typeof parent !== 'string' || !parent.startsWith(`${MOUNT}/`) ||
      path.normalize(parent) !== parent) throw new Error('AE05_SCOPE_PARENT');
  const before = ownedDirectory(parent);
  const directory = path.join(parent, `gaia-ae05-${slot}-${randomUUID()}`);
  fs.mkdirSync(directory, { mode: 0o700 });
  const after = ownedDirectory(parent);
  if (before.dev !== after.dev || before.ino !== after.ino) throw new Error('AE05_SCOPE_CHANGED');
  const capability = Object.freeze({});
  scopes.set(capability, { directory, ...ownedDirectory(directory), launched: false });
  assertSlotEmpty(capability);
  fs.accessSync(path.join(directory, 'cgroup.procs'), fs.constants.W_OK);
  fs.accessSync(path.join(directory, 'cgroup.kill'), fs.constants.W_OK);
  return capability;
}

function containsSlotProcess(capability, pid) {
  const { directory } = getScope(capability);
  const before = identity(pid);
  const membership = boundedRead(`/proc/${pid}/cgroup`);
  const after = identity(pid);
  if (before.start !== after.start) throw new Error('AE05_SCOPE_PID_CHANGED');
  return membership === `0::${directory.slice(MOUNT.length)}\n`;
}

function populated(capability) {
  const { directory } = getScope(capability);
  const state = boundedRead(path.join(directory, 'cgroup.events')).match(/^populated ([01])$/m);
  if (!state) throw new Error('AE05_SCOPE_POPULATION_UNKNOWN');
  return state[1] === '1';
}

function assertSlotEmpty(capability) {
  if (populated(capability)) throw new Error('AE05_SCOPE_STILL_POPULATED');
}

function removeSlotContainment(capability) {
  assertSlotEmpty(capability);
  fs.rmdirSync(getScope(capability).directory);
  scopes.delete(capability);
}

function containmentIdentity(capability) {
  const { directory, dev, ino } = getScope(capability);
  return { directory, dev, ino };
}

function placeInSlot(capability, pid, startingIdentity) {
  const scope = getScope(capability);
  if (scope.launched) throw new Error('AE05_SCOPE_LAUNCH_REFUSED');
  assertSlotEmpty(capability);
  if (identity(pid).start !== startingIdentity) throw new Error('AE05_SCOPE_PID_CHANGED');
  // A failed write can still have changed kernel membership: retain custody.
  scope.launched = true;
  fs.writeFileSync(path.join(scope.directory, 'cgroup.procs'), `${pid}\n`);
}

async function waitForSlotPlacement(capability, pid, startingIdentity) {
  const end = performance.now() + 2000;
  do {
    if (identity(pid).start !== startingIdentity) throw new Error('AE05_SCOPE_PID_CHANGED');
    if (containsSlotProcess(capability, pid)) return;
    await delay(25);
  } while (performance.now() < end);
  throw new Error('AE05_SCOPE_PLACEMENT_UNKNOWN');
}

async function settleSlotContainment(capability, aborted) {
  const survivor = populated(capability);
  if (survivor) {
    fs.writeFileSync(path.join(getScope(capability).directory, 'cgroup.kill'), '1');
    const end = performance.now() + 3000;
    while (populated(capability) && performance.now() < end) await delay(25);
  }
  assertSlotEmpty(capability);
  if (survivor && !aborted) throw new Error('AE05_SCOPE_UNEXPECTED_SURVIVOR');
  getScope(capability).launched = false;
}

module.exports = { createSlotContainment, containsSlotProcess, assertSlotEmpty, removeSlotContainment,
  containmentIdentity, placeInSlot, waitForSlotPlacement, settleSlotContainment };
