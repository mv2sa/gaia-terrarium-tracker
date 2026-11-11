'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeFileAtomicDurable, fsyncDirectory } = require('../../lib/atomic-write');
const { safeDiagnosticPayload } = require('./failure-summary');
const { BROWSER_NODE_DIAGNOSTIC_MODE } = require('./native-qualification-profile');
const { SELECTED_NODE_INVENTORY_MODE } = require('./diagnostic-report');

const MAX_RECORD_BYTES = 128 * 1024;
const MAX_BROWSER_NODE_RECORD_BYTES = 144 * 1024;
const MAX_TOTAL_BYTES = 512 * 1024 + 1024;
const SLOT_NAMES = Object.freeze(['failure-a.json', 'failure-b.json', 'failure-c.json']);
const POINTER_NAME = 'current.json';
const PENDING_NAME = 'pending.json';

function privateDirectory(dir, io = fs) {
  const stat = io.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o077) || io.realpathSync(dir) !== dir) {
    throw new Error('Diagnostic evidence storage unsafe.');
  }
  safeParent(path.dirname(dir), io);
}

function safeParent(dir, io = fs) {
  for (let current = dir; ; current = path.dirname(current)) {
    const stat = io.lstatSync(current);
    const stickyTemp = ['/tmp', '/var/tmp'].includes(current) && stat.uid === 0 && (stat.mode & 0o1000);
    if (!stat.isDirectory() || stat.isSymbolicLink() || ![0, process.getuid()].includes(stat.uid) ||
        (stat.mode & 0o022) && !stickyTemp || io.realpathSync(current) !== current) throw new Error('Diagnostic evidence parent unsafe.');
    if (current === path.dirname(current)) break;
  }
}

function recordLimitForSummary(summary) {
  try {
    return [BROWSER_NODE_DIAGNOSTIC_MODE, SELECTED_NODE_INVENTORY_MODE].includes(
      safeDiagnosticPayload(summary?.diagnostic)?.caseInventory?.mode)
      ? MAX_BROWSER_NODE_RECORD_BYTES : MAX_RECORD_BYTES;
  } catch (_) { return MAX_RECORD_BYTES; }
}

function recordLimitForBytes(bytes) {
  let summary;
  try { summary = JSON.parse(bytes.toString('utf8')); } catch (_) { return MAX_RECORD_BYTES; }
  return recordLimitForSummary(summary);
}

function identityFor(stat) {
  return { dev: stat.dev, ino: stat.ino, mode: stat.mode, uid: stat.uid, nlink: stat.nlink,
    size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
}

function sameIdentity(left, right) {
  return Boolean(left && right && Object.keys(left).every(key => left[key] === right[key]) &&
    Object.keys(right).every(key => right[key] === left[key]));
}

function readPrivate(file, io = fs) {
  const before = io.lstatSync(file);
  if (!before.isFile() || before.isSymbolicLink() || before.uid !== process.getuid() || (before.mode & 0o077) || before.nlink !== 1 ||
      before.size > MAX_BROWSER_NODE_RECORD_BYTES || io.realpathSync(file) !== file) {
    throw new Error('Diagnostic evidence record unsafe.');
  }
  const fd = io.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = io.fstatSync(fd);
    if (opened.dev !== before.dev || opened.ino !== before.ino || opened.nlink !== 1 || opened.size !== before.size) throw new Error('Diagnostic evidence record changed.');
    const bytes = io.readFileSync(fd);
    const after = io.fstatSync(fd);
    if (bytes.length !== opened.size || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs) throw new Error('Diagnostic evidence record changed.');
    if (bytes.length > recordLimitForBytes(bytes)) throw new Error('Diagnostic evidence record exceeds profile budget.');
    return bytes;
  } finally { io.closeSync(fd); }
}

