'use strict';

const resource = require('../resource-readiness');
const { fail } = require('./state');
const CONTENTION = 'Another local-CI heavy run is already running or ownership is unknown and blocks snapshot admission; no shared data was changed.';

// The only production work is readiness observation and acquisition/assertion/release.
async function runProbe({ store, id, testDeps } = {}) {
  const deps = testDeps || {};
  const monotonic = deps.monotonic || (() => Number(process.hrtime.bigint() / 1000000n));
  const wall = deps.wall || Date.now;
  const sleep = deps.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const observe = deps.observe || (() => resource.assessResourceReadiness({ target: store.directory }));
  const acquire = deps.acquire || (() => resource.acquireHeavyRunLease({ target: store.directory }));
  const assert = deps.assert || resource.assertHeavyRunAdmission;
  let readySince = null, previous = null;
  for (;;) {
    const snapshot = store.status(id), request = snapshot.requests[0];
    if (!request) fail('REQUEST_NOT_FOUND');
    if (!['submitting', 'queued'].includes(request.phase)) return { ...snapshot, performed: false };
    const wallTime = wall();
    if (!Number.isSafeInteger(wallTime) || wallTime < 0) fail('CLOCK_CHANGED');
    if (wallTime >= request.deadlineAt) store.expire(id);
    const current = store.status(id).requests[0];
    if (!['submitting', 'queued'].includes(current.phase)) return { ...store.status(id), performed: false };
    if (current.position > 1) {
      store.refuseOutOfOrder(id);
      const checked = store.status(id);
      if (!['submitting', 'queued'].includes(checked.requests[0].phase)) return { ...checked, performed: false };
      continue;
    }
    const tick = monotonic();
    if (!Number.isFinite(tick) || (previous !== null && tick < previous)) fail('CLOCK_CHANGED');
    if (previous !== null && tick - previous > 5000) readySince = null;
    previous = tick;
    if (current.phase === 'submitting') {
      readySince = null;
    } else {
      let readiness;
      try { readiness = observe(); } catch (_) { fail('READINESS_UNAVAILABLE'); }
      if (['unknown', 'unavailable'].includes(readiness?.admission?.status)) fail('ADMISSION_UNKNOWN');
      if (resource.resourceReadinessRefusal(readiness) || readiness?.admission?.status !== 'clear') {
        readySince = null;
      } else {
        if (readySince === null) readySince = tick;
        if (tick - readySince >= 60000) {
          let release;
          try { release = acquire(); }
          catch (error) {
            if (error?.message !== CONTENTION) fail('ADMISSION_UNAVAILABLE');
            let fresh;
            try { fresh = observe(); } catch (_) { fail('ADMISSION_UNKNOWN'); }
            if (fresh?.admission?.status !== 'active') fail('ADMISSION_UNKNOWN');
            readySince = null;
            await sleep(1000);
            continue;
          }
          if (typeof release !== 'function') fail('ADMISSION_UNAVAILABLE');
          let claim, failure;
          try {
            assert(release.admission);
            claim = store.start(id, release.admission);
            if (claim) assert(release.admission);
          } catch (error) { failure = error; }
          try { release(); } catch (_) { fail('RELEASE_UNCONFIRMED'); }
          if (claim) store.finish(claim, failure ? 'failed' : 'completed');
          if (failure) fail('PROBE_FAILED');
          return { ...store.status(id), performed: Boolean(claim) };
        }
      }
    }
    await sleep(1000);
  }
}

module.exports = { runProbe };
