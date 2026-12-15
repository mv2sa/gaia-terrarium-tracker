'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { writeFileAtomicDurable, fsyncDirectory } = require('../../lib/atomic-write');
const { normalizeReviewAssertions, reviewAssertionsToEnv } = require('./review-assertions');
const { validateHookReadiness } = require('./hook-readiness');
const { ADMIN_CLASSES, PROJECT_CLOSEOUT_V2_CLASS, RELEASE_RESERVATION_V2_CLASS } = require('./admin-change-policy');
const { hookFailureDocument, validateHookFailureDocument } = require('./source-failure-diagnostic');

const DESCRIPTOR_KEYS = Object.freeze(['version', 'operationId', 'requestIdentity', 'destination', 'branch', 'head', 'tree', 'base',
  'baseOid', 'runId', 'fingerprint', 'expectedRemoteOid', 'designReviewed', 'witnessPath']);
const WITNESS_KEYS = ['operationId', 'requestIdentity', 'destination', 'head', 'tree', 'baseOid', 'runId', 'fingerprint', 'witnessedAt', 'checksum'];
const ADMIN_DESCRIPTOR_KEYS = Object.freeze([...DESCRIPTOR_KEYS, 'acceptanceClass', 'evidenceId']);
const ADMIN_WITNESS_KEYS = Object.freeze([...WITNESS_KEYS.slice(0, -2), 'version', 'acceptanceClass', 'evidenceId', ...WITNESS_KEYS.slice(-2)]);
const PROJECT_CLOSEOUT_V2_DESCRIPTOR_KEYS = Object.freeze([...DESCRIPTOR_KEYS, 'acceptanceClass', 'evidenceId']);
const PROJECT_CLOSEOUT_V2_WITNESS_KEYS = Object.freeze([
  ...WITNESS_KEYS.slice(0, -2), 'version', 'acceptanceClass', 'evidenceId', ...WITNESS_KEYS.slice(-2)
]);
const RELEASE_RESERVATION_V2_DESCRIPTOR_KEYS = Object.freeze([...DESCRIPTOR_KEYS, 'acceptanceClass', 'evidenceId']);
const RELEASE_RESERVATION_V2_WITNESS_KEYS = Object.freeze([
  ...WITNESS_KEYS.slice(0, -2), 'version', 'acceptanceClass', 'evidenceId', ...WITNESS_KEYS.slice(-2)
]);
const RECOVERY_DESCRIPTOR_KEYS = Object.freeze([...PROJECT_CLOSEOUT_V2_DESCRIPTOR_KEYS, 'recoveryWindow']);
const MAX_CLOSEOUT_RECOVERY_WINDOW_MS = 3600000;
const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const SHA = /^[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const ENV = Object.freeze({ PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' });

function refuse(message, category = 'local-state') { throw Object.assign(new Error(message), { sourceCategory: category }); }
function posixQuote(value) { return "'" + String(value).replace(/'/g, "'\\''") + "'"; }
function exactKeys(value, keys) { return value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join(',') === [...keys].sort().join(','); }
function isAdminAcceptance(value) {
  return Boolean(value && (Object.hasOwn(value, 'policy') || Object.hasOwn(value, 'receiptId')));
}
function git(cwd, args, exec = execFileSync) {
  return String(exec('/usr/bin/git', args, { cwd, env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 })).trim();
}
function safePath(file, io = fs, { privateMode = false, executable = false, directory = false } = {}) {
  try {
  if (typeof file !== 'string' || !path.isAbsolute(file) || path.normalize(file) !== file || io.realpathSync(file) !== file) refuse('Noncanonical hook path.');
  const stat = io.lstatSync(file);
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile()) ||
      ![0, process.getuid()].includes(stat.uid) || (privateMode && stat.uid !== process.getuid()) ||
      (stat.mode & (privateMode ? 0o077 : 0o022)) || (!directory && stat.nlink !== 1) || (executable && !(stat.mode & 0o111))) refuse('Unsafe hook path permissions.');
  return stat;
  } catch (error) {
    if (error.sourceCategory) throw error;
    refuse('Unsafe or unavailable hook path.');
  }
}
function safePrivateDirectory(directory, io) { safePath(directory, io, { privateMode: true, directory: true }); }
function readPrivate(file, io = fs) {
  safePrivateDirectory(path.dirname(file), io);
  let fd;
  try {
    fd = io.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const stat = io.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.nlink !== 1 || stat.size > 65536) refuse('Unsafe private hook record.', 'push');
    const bytes = io.readFileSync(fd);
    if (bytes.length !== stat.size || !Buffer.from(bytes.toString('utf8')).equals(bytes)) refuse('Invalid private hook record.', 'push');
    return JSON.parse(bytes.toString('utf8'));
  } finally { if (fd !== undefined) io.closeSync(fd); }
}
function writeExclusive(file, bytes, mode, io) {
  safePrivateDirectory(path.dirname(file), io);
  const temporary = path.join(path.dirname(file), `artifact-${crypto.randomUUID()}.tmp`);
  writeFileAtomicDurable(io, temporary, bytes, { mode });
  const fd = io.openSync(temporary, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = io.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || (stat.mode & 0o077)) refuse('Unsafe created hook record.');
  } finally { io.closeSync(fd); }
  try { io.linkSync(temporary, file); io.unlinkSync(temporary); fsyncDirectory(io, path.dirname(file)); }
  catch (error) { try { io.unlinkSync(temporary); } catch (_) {} throw error; }
}
function validateDescriptor(value) {
  const recovery = value?.version === 5;
  const projectCloseoutV2 = value?.version === 3 || recovery;
  const releaseReservationV2 = value?.version === 4;
  const admin = value?.version === 2 || projectCloseoutV2 || releaseReservationV2;
  const keys = recovery ? RECOVERY_DESCRIPTOR_KEYS : projectCloseoutV2 ? PROJECT_CLOSEOUT_V2_DESCRIPTOR_KEYS : releaseReservationV2
    ? RELEASE_RESERVATION_V2_DESCRIPTOR_KEYS : admin ? ADMIN_DESCRIPTOR_KEYS : DESCRIPTOR_KEYS;
  if (!exactKeys(value, keys) || value.version !== (recovery ? 5 : projectCloseoutV2 ? 3 : releaseReservationV2 ? 4 : admin ? 2 : 1) ||
       !/^[a-f0-9]{32}$/.test(value.operationId) ||
       !SHA.test(value.requestIdentity) || !SHA.test(value.fingerprint) || !ID.test(value.runId) ||
      ![value.head, value.tree, value.baseOid, value.expectedRemoteOid].every(item => OID.test(item)) || value.base !== 'master' ||
      typeof value.designReviewed !== 'boolean' || typeof value.branch !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,200}$/.test(value.branch) ||
      value.branch.includes('..') || value.branch.includes('//') || !/^[\w.-]+\/[\w.-]+:refs\/heads\//.test(value.destination) ||
       value.destination.split(':')[1] !== `refs/heads/${value.branch}` || typeof value.witnessPath !== 'string' ||
       !path.isAbsolute(value.witnessPath) || path.normalize(value.witnessPath) !== value.witnessPath || path.basename(value.witnessPath) !== 'witness.json') refuse('Descriptor key schema or identity mismatch.', 'push');
  if (admin && (!(releaseReservationV2 ? value.acceptanceClass === RELEASE_RESERVATION_V2_CLASS
    : ADMIN_CLASSES.includes(value.acceptanceClass)) || !SHA.test(value.evidenceId || ''))) {
    refuse('Administrative descriptor identity mismatch.', 'push');
  }
  if (projectCloseoutV2 !== (value.acceptanceClass === PROJECT_CLOSEOUT_V2_CLASS)) {
    refuse('Project closeout v2 descriptor class and schema differ.', 'push');
  }
  if (releaseReservationV2 !== (value.acceptanceClass === RELEASE_RESERVATION_V2_CLASS)) {
    refuse('Release reservation v2 descriptor class and schema differ.', 'push');
  }
  if (recovery && (!exactKeys(value.recoveryWindow, ['issuedAt', 'expiresAt']) ||
      !Number.isSafeInteger(value.recoveryWindow.issuedAt) || value.recoveryWindow.issuedAt < 0 ||
      !Number.isSafeInteger(value.recoveryWindow.expiresAt) || value.recoveryWindow.expiresAt <= value.recoveryWindow.issuedAt ||
      value.recoveryWindow.expiresAt - value.recoveryWindow.issuedAt > MAX_CLOSEOUT_RECOVERY_WINDOW_MS ||
      value.expectedRemoteOid !== '0'.repeat(value.head.length))) refuse('Invalid closeout recovery hook authority.', 'push');
  return value;
}

