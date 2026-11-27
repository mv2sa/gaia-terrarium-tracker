'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { writeFileAtomicDurable, fsyncDirectory } = require('../../../lib/atomic-write');
const { trustedDirectory, readPrivateRegularFile } = require('../../delivery/admin-store-private');
const { withSourceDirectoryLock } = require('../../delivery/source-native-directory-lock');
const readiness = require('../resource-readiness');
const s = require('./state');

function createAdmissionStore({ cwd, clock = s.now } = {}) {
  let common, commonStat;
  try {
    const output = execFileSync('/usr/bin/git', ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      { cwd, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1' },
        stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000, maxBuffer: 4096 }).trim();
    if (!path.isAbsolute(output) || path.resolve(output) !== output || fs.realpathSync(output) !== output) s.fail('PATH_INVALID');
    common = output;
    commonStat = trustedDirectory(common);
    if (commonStat.uid !== process.getuid()) s.fail('PATH_INVALID');
  } catch (_) { s.fail('PATH_INVALID'); }
  const directory = path.join(common, 'ae02-dagu-v1'), file = path.join(directory, 'state.json');
  const anchor = path.join(common, 'ae02-dagu-v1-anchor'), bindingFile = path.join(anchor, 'binding.json');
  const claims = new WeakMap();
  const commonIdentity = { device: commonStat.dev, inode: commonStat.ino };
  let observedDirectory = null;

  function present(name) {
    try { fs.lstatSync(name); return true; }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  }
  function tx(write, action, { allowInitialize = false } = {}) {
    try {
      return withSourceDirectoryLock(common, () => {
        let exists = present(directory);
        const anchored = present(anchor);
        let directoryStat;
        if (exists) directoryStat = trustedDirectory(directory, { privateMode: true });
        if (!exists && observedDirectory) s.fail('PATH_CHANGED');
        const hasState = exists && present(file);
        if (anchored !== hasState) s.fail('STATE_INCOMPLETE');
        if (!anchored && !allowInitialize) {
          if (write) s.fail('REQUEST_NOT_FOUND');
          return action(null, s.sample(clock));
        }
        if (!exists && !anchored) {
          fs.mkdirSync(directory, { mode: 0o700 });
          fsyncDirectory(fs, common);
          directoryStat = trustedDirectory(directory, { privateMode: true });
          exists = true;
        }
        const identity = `${directoryStat.dev}:${directoryStat.ino}`;
        if (observedDirectory && observedDirectory !== identity) s.fail('PATH_CHANGED');
        observedDirectory = identity;
        const time = s.sample(clock);
        let state;
        if (!anchored) {
          fs.mkdirSync(anchor, { mode: 0o700 });
          fsyncDirectory(fs, common);
          trustedDirectory(anchor, { privateMode: true });
          writeFileAtomicDurable(fs, bindingFile, JSON.stringify({ version: 1,
            device: directoryStat.dev, inode: directoryStat.ino }));
          state = { version: 1, boot: time.boot, monotonic: time.monotonic, wall: time.wall, next: 1,
            scope: { device: directoryStat.dev, inode: directoryStat.ino }, requests: [] };
        } else {
          const binding = JSON.parse(readPrivateRegularFile(bindingFile, { maxBytes: 1024 }).text);
          if (!binding || Object.keys(binding).sort().join(',') !== 'device,inode,version' ||
              binding.version !== 1 || !Number.isSafeInteger(binding.device) ||
              !Number.isSafeInteger(binding.inode)) s.fail('STATE_INVALID');
          if (binding.device !== directoryStat.dev || binding.inode !== directoryStat.ino) s.fail('PATH_CHANGED');
          state = JSON.parse(readPrivateRegularFile(file, { maxBytes: 262144 }).text);
        }
        s.validate(state, time);
        if (state.scope.device !== directoryStat.dev || state.scope.inode !== directoryStat.ino) s.fail('PATH_CHANGED');
        const result = action(state, time);
        if (write) {
          s.validate(state, time);
          state.monotonic = time.monotonic; state.wall = time.wall;
          const data = JSON.stringify(state);
          if (Buffer.byteLength(data) > 262144) s.fail('STATE_LIMIT');
          writeFileAtomicDurable(fs, file, data);
        }
        return result;
      }, { expected: commonIdentity });
    } catch (error) {
      if (/^[A-Z_]+$/.test(error.code || '') && error.message === `AE-02 admission refused: ${error.code}.`) throw error;
      s.fail('STATE_UNAVAILABLE');
    }
  }
  const validId = id => typeof id === 'string' && s.ID.test(id);
  function request(state, id) {
    if (!validId(id)) s.fail('ID_INVALID');
    const value = state?.requests.find(r => r.id === id);
    if (!value) s.fail('REQUEST_NOT_FOUND');
    return value;
  }
  function expireEarlierQueued(state, requestRecord, time) {
    for (const earlier of state.requests) {
      if (earlier.sequence >= requestRecord.sequence) break;
      if (earlier.phase === 'queued' && time.monotonic >= earlier.deadlineMono) {
        s.terminal(earlier, 'expired', time, 'deadline');
      }
    }
  }
  const api = {
    directory,
    status(id) {
      if (id !== undefined && !validId(id)) s.fail('ID_INVALID');
      return tx(false, state => {
        if (id) request(state, id);
        return s.projection(state || { requests: [] }, id);
      });
    },
    reserve(id) {
      if (!validId(id)) s.fail('ID_INVALID');
      return tx(true, (state, time) => {
        if (state.requests.some(r => r.id === id)) s.fail('ID_EXISTS');
        if (state.requests.some(r => r.phase === 'submitting')) s.fail('SUBMISSION_UNRESOLVED');
        state.requests = state.requests.filter(r => !s.TERMINAL.has(r.phase) || r.dequeue === 'pending' ||
          time.wall - r.terminalAt < s.RETAIN);
        if (state.requests.length >= s.LIMIT || state.next >= Number.MAX_SAFE_INTEGER) s.fail('STATE_LIMIT');
        state.requests.push({ id, sequence: state.next++, phase: 'submitting', deadlineAt: time.wall + s.WAIT,
          deadlineMono: time.monotonic + s.WAIT, reason: null, dequeue: null, terminalAt: null });
        return s.projection(state, id);
      }, { allowInitialize: true });
    },
    confirm(id) {
      return tx(true, state => {
        const r = request(state, id);
        if (r.phase === 'submitting') r.phase = 'queued';
        else if (!['queued', 'cancelled', 'refused'].includes(r.phase)) s.fail('INVALID_TRANSITION');
        return s.projection(state, id);
      });
    },
    cancel(id) {
      return tx(true, (state, time) => {
        const r = request(state, id);
        if (['submitting', 'queued'].includes(r.phase)) { s.terminal(r, 'cancelled', time); r.dequeue = 'pending'; }
        return s.projection(state, id);
      });
    },
    noteDequeue(id, confirmed) {
      return tx(true, state => {
        const r = request(state, id);
        if (r.phase !== 'cancelled') s.fail('INVALID_TRANSITION');
        if (confirmed === true) r.dequeue = 'confirmed';
        return s.projection(state, id);
      });
    },
    expire(id) {
      return tx(true, (state, time) => {
        const r = request(state, id);
        if (time.monotonic >= r.deadlineMono && r.phase === 'submitting') s.fail('SUBMISSION_UNRESOLVED');
        if (time.monotonic >= r.deadlineMono && r.phase === 'queued') s.terminal(r, 'expired', time, 'deadline');
        return s.projection(state, id);
      });
    },
    refuseOutOfOrder(id) {
      return tx(true, (state, time) => {
        const r = request(state, id);
        if (['submitting', 'queued'].includes(r.phase)) expireEarlierQueued(state, r, time);
        if (['submitting', 'queued'].includes(r.phase) && state.requests.some(item =>
          item.sequence < r.sequence && !s.TERMINAL.has(item.phase))) {
          s.terminal(r, 'refused', time, 'fifo');
        }
        return s.projection(state, id);
      });
    },
    start(id, admission) {
      let deadline, startTime;
      const claim = tx(true, (state, time) => {
        const r = request(state, id);
        if (r.phase !== 'queued') return null;
        if (time.monotonic >= r.deadlineMono) { s.terminal(r, 'expired', time, 'deadline'); return null; }
        expireEarlierQueued(state, r, time);
        if (state.requests.some(item => item.sequence < r.sequence && !s.TERMINAL.has(item.phase))) {
          s.terminal(r, 'refused', time, 'fifo'); return null;
        }
        if (state.requests.some(item => item.phase === 'running')) return null;
        try { readiness.assertHeavyRunAdmission(admission); } catch (_) { s.fail('ADMISSION_INVALID'); }
        const finalTime = s.sample(clock);
        s.validate(state, finalTime);
        if (finalTime.monotonic >= r.deadlineMono) { s.terminal(r, 'expired', finalTime, 'deadline'); return null; }
        deadline = r.deadlineMono; startTime = finalTime;
        const claim = s.newClaim();
        r.phase = 'running';
        claims.set(claim, { id, sequence: r.sequence, admission });
        return claim;
      });
      if (claim) {
        const committed = s.sample(clock);
        if (committed.boot !== startTime.boot || committed.monotonic < startTime.monotonic ||
            Math.abs((committed.wall - startTime.wall) - (committed.monotonic - startTime.monotonic)) > 5000 ||
            committed.monotonic >= deadline) s.fail('COMMIT_DEADLINE_UNCERTAIN');
      }
      return claim;
    },
    finish(claim, outcome) {
      const entry = claim && claims.get(claim);
      if (!entry || !['completed', 'failed'].includes(outcome)) s.fail('CLAIM_INVALID');
      if (typeof readiness.heavyRunAdmissionReleased !== 'function' || !readiness.heavyRunAdmissionReleased(entry.admission)) {
        s.fail('RELEASE_UNCONFIRMED');
      }
      const result = tx(true, (state, time) => {
        const r = request(state, entry.id);
        if (r.phase !== 'running' || r.sequence !== entry.sequence) s.fail('CLAIM_INVALID');
        s.terminal(r, outcome, time);
        return s.projection(state, entry.id);
      });
      claims.delete(claim);
      return result;
    }
  };
  return Object.freeze(api);
}

module.exports = { createAdmissionStore };
