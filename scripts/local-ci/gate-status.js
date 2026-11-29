'use strict';

const fs = require('fs');
const path = require('path');
const { git } = require('./candidate-inputs');
const { bootId, processAlive, validateOwner, readPrivateJson } = require('./gate-receipt');
const { createDiagnosticEvidence } = require('./diagnostic-evidence');
const { readGateTimings, projectGateTimings } = require('./gate-timings');

const PHASES = new Set(['verifying', 'revoking', 'running', 'terminal']);
const TERMINAL = new Set(['passed', 'failed', 'reused', 'aborted']);
const ID = /^[a-zA-Z0-9_-]{1,64}$/;
const ABSENT = Symbol('absent gate record');
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const refused = () => ({ status: 'refused', run: null, lastPhase: 'unknown', terminal: false, ownerLiveness: 'unknown', cleanupUnknown: true });
const empty = () => ({ run: null, lastPhase: 'none', terminal: false, ownerLiveness: 'none', cleanupUnknown: false });

function attachRecurrence(status, cwd) {
  let evidence;
  try { evidence = require('./gate-recurrence').readGateRecurrence({ cwd }); }
  catch (_) { evidence = { status: 'unavailable' }; }
  // Opaque evidence is never serialized by programmatic status consumers.
  Object.defineProperty(status, 'recurrenceEvidence', { value: evidence });
  return status;
}

function safeDirectory(directory, io) {
  const stat = io.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o077) || io.realpathSync(directory) !== directory) throw new Error('Unsafe gate status directory.');
  for (let current = path.dirname(directory); ; current = path.dirname(current)) {
    const ancestor = io.lstatSync(current);
    // Git metadata is the existing operator-owned storage boundary. Its
    // ancestors need not be private artifact workspaces, but cannot redirect
    // these owner-checked private records through aliases or foreign owners.
    if (!ancestor.isDirectory() || ancestor.isSymbolicLink() || ![0, process.getuid()].includes(ancestor.uid)) throw new Error('Unsafe gate status ancestry.');
    if (current === path.dirname(current)) break;
  }
}
function optionalRecord(file, io) {
  try { io.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return ABSENT; throw error; }
  // The production reader preserves missing/unsafe distinctions. Injection is
  // filesystem-only, not a caller-provided status/acceptance record.
  if (io === fs) return readPrivateJson(file);
  let fd;
  try {
    fd = io.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const stat = io.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.size > 65536) throw new Error('Unsafe status record.');
    const bytes = io.readFileSync(fd);
    if (bytes.length !== stat.size || !Buffer.from(bytes.toString('utf8')).equals(bytes)) throw new Error('Invalid status record.');
    return JSON.parse(bytes.toString('utf8'));
  } finally { if (fd !== undefined) io.closeSync(fd); }
}
function runRecord(value) {
  if (value === ABSENT) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Malformed present run record.');
  const keys = ['version', 'runId', 'phase', 'status', 'startedAt', 'endedAt', 'terminal', 'owner', 'candidate', 'cleanupState'];
  if (Object.keys(value).sort().join(',') !== keys.sort().join(',') || value.version !== 1 || typeof value.runId !== 'string' || !ID.test(value.runId) || !PHASES.has(value.phase) ||
      !Number.isSafeInteger(value.startedAt) || value.startedAt < 0 ||
      !['clean', 'unknown', 'running'].includes(value.cleanupState)) throw new Error('Invalid run record.');
  if (!value.owner || Object.keys(value.owner).sort().join(',') !== 'bootId,pid,startTicks,token' ||
      !Number.isSafeInteger(value.owner.pid) || value.owner.pid < 2 || typeof value.owner.startTicks !== 'string' ||
      !/^(?:0|[1-9]\d{0,19})$/.test(value.owner.startTicks) || !UUID.test(value.owner.bootId) || !UUID.test(value.owner.token)) throw new Error('Incomplete run owner identity.');
  if (value.terminal === true) {
    if (value.phase !== 'terminal' || !TERMINAL.has(value.status) || !Number.isSafeInteger(value.endedAt) || value.endedAt < value.startedAt) throw new Error('Invalid terminal run record.');
  } else if (value.terminal !== false || value.status !== 'running' || value.phase === 'terminal' || value.endedAt !== null) throw new Error('Invalid active run record.');
  return value;
}

