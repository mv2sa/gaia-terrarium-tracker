'use strict';

const fs = require('fs');
const path = require('path');
const { isDeepStrictEqual } = require('util');
const { ALL_STAGE_COMMANDS, commandIdentity } = require('./command-manifest');

const MAX_SUMMARY_BYTES = 1024 * 1024;
const MAX_COMMANDS = 256;
const COMMAND_STATUSES = new Set(['pass', 'fail', 'warn', 'error', 'skipped-by-fail-fast']);
const SIGNALS = new Set(['SIGINT', 'SIGTERM', 'SIGKILL']);
const IDENTITY_KEYS = ['fingerprint', 'candidateTree', 'sourceDigest', 'policyDigest', 'dependencyDigest', 'toolchainDigest', 'environmentDigest'];
const DIGEST = /^[a-f0-9]{64}$/;
const TREE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const RUN_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_STATES = new Set(['available', 'missing', 'unknown']);
const commandBySerializedId = new Map();
const commandOrder = new Map();
ALL_STAGE_COMMANDS.forEach((command, index) => {
  commandOrder.set(command.id, index);
  commandBySerializedId.set(command.id, command.id);
  commandBySerializedId.set(commandIdentity(command), command.id);
});

function plainRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return false;
  return Reflect.ownKeys(value).every(key => {
    if (typeof key !== 'string') return false;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor?.enumerable === true && Object.hasOwn(descriptor, 'value');
  });
}
const exactKeys = (value, keys) => plainRecord(value) && Object.keys(value).sort().join(',') === [...keys].sort().join(',');
const isSafeTime = value => Number.isSafeInteger(value) && value >= 0;
const isDuration = value => value === null || isSafeTime(value);
const absence = error => error && error.code === 'ENOENT';
const unavailable = () => ({ version: 1, evidenceStatus: 'unknown', slots: { success: { state: 'unknown' }, failure: { state: 'unknown' } } });
const unknownProjection = () => ({ version: 1, evidenceStatus: 'unknown', slots: { success: { state: 'unknown' }, failure: { state: 'unknown' } }, topSlowest: [], comparisons: [] });

function safeBoundary(directory, io) {
  const resolved = path.resolve(directory);
  for (let current = resolved; ; current = path.dirname(current)) {
    const stat = io.lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink() || ![0, process.getuid()].includes(stat.uid) || io.realpathSync(current) !== current) {
      throw new Error('Unsafe gate timing ancestry.');
    }
    if (current === path.dirname(current)) break;
  }
  return resolved;
}

function safePrivateDirectory(directory, io) {
  const stat = io.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o077) || io.realpathSync(directory) !== directory) {
    throw new Error('Unsafe gate timing directory.');
  }
  return stat;
}

