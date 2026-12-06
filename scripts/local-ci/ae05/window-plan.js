'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { bootId } = require('../gate-receipt');
const { readPrivateRegularFile, trustedDirectory } = require('../../delivery/admin-store-private');
const { validateGrant } = require('../ae03/state');
const { validateHostView } = require('../ae03/host-binding');
const { git } = require('../candidate-inputs');
const { assessResourceReadiness, observeCapacity } = require('../resource-readiness');
const { samplePressure, sampleTrialTelemetry } = require('./pressure');
const { monotonicMs } = require('./snapshot-timing');

const PLAN_KEYS = [
  'boot', 'capacity', 'cgroupParent', 'commonDirectory', 'dagu', 'entries', 'profileDirectory', 'profilePort',
  'hostView', 'inputDirectory', 'serial', 'socketDirectory', 'stateDirectory',
].sort().join(',');
const ENTRY_KEYS = ['request', 'requiredBytes', 'requiredInodes', 'requiredRAM', 'slot'].sort().join(',');
const MAX_START = 2 * 60 * 60 * 1000;

function sortedKeys(value, expected) {
  return value && !Array.isArray(value) && typeof value === 'object' && Object.keys(value).sort().join(',') === expected;
}

function readGrantPlan(filename, now = Date.now()) {
  const plan = JSON.parse(readPrivateRegularFile(filename, { maxBytes: 32768 }).text);
  if (!sortedKeys(plan, PLAN_KEYS) || ![1, 2].includes(plan.capacity) || plan.boot !== bootId() ||
      typeof plan.serial !== 'boolean' || !Array.isArray(plan.entries) || plan.entries.length < 1 || plan.entries.length > 3 ||
      !Number.isInteger(plan.profilePort) || plan.profilePort < 1024 || plan.profilePort > 65535) {
    throw new Error('AE05_GRANT_PLAN_INVALID');
  }
  validateHostView(plan.hostView);
  const records = [plan.profileDirectory, plan.socketDirectory, plan.stateDirectory, plan.inputDirectory,
    ...plan.entries.map(entry => entry?.request?.scratchParent)];
  const directories = records.map(directory => trustedDirectory(directory, { privateMode: true }));
  if (new Set(directories.map(({ dev, ino }) => `${dev}:${ino}`)).size !== records.length ||
      records.some(dir => records.some(other => dir !== other && dir.startsWith(`${other}/`)))) {
    throw new Error('AE05_GRANT_DIRECTORIES_OVERLAP');
  }
  const coordinator = fs.realpathSync(path.resolve(__dirname, '../../..'));
  const coordinatorGit = args => fs.realpathSync(git(coordinator, args, { noLazyFetch: true }).trim());
  if (coordinatorGit(['rev-parse', '--show-toplevel']) !== coordinator) throw new Error('AE05_COORDINATOR_CHECKOUT_INVALID');
  const protectedPaths = [coordinator, coordinatorGit(['rev-parse', '--absolute-git-dir']),
    coordinatorGit(['rev-parse', '--path-format=absolute', '--git-common-dir'])];
  for (const entry of plan.entries) {
    if (!sortedKeys(entry, ENTRY_KEYS) || ![1, 2].includes(entry.slot) || entry.slot > plan.capacity ||
        ![entry.requiredRAM, entry.requiredBytes, entry.requiredInodes].every(n => Number.isSafeInteger(n) && n > 0)) {
      throw new Error('AE05_GRANT_ENTRY_INVALID');
    }
    const { id, cwd, scratchParent, candidate, expiresAt, runtimeMs } = entry.request;
    validateGrant({ id, queueItem: id, candidate, expiresAt, runtimeMs });
    trustedDirectory(cwd, { privateMode: true });
    const read = args => git(cwd, args, { noLazyFetch: true }).trim();
    const common = fs.realpathSync(read(['rev-parse', '--path-format=absolute', '--git-common-dir']));
    const gitDir = fs.realpathSync(read(['rev-parse', '--absolute-git-dir']));
    const top = fs.realpathSync(read(['rev-parse', '--show-toplevel']));
    if (top !== cwd || common !== fs.realpathSync(plan.commonDirectory) || gitDir === common) {
      throw new Error('AE05_REQUIRES_LINKED_WORKTREE');
    }
    protectedPaths.push(top, common, gitDir);
    if (!scratchParent || expiresAt <= now || expiresAt - now > MAX_START) throw new Error('AE05_GRANT_WINDOW_INVALID');
  }
  const contains = (parent, child) => {
    const wanted = fs.statSync(parent);
    for (let current = child; ; current = path.dirname(current)) {
      const stat = fs.statSync(current);
      if (stat.dev === wanted.dev && stat.ino === wanted.ino) return true;
      if (current === path.dirname(current)) return false;
    }
  };
  const canonicalRecords = records.map(dir => fs.realpathSync(dir));
  if (canonicalRecords.some(dir => protectedPaths.some(protectedPath =>
    contains(dir, protectedPath) || contains(protectedPath, dir)))) {
    throw new Error('AE05_GRANT_DIRECTORIES_OVERLAP');
  }
  const bases = new Set(plan.entries.map(entry => entry.request.candidate.comparisonBase));
  if (bases.size !== 1 || new Set(plan.entries.map(entry => entry.request.id)).size !== plan.entries.length) {
    throw new Error('AE05_GRANT_DUPLICATE_OR_BASE_MISMATCH');
  }
  return plan;
}