function verifyInstalledRepositoryHook({ cwd, fsImpl: io = fs, execFileSyncImpl, env = process.env, nodePath = process.execPath }) {
  const result = validateHookReadiness({ cwd, fsImpl: io, execFileSyncImpl, env, nodePath });
  return { hookPath: result.hookPath, verified: true };
}

function preparePrivateHook({ cwd, stateDir, pin, acceptanceIdentity, operationId, requestIdentity, expectedRemoteOid,
  designReviewed, recoveryWindow, fsImpl: io = fs, execFileSyncImpl, nodePath = process.execPath }) {
  let parent;
  if (stateDir !== undefined) { safePrivateDirectory(stateDir, io); parent = stateDir; }
  else {
    const metadata = git(cwd, ['rev-parse', '--absolute-git-dir'], execFileSyncImpl);
    const stat = io.lstatSync(metadata);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || io.realpathSync(metadata) !== metadata) refuse('Unsafe Git metadata directory.');
    parent = path.join(metadata, 'source-hook-runtime');
    if (!io.existsSync(parent)) io.mkdirSync(parent, { mode: 0o700 });
    safePrivateDirectory(parent, io);
  }
  const hooksPath = io.mkdtempSync(path.join(parent, 'hook-'));
  safePrivateDirectory(hooksPath, io);
  const witnessPath = path.join(hooksPath, 'witness.json');
  const admin = isAdminAcceptance(acceptanceIdentity);
  const projectCloseoutV2 = admin && acceptanceIdentity.policy === PROJECT_CLOSEOUT_V2_CLASS;
  const releaseReservationV2 = admin && acceptanceIdentity.policy === RELEASE_RESERVATION_V2_CLASS;
  const descriptor = validateDescriptor({ version: recoveryWindow !== undefined ? 5 : projectCloseoutV2 ? 3 : releaseReservationV2 ? 4 : admin ? 2 : 1, operationId, requestIdentity,
    destination: `${pin.repo}:refs/heads/${pin.branch}`, branch: pin.branch, head: pin.head, tree: pin.tree, base: pin.base,
    baseOid: pin.baseOid, runId: acceptanceIdentity.runId, fingerprint: acceptanceIdentity.fingerprint,
    expectedRemoteOid: expectedRemoteOid || '0'.repeat(pin.head.length), designReviewed: designReviewed === true || designReviewed === '1', witnessPath,
    ...(admin ? { acceptanceClass: acceptanceIdentity.policy, evidenceId: acceptanceIdentity.receiptId } : {}),
    ...(recoveryWindow !== undefined ? { recoveryWindow } : {}) });
  const descriptorPath = path.join(hooksPath, 'descriptor.json');
  const node = io.realpathSync(nodePath);
  const entry = path.join(__dirname, 'delivery-hook-entry.js');
  safePath(node, io, { executable: true }); safePath(entry, io);
  writeExclusive(descriptorPath, JSON.stringify(descriptor), 0o600, io);
  writeExclusive(path.join(hooksPath, 'pre-push'), '#!/bin/sh\nset -e\nunset NODE_OPTIONS NODE_PATH\n' +
    `exec ${posixQuote(node)} ${posixQuote(entry)} --descriptor ${posixQuote(descriptorPath)} "$@"\n`, 0o700, io);
  return { hooksPath, descriptorPath, witnessPath, descriptor, cleanup() {
    safePrivateDirectory(hooksPath, io); io.rmSync(hooksPath, { recursive: true }); fsyncDirectory(io, parent);
  } };
}
function writeHookWitness(witnessPath, data, io = fs) {
  const projectCloseoutV2 = data.acceptanceClass === PROJECT_CLOSEOUT_V2_CLASS;
  const releaseReservationV2 = data.acceptanceClass === RELEASE_RESERVATION_V2_CLASS;
  const admin = Object.hasOwn(data, 'acceptanceClass') || Object.hasOwn(data, 'evidenceId');
  const keys = projectCloseoutV2 ? PROJECT_CLOSEOUT_V2_WITNESS_KEYS : releaseReservationV2
    ? RELEASE_RESERVATION_V2_WITNESS_KEYS : admin ? ADMIN_WITNESS_KEYS : WITNESS_KEYS;
  const canonical = JSON.stringify(Object.fromEntries(keys.filter(key => key !== 'checksum').map(key => [key, data[key]])));
  const witness = JSON.stringify({ ...JSON.parse(canonical), checksum: crypto.createHash('sha256').update(canonical).digest('hex') });
  if (Buffer.byteLength(witness) > 65536) refuse('Hook witness exceeds bound.', 'push');
  const temporary = `${witnessPath}.${crypto.randomUUID()}.tmp`;
  writeExclusive(temporary, witness, 0o600, io);
  try { io.linkSync(temporary, witnessPath); io.unlinkSync(temporary); fsyncDirectory(io, path.dirname(witnessPath)); }
  catch (error) { try { io.unlinkSync(temporary); } catch (_) {} throw error; }
}
function writeHookFailureDiagnostic({ descriptor, descriptorPath, hookStage, fsImpl: io = fs } = {}) {
  const validated = validateDescriptor(descriptor);
  if (descriptorPath && path.dirname(descriptorPath) !== path.dirname(validated.witnessPath)) {
    refuse('Hook artifact scope mismatch.');
  }
  const failurePath = path.join(path.dirname(validated.witnessPath), 'failure.json');
  const document = hookFailureDocument({ operationId: validated.operationId,
    requestIdentity: validated.requestIdentity, hookStage });
  if (!document) refuse('Hook failure diagnostic is invalid.', 'push');
  const bytes = Buffer.from(JSON.stringify(document));
  if (bytes.length > 2048) refuse('Hook failure diagnostic exceeds bound.', 'push');
  writeExclusive(failurePath, bytes, 0o600, io);
  return failurePath;
}
function readPrivateFailure(file, io) {
  try {
    const directory = path.dirname(file);
    safePrivateDirectory(directory, io);
    if (io.realpathSync(file) !== file) return null;
    const before = io.lstatSync(file);
    if (before.isSymbolicLink() || !before.isFile() || before.uid !== process.getuid()
        || (before.mode & 0o777) !== 0o600 || before.nlink !== 1 || before.size < 1 || before.size > 2048) return null;
    const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
    const fd = io.openSync(file, flags);
    let bytes;
    try {
      const opened = io.fstatSync(fd);
      if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino ||
          opened.uid !== process.getuid() || (opened.mode & 0o777) !== 0o600 ||
          opened.nlink !== 1 || opened.size !== before.size || opened.size < 1 || opened.size > 2048) return null;
      bytes = Buffer.alloc(2049);
      let offset = 0;
      while (offset <= 2048) {
        const count = io.readSync(fd, bytes, offset, 2049 - offset, null);
        if (count === 0) break;
        offset += count;
      }
      const after = io.fstatSync(fd), pathAfter = io.lstatSync(file);
      if (io.realpathSync(file) !== file) return null;
      if (offset !== before.size || after.dev !== opened.dev || after.ino !== opened.ino ||
          after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs ||
          pathAfter.dev !== before.dev || pathAfter.ino !== before.ino || pathAfter.size !== before.size ||
          pathAfter.mtimeMs !== before.mtimeMs || pathAfter.ctimeMs !== before.ctimeMs) return null;
      bytes = bytes.subarray(0, offset);
    } finally { io.closeSync(fd); }
    if (bytes.length !== before.size || bytes.length > 2048 || !Buffer.from(bytes.toString('utf8')).equals(bytes)) return null;
    const text = bytes.toString('utf8'), value = JSON.parse(text);
    if (JSON.stringify(value) !== text) return null;
    return value;
  } catch (_) { return null; }
}
function readHookFailureDiagnostic({ descriptor, descriptorPath, fsImpl: io = fs } = {}) {
  try {
    const validated = validateDescriptor(descriptor);
    if (descriptorPath && path.dirname(descriptorPath) !== path.dirname(validated.witnessPath)) return null;
    const failurePath = path.join(path.dirname(validated.witnessPath), 'failure.json');
    const value = readPrivateFailure(failurePath, io);
    return validateHookFailureDocument(value, validated);
  } catch (_) { return null; }
}
function verifyHookWitness({ witnessPath, operationId, requestIdentity, pin, acceptanceIdentity, recoveryWindow, fsImpl: io = fs }) {
  let witness;
  try { witness = readPrivate(witnessPath, io); } catch (_) { refuse('Hook witness not found or unsafe.', 'push'); }
  const admin = isAdminAcceptance(acceptanceIdentity);
  const projectCloseoutV2 = admin && acceptanceIdentity.policy === PROJECT_CLOSEOUT_V2_CLASS;
  const releaseReservationV2 = admin && acceptanceIdentity.policy === RELEASE_RESERVATION_V2_CLASS;
  const keys = projectCloseoutV2 ? PROJECT_CLOSEOUT_V2_WITNESS_KEYS : releaseReservationV2
    ? RELEASE_RESERVATION_V2_WITNESS_KEYS : admin ? ADMIN_WITNESS_KEYS : WITNESS_KEYS;
  if (!exactKeys(witness, keys) || witness.operationId !== operationId || witness.requestIdentity !== requestIdentity ||
      witness.destination !== `${pin.repo}:refs/heads/${pin.branch}` || witness.head !== pin.head || witness.tree !== pin.tree ||
      witness.baseOid !== pin.baseOid || witness.runId !== acceptanceIdentity.runId || witness.fingerprint !== acceptanceIdentity.fingerprint ||
      !Number.isSafeInteger(witness.witnessedAt) || witness.witnessedAt < 0 ||
      (recoveryWindow && !recoveryTimeCurrent(recoveryWindow, witness.witnessedAt)) ||
        admin && (witness.version !== (recoveryWindow ? 5 : projectCloseoutV2 ? 3 : releaseReservationV2 ? 4 : 2) || witness.acceptanceClass !== acceptanceIdentity.policy ||
          witness.evidenceId !== acceptanceIdentity.receiptId)) {
    refuse('Hook witness identity mismatch.', 'push');
  }
  const canonical = JSON.stringify(Object.fromEntries(keys.filter(key => key !== 'checksum').map(key => [key, witness[key]])));
  if (witness.checksum !== crypto.createHash('sha256').update(canonical).digest('hex')) refuse('Hook witness checksum mismatch.', 'push');
  return true;
}

function recoveryTimeCurrent(window, time) {
  return Number.isSafeInteger(time) && time >= window.issuedAt && time < window.expiresAt;
}

module.exports = { posixQuote, normalizeReviewAssertions, reviewAssertionsToEnv, verifyInstalledRepositoryHook,
  preparePrivateHook, writeHookWitness, verifyHookWitness, DESCRIPTOR_KEYS, WITNESS_KEYS,
  ADMIN_DESCRIPTOR_KEYS, ADMIN_WITNESS_KEYS, PROJECT_CLOSEOUT_V2_DESCRIPTOR_KEYS,
  PROJECT_CLOSEOUT_V2_WITNESS_KEYS, RELEASE_RESERVATION_V2_DESCRIPTOR_KEYS,
  RELEASE_RESERVATION_V2_WITNESS_KEYS, validateDescriptor, readPrivate,
  writeHookFailureDiagnostic, readHookFailureDiagnostic, recoveryTimeCurrent };