function statIdentity(stat) {
  return [stat.dev, stat.ino, stat.mode, stat.uid, stat.nlink, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
}
function directoryIdentity(stat) {
  return [stat.dev, stat.ino, stat.mode, stat.uid].join(':');
}

function readBoundedPrivateJson(file, io = fs) {
  let fd;
  try {
    const pathStat = io.lstatSync(file);
    if (!pathStat.isFile() || pathStat.isSymbolicLink() || pathStat.uid !== process.getuid() ||
        (pathStat.mode & 0o777) !== 0o600 || pathStat.nlink !== 1 || pathStat.size > MAX_SUMMARY_BYTES) {
      throw new Error('Unsafe gate timing summary.');
    }
    fd = io.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const before = io.fstatSync(fd);
    if (!before.isFile() || before.uid !== process.getuid() || (before.mode & 0o777) !== 0o600 ||
        before.nlink !== 1 || before.size > MAX_SUMMARY_BYTES || statIdentity(before) !== statIdentity(pathStat)) {
      throw new Error('Unstable gate timing summary.');
    }

    // Read at most the cap plus one byte, even if a concurrent writer grows the file.
    const bytes = Buffer.alloc(MAX_SUMMARY_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = io.readSync(fd, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length > MAX_SUMMARY_BYTES || length !== before.size) throw new Error('Invalid gate timing summary size.');
    const after = io.fstatSync(fd);
    const currentPath = io.lstatSync(file);
    if (statIdentity(before) !== statIdentity(after) || statIdentity(before) !== statIdentity(currentPath)) {
      throw new Error('Unstable gate timing summary.');
    }
    const content = bytes.subarray(0, length);
    const text = content.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(content)) throw new Error('Invalid gate timing summary encoding.');
    return JSON.parse(text);
  } finally {
    if (fd !== undefined) io.closeSync(fd);
  }
}

function validateCandidate(candidate) {
  if (!plainRecord(candidate)) throw new Error('Malformed gate timing candidate.');
  const allowed = [...IDENTITY_KEYS, 'comparisonBase'];
  if (Object.keys(candidate).some(key => !allowed.includes(key))) throw new Error('Unknown gate timing candidate field.');
  for (const [key, value] of Object.entries(candidate)) {
    if (key === 'candidateTree' || key === 'comparisonBase') {
      if (typeof value !== 'string' || !TREE.test(value)) throw new Error('Invalid gate timing candidate identity.');
    } else if (typeof value !== 'string' || !DIGEST.test(value)) throw new Error('Invalid gate timing candidate digest.');
  }
  return Object.fromEntries(Object.entries(candidate));
}

function validateCommands(commands) {
  if (!Array.isArray(commands) || Object.getPrototypeOf(commands) !== Array.prototype || commands.length > MAX_COMMANDS) throw new Error('Invalid gate timing command list.');
  const seen = new Set();
  return commands.map(record => {
    if (!plainRecord(record)) throw new Error('Malformed gate timing command.');
    const keys = Object.keys(record);
    if (!['id', 'status'].every(key => keys.includes(key)) || keys.some(key => !['id', 'status', 'signal', 'durationMs'].includes(key))) {
      throw new Error('Unknown gate timing command field.');
    }
    if (typeof record.id !== 'string' || Buffer.byteLength(record.id, 'utf8') > 8192) throw new Error('Invalid gate timing command id.');
    // Only literal ids and the exact serializer for trusted stage commands are accepted.
    const id = commandBySerializedId.get(record.id);
    if (!id || seen.has(id)) throw new Error('Unknown or duplicate gate timing command.');
    seen.add(id);
    if (!COMMAND_STATUSES.has(record.status)) throw new Error('Invalid gate timing command status.');
    const signal = record.signal === undefined ? null : record.signal;
    const durationMs = record.durationMs === undefined ? null : record.durationMs;
    if (signal !== null && !SIGNALS.has(signal)) throw new Error('Invalid gate timing command signal.');
    if (!isDuration(durationMs)) throw new Error('Invalid gate timing command duration.');
    return { id, status: record.status, signal, durationMs };
  }).sort((a, b) => commandOrder.get(a.id) - commandOrder.get(b.id));
}

function validateSummary(value, slot) {
  const keys = ['version', 'runId', 'status', 'acceptanceReceipt', 'startedAt', 'endedAt', 'retentionFailed', 'candidate', 'commands', 'artifacts', 'entries', 'bytes'];
  if (!exactKeys(value, keys) || value.version !== 1 || !RUN_ID.test(value.runId || '') ||
      value.status !== (slot === 'success' ? 'passed' : 'failed') || value.acceptanceReceipt !== false ||
      typeof value.retentionFailed !== 'boolean' || !isSafeTime(value.startedAt) || !isSafeTime(value.endedAt) ||
      value.endedAt < value.startedAt || !Array.isArray(value.artifacts) || value.artifacts.length > 4096 ||
      !isSafeTime(value.entries) || !isSafeTime(value.bytes)) throw new Error('Malformed gate timing summary.');
  for (const artifact of value.artifacts) {
    if (!exactKeys(artifact, ['path', 'bytes', 'sha256']) || typeof artifact.path !== 'string' ||
        artifact.path.length > 4096 || !isSafeTime(artifact.bytes) || !DIGEST.test(artifact.sha256 || '')) {
      throw new Error('Malformed gate timing artifact.');
    }
  }
  const candidate = validateCandidate(value.candidate);
  const commands = validateCommands(value.commands);
  const wall = value.endedAt - value.startedAt;
  if (!Number.isSafeInteger(wall) || wall < 0) throw new Error('Invalid gate timing wall duration.');
  return { state: 'available', runId: value.runId, status: value.status, startedAt: value.startedAt,
    endedAt: value.endedAt, candidate, commands };
}

function readSlot(evidenceDir, name, io) {
  const directory = path.join(evidenceDir, name === 'success' ? 'last-success' : 'last-failure');
  try { io.lstatSync(directory); } catch (error) { if (absence(error)) return { state: 'missing' }; throw error; }
  const before = safePrivateDirectory(directory, io);
  const summary = validateSummary(readBoundedPrivateJson(path.join(directory, 'summary.json'), io), name);
  const after = safePrivateDirectory(directory, io);
  if (directoryIdentity(before) !== directoryIdentity(after)) throw new Error('Unstable gate timing slot.');
  return summary;
}

function readGateTimings({ gitDir, fsImpl: io = fs } = {}) {
  try {
    if (typeof gitDir !== 'string' || !gitDir) return null;
    const boundary = safeBoundary(gitDir, io);
    const evidenceDir = path.join(boundary, 'ex02-gate-evidence');
    let stat;
    try { stat = io.lstatSync(evidenceDir); } catch (error) { if (absence(error)) return null; throw error; }
    const evidenceBefore = safePrivateDirectory(evidenceDir, io);
    if (!stat.isDirectory()) throw new Error('Invalid gate timing evidence directory.');
    const slots = {};
    for (const name of ['success', 'failure']) {
      try { slots[name] = readSlot(evidenceDir, name, io); }
      catch (_) { slots[name] = { state: 'unknown' }; }
    }
    const evidenceAfter = safePrivateDirectory(evidenceDir, io);
    if (directoryIdentity(evidenceBefore) !== directoryIdentity(evidenceAfter)) return unavailable();
    if (slots.success.state === 'available' && slots.failure.state === 'available' && slots.success.runId === slots.failure.runId) {
      slots.success = { state: 'unknown' };
      slots.failure = { state: 'unknown' };
    }
    return { version: 1, evidenceStatus: Object.values(slots).some(slot => slot.state === 'unknown') ? 'unknown' : 'available', slots };
  } catch (_) {
    // Timing retention is diagnostic only; unsafe history cannot affect current liveness.
    return unavailable();
  }
}

function validReadModelSlot(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !SAFE_STATES.has(value.state)) throw new Error('Invalid gate timing read model.');
  if (value.state !== 'available') {
    if (!exactKeys(value, ['state'])) throw new Error('Invalid gate timing unknown slot.');
    return { state: value.state };
  }
  if (!exactKeys(value, ['state', 'runId', 'status', 'startedAt', 'endedAt', 'candidate', 'commands']) ||
      !RUN_ID.test(value.runId || '') || !['passed', 'failed'].includes(value.status) ||
      !isSafeTime(value.startedAt) || !isSafeTime(value.endedAt) || value.endedAt < value.startedAt ||
      !plainRecord(value.candidate) || !Array.isArray(value.commands)) {
    throw new Error('Invalid gate timing available slot.');
  }
  const candidate = validateCandidate(value.candidate);
  const commands = validateCommands(value.commands);
  return { state: 'available', runId: value.runId, status: value.status, startedAt: value.startedAt,
    endedAt: value.endedAt, candidate, commands };
}

