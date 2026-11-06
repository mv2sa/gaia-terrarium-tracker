'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { phaseBudgetPolicy } = require('./blue-whale-c06b-profile-budgets');

const FILE_NAME = '.c06b-phase-metrics.json';
const TEMP_PREFIX = '.c06b-phase-metrics-';
const MAX_BYTES = 64 * 1024;
const CASE_IDS = new Set(['baseline', 'pattern-1mib', 'pattern-50mib', 'pattern-512mib', 'entries-5000', 'native-lifecycle']);
const PHASE_NAME = /^[a-z0-9:-]{1,100}$/;
const OUTCOME = /^(?:completed|C05_[A-Z0-9_]+|C06B_[A-Z0-9_]+|RESTORE_[A-Z0-9_]+)$/;

function numeric(value) { return typeof value === 'number' && Number.isFinite(value) ? value : 0; }
function phaseName(value) { return typeof value === 'string' && PHASE_NAME.test(value) ? value : 'other'; }
function outcomeCode(value) { return typeof value === 'string' && OUTCOME.test(value) ? value : 'other'; }

function privateDirectory(fsImpl, directory) {
  try {
    if (typeof directory !== 'string' || !path.isAbsolute(directory) || path.resolve(directory) !== directory) return null;
    const stat = fsImpl.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() ||
        (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
        (stat.mode & 0o077) !== 0 || fsImpl.realpathSync(directory) !== directory) return null;
    return { dev: stat.dev, ino: stat.ino };
  } catch (_) { return null; }
}

function stableDirectory(fsImpl, directory, identity) {
  const stat = privateDirectory(fsImpl, directory);
  return Boolean(stat && identity && stat.dev === identity.dev && stat.ino === identity.ino);
}

function projectPhase(row) {
  if (!row || typeof row !== 'object') return null;
  const name = phaseName(row.name);
  return {
    name,
    elapsedMs: numeric(row.elapsedMs),
    limitMs: numeric(row.limitMs),
    budgetMs: numeric(row.budgetMs),
    operationOutcome: outcomeCode(row.operationOutcome),
    outcome: outcomeCode(row.outcome),
    ...(Number.isSafeInteger(row.childExitCode) ? { childExitCode: row.childExitCode } : {})
  };
}

function projectIoPhase(name, metrics) {
  const stages = metrics && typeof metrics === 'object' ? metrics.stages || {} : {};
  const opening = stages.datasetOpening || {};
  const use = stages.verifiedSourceUse || {};
  return {
    phase: phaseName(name),
    openingCalls: numeric(metrics?.openingCalls),
    openingSuccess: numeric(metrics?.openingSuccess),
    openingFailure: numeric(metrics?.openingFailure),
    authenticatedEntries: numeric(metrics?.authenticatedEntries),
    openElapsedMs: numeric(metrics?.openElapsedMs),
    openingFsyncCalls: numeric(opening.fsyncCalls),
    openingFsyncTotalMs: numeric(opening.fsyncTotalMs),
    openingFsyncMaxMs: numeric(opening.fsyncMaxMs),
    verifiedFsyncCalls: numeric(use.fsyncCalls),
    verifiedFsyncTotalMs: numeric(use.fsyncTotalMs),
    verifiedFsyncMaxMs: numeric(use.fsyncMaxMs)
  };
}

function projectApplyRole(metrics) {
  return {
    calls: numeric(metrics?.calls),
    completed: numeric(metrics?.completed),
    failed: numeric(metrics?.failed),
    inFlight: numeric(metrics?.inFlight),
    totalMs: numeric(metrics?.totalMs),
    maxMs: numeric(metrics?.maxMs)
  };
}

function projectApplyCosts(report) {
  const phases = report?.phases && typeof report.phases === 'object' ? report.phases : {};
  return {
    phases: Object.entries(phases).slice(-16).map(([name, roles]) => ({
      phase: phaseName(name),
      journalPublication: projectApplyRole(roles?.journalPublication),
      atomicPublication: projectApplyRole(roles?.atomicPublication)
    })),
    scope: 'wrapper call counts and wall time only; not physical I/O'
  };
}

function projectApplyCostEvent(event) {
  if (!event || typeof event !== 'object') return undefined;
  const role = event.role === 'journalPublication' || event.role === 'atomicPublication' ? event.role : 'other';
  const transition = event.transition === 'start' || event.transition === 'progress' ? event.transition : 'other';
  return {
    phase: phaseName(event.phase),
    role,
    transition,
    failed: event.failed === true,
    metrics: projectApplyRole(event.metrics)
  };
}

