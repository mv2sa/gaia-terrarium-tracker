'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { CHUNK_BYTES, C05ProbeError, fail, privateDirectory, safeFailure } = require('./blue-whale-c05a-policy');

const MIB = 1024 * 1024;
// Declared before measurement. Experiment limits, not approved product/hardware promises.
const BUDGETS = Object.freeze({ nodeRssBytes: 256 * MIB, aggregateRssGrowthBytes: 64 * MIB,
  fileDescriptors: 128, childFdLimit: 64, operationMs: 120000, caseMs: 600000,
  scratchBytes: 4 * 1024 * MIB, listingBytes: 8 * MIB, ipcBytes: 64 * 1024 });
const CASE_IDS = Object.freeze(['baseline', 'pattern-1mib', 'pattern-50mib', 'pattern-128mib',
  'pattern-512mib', 'entries-5000', 'random-511mib', 'archive-cap-refusal', 'metadata-refusals', 'native-lifecycle', 'supervisor-orphan']);
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function splitPayload(total) {
  const sizes = [];
  while (total > 0) { const size = Math.min(total, 50 * MIB); sizes.push(size); total -= size; }
  return sizes;
}

function caseShape(id) {
  if (!CASE_IDS.includes(id)) fail('C05_INVALID_CASE');
  if (id.startsWith('pattern-')) return { sizes: splitPayload(Number(id.match(/\d+/)[0]) * MIB), kind: 'pattern' };
  if (id === 'entries-5000') return { sizes: Array(5000).fill(1024), kind: 'pattern' };
  if (id === 'random-511mib') return { sizes: splitPayload(511 * MIB), kind: 'random' };
  if (id === 'archive-cap-refusal') return { sizes: splitPayload(512 * MIB), kind: 'random' };
  return { sizes: [], kind: 'none' };
}

function preflight(directory) {
  privateDirectory(directory);
  const space = fs.statfsSync(directory);
  const available = Number(space.bavail) * Number(space.bsize);
  if (!Number.isSafeInteger(available) || available < BUDGETS.scratchBytes) fail('C05_PROFILE_BLOCKED');
  return available;
}

function createGeneratedSources(directory, sizes, kind = 'pattern', observe = () => {}) {
  fs.mkdirSync(directory, { mode: 0o700 });
  const block = Buffer.alloc(CHUNK_BYTES), expected = new Map(), names = [];
  for (let index = 0; index < sizes.length; index += 1) {
    const name = `entry-${String(index).padStart(5, '0')}.bin`, size = sizes[index];
    if (!Number.isSafeInteger(size) || size < 0 || !['pattern', 'random'].includes(kind)) fail('C05_INVALID_CASE');
    const fd = fs.openSync(path.join(directory, name), 'wx', 0o600), hash = crypto.createHash('sha256');
    try {
      let offset = 0;
      while (offset < size) {
        if (kind === 'random') crypto.randomFillSync(block);
        else { block.fill(65 + index % 26); block.writeUInt32LE(index, 0); }
        const bytes = block.subarray(0, Math.min(block.length, size - offset));
        let written = 0;
        while (written < bytes.length) written += fs.writeSync(fd, bytes, written, bytes.length - written);
        hash.update(bytes); offset += bytes.length; observe();
      }
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    names.push(name); expected.set(name, { size, sha256: hash.digest('hex') });
  }
  return { sourceRoot: directory, names, expected, totalBytes: sizes.reduce((sum, size) => sum + size, 0) };
}

// 7-Zip's listing fixes order and lengths. Frame the stdout stream by those
// exact lengths and verify EACH distinct payload, not a concatenation-only hash.
function framedSink(listing, expected) {
  let index = 0, bytes = 0, hash = crypto.createHash('sha256');
  const summary = crypto.createHash('sha256');
  function finishEntry() {
    const entry = listing[index], wanted = expected.get(entry.name), actual = hash.digest('hex');
    if (!wanted || bytes !== wanted.size || actual !== wanted.sha256) fail('C05_FIDELITY_FAILED');
    summary.update(JSON.stringify({ name: entry.name, size: bytes, sha256: actual }));
    index += 1; bytes = 0; hash = crypto.createHash('sha256');
  }
  return { write(chunk) {
    let offset = 0;
    while (offset < chunk.length) {
      const entry = listing[index]; if (!entry) fail('C05_FIDELITY_FAILED');
      const count = Math.min(chunk.length - offset, entry.size - bytes);
      if (count < 0) fail('C05_FIDELITY_FAILED');
      hash.update(chunk.subarray(offset, offset + count)); bytes += count; offset += count;
      if (bytes === entry.size) finishEntry();
    }
  }, finish() {
    while (index < listing.length && listing[index].size === 0) finishEntry();
    if (index !== listing.length || bytes !== 0 || index !== expected.size) fail('C05_FIDELITY_FAILED');
    return { verifiedEntries: index, framedSha256: summary.digest('hex') };
  } };
}

async function measurePhase(name, fn, records, now = process.hrtime.bigint) {
  const start = now(), controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BUDGETS.operationMs);
  let result, primary;
  try { result = await fn(controller.signal); }
  catch (error) { primary = safeFailure(error); }
  finally { clearTimeout(timer); }
  const elapsedMs = Number(now() - start) / 1e6;
  const exceeded = controller.signal.aborted || elapsedMs > BUDGETS.operationMs;
  const record = { name, elapsedMs, operationOutcome: primary?.code || 'completed',
    outcome: exceeded ? 'C05_RESOURCE_BUDGET' : primary?.code || 'completed' };
  records.push(record);
  if (exceeded) { const error = new C05ProbeError('C05_RESOURCE_BUDGET'); error.phase = record; throw error; }
  if (primary) { primary.phase = record; throw primary; }
  return result;
}