function sameCandidateRelation(success, failure) {
  if (!success || !failure) return 'unknown';
  if (!IDENTITY_KEYS.every(key => typeof success.candidate[key] === 'string' && typeof failure.candidate[key] === 'string')) return 'unknown';
  return IDENTITY_KEYS.every(key => success.candidate[key] === failure.candidate[key]) ? 'same-candidate' : 'different-candidate';
}

function projectGateTimings(value) {
  try {
    if (!exactKeys(value, ['version', 'evidenceStatus', 'slots']) || value.version !== 1 ||
        !['available', 'unknown'].includes(value.evidenceStatus) || !exactKeys(value.slots, ['success', 'failure'])) return unknownProjection();
    const slots = { success: validReadModelSlot(value.slots.success), failure: validReadModelSlot(value.slots.failure) };
    const hasUnknown = Object.values(slots).some(slot => slot.state === 'unknown');
    if (value.evidenceStatus !== (hasUnknown ? 'unknown' : 'available')) return unknownProjection();
    if (slots.success.state === 'available' && slots.success.status !== 'passed') return unknownProjection();
    if (slots.failure.state === 'available' && slots.failure.status !== 'failed') return unknownProjection();
    if (slots.success.state === 'available' && slots.failure.state === 'available' && slots.success.runId === slots.failure.runId) return unknownProjection();

    const summaries = {};
    for (const name of ['success', 'failure']) {
      const slot = slots[name];
      if (slot.state !== 'available') { summaries[name] = { state: slot.state }; continue; }
      let sum = 0, knownCount = 0, unknownCount = 0, overflow = false;
      for (const command of slot.commands) {
        if (command.durationMs === null) { unknownCount++; continue; }
        knownCount++;
        if (!Number.isSafeInteger(sum + command.durationMs)) overflow = true;
        else sum += command.durationMs;
      }
      summaries[name] = { state: 'available', runId: slot.runId, status: slot.status,
        startedAt: slot.startedAt, endedAt: slot.endedAt, runWallDurationMs: slot.endedAt - slot.startedAt,
        knownCommandDurationSumMs: knownCount > 0 && !overflow ? sum : null,
        knownCommandDurationCount: knownCount, unknownCommandDurationCount: unknownCount,
        candidate: Object.fromEntries(IDENTITY_KEYS.filter(key => slot.candidate[key] !== undefined).map(key => [key, slot.candidate[key]])),
        commands: slot.commands.map(command => ({ ...command })) };
    }

    const topSlowest = [];
    for (const name of ['success', 'failure']) {
      const slot = summaries[name];
      if (slot.state !== 'available') continue;
      for (const command of slot.commands) if (command.durationMs !== null) {
        topSlowest.push({ slot: name, runId: slot.runId, runStatus: slot.status, id: command.id,
          status: command.status, signal: command.signal, durationMs: command.durationMs });
      }
    }
    topSlowest.sort((a, b) => b.durationMs - a.durationMs || commandOrder.get(a.id) - commandOrder.get(b.id) ||
      (a.slot === b.slot ? 0 : a.slot === 'success' ? -1 : 1));

    const relation = sameCandidateRelation(slots.success.state === 'available' ? slots.success : null,
      slots.failure.state === 'available' ? slots.failure : null);
    const commandIds = new Set();
    for (const name of ['success', 'failure']) if (slots[name].state === 'available') {
      for (const command of slots[name].commands) commandIds.add(command.id);
    }
    const comparisons = [...commandIds].sort((a, b) => commandOrder.get(a) - commandOrder.get(b)).map(id => {
      const success = slots.success.state === 'available' ? slots.success.commands.find(command => command.id === id) : null;
      const failure = slots.failure.state === 'available' ? slots.failure.commands.find(command => command.id === id) : null;
      const comparable = relation === 'same-candidate' && success && failure &&
        success.status !== undefined && failure.status !== undefined && success.durationMs !== null && failure.durationMs !== null;
      const deltaMs = comparable ? failure.durationMs - success.durationMs : null;
      return { id, candidateRelation: relation,
        success: success ? { status: success.status, signal: success.signal, durationMs: success.durationMs } : null,
        failure: failure ? { status: failure.status, signal: failure.signal, durationMs: failure.durationMs } : null,
        deltaMs: Number.isSafeInteger(deltaMs) ? deltaMs : null };
    });

    return { version: 1, evidenceStatus: value.evidenceStatus,
      slots: summaries, topSlowest: topSlowest.slice(0, 5), comparisons };
  } catch (_) { return unknownProjection(); }
}