function projectProgress(input) {
  const phaseRows = Array.isArray(input.phases) ? input.phases.slice(-16).map(projectPhase).filter(Boolean) : [];
  const ioPhases = input.ioDiagnostics?.phases && typeof input.ioDiagnostics.phases === 'object'
    ? Object.entries(input.ioDiagnostics.phases).slice(-16).map(([name, value]) => projectIoPhase(name, value))
    : [];
  const checkpoints = Array.isArray(input.memoryDiagnostics?.checkpoints)
    ? input.memoryDiagnostics.checkpoints.slice(-4).map(row => ({
      stage: phaseName(row?.stage),
      rss: numeric(row?.rss),
      heapUsed: numeric(row?.heapUsed),
      heapTotal: numeric(row?.heapTotal),
      external: numeric(row?.external),
      arrayBuffers: numeric(row?.arrayBuffers),
      maxRssBytes: numeric(row?.maxRssBytes)
    }))
    : [];
  return {
    schemaVersion: 1,
    caseId: CASE_IDS.has(input.caseId) ? input.caseId : 'other',
    currentPhase: phaseName(input.currentPhase),
    transition: ['start', 'settled', 'progress'].includes(input.transition) ? input.transition : 'other',
    currentLimitMs: numeric(input.limitMs),
    currentBudgetMs: numeric(input.budgetMs),
    phaseBudgetPolicy: phaseBudgetPolicy(),
    peakNodeRssBytes: numeric(input.peakNodeRssBytes),
    peakFdSample: numeric(input.peakFdSample),
    phases: phaseRows,
    ioPhases,
    memoryCheckpoints: checkpoints,
    applyCosts: projectApplyCosts(input.applyCosts),
    ...(projectApplyCostEvent(input.applyCostEvent) ? { applyCostEvent: projectApplyCostEvent(input.applyCostEvent) } : {}),
    advisoryOnly: true,
    scope: 'advisory phase progress only; no fsync or qualification claim'
  };
}

function createPhaseProgress(workspace, caseId, fsImpl = fs) {
  const directoryIdentity = privateDirectory(fsImpl, workspace);
  const outputPath = path.join(workspace, FILE_NAME);
  let sequence = 0;

  function write(input = {}) {
    let fd;
    let temporary;
    let ownedIdentity;
    let fdCloseKnown = true;
    try {
      if (!directoryIdentity || !stableDirectory(fsImpl, workspace, directoryIdentity)) return false;
      const report = projectProgress({ ...input, caseId });
      const bytes = Buffer.from(JSON.stringify(report), 'utf8');
      if (bytes.length > MAX_BYTES) return false;
      sequence += 1;
      temporary = path.join(workspace, `${TEMP_PREFIX}${process.pid}-${sequence}.tmp`);
      const flags = fsImpl.constants.O_WRONLY | fsImpl.constants.O_CREAT | fsImpl.constants.O_EXCL |
        (fsImpl.constants.O_NOFOLLOW || 0);
      fd = fsImpl.openSync(temporary, flags, 0o600);
      const opened = fsImpl.fstatSync(fd);
      ownedIdentity = { dev: opened.dev, ino: opened.ino };
      if (!opened.isFile() || opened.isSymbolicLink() || opened.nlink !== 1 ||
          (typeof process.getuid === 'function' && opened.uid !== process.getuid()) ||
          (opened.mode & 0o777) !== 0o600) return false;
      fsImpl.writeFileSync(fd, bytes);
      const written = fsImpl.fstatSync(fd);
      if (written.dev !== ownedIdentity.dev || written.ino !== ownedIdentity.ino ||
          written.size !== bytes.length || (written.mode & 0o777) !== 0o600) return false;
      const closing = fd;
      fd = undefined;
      try { fsImpl.closeSync(closing); }
      catch (_) { fdCloseKnown = false; return false; }
      const pathStat = fsImpl.lstatSync(temporary);
      if (!pathStat.isFile() || pathStat.isSymbolicLink() || pathStat.nlink !== 1 ||
          pathStat.dev !== ownedIdentity.dev || pathStat.ino !== ownedIdentity.ino ||
          pathStat.size !== bytes.length || (pathStat.mode & 0o777) !== 0o600 ||
          !stableDirectory(fsImpl, workspace, directoryIdentity)) return false;
      fsImpl.renameSync(temporary, outputPath);
      return true;
    } catch (_) {
      // The phase metric is advisory: diagnostics must never alter the worker outcome.
      return false;
    } finally {
      if (fd !== undefined) {
        const closing = fd;
        fd = undefined;
        try { fsImpl.closeSync(closing); } catch (_) { fdCloseKnown = false; }
      }
      if (temporary && ownedIdentity && fdCloseKnown && stableDirectory(fsImpl, workspace, directoryIdentity)) {
        try {
          const current = fsImpl.lstatSync(temporary);
          if (current.isFile() && !current.isSymbolicLink() && current.nlink === 1 &&
              current.dev === ownedIdentity.dev && current.ino === ownedIdentity.ino) fsImpl.unlinkSync(temporary);
        } catch (_) {}
      }
    }
  }

  return { write };
}

module.exports = { createPhaseProgress };