function validateSummary(summary) {
  const required = ['version', 'runId', 'candidate', 'outcome', 'failedCount', 'notStartedCount', 'commands', 'failed', 'notStarted', 'artifactIds', 'cleanupCertain'];
  const allowed = [...required, 'diagnostic'];
  if (!summary || typeof summary !== 'object' || Array.isArray(summary) || Object.keys(summary).some(key => !allowed.includes(key)) ||
      required.some(key => !Object.hasOwn(summary, key)) || summary.version !== 1 || typeof summary.runId !== 'string' ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(summary.runId) || !summary.candidate ||
      !/^[a-f0-9]{64}$/.test(summary.candidate.fingerprint || '') || !/^[a-f0-9]{40,64}$/.test(summary.candidate.candidateTree || '') ||
      !['failed', 'not-started', 'infrastructure-unknown', 'retention-unknown', 'passed'].includes(summary.outcome) ||
      !Number.isSafeInteger(summary.failedCount) || !Number.isSafeInteger(summary.notStartedCount) ||
      !Array.isArray(summary.commands) || summary.commands.length > 256 || !Array.isArray(summary.failed) ||
      !Array.isArray(summary.notStarted) || !Array.isArray(summary.artifactIds) || typeof summary.cleanupCertain !== 'boolean') {
    throw new Error('Invalid diagnostic summary.');
  }
  if (summary.failedCount !== summary.failed.length || summary.notStartedCount !== summary.notStarted.length ||
      summary.failed.length > 256 || summary.notStarted.length > 256 || summary.artifactIds.length > 16) throw new Error('Invalid diagnostic summary counts.');
  for (const command of summary.commands) {
    if (!command || Object.keys(command).sort().join(',') !== 'argv,cmd,command,durationMs,exitCode,id,signal,stage,status' ||
        typeof command.id !== 'string' || !/^[a-z0-9-]{1,64}$/.test(command.id) ||
        typeof command.command !== 'string' || command.command.length > 8192 || !['pass', 'fail', 'error', 'warn', 'skipped-by-fail-fast', 'not-started'].includes(command.status) ||
        typeof command.cmd !== 'string' || !/^[A-Za-z0-9._/-]{1,128}$/.test(command.cmd) ||
        !Array.isArray(command.argv) || command.argv.length > 64 || command.argv.some(arg => typeof arg !== 'string' || arg.length > 65536 || arg.includes('\0')) ||
        typeof command.stage !== 'string' || !/^[a-z-]{1,32}$/.test(command.stage) ||
        command.exitCode !== null && (!Number.isSafeInteger(command.exitCode) || command.exitCode < 0 || command.exitCode > 255) ||
        command.signal !== null && !/^(?:SIGABRT|SIGBUS|SIGFPE|SIGHUP|SIGILL|SIGINT|SIGKILL|SIGPIPE|SIGQUIT|SIGSEGV|SIGTERM)$/.test(command.signal) ||
         command.durationMs !== null && (!Number.isFinite(command.durationMs) || command.durationMs < 0 || command.durationMs > 86400000)) throw new Error('Invalid diagnostic command row.');
    let identity;
    try { identity = JSON.parse(command.command); } catch (_) { throw new Error('Invalid diagnostic command identity.'); }
    if (!identity || identity.id !== command.id || identity.stage !== command.stage || !identity.run ||
        identity.run.cmd !== command.cmd || JSON.stringify(identity.run.args) !== JSON.stringify(command.argv) || !Array.isArray(identity.run.args) ||
        identity.run.args.length > 64 || identity.run.args.some(arg => typeof arg !== 'string' || arg.length > 65536 || arg.includes('\0'))) {
      throw new Error('Invalid diagnostic command identity.');
    }
  }
  for (const item of summary.failed) {
    if (!item || Object.keys(item).sort().join(',') !== 'command,durationMs,exitCode,id,signal,status' ||
        typeof item.id !== 'string' || !summary.commands.some(command => command.id === item.id && command.status === item.status) ||
        !['fail', 'error'].includes(item.status)) throw new Error('Invalid failed command summary.');
  }
  for (const id of summary.notStarted) if (typeof id !== 'string' || !summary.commands.some(command => command.id === id && command.status === 'not-started')) throw new Error('Invalid not-started summary.');
  for (const id of summary.artifactIds) if (typeof id !== 'string' || !/^[a-z0-9-]{1,64}$/.test(id)) throw new Error('Invalid artifact id.');
  if (Object.hasOwn(summary, 'diagnostic')) summary.diagnostic = safeDiagnosticPayload(summary.diagnostic);
}