function validPublicSlot(value, name) {
  if (!plainRecord(value) || !SAFE_STATES.has(value.state)) throw new Error('Invalid public timing slot.');
  if (value.state !== 'available') {
    if (!exactKeys(value, ['state'])) throw new Error('Invalid empty public timing slot.');
    return { state: value.state };
  }
  const keys = ['state', 'runId', 'status', 'startedAt', 'endedAt', 'runWallDurationMs',
    'knownCommandDurationSumMs', 'knownCommandDurationCount', 'unknownCommandDurationCount', 'candidate', 'commands'];
  if (!exactKeys(value, keys) || !RUN_ID.test(value.runId || '') || value.status !== (name === 'success' ? 'passed' : 'failed') ||
      !isSafeTime(value.startedAt) || !isSafeTime(value.endedAt) || value.endedAt < value.startedAt ||
      !isSafeTime(value.runWallDurationMs) || !isDuration(value.knownCommandDurationSumMs) ||
      !isSafeTime(value.knownCommandDurationCount) || value.knownCommandDurationCount > MAX_COMMANDS ||
      !isSafeTime(value.unknownCommandDurationCount) || value.unknownCommandDurationCount > MAX_COMMANDS ||
      !plainRecord(value.candidate) || !Array.isArray(value.commands) || value.commands.length > MAX_COMMANDS) {
    throw new Error('Invalid available public timing slot.');
  }
  if (Object.keys(value.candidate).some(key => !IDENTITY_KEYS.includes(key))) throw new Error('Unknown public timing identity field.');
  const candidate = validateCandidate(value.candidate);
  const commands = validateCommands(value.commands);
  if (value.commands.some(command => !exactKeys(command, ['id', 'status', 'signal', 'durationMs']) ||
      commandBySerializedId.get(command.id) !== command.id)) throw new Error('Noncanonical public timing command.');
  return { state: 'available', runId: value.runId, status: value.status, startedAt: value.startedAt,
    endedAt: value.endedAt, candidate, commands };
}