function readOwnedGroup(pgid) {
  try { process.kill(-pgid, 0); }
  catch (error) { if (error.code === 'ESRCH') return []; throw error; }
  const members = [];
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const directory = `/proc/${name}`;
      if (fs.statSync(directory).uid !== process.getuid()) continue;
      const stat = fs.readFileSync(`${directory}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
      if (Number(fields[2]) !== pgid) continue;
      if (Number(fields[3]) !== pgid) fail('C05_GROUP_UNCONFIRMED');
      members.push({ pid: Number(name), state: fields[0] });
    } catch (error) { if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error; }
  }
  return members;
}

async function settleOwnedGroup(pgid, { groupProbe = readOwnedGroup, killGroup = process.kill,
  groupPause = () => new Promise(resolve => setTimeout(resolve, 20)), now = () => Number(process.hrtime.bigint()) / 1e6 } = {}) {
  const deadline = now() + 5000; // Bounded termination grace, never a passing case-budget extension.
  let killed = false, stable = 0, hadLiveConsumers = false;
  while (now() <= deadline) {
    let members;
    try { members = groupProbe(pgid); } catch (_) { members = null; }
    if (members && members.every(member => ['Z', 'X'].includes(member.state))) {
      // Zombies have exited and closed their FDs; PID-1 reaping is not required
      // for filesystem quiescence. Require two observations, not leader close.
      if (++stable === 2) return { hadLiveConsumers };
    } else {
      stable = 0;
      if (members) {
        hadLiveConsumers = true;
        if (!killed) {
          killed = true;
          try { killGroup(-pgid, 'SIGKILL'); } catch (_) {}
        }
      }
    }
    await groupPause();
  }
  const error = new C05ProbeError('C05_GROUP_UNCONFIRMED'); error.groupQuiescent = false; throw error;
}

function runWorker({ id, artifactRoot, workspace, spawnImpl = spawn, killGroup = process.kill,
  groupProbe = readOwnedGroup, groupPause, groupNow, supervisedNow = process.hrtime.bigint }) {
  if (!CASE_IDS.includes(id)) return Promise.reject(new C05ProbeError('C05_INVALID_CASE'));
  preflight(workspace); privateDirectory(artifactRoot);
  return new Promise((resolve, reject) => {
    const started = supervisedNow();
    // Fixed script only; paths/mode remain positional data. Limit this NEW child,
    // never the host or invoking session. Native children inherit its FD ceiling.
    const args = ['-c', 'ulimit -n 64 || exit $?; exec "$@"', 'c05b-worker', process.execPath,
      '--max-old-space-size=128', require.resolve('./blue-whale-c05b-worker'), id, artifactRoot, workspace];
    const env = { PATH: '/usr/bin:/bin', HOME: workspace, TMPDIR: workspace, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TZ: 'Etc/UTC' };
    let child;
    try { child = spawnImpl('/bin/bash', args, { cwd: workspace, env, shell: false,
      detached: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] }); }
    catch (_) { reject(new C05ProbeError('C05_PROFILE_BLOCKED')); return; }
    let primary, result, messages = 0, leaderClosed = false, settling = false, finished = false;
    const stop = code => {
      if (finished) return;
      primary ||= new C05ProbeError(code);
      // The detached group contains only this owned worker and its native children.
      try { if (child.pid) killGroup(-child.pid, 'SIGKILL'); } catch (_) {}
      // Do not wait for close: a stuck leader may never emit it before Jest's
      // outer timeout. Bounded failure must reach the retained-root path first.
      void settle();
    };
    const timer = setTimeout(() => stop('C05_CASE_TIMEOUT'), BUDGETS.caseMs);
    child.stdout.on('data', () => stop('C05_UNEXPECTED_WORKER_OUTPUT'));
    child.stderr.on('data', () => stop('C05_UNEXPECTED_WORKER_OUTPUT'));
    child.on('message', message => {
      if (finished) return;
      if (++messages !== 1 || JSON.stringify(message).length > BUDGETS.ipcBytes || message?.id !== id) { stop('C05_INVALID_EVIDENCE'); return; }
      result = message;
    });
    child.once('error', () => stop('C05_PROFILE_BLOCKED'));
    child.once('close', (code, signal) => {
      if (finished) return;
      leaderClosed = true;
      if (code !== 0 || signal || !result || result.passed !== true) {
        primary ||= new C05ProbeError(/^C05_[A-Z_]+$/.test(result?.code) ? result.code : 'C05_WORKER_REJECTED');
        primary.measurements = result?.measurements;
      }
      void settle();
    });
    async function settle() {
      if (settling || finished) return;
      settling = true; clearTimeout(timer);
      try {
        if (child.pid) {
          const settled = await settleOwnedGroup(child.pid, { groupProbe, killGroup, groupPause, now: groupNow });
          if (settled.hadLiveConsumers) {
            primary ||= new C05ProbeError('C05_GROUP_SURVIVOR'); primary.orphanedConsumersTerminated = true;
          }
        }
      } catch (_) {
        primary ||= new C05ProbeError('C05_GROUP_UNCONFIRMED');
        primary.groupQuiescent = false; finished = true; reject(primary); return;
      }
      if (child.pid && !leaderClosed) {
        primary ||= new C05ProbeError('C05_GROUP_UNCONFIRMED');
        primary.groupQuiescent = false; finished = true; reject(primary); return;
      }
      const supervisedElapsedMs = Number(supervisedNow() - started) / 1e6;
      if (supervisedElapsedMs > BUDGETS.caseMs) {
        const exceeded = new C05ProbeError('C05_RESOURCE_BUDGET');
        exceeded.originalCode = primary?.code;
        exceeded.orphanedConsumersTerminated = primary?.orphanedConsumersTerminated === true;
        exceeded.measurements = { phase: { name: 'owned-group-supervision', elapsedMs: supervisedElapsedMs,
          operationOutcome: primary?.code || 'completed', outcome: 'C05_RESOURCE_BUDGET' } };
        primary = exceeded;
      }
      finished = true;
      if (primary) { primary.groupQuiescent = true; primary.supervisedElapsedMs = supervisedElapsedMs; reject(primary); return; }
      resolve({ ...result, ownedGroupQuiescent: true, supervisedElapsedMs });
    }
  });
}

module.exports = { MIB, BUDGETS, CASE_IDS, digest, splitPayload, caseShape, preflight,
  createGeneratedSources, framedSink, measurePhase, readOwnedGroup, settleOwnedGroup, runWorker };
