'use strict';

const MAX_PHASES = 16;
const PHASE_PATTERN = /^[a-z0-9:-]{1,100}$/;

function safeTime(now) {
  try {
    const value = now();
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
  } catch (_) { return 0; }
}

function safePhase(currentPhase) {
  try {
    const value = currentPhase();
    return typeof value === 'string' && PHASE_PATTERN.test(value) ? value : 'other';
  } catch (_) { return 'other'; }
}

function emptyRole() {
  return { calls: 0, completed: 0, failed: 0, inFlight: 0, totalMs: 0, maxMs: 0, settledCalls: 0 };
}

function copyRole(role) {
  return {
    calls: role.calls,
    completed: role.completed,
    failed: role.failed,
    inFlight: role.inFlight,
    totalMs: role.totalMs,
    maxMs: role.maxMs
  };
}

function installApplyCostObservation({ jobsModule, atomicModule, currentPhase = () => 'other', now = () => Number(process.hrtime.bigint()) / 1e6,
  onProgress = () => {} } = {}) {
  if (!jobsModule || typeof jobsModule.writeRestoreJobRecord !== 'function' ||
      !atomicModule || typeof atomicModule.writeFileAtomicFromStream !== 'function') {
    throw new TypeError('Restore job and atomic-write modules must expose their publication functions.');
  }

  const originalJournal = jobsModule.writeRestoreJobRecord;
  const originalAtomic = atomicModule.writeFileAtomicFromStream;
  const phases = new Map();
  const namedPhases = new Set();
  let restored = false;

  function getRole(requestedPhase, roleName) {
    let phaseName = requestedPhase;
    let phase = phases.get(phaseName);
    if (!phase && phaseName !== 'other' && namedPhases.size >= MAX_PHASES) phaseName = 'other';
    if (!phase) phase = phases.get(phaseName);
    if (!phase) {
      phase = { journalPublication: emptyRole(), atomicPublication: emptyRole() };
      phases.set(phaseName, phase);
    }
    if (phaseName !== 'other') namedPhases.add(phaseName);
    return { phaseName, role: phase[roleName] };
  }

  function notify(phase, roleName, transition, failed, role) {
    try {
      onProgress(Object.freeze({
        phase,
        role: roleName,
        transition,
        failed,
        metrics: Object.freeze(copyRole(role))
      }));
    } catch (_) {}
  }

  function begin(roleName) {
    const { phaseName, role } = getRole(safePhase(currentPhase), roleName);
    const firstCall = role.calls === 0;
    role.calls++;
    role.inFlight++;
    if (firstCall) notify(phaseName, roleName, 'start', false, role);
    return { phase: phaseName, roleName, role, startMs: safeTime(now) };
  }

  function finish(call, failed) {
    const elapsed = Math.max(0, safeTime(now) - call.startMs);
    const { role, phase, roleName } = call;
    role.inFlight--;
    role.settledCalls++;
    if (failed) role.failed++;
    else role.completed++;
    role.totalMs += elapsed;
    role.maxMs = Math.max(role.maxMs, elapsed);
    if (failed || role.settledCalls % 64 === 0) {
      notify(phase, roleName, 'progress', failed, role);
    }
  }

  const observedJournal = function observedWriteRestoreJobRecord(...args) {
    const call = begin('journalPublication');
    let failed = false;
    try { return originalJournal.apply(this, args); }
    catch (error) { failed = true; throw error; }
    finally { finish(call, failed); }
  };

  const observedAtomic = async function observedWriteFileAtomicFromStream(...args) {
    const call = begin('atomicPublication');
    let failed = false;
    try { return await originalAtomic.apply(this, args); }
    catch (error) { failed = true; throw error; }
    finally { finish(call, failed); }
  };

  jobsModule.writeRestoreJobRecord = observedJournal;
  atomicModule.writeFileAtomicFromStream = observedAtomic;

  return {
    report() {
      const copied = {};
      for (const [phase, roles] of phases) {
        copied[phase] = {
          journalPublication: copyRole(roles.journalPublication),
          atomicPublication: copyRole(roles.atomicPublication)
        };
      }
      return {
        phases: copied,
        scope: 'Observed wrapper wall time and call counts only; not a physical-I/O or allocation measurement.'
      };
    },
    restore() {
      if (restored) return;
      restored = true;
      if (jobsModule.writeRestoreJobRecord === observedJournal) jobsModule.writeRestoreJobRecord = originalJournal;
      if (atomicModule.writeFileAtomicFromStream === observedAtomic) atomicModule.writeFileAtomicFromStream = originalAtomic;
    }
  };
}

module.exports = { installApplyCostObservation };
