'use strict';

const fs = require('node:fs');
const { performance } = require('node:perf_hooks');
const { createReadonlyRemote } = require('../../delivery/readonly-remote');

const REPOSITORY = 'mv2sa/gaia-terrarium-tracker';
const ENDPOINT = `repos/${REPOSITORY}/git/ref/heads/master`;
const SHA = /^[a-f0-9]{40}$/;
const PROOF_MS = 15000;
const WAIT_MS = 90000;

function failure(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

async function confirmLiveBase({ store, id, cwd }, deps = {}) {
  const now = deps.now || Date.now;
  const monotonic = deps.monotonic || (() => performance.now());
  try {
    const input = store.startInput(id);
    if (!input || typeof input.nonce !== 'string' || !input.nonce ||
        !SHA.test(input.comparisonBase) || !Number.isFinite(input.readyAt) || input.readyAt > now()) {
      throw failure('AE03_LIVE_BASE_UNAVAILABLE');
    }
    const start = monotonic();
    const signal = AbortSignal.timeout(PROOF_MS);
    const remote = (deps.createReadonlyRemote || createReadonlyRemote)({
      cwd, repository: REPOSITORY, allowHistorical: true, signal
    });
    let removeAbort;
    const aborted = new Promise((_, reject) => {
      const onAbort = () => reject(failure('AE03_LIVE_BASE_UNAVAILABLE'));
      signal.addEventListener('abort', onAbort, { once: true });
      removeAbort = () => signal.removeEventListener('abort', onAbort);
    });
    let response;
    try {
      response = await Promise.race([remote({ endpoint: ENDPOINT }), aborted]);
    } finally {
      removeAbort();
    }
    const observedAt = now();
    const duration = monotonic() - start;
    if (signal.aborted || !Number.isFinite(duration) || duration < 0 || duration >= PROOF_MS ||
        !Number.isFinite(observedAt) || observedAt < input.readyAt ||
        response?.ref !== 'refs/heads/master' || response?.object?.type !== 'commit' ||
        typeof response?.object?.sha !== 'string' || !SHA.test(response.object.sha)) {
      throw failure('AE03_LIVE_BASE_UNAVAILABLE');
    }
    if (response.object.sha !== input.comparisonBase) throw failure('AE03_LIVE_BASE_STALE');
    return store.confirmStart(id, { nonce: input.nonce, comparisonBase: input.comparisonBase, observedAt });
  } catch (error) {
    if (error?.code === 'AE03_LIVE_BASE_STALE') throw error;
    throw failure('AE03_LIVE_BASE_UNAVAILABLE');
  }
}

function waitForLiveBase({ store, id, nonce, deadlineAt, signal }, deps = {}) {
  const now = deps.now || Date.now;
  const monotonic = deps.monotonic || (() => performance.now());
  return new Promise(resolve => {
    let watcher, timer, done = false;
    const started = monotonic();
    const limit = Math.min(WAIT_MS, deadlineAt - now());
    function finish(value) {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      watcher?.close();
      resolve(value);
    }
    function onAbort() { finish(false); }
    function check() {
      try {
        const elapsed = monotonic() - started;
        if (signal?.aborted || !Number.isFinite(elapsed) || elapsed < 0 ||
            elapsed >= limit || now() >= deadlineAt) return finish(false);
        const status = store.startStatus(id, nonce);
        const after = monotonic() - started;
        if (signal?.aborted || !Number.isFinite(after) || after < 0 ||
            after >= limit || now() >= deadlineAt) return finish(false);
        if (status === 'confirmed') return finish(true);
        if (status !== 'waiting') return finish(false);
      } catch (_) { finish(false); }
    }
    try {
      if (signal?.aborted || !Number.isFinite(limit) || limit <= 0) return finish(false);
      signal?.addEventListener('abort', onAbort, { once: true });
      watcher = (deps.watch || fs.watch)(store.directory, (_event, filename) => {
        if (filename === null || filename === 'state.json') check();
      });
      watcher.on('error', onAbort);
      timer = setTimeout(onAbort, limit);
      check();
    } catch (_) { finish(false); }
  });
}

module.exports = { confirmLiveBase, waitForLiveBase };