function createDiagnosticEvidence({ directory, fsImpl = fs, createIfMissing = true } = {}) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || path.normalize(directory) !== directory) throw new Error('Invalid diagnostic evidence directory.');
  const missing = !fsImpl.existsSync(directory);
  if (missing && createIfMissing) {
    safeParent(path.dirname(directory), fsImpl);
    fsImpl.mkdirSync(directory, { mode: 0o700 });
    fsyncDirectory(fsImpl, path.dirname(directory));
  }
  if (!missing) privateDirectory(directory, fsImpl);
  const pointer = path.join(directory, POINTER_NAME);

  function inventory() {
    const entries = fsImpl.readdirSync(directory).sort();
    const permitted = new Set([...SLOT_NAMES, POINTER_NAME, PENDING_NAME]);
    if (entries.length > 5 || entries.some(name => !permitted.has(name))) throw new Error('Diagnostic evidence slot inventory unsafe.');
    let bytes = 0;
    const identities = new Map();
    for (const name of entries) {
      const file = path.join(directory, name);
      const before = fsImpl.lstatSync(file);
      const content = readPrivate(file, fsImpl);
      const after = fsImpl.lstatSync(file);
      if (!sameIdentity(identityFor(before), identityFor(after))) throw new Error('Diagnostic evidence record changed.');
      bytes += content.length;
      if (bytes > MAX_TOTAL_BYTES) throw new Error('Diagnostic evidence total budget exceeded.');
      identities.set(name, identityFor(after));
    }
    return { entries, bytes, identities };
  }

  function readPointer() {
    const found = inventory();
    if (!found.entries.includes(POINTER_NAME)) {
      if (found.entries.length) throw new Error('Unbound diagnostic evidence slots.');
      return null;
    }
    let value;
    try { value = JSON.parse(readPrivate(pointer, fsImpl).toString('utf8')); } catch (_) { throw new Error('Diagnostic evidence pointer unavailable.'); }
    if (value.version !== 1 || !SLOT_NAMES.includes(value.current) || (value.previous !== null && !SLOT_NAMES.includes(value.previous)) || value.current === value.previous) throw new Error('Diagnostic evidence pointer invalid.');
    return value;
  }

  function assertPointerState(expected) {
    const file = path.join(directory, POINTER_NAME);
    let actual;
    try { actual = JSON.parse(readPrivate(file, fsImpl).toString('utf8')); }
    catch (error) {
      if (!expected && error.code === 'ENOENT') return;
      throw new Error('Diagnostic evidence pointer changed during slot rotation.');
    }
    if (!expected || Object.keys(actual).sort().join(',') !== 'current,previous,version' ||
        actual.version !== expected.version || actual.current !== expected.current || actual.previous !== expected.previous) {
      throw new Error('Diagnostic evidence pointer changed during slot rotation.');
    }
  }

  function removeUnreferencedSlot(name, old, expectedIdentity) {
    if (!SLOT_NAMES.includes(name) || name === old?.current || name === old?.previous || !expectedIdentity) {
      throw new Error('Diagnostic evidence rotation target is not an unreferenced slot.');
    }
    const file = path.join(directory, name);
    const before = fsImpl.lstatSync(file);
    if (!before.isFile() || before.isSymbolicLink() || before.uid !== process.getuid() || (before.mode & 0o077) ||
        before.nlink !== 1 || fsImpl.realpathSync(file) !== file || !sameIdentity(identityFor(before), expectedIdentity)) {
      throw new Error('Diagnostic evidence rotation slot changed.');
    }
    readPrivate(file, fsImpl);
    const verified = fsImpl.lstatSync(file);
    if (!verified.isFile() || verified.isSymbolicLink() || verified.uid !== process.getuid() || (verified.mode & 0o077) ||
        verified.nlink !== 1 || fsImpl.realpathSync(file) !== file || !sameIdentity(identityFor(verified), expectedIdentity)) {
      throw new Error('Diagnostic evidence rotation slot changed.');
    }
    fsImpl.unlinkSync(file);
    fsyncDirectory(fsImpl, directory);
    try {
      fsImpl.lstatSync(file);
      throw new Error('Diagnostic evidence rotation slot was substituted.');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  function read() {
    if (!fsImpl.existsSync(directory)) return { current: null, previous: null };
    privateDirectory(directory, fsImpl);
    const state = readPointer();
    if (!state) return { current: null, previous: null };
    const load = name => {
      if (!name) return null;
      const bytes = readPrivate(path.join(directory, name), fsImpl);
      const value = JSON.parse(bytes.toString('utf8'));
      validateSummary(value);
      return value;
    };
    return { current: load(state.current), previous: load(state.previous) };
  }

  function publish(summary) {
    if (!fsImpl.existsSync(directory)) {
      if (!createIfMissing) throw new Error('Diagnostic evidence directory absent.');
      safeParent(path.dirname(directory), fsImpl);
      fsImpl.mkdirSync(directory, { mode: 0o700 });
      fsyncDirectory(fsImpl, path.dirname(directory));
    }
    validateSummary(summary);
    const bytes = Buffer.from(JSON.stringify(summary));
    if (bytes.length > recordLimitForSummary(summary)) throw new Error('Diagnostic evidence exceeds record budget.');
    privateDirectory(directory, fsImpl);
    const old = readPointer();
    let state = inventory();
    if (state.entries.includes(PENDING_NAME)) throw new Error('Diagnostic evidence pending slot requires inspection.');
    const nextSlot = SLOT_NAMES.find(name => name !== old?.current && name !== old?.previous);
    if (!nextSlot) throw new Error('Diagnostic evidence slots exhausted.');
    if (state.entries.includes(nextSlot)) {
      assertPointerState(old);
      removeUnreferencedSlot(nextSlot, old, state.identities.get(nextSlot));
      assertPointerState(old);
      state = inventory();
      if (state.entries.includes(PENDING_NAME) || state.entries.includes(nextSlot)) {
        throw new Error('Diagnostic evidence slot rotation did not complete safely.');
      }
    }
    const nextPath = path.join(directory, nextSlot);
    const pointerValue = { version: 1, current: nextSlot, previous: old?.current || null };
    const pointerBytes = Buffer.byteLength(JSON.stringify(pointerValue));
    if (state.bytes + bytes.length + pointerBytes > MAX_TOTAL_BYTES) {
      throw new Error('Diagnostic evidence exceeds total budget.');
    }
    const temp = path.join(directory, PENDING_NAME);
    const fd = fsImpl.openSync(temp, 'wx', 0o600);
    try { fsImpl.writeFileSync(fd, bytes); fsImpl.fsyncSync(fd); } finally { fsImpl.closeSync(fd); }
    fsImpl.renameSync(temp, nextPath);
    fsyncDirectory(fsImpl, directory);
    writeFileAtomicDurable(fsImpl, pointer, JSON.stringify(pointerValue));
    fsyncDirectory(fsImpl, directory);
    return { artifactId: 'failure-summary-v1', sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
  }

  return { read, publish, directory };
}

module.exports = { createDiagnosticEvidence, validateSummary, MAX_RECORD_BYTES, MAX_BROWSER_NODE_RECORD_BYTES, MAX_TOTAL_BYTES };
