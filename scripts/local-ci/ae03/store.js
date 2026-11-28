'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { writeFileAtomicDurable, fsyncDirectory } = require('../../../lib/atomic-write');
const { trustedDirectory, readPrivateRegularFile } = require('../../delivery/admin-store-private');
const { withSourceDirectoryLock } = require('../../delivery/source-native-directory-lock');
const { createAdmissionStore } = require('../ae02/store');
const s = require('./state');
const { nativeHostView, validateHostView, sameHostView } = require('./host-binding');

function createPilotStore({ cwd, clock = s.now, loadProfile, hostView = nativeHostView } = {}) {
  const common = path.dirname(createAdmissionStore({ cwd }).directory);
  const directory = path.join(common, 'ae03-dagu-v1');
  const marker = path.join(common, 'ae03-dagu-v1-anchor');
  const file = path.join(directory, 'state.json');
  const getProfile = () => (loadProfile || require('./profile').loadProfile)(api);
  function exists(p) {
    try { fs.lstatSync(p); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
  }
  function readDurable(initial, initialize = false) {
    const dirStat = trustedDirectory(directory, { privateMode: true });
    if (dirStat.dev !== initial.dev || dirStat.ino !== initial.ino) throw new Error('AE03_PATH_CHANGED');
    const anchored = exists(marker), present = exists(file);
    if (anchored !== present) throw new Error('AE03_STATE_INCOMPLETE');
    let state = null;
    let anchorStat;
    if (anchored) {
      anchorStat = trustedDirectory(marker, { privateMode: true });
      const binding = JSON.parse(readPrivateRegularFile(path.join(marker, 'binding.json'), { maxBytes: 1024 }).text);
      if (binding.device !== dirStat.dev || binding.inode !== dirStat.ino) throw new Error('AE03_PATH_CHANGED');
      state = JSON.parse(readPrivateRegularFile(file, { maxBytes: 16384 }).text);
    } else if (!initialize) throw new Error('AE03_STATE_MISSING');
    const time = s.sample(clock);
    if (state) s.validate(state, time);
    const end = trustedDirectory(directory, { privateMode: true });
    if (end.dev !== dirStat.dev || end.ino !== dirStat.ino ||
        exists(marker) !== anchored || exists(file) !== present) throw new Error('AE03_PATH_CHANGED');
    if (anchored) {
      const anchorEnd = trustedDirectory(marker, { privateMode: true });
      if (anchorEnd.dev !== anchorStat.dev || anchorEnd.ino !== anchorStat.ino) throw new Error('AE03_PATH_CHANGED');
    }
    return { state, time, dirStat, anchored };
  }
  function tx(action, initialize = false) {
    trustedDirectory(common);
    const initial = trustedDirectory(directory, { privateMode: true });
    return withSourceDirectoryLock(directory, () => {
      const { state: existing, time, dirStat, anchored } = readDurable(initial, initialize);
      const result = action(existing, time, dirStat);
      if (result.write) {
        const state = result.state || existing;
        s.validate(state, time);
        state.wall = time.wall; state.monotonic = time.monotonic;
        if (!anchored) {
          fs.mkdirSync(marker, { mode: 0o700 });
          fsyncDirectory(fs, common);
          writeFileAtomicDurable(fs, path.join(marker, 'binding.json'), JSON.stringify({ device: dirStat.dev, inode: dirStat.ino }));
        }
        writeFileAtomicDurable(fs, file, JSON.stringify(state));
      }
      return result.value;
    }, { expected: { device: initial.dev, inode: initial.ino }, privateMode: true });
  }
  function match(state, id) {
    if (!s.ID.test(id) || state.grant.id !== id) throw new Error('AE03_NOT_FOUND');
  }
  function checkHost(state) {
    if (!sameHostView(state.hostView, hostView())) throw new Error('AE03_HOST_CHANGED');
  }
  function checkReady(state, time) {
    if (state.phase !== 'queued' || time.wall >= state.grant.expiresAt) throw new Error('AE03_START_REFUSED');
    checkHost(state);
    if (getProfile().identity !== state.profileIdentity) throw new Error('AE03_PROFILE_DRIFT');
    const after = s.sample(clock);
    s.validate(state, after);
    if (after.wall >= state.grant.expiresAt ||
        (state.start && after.monotonic >= state.start.deadlineMono)) throw new Error('AE03_START_REFUSED');
    return after;
  }
  function proofFresh(start, time) {
    return Boolean(start?.proof && time.wall >= start.proof.observedAt &&
      time.monotonic >= start.proof.observedMono &&
      time.wall - start.proof.observedAt < 30000 &&
      time.monotonic - start.proof.observedMono < 30000 &&
      time.monotonic < start.deadlineMono);
  }
  const api = {
    directory,
    profile: getProfile,
    reserve(grant, preflightIdentity) {
      s.validateGrant(grant);
      return tx((state, time) => {
        if (state) throw new Error('AE03_ALREADY_ARMED');
        const profile = getProfile();
        if (profile.identity !== preflightIdentity) throw new Error('AE03_PREFLIGHT_DRIFT');
        const host = validateHostView(hostView());
        const after = s.sample(clock);
        if (after.boot !== time.boot || after.monotonic < time.monotonic ||
            Math.abs((after.wall - time.wall) - (after.monotonic - time.monotonic)) > 5000 ||
            grant.expiresAt <= after.wall || grant.expiresAt - after.wall > 2 * 60 * 60 * 1000) throw new Error('AE03_EXPIRED');
        const next = { version: 1, boot: time.boot, monotonic: time.monotonic, wall: time.wall,
          grant, hostView: host, profileIdentity: profile.identity, phase: 'submitting', dequeue: null, stopAt: null,
          result: null, start: null };
        return { write: true, state: next, value: s.view(next) };
      }, true);
    },
    status(id) { return tx(state => { match(state, id); return { value: s.view(state) }; }); },
    confirm(id) {
      return tx((state, time) => {
        match(state, id);
        if (state.phase !== 'submitting' || time.wall >= state.grant.expiresAt ||
            getProfile().identity !== state.profileIdentity) throw new Error('AE03_CONFIRM_REFUSED');
        const after = s.sample(clock);
        s.validate(state, after);
        if (after.wall >= state.grant.expiresAt) throw new Error('AE03_CONFIRM_REFUSED');
        state.phase = 'queued'; return { write: true, value: s.view(state) };
      });
    },
    transportProfile(id, phase) {
      return tx((state, time) => {
        match(state, id);
        if (state.phase !== phase) throw new Error('AE03_TRANSPORT_PHASE');
        checkHost(state);
        const profile = getProfile();
        if (profile.identity !== state.profileIdentity) throw new Error('AE03_PROFILE_DRIFT');
        const after = s.sample(clock);
        s.validate(state, after);
        if (phase === 'submitting' && (time.wall >= state.grant.expiresAt || after.wall >= state.grant.expiresAt)) {
          throw new Error('AE03_EXPIRED');
        }
        return { value: profile };
      });
    },
    cancel(id) {
      return tx(state => {
        match(state, id);
        if (!['submitting', 'queued'].includes(state.phase)) throw new Error('AE03_CANCEL_REFUSED');
        const submissionUncertain = state.phase === 'submitting';
        state.phase = 'cancelled'; state.dequeue = 'pending';
        return { write: true, value: { ...s.view(state), submissionUncertain } };
      });
    },
    noteDequeue(id, ok) {
      return tx(state => {
        match(state, id);
        if (state.phase !== 'cancelled' || state.dequeue !== 'pending') throw new Error('AE03_CANCEL_REFUSED');
        state.dequeue = ok ? 'confirmed' : 'unknown';
        return { write: true, value: s.view(state) };
      });
    },
    workerInput(id) {
      return tx(state => {
        match(state, id);
        checkHost(state);
        const profile = getProfile();
        if (state.phase !== 'queued' || profile.identity !== state.profileIdentity) throw new Error('AE03_WORKER_REFUSED');
        return { value: { grant: state.grant, profile } };
      });
    },
    requestStart(id) {
      return tx((state, time) => {
        match(state, id);
        if (state.start !== null) throw new Error('AE03_START_EXISTS');
        const after = checkReady(state, time);
        const nonce = crypto.randomBytes(16).toString('hex');
        state.start = { nonce, readyAt: after.wall, readyMono: after.monotonic,
          deadlineMono: after.monotonic + Math.min(90000, state.grant.expiresAt - after.wall), proof: null };
        return { write: true, value: { nonce, comparisonBase: state.grant.candidate.comparisonBase, readyAt: after.wall } };
      });
    },
    startInput(id) {
      return tx((state, time) => {
        match(state, id);
        checkReady(state, time);
        if (!state.start || state.start.proof !== null) throw new Error('AE03_START_REFUSED');
        return { value: { nonce: state.start.nonce, comparisonBase: state.grant.candidate.comparisonBase,
          readyAt: state.start.readyAt } };
      });
    },
    confirmStart(id, proof) {
      return tx((state, time) => {
        match(state, id);
        const after = checkReady(state, time);
        const start = state.start;
        if (!proof || typeof proof !== 'object' || Array.isArray(proof) ||
            Object.keys(proof).sort().join(',') !== 'comparisonBase,nonce,observedAt' ||
            !start || start.proof !== null || proof.nonce !== start.nonce ||
            proof.comparisonBase !== state.grant.candidate.comparisonBase ||
            !Number.isSafeInteger(proof.observedAt) || proof.observedAt <= start.readyAt ||
            proof.observedAt > after.wall || after.wall - proof.observedAt >= 30000) {
          throw new Error('AE03_PROOF_REFUSED');
        }
        const observedMono = after.monotonic - (after.wall - proof.observedAt);
        if (observedMono < start.readyMono) throw new Error('AE03_PROOF_REFUSED');
        start.proof = { observedAt: proof.observedAt, observedMono };
        return { write: true, value: s.view(state) };
      });
    },
    startStatus(id, nonce) {
      try {
        trustedDirectory(common);
        const initial = trustedDirectory(directory, { privateMode: true });
        const { state, time } = readDurable(initial);
        match(state, id);
        const after = checkReady(state, time);
        const end = trustedDirectory(directory, { privateMode: true });
        if (end.dev !== initial.dev || end.ino !== initial.ino) return 'refused';
        if (!state.start || state.start.nonce !== nonce) return 'refused';
        if (state.start.proof === null) return 'waiting';
        return proofFresh(state.start, after) ? 'confirmed' : 'refused';
      } catch (_) { return 'refused'; }
    },
    claim(id, nonce) {
      let before;
      const claimed = tx((state, time) => {
        match(state, id);
        checkHost(state);
        if (state.phase !== 'queued' || !state.start || state.start.nonce !== nonce ||
            !proofFresh(state.start, time) || time.wall >= state.grant.expiresAt ||
            getProfile().identity !== state.profileIdentity) return { value: false };
        const after = s.sample(clock);
        s.validate(state, after);
        if (after.wall >= state.grant.expiresAt || !proofFresh(state.start, after)) return { value: false };
        before = { ...after, expiresAt: state.grant.expiresAt, hostView: state.hostView,
          profileIdentity: state.profileIdentity, start: state.start };
        state.phase = 'claimed'; return { write: true, value: true };
      });
      if (claimed) {
        if (!sameHostView(before.hostView, hostView())) throw new Error('AE03_CLAIM_UNCERTAIN');
        if (getProfile().identity !== before.profileIdentity) throw new Error('AE03_CLAIM_UNCERTAIN');
        const after = s.sample(clock);
        if (after.boot !== before.boot || after.monotonic < before.monotonic ||
            Math.abs((after.wall - before.wall) - (after.monotonic - before.monotonic)) > 5000 ||
            after.wall >= before.expiresAt || !proofFresh(before.start, after)) throw new Error('AE03_CLAIM_UNCERTAIN');
      }
      return claimed;
    },
    stop(id) {
      return tx((state, time) => {
        match(state, id);
        if (state.phase !== 'claimed' || state.stopAt !== null) throw new Error('AE03_STOP_REFUSED');
        state.stopAt = time.wall; return { write: true, value: s.view(state) };
      });
    },
    finish(id, result, claimed, nonce) {
      s.validateResult(result);
      return tx(state => {
        match(state, id);
        if (claimed ? state.phase !== 'claimed' : state.phase !== 'queued') return { value: false };
        if (state.start?.nonce !== nonce) return { value: false };
        if (state.stopAt !== null && result.outcome === 'passed') result = { ...result, outcome: 'unknown' };
        state.phase = 'finished'; state.result = result;
        return { write: true, value: true };
      });
    },
  };
  return Object.freeze(api);
}
module.exports = { createPilotStore };
