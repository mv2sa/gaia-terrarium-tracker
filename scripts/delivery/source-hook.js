'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { execFileSync } = require('child_process');
const { writeFileAtomicDurable, fsyncDirectory } = require('../../lib/atomic-write');
const { normalizeReviewAssertions, reviewAssertionsToEnv } = require('./review-assertions');

const DESCRIPTOR_KEYS = Object.freeze(['version', 'operationId', 'requestIdentity', 'destination', 'branch', 'head', 'tree', 'base',
  'baseOid', 'runId', 'fingerprint', 'expectedRemoteOid', 'designReviewed', 'witnessPath']);
const WITNESS_KEYS = ['operationId', 'requestIdentity', 'destination', 'head', 'tree', 'baseOid', 'runId', 'fingerprint', 'witnessedAt', 'checksum'];
const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const SHA = /^[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const ENV = Object.freeze({ PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' });

function refuse(message, category = 'local-state') { throw Object.assign(new Error(message), { sourceCategory: category }); }
function posixQuote(value) { return "'" + String(value).replace(/'/g, "'\\''") + "'"; }
function exactKeys(value, keys) { return value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join(',') === [...keys].sort().join(','); }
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
  if (!exactKeys(value, DESCRIPTOR_KEYS) || value.version !== 1 || !/^[a-f0-9]{32}$/.test(value.operationId) ||
      !SHA.test(value.requestIdentity) || !SHA.test(value.fingerprint) || !ID.test(value.runId) ||
      ![value.head, value.tree, value.baseOid, value.expectedRemoteOid].every(item => OID.test(item)) || value.base !== 'master' ||
      typeof value.designReviewed !== 'boolean' || typeof value.branch !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,200}$/.test(value.branch) ||
      value.branch.includes('..') || value.branch.includes('//') || !/^[\w.-]+\/[\w.-]+:refs\/heads\//.test(value.destination) ||
      value.destination.split(':')[1] !== `refs/heads/${value.branch}` || typeof value.witnessPath !== 'string' ||
      !path.isAbsolute(value.witnessPath) || path.normalize(value.witnessPath) !== value.witnessPath || path.basename(value.witnessPath) !== 'witness.json') refuse('Descriptor key schema or identity mismatch.', 'push');
  return value;
}

function verifyInstalledRepositoryHook({ cwd, fsImpl: io = fs, execFileSyncImpl, env = process.env }) {
  if (env.HUSKY === '0') refuse('Repository pre-push hook disabled.');
  const configHome = env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), '.config');
  if (io.existsSync(path.join(configHome, 'husky/init.sh'))) refuse('Uninspected hook initializer.');
  let configured;
  try { configured = git(cwd, ['config', '--get', 'core.hooksPath'], execFileSyncImpl); }
  catch (_) { refuse('Repository pre-push hook disabled or not installed.'); }
  if (configured !== '.husky/_') refuse('Repository pre-push hook disabled or unsupported.');
  const body = path.join(cwd, '.husky/pre-push');
  const shim = path.join(cwd, '.husky/_/pre-push');
  const bridge = path.join(cwd, '.husky/_/h');
  const checker = path.join(cwd, 'scripts/local-ci/pre-push.js');
  for (const file of [body, shim, bridge, checker]) safePath(file, io, { executable: file === shim });
  for (const directory of [cwd, path.join(cwd, '.husky'), path.join(cwd, '.husky/_'), path.join(cwd, 'scripts'), path.join(cwd, 'scripts/local-ci')]) safePath(directory, io, { directory: true });
  const content = io.readFileSync(body, 'utf8');
  if (!content.includes('node scripts/local-ci/pre-push.js') || /\bSKIP\b/.test(content) ||
      /(?:^|\n)\s*(?:exit\s+0|(?:export\s+)?HUSKY\s*=\s*0)/.test(content)) refuse('Repository pre-push hook disabled or unwired.');
  if (!io.readFileSync(shim, 'utf8').includes('. "$(dirname "$0")/h"')) refuse('Repository pre-push shim is not installed.');
  safePath(io.realpathSync(process.execPath), io, { executable: true });
  return { hookPath: body, verified: true };
}

function preparePrivateHook({ cwd, stateDir, pin, acceptanceIdentity, operationId, requestIdentity, expectedRemoteOid,
  designReviewed, fsImpl: io = fs, execFileSyncImpl, nodePath = process.execPath }) {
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
  const descriptor = validateDescriptor({ version: 1, operationId, requestIdentity,
    destination: `${pin.repo}:refs/heads/${pin.branch}`, branch: pin.branch, head: pin.head, tree: pin.tree, base: pin.base,
    baseOid: pin.baseOid, runId: acceptanceIdentity.runId, fingerprint: acceptanceIdentity.fingerprint,
    expectedRemoteOid: expectedRemoteOid || '0'.repeat(pin.head.length), designReviewed: designReviewed === true || designReviewed === '1', witnessPath });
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
  const canonical = JSON.stringify(Object.fromEntries(WITNESS_KEYS.filter(key => key !== 'checksum').map(key => [key, data[key]])));
  const witness = JSON.stringify({ ...JSON.parse(canonical), checksum: crypto.createHash('sha256').update(canonical).digest('hex') });
  if (Buffer.byteLength(witness) > 65536) refuse('Hook witness exceeds bound.', 'push');
  const temporary = `${witnessPath}.${crypto.randomUUID()}.tmp`;
  writeExclusive(temporary, witness, 0o600, io);
  try { io.linkSync(temporary, witnessPath); io.unlinkSync(temporary); fsyncDirectory(io, path.dirname(witnessPath)); }
  catch (error) { try { io.unlinkSync(temporary); } catch (_) {} throw error; }
}
function verifyHookWitness({ witnessPath, operationId, requestIdentity, pin, acceptanceIdentity, fsImpl: io = fs }) {
  let witness;
  try { witness = readPrivate(witnessPath, io); } catch (_) { refuse('Hook witness not found or unsafe.', 'push'); }
  if (!exactKeys(witness, WITNESS_KEYS) || witness.operationId !== operationId || witness.requestIdentity !== requestIdentity ||
      witness.destination !== `${pin.repo}:refs/heads/${pin.branch}` || witness.head !== pin.head || witness.tree !== pin.tree ||
      witness.baseOid !== pin.baseOid || witness.runId !== acceptanceIdentity.runId || witness.fingerprint !== acceptanceIdentity.fingerprint ||
      !Number.isSafeInteger(witness.witnessedAt) || witness.witnessedAt < 0) refuse('Hook witness identity mismatch.', 'push');
  const canonical = JSON.stringify(Object.fromEntries(WITNESS_KEYS.filter(key => key !== 'checksum').map(key => [key, witness[key]])));
  if (witness.checksum !== crypto.createHash('sha256').update(canonical).digest('hex')) refuse('Hook witness checksum mismatch.', 'push');
  return true;
}

module.exports = { posixQuote, normalizeReviewAssertions, reviewAssertionsToEnv, verifyInstalledRepositoryHook,
  preparePrivateHook, writeHookWitness, verifyHookWitness, DESCRIPTOR_KEYS, validateDescriptor, readPrivate };
