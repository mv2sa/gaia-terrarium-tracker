'use strict';

const fs = require('fs');
const path = require('path');
const { writeFileAtomicDurable, fsyncDirectory } = require('../../../lib/atomic-write');
const { trustedDirectory, readPrivateRegularFile } = require('../../delivery/admin-store-private');
const { withSourceDirectoryLock } = require('../../delivery/source-native-directory-lock');
const { createAdmissionStore } = require('../ae02/store');
const s = require('./state');

function present(name) {
  try { fs.lstatSync(name); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}
function request(state, id) {
  if (typeof id !== 'string' || !s.ID.test(id)) s.fail('ID_INVALID');
  const found = state?.requests.find(r => r.id === id);
  if (!found) s.fail('REQUEST_NOT_FOUND');
  return found;
}
function resultFor(outcome, observedRemoteMaster = null) {
  return { outcome, nativeRunId: null, reused: false, cleanup: 'not-started',
    deliveryAuthoritative: false, liveBaseMatchedAtEnd: null, observedRemoteMaster,
    toolsetPrepared: false, toolsetPartial: false, drift: [] };
}
function expire(r, time) {
  r.phase = 'expired'; r.terminalAt = time.wall; r.reason = 'deadline'; r.result = resultFor('expired');
}
function sameWorker(a, b) {
  return a && b && a.pid === b.pid && a.startTicks === b.startTicks && a.bootId === b.bootId;
}
function block(r, reason, time) {
  return { requestId: r.id, reason, sinceAt: time.wall, worker: r.worker, checkout: r.checkout };
}
function createQueueStore({ cwd, clock = s.now, commonDir, inspectAdmission } = {}) {
  let common, commonStat;
  try {
    common = commonDir === undefined ? path.dirname(createAdmissionStore({ cwd }).directory) : commonDir;
    if (!path.isAbsolute(common) || fs.realpathSync(common) !== common) s.fail('PATH_INVALID');
    commonStat = trustedDirectory(common);
    if (commonStat.uid !== process.getuid()) s.fail('PATH_INVALID');
  } catch (_) { s.fail('PATH_INVALID'); }
  const directory = path.join(common, 'gaia-ci-queue-v1'), file = path.join(directory, 'state.json');
  const cutoverFile = path.join(directory, 'readable-ids-cutover.json');
  const anchor = path.join(common, 'gaia-ci-queue-v1-anchor'), bindingFile = path.join(anchor, 'binding.json');
  const commonIdentity = { device: commonStat.dev, inode: commonStat.ino };
  const admissionCheck = () => (inspectAdmission || require('../resource-readiness').inspectHeavyRunAdmission)();
  let observedDirectory = null;

  function hasReadableIdsCutover(dirStat) {
    if (!dirStat || !present(cutoverFile)) return false;
    let marker;
    try { marker = JSON.parse(readPrivateRegularFile(cutoverFile, { maxBytes: 1024 }).text); }
    catch (_) { s.fail('STATE_INVALID'); }
    if (!marker || typeof marker !== 'object' || Array.isArray(marker) ||
        Object.keys(marker).sort().join(',') !== 'enabledAt,scope,version' ||
        marker.version !== 1 || !Number.isSafeInteger(marker.enabledAt) || marker.enabledAt < 0 ||
        !marker.scope || typeof marker.scope !== 'object' || Array.isArray(marker.scope) ||
        Object.keys(marker.scope).sort().join(',') !== 'device,inode' ||
        marker.scope.device !== dirStat.dev || marker.scope.inode !== dirStat.ino) s.fail('STATE_INVALID');
    return true;
  }
  function writeCutover(dirStat, time) {
    writeFileAtomicDurable(fs, cutoverFile, JSON.stringify({
      version: 1, enabledAt: time.wall, scope: { device: dirStat.dev, inode: dirStat.ino }
    }));
  }

  function readSnapshot() {
    const exists = present(directory), anchored = present(anchor);
    const dirStat = exists ? trustedDirectory(directory, { privateMode: true }) : null;
    if (!exists && observedDirectory) s.fail('PATH_CHANGED');
    const hasState = exists && present(file);
    if (anchored !== hasState) s.fail('STATE_INCOMPLETE');
    if (!anchored) return { state: null, time: s.sample(clock), dirStat };
    trustedDirectory(anchor, { privateMode: true });
    const binding = JSON.parse(readPrivateRegularFile(bindingFile, { maxBytes: 1024 }).text);
    if (!binding || Object.keys(binding).sort().join(',') !== 'device,inode,version' ||
        binding.version !== 1 || !Number.isSafeInteger(binding.device) || !Number.isSafeInteger(binding.inode)) s.fail('STATE_INVALID');
    if (binding.device !== dirStat.dev || binding.inode !== dirStat.ino) s.fail('PATH_CHANGED');
    const identity = `${dirStat.dev}:${dirStat.ino}`;
    if (observedDirectory && observedDirectory !== identity) s.fail('PATH_CHANGED');
    observedDirectory = identity;
    const state = JSON.parse(readPrivateRegularFile(file, { maxBytes: s.STATE_MAX_BYTES }).text);
    const time = s.sample(clock);
    s.validateState(state, time, { allowDifferentBoot: true });
    if (state.scope.device !== dirStat.dev || state.scope.inode !== dirStat.ino) s.fail('PATH_CHANGED');
    return { state, time, dirStat };
  }
  function fence(state, time) {
    if (state.boot === time.boot) return false;
    const active = state.requests.find(r => s.ACTIVE_EXEC.has(r.phase));
    const fenced = s.fenceReboot(state, time);
    if (state.blocked || fenced.hadActiveRun) {
      const admission = admissionCheck();
      if (admission.status === 'clear' && admission.lease === 'none') state.blocked = null;
      else if (!state.blocked) state.blocked = block(active, 'reboot-lease-present', time);
    }
    return true;
  }
  function initialize(dirStat) {
    fs.mkdirSync(anchor, { mode: 0o700 });
    fsyncDirectory(fs, common);
    trustedDirectory(anchor, { privateMode: true });
    writeFileAtomicDurable(fs, bindingFile, JSON.stringify({ version: 1, device: dirStat.dev, inode: dirStat.ino }));
  }
  function tx(action, { allowInitialize = false } = {}) {
    return withSourceDirectoryLock(common, () => {
      const snapshot = readSnapshot(), time = snapshot.time;
      let { state, dirStat } = snapshot;
      const initializing = !state;
      if (!state) {
        if (!allowInitialize) s.fail('REQUEST_NOT_FOUND');
        if (!dirStat) {
          fs.mkdirSync(directory, { mode: 0o700 }); fsyncDirectory(fs, common);
          dirStat = trustedDirectory(directory, { privateMode: true });
        }
        observedDirectory = `${dirStat.dev}:${dirStat.ino}`;
        state = { version: 1, boot: time.boot, monotonic: time.monotonic, wall: time.wall, next: 1,
          scope: { device: dirStat.dev, inode: dirStat.ino }, blocked: null, requests: [] };
      }
      const dirty = fence(state, time);
      const result = action(state, time, { dirStat, initializing });
      if (result.write || dirty) {
        s.validateState(state, time);
        state.monotonic = time.monotonic; state.wall = time.wall;
        const data = JSON.stringify(state);
        if (Buffer.byteLength(data) > s.STATE_MAX_BYTES) s.fail('STATE_LIMIT');
        if (initializing) initialize(dirStat);
        if (result.enableCutover) writeCutover(dirStat, time);
        writeFileAtomicDurable(fs, file, data);
      } else if (result.enableCutover) {
        writeCutover(dirStat, time);
      }
      return result.value;
    }, { expected: commonIdentity });
  }
  function view() {
    let snapshot;
    for (let attempt = 0; attempt < 5; attempt++) {
      try { snapshot = readSnapshot(); break; }
      catch (error) {
        const retryable = error.code === 'ENOENT' ||
          ['Administrative file pathname changed during read.', 'Administrative file changed while opening.', 'Administrative file changed while reading.',
            'Administrative file changed during read.'].includes(error.message);
        if (!retryable || attempt === 4) throw error;
      }
    }
    if (snapshot.state) fence(snapshot.state, snapshot.time);
    return snapshot;
  }
  function status(id) {
    if (id !== undefined && (typeof id !== 'string' || !s.ID.test(id))) s.fail('ID_INVALID');
    const { state, time } = view();
    if (id !== undefined) request(state, id);
    return s.projection(state || { version: 1, boot: time.boot, monotonic: time.monotonic, wall: time.wall,
      next: 1, scope: { device: 0, inode: 1 }, blocked: null, requests: [] }, id);
  }
  function getRequest(id) {
    const { state } = view();
    return structuredClone(request(state, id));
  }
  function readableIdsEnabled() {
    const { dirStat } = view();
    return hasReadableIdsCutover(dirStat);
  }
  function enableReadableIds({ beforeCommit } = {}) {
    return tx((state, time, { dirStat, initializing }) => {
      if (hasReadableIdsCutover(dirStat)) {
        return { write: false, value: { alreadyEnabled: true, enabled: true, state: s.projection(state) } };
      }
      const pendingRuns = state.requests.filter(r => !s.TERMINAL.has(r.phase)).length;
      const pendingDequeues = state.requests.filter(r => r.dequeue === 'pending').length;
      if (pendingRuns > 0 || pendingDequeues > 0 || state.blocked) s.fail('READABLE_IDS_CUTOVER_REFUSED');
      if (typeof beforeCommit === 'function') {
        beforeCommit({ state: s.projection(state), dirStat, time });
      }
      return { write: initializing, enableCutover: true, value: { alreadyEnabled: false, enabled: true, state: s.projection(state) } };
    }, { allowInitialize: true });
  }
  function reserve(spec) {
    const { id, fallbackId = null, kind, checkout, label = null, baseMode = 'live-master', expectedBase, force = true,
      designReviewed = false, toolset = null, sourcePin, candidatePin = null,
      maxWaitMs = s.DEFAULT_MAX_WAIT_MS, runtimeMs = s.DEFAULT_RUNTIME_MS, allowWhileBlocked = false } = spec;
    if (typeof id !== 'string' || !s.ID.test(id)) s.fail('ID_INVALID');
    if (fallbackId !== null && (typeof fallbackId !== 'string' || !s.LEGACY_ID.test(fallbackId))) s.fail('ID_INVALID');
    if (!Number.isSafeInteger(maxWaitMs) || maxWaitMs < s.MIN_MAX_WAIT_MS || maxWaitMs > s.MAX_MAX_WAIT_MS ||
        !Number.isSafeInteger(runtimeMs) || runtimeMs < s.MIN_RUNTIME_MS || runtimeMs > s.MAX_RUNTIME_MS) s.fail('SPEC_INVALID');
    return tx((state, time, { dirStat, initializing }) => {
      if (state.blocked && !allowWhileBlocked) s.fail('QUEUE_BLOCKED');
      const cutoverActive = hasReadableIdsCutover(dirStat);
      const freshEmptyStore = initializing || (state.requests.length === 0 && state.next === 1);
      const hasPendingLegacy = state.requests.some(r => (!s.TERMINAL.has(r.phase) || r.dequeue === 'pending') && s.LEGACY_ID.test(r.id)) ||
        Boolean(state.blocked && s.LEGACY_ID.test(state.blocked.requestId));
      let chosenId = id;
      if (!s.LEGACY_ID.test(id) && (hasPendingLegacy || (!cutoverActive && !freshEmptyStore))) {
        if (!fallbackId) s.fail(hasPendingLegacy ? 'LEGACY_RUN_ACTIVE' : 'READABLE_IDS_NOT_ENABLED');
        chosenId = fallbackId;
      }
      if (state.requests.some(r => r.id === chosenId)) s.fail('ID_EXISTS');
      if (state.requests.some(r => r.phase === 'submitting')) s.fail('SUBMISSION_UNRESOLVED');
      s.prune(state, time);
      if (state.requests.length >= s.LIMIT || state.next >= Number.MAX_SAFE_INTEGER) s.fail('STATE_LIMIT');
      state.requests.push({ id: chosenId, sequence: state.next++, kind, checkout, label, baseMode, expectedBase, force,
        designReviewed, toolset, sourcePin, candidatePin, phase: 'submitting', consumed: false,
        createdAt: time.wall, createdMono: time.monotonic, deadlineAt: time.wall + maxWaitMs,
        deadlineMono: time.monotonic + maxWaitMs, runtimeMs, boot: time.boot, claimedAt: null,
        worker: null, stopRequestedAt: null, dequeue: null, terminalAt: null, reason: null, result: null });
      const pendingCount = state.requests.filter(r => !s.TERMINAL.has(r.phase)).length;
      if (Buffer.byteLength(JSON.stringify(state)) + pendingCount * s.PER_PENDING_HEADROOM_BYTES +
          s.BASE_RESERVE_HEADROOM_BYTES > s.STATE_MAX_BYTES) s.fail('STATE_LIMIT');
      const enableCutover = !cutoverActive && freshEmptyStore && !s.LEGACY_ID.test(chosenId);
      return { write: true, enableCutover, value: s.projection(state, chosenId) };
    }, { allowInitialize: true });
  }
  function change(id, action) {
    return tx((state, time) => {
      const r = request(state, id);
      action(r, state, time);
      return { write: true, value: s.projection(state, id) };
    });
  }
  function confirm(id) {
    return change(id, r => { if (r.phase !== 'submitting') s.fail('INVALID_TRANSITION'); r.phase = 'queued'; });
  }
  function cancel(id, { reason = 'cancelled', observedRemoteMaster = null } = {}) {
    return change(id, (r, state, time) => {
      if (!['submitting', 'queued'].includes(r.phase)) s.fail('INVALID_TRANSITION');
      r.phase = reason === 'stale-base' ? 'stale-base' : 'cancelled';
      r.terminalAt = time.wall; r.reason = reason; r.dequeue = 'pending';
      r.result = resultFor(r.phase, observedRemoteMaster);
    });
  }
  function noteDequeue(id, statusValue) {
    return change(id, r => {
      if (!['cancelled', 'stale-base'].includes(r.phase) || !['confirmed', 'unknown'].includes(statusValue)) s.fail('INVALID_TRANSITION');
      r.dequeue = statusValue;
    });
  }
  function requestStop(id) {
    return change(id, (r, state, time) => {
      if (!s.ACTIVE_EXEC.has(r.phase)) s.fail('INVALID_TRANSITION');
      r.stopRequestedAt = r.stopRequestedAt ?? time.wall;
    });
  }
  function beginExecution(id, { phase = 'running', worker, candidatePin = null } = {}) {
    if (!s.ACTIVE_EXEC.has(phase) || worker == null) s.fail('INVALID_TRANSITION');
    s.validateWorkerIdentity(worker);
    return tx((state, time) => {
      const r = request(state, id);
      if (state.blocked) return { write: false, value: { ok: false, status: 'blocked', blocked: state.blocked } };
      if (r.consumed || r.phase !== 'queued' || r.boot !== time.boot) {
        return { write: false, value: { ok: false, status: 'not-eligible', phase: r.phase, consumed: r.consumed } };
      }
      let expiredAny = false;
      for (const earlier of state.requests) {
        if (earlier.sequence < r.sequence && earlier.phase === 'queued' && time.monotonic >= earlier.deadlineMono) {
          expire(earlier, time); expiredAny = true;
        }
      }
      if (state.requests.some(item => (item.sequence < r.sequence && !s.TERMINAL.has(item.phase)) ||
          (item !== r && s.ACTIVE_EXEC.has(item.phase)))) return { write: expiredAny, value: { ok: false, status: 'fifo-blocked' } };
      if (time.monotonic >= r.deadlineMono) {
        expire(r, time); return { write: true, value: { ok: false, status: 'expired' } };
      }
      r.consumed = true; r.phase = phase; r.claimedAt = time.wall; r.worker = { ...worker };
      if (candidatePin !== null) r.candidatePin = candidatePin;
      return { write: true, value: { ok: true, status: 'claimed', request: structuredClone(r) } };
    });
  }
  function updateExecution(id, { phase, worker, candidatePin = null } = {}) {
    if (worker == null) s.fail('INVALID_TRANSITION');
    s.validateWorkerIdentity(worker);
    return tx(state => {
      const r = request(state, id);
      if (r.phase !== 'preparing-toolset' || phase !== 'running' || !r.consumed || !sameWorker(r.worker, worker)) s.fail('INVALID_TRANSITION');
      r.phase = 'running'; if (candidatePin !== null) r.candidatePin = candidatePin;
      return { write: true, value: structuredClone(r) };
    });
  }
  function finishExecution(id, { phase, reason = null, result, expectedPhase, worker = null, blockQueue = false } = {}) {
    if (!s.TERMINAL.has(phase) || result == null) s.fail('INVALID_TRANSITION');
    s.validateResult(result);
    return change(id, (r, state, time) => {
      if (s.TERMINAL.has(r.phase) || (expectedPhase !== undefined && r.phase !== expectedPhase) ||
          (s.ACTIVE_EXEC.has(r.phase) && !sameWorker(r.worker, worker)) ||
          (worker !== null && r.worker !== null && !sameWorker(r.worker, worker))) s.fail('INVALID_TRANSITION');
      if (phase === 'completed' && r.stopRequestedAt !== null) s.fail('STOP_REQUESTED');
      r.phase = phase; r.terminalAt = time.wall; r.reason = reason; r.result = result;
      if (blockQueue) state.blocked = block(r, reason || 'cleanup-unknown', time);
    });
  }
  function markBlockedOnCrash(id, { reason = 'worker-crashed' } = {}) {
    return change(id, (r, state, time) => {
      if (!s.ACTIVE_EXEC.has(r.phase) || r.worker === null) s.fail('INVALID_TRANSITION');
      state.blocked = block(r, reason, time);
    });
  }
  function applyReconcile(id, { reason = 'operator-reconciled', result, beforeCommit } = {}) {
    s.validateResult(result);
    return change(id, (r, state, time) => {
      if (state.blocked?.requestId !== id && !s.ACTIVE_EXEC.has(r.phase)) s.fail('INVALID_TRANSITION');
      if (typeof beforeCommit === 'function') beforeCommit({
        request: structuredClone(r), state: { boot: state.boot, blocked: structuredClone(state.blocked) }, time
      });
      r.phase = 'aborted-crashed'; r.consumed = true; r.terminalAt = time.wall;
      r.reason = reason; r.result = result; state.blocked = null;
    });
  }
  return Object.freeze({ directory, commonDir: common, status, getRequest, readableIdsEnabled, enableReadableIds,
    reserve, confirm, cancel, noteDequeue, requestStop, beginExecution, updateExecution, finishExecution,
    markBlockedOnCrash, applyReconcile });
}
module.exports = { createQueueStore };