function quotaEntry(device, quotaPath, now) {
  try {
    const quota = JSON.parse(readPrivateRegularFile(quotaPath, { maxBytes: 4096 }).text);
    if (quota?.boot !== bootId() || !Array.isArray(quota.devices) || quota.devices.length > 3 ||
        !Number.isSafeInteger(quota.sampledAt) || quota.sampledAt > now || now - quota.sampledAt > 2000) return null;
    const matches = quota.devices.filter(item => item?.device === device);
    const value = matches[0];
    if (matches.length !== 1 || ![value.freeBytes, value.freeInodes].every(n => Number.isSafeInteger(n) && n >= 0)) return null;
    return value;
  } catch (_) { return null; }
}

function measureWindowPressure(directory, waiting, active) {
  const sample = samplePressure();
  if (!sample) return null;
  let storageReady = false;
  try {
    const target = waiting.request.scratchParent;
    const device = trustedDirectory(target, { privateMode: true }).dev;
    const reserved = active.filter(entry => trustedDirectory(entry.request.scratchParent, { privateMode: true }).dev === device);
    const requiredBytes = [waiting, ...reserved].reduce((total, entry) => total + entry.requiredBytes, 0);
    const requiredInodes = [waiting, ...reserved].reduce((total, entry) => total + entry.requiredInodes, 0);
    const quota = quotaEntry(device, path.join(directory, 'quota.json'), Date.now());
    const disk = assessResourceReadiness({ target, requiredBytes, requiredInodes, includeAdmission: false });
    storageReady = disk.storage.performanceClass === 'solid-state' &&
      disk.disk.status === 'sufficient' && disk.inodes.status === 'sufficient' &&
      Number.isSafeInteger(quota?.freeBytes) && quota.freeBytes >= disk.disk.requiredBytes &&
      Number.isSafeInteger(quota?.freeInodes) && quota.freeInodes >= requiredInodes;
  } catch (_) { /* Unavailable or unbound quota is not spare space. */ }
  return { ...sample, storageReady };
}

function persistObservation(directory, event) {
  const fd = fs.openSync(path.join(directory, 'events.jsonl'),
    fs.constants.O_APPEND | fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);
  try {
    const stat = fs.fstatSync(fd);
    const data = `${JSON.stringify(event)}\n`;
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600 ||
        Buffer.byteLength(data) > 4096 || stat.size + Buffer.byteLength(data) > 32 * 1024 * 1024) {
      throw new Error('AE05_EVIDENCE_LIMIT');
    }
    fs.appendFileSync(fd, data, { flush: true });
  } finally {
    fs.closeSync(fd);
  }
}

function recordTelemetry(plan) {
  const telemetry = {
    kind: 'sample', at: monotonicMs(), pressure: samplePressure(), system: sampleTrialTelemetry(),
    scratch: plan.entries.map(({ request }) => {
      const { scratchParent, id } = request;
      const { dev } = trustedDirectory(scratchParent, { privateMode: true });
      const quota = quotaEntry(dev, path.join(plan.inputDirectory, 'quota.json'), Date.now());
      const disk = observeCapacity(scratchParent);
      return { id, freeBytes: disk.disk.freeBytes, freeInodes: disk.inodes.freeInodes,
        quotaBytes: quota?.freeBytes ?? null, quotaInodes: quota?.freeInodes ?? null };
    }),
  };
  persistObservation(plan.stateDirectory, telemetry);
}

module.exports = { readGrantPlan, measureWindowPressure, persistObservation, recordTelemetry };