function gateStatus({ cwd = process.cwd(), currentBootId, fsImpl: io = fs } = {}) {
  try {
    const gitDir = path.resolve(git(cwd, ['rev-parse', '--absolute-git-dir']).trim());
    const directory = path.join(gitDir, 'ex02-full-gate');
    try { io.lstatSync(directory); } catch (error) {
      if (error.code === 'ENOENT') {
        const status = empty();
        const timings = readGateTimings({ gitDir, fsImpl: io });
        if (timings !== null) status.timings = projectGateTimings(timings);
        return attachRecurrence(status, cwd);
      }
      throw error;
    }
    safeDirectory(directory, io);
    let run = runRecord(optionalRecord(path.join(directory, 'run.json'), io));
    const receipt = optionalRecord(path.join(directory, 'current.json'), io);
    const lock = path.join(directory, 'lock');
    let owner = null, ownerLiveness = 'none';
    try {
      io.lstatSync(lock); safeDirectory(lock, io);
      if (io.existsSync(path.join(lock, 'reclaim'))) return refused();
      owner = validateOwner(optionalRecord(path.join(lock, 'owner.json'), io));
      ownerLiveness = owner.bootId !== (currentBootId || bootId()) || !processAlive(owner) ? 'dead' : 'alive';
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (owner && (!run || run.owner.token !== owner.token)) run = null;
    const terminal = !owner && run?.terminal === true;
    const runFields = ['runId', 'phase', 'status', 'startedAt', 'endedAt', 'terminal'];
    if (run?.cleanupState === 'running') runFields.push('cleanupState');
    const status = { run: run ? Object.fromEntries(runFields.map(key => [key, run[key]])) : null,
      lastPhase: owner?.phase || run?.phase || 'none', terminal,
      ownerLiveness, cleanupUnknown: owner ? ownerLiveness !== 'alive' || owner.consumers.length > 0 || !run || run.cleanupState === 'unknown'
        : Boolean(run && (!terminal || run.cleanupState !== 'clean')) };
    if (receipt !== ABSENT) {
      if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) || receipt.version !== 1 || receipt.status !== 'passed' || typeof receipt.runId !== 'string' || !ID.test(receipt.runId) ||
          !Number.isSafeInteger(receipt.startedAt) || receipt.startedAt < 0 || !Number.isSafeInteger(receipt.endedAt) || receipt.endedAt < receipt.startedAt) throw new Error('Invalid receipt observation.');
      status.receipt = { runId: receipt.runId, status: 'passed', startedAt: receipt.startedAt, endedAt: receipt.endedAt };
    }
    const candidateBound = run?.candidate && Object.keys(run.candidate).sort().join(',') === 'candidateTree,fingerprint' &&
      /^[a-f0-9]{64}$/.test(run.candidate.fingerprint || '') && /^[a-f0-9]{40,64}$/.test(run.candidate.candidateTree || '');
    if (run?.terminal === true && ['failed', 'aborted'].includes(run.status) && candidateBound) {
      try {
        const evidence = createDiagnosticEvidence({ directory: path.join(path.dirname(directory), 'ex02-diagnostic-evidence'), createIfMissing: false });
        const summary = evidence.read().current;
        if (summary?.runId === run.runId && summary.candidate?.fingerprint === run.candidate.fingerprint &&
            summary.candidate?.candidateTree === run.candidate.candidateTree) {
          status.failureSummary = {
            version: summary.version,
            runId: summary.runId,
            candidate: { fingerprint: summary.candidate.fingerprint, candidateTree: summary.candidate.candidateTree },
            outcome: summary.outcome,
            failedCount: summary.failedCount,
            notStartedCount: summary.notStartedCount,
            failed: summary.failed.map(item => ({ id: item.id, status: item.status, exitCode: item.exitCode, signal: item.signal, durationMs: item.durationMs })),
            notStarted: [...summary.notStarted],
            artifactIds: [...summary.artifactIds],
            cleanupCertain: summary.cleanupCertain,
            ...(summary.diagnostic ? { diagnostic: summary.diagnostic } : {})
          };
        }
      } catch (_) { /* A historical or unsafe diagnostic never changes gate status. */ }
    }
    const timings = readGateTimings({ gitDir, fsImpl: io });
    if (timings !== null) status.timings = projectGateTimings(timings);
    return attachRecurrence(status, cwd);
  } catch (_) { return refused(); }
}

module.exports = { gateStatus, readGateStatus: gateStatus };