// Revalidates the public gateStatus.timings shape. All derived rows and totals are
// rebuilt from closed, canonical slot data; asserted top-five/comparison values
// must match the recomputation and are never copied into the returned object.
function projectGateTimingsResult(value) {
  try {
    if (!exactKeys(value, ['version', 'evidenceStatus', 'slots', 'topSlowest', 'comparisons']) || value.version !== 1 ||
        !['available', 'unknown'].includes(value.evidenceStatus) || !exactKeys(value.slots, ['success', 'failure']) ||
        !Array.isArray(value.topSlowest) || value.topSlowest.length > 5 ||
        !Array.isArray(value.comparisons) || value.comparisons.length > MAX_COMMANDS) return unknownProjection();
    const success = validPublicSlot(value.slots.success, 'success');
    const failure = validPublicSlot(value.slots.failure, 'failure');
    const hasUnknown = success.state === 'unknown' || failure.state === 'unknown';
    if (value.evidenceStatus !== (hasUnknown ? 'unknown' : 'available') ||
        (success.state === 'available' && failure.state === 'available' && success.runId === failure.runId)) return unknownProjection();
    const readModel = { version: 1, evidenceStatus: value.evidenceStatus,
      slots: { success, failure } };
    const recomputed = projectGateTimings(readModel);
    return isDeepStrictEqual(value, recomputed) ? recomputed : unknownProjection();
  } catch (_) { return unknownProjection(); }
}

module.exports = { readGateTimings, projectGateTimings, projectGateTimingsResult };
