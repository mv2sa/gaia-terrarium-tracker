'use strict';

const { createBuzzStore } = require('../buzz-store');
const { CHECK_INTERVAL_MS } = require('../buzz-evaluator');
const { createBuzzAcquisition } = require('../buzz-acquisition');

function createBuzzService(deps) {
  const { runtimeLifecycle, featureEnabled, logger = console, setIntervalFn = setInterval, clearIntervalFn = clearInterval } = deps;
  const store = deps.store || createBuzzStore(deps);
  const acquire = deps.acquire || createBuzzAcquisition({ ...deps, hubFor: store.hubFor });
  let started = false, stopped = false, timer = null, inFlight = null, interrupted = true;
  let resumeRequired = false, retryTimer = null;

  function enabled() {
    try { return featureEnabled() === true; } catch { return false; }
  }

  function cancel() {
    if (timer !== null) clearIntervalFn(timer);
    timer = null;
    inFlight?.abort();
    interrupted = true;
  }

  function pause() {
    cancel();
    resumeRequired = true;
    let result;
    try {
      result = store.setMonitoring(false);
    } catch (error) {
      if (retryTimer === null && !stopped) {
        retryTimer = setIntervalFn(retryPause, CHECK_INTERVAL_MS);
        retryTimer.unref?.();
      }
      throw error;
    }
    if (retryTimer !== null) clearIntervalFn(retryTimer);
    retryTimer = null;
    resumeRequired = false;
    return result;
  }

  function retryPause() {
    if (!resumeRequired) return;
    try { pause(); } catch { logger.warn('[buzz] Could not persist the monitoring pause.'); }
  }

  function requireFeature(reconcilePendingPause = true) {
    if (stopped) throw Object.assign(new Error('Monitoring is unavailable.'), { code: 'BUZZ_UNAVAILABLE' });
    if (enabled()) {
      if (resumeRequired && reconcilePendingPause) {
        pause();
      }
      return;
    }
    resumeRequired = true;
    if (timer !== null) pause();
    throw Object.assign(new Error('Monitoring incidents are disabled.'), { code: 'BUZZ_DISABLED' });
  }

  async function evaluate(signal) {
    requireFeature();
    if (!store.snapshot().monitoring) return cancel();
    if (interrupted) {
      store.interrupt();
      interrupted = false;
    }
    const observation = await acquire(signal);
    if (signal.aborted) return;
    requireFeature();
    store.observe(observation);
  }

  async function tick() {
    if (inFlight || timer === null || (runtimeLifecycle && !runtimeLifecycle.isAccepting())) return;
    const controller = new AbortController();
    inFlight = controller;
    try {
      const run = () => evaluate(controller.signal);
      await (runtimeLifecycle ? runtimeLifecycle.run('buzz-check', run) : run());
    } catch (error) {
      interrupted = true;
      if (error?.code !== 'BUZZ_DISABLED') logger.warn('[buzz] Monitoring check unavailable.');
    } finally {
      inFlight = null;
      // A fast pause/resume must wait for the old request and discard its evidence.
      if (controller.signal.aborted && timer !== null) void tick();
    }
  }

  function schedule() {
    if (!started || stopped || timer !== null) return;
    timer = setIntervalFn(tick, CHECK_INTERVAL_MS);
    timer.unref?.();
    void tick();
  }

  function stop() {
    stopped = true;
    cancel();
    if (retryTimer !== null) {
      clearIntervalFn(retryTimer);
      retryTimer = null;
    }
    retryPause();
  }

  function start() {
    if (started || stopped || (runtimeLifecycle && !runtimeLifecycle.isAccepting())) return;
    started = true;
    runtimeLifecycle?.registerProducer('buzz-monitoring', stop);
    if (!enabled()) {
      resumeRequired = true;
      retryPause();
      return;
    }
    try {
      requireFeature();
      if (!store.snapshot().monitoring) return;
    } catch { /* Retry the local read on cadence. Never contact a hub with unverified state. */ }
    schedule();
  }

  function setMonitoring(value) {
    requireFeature(value !== false);
    if (value === false) {
      try { return pause(); } catch (error) {
        // The local retry keeps reconciling history while the Owner receives the saved decision.
        if (error?.code === 'BUZZ_UNAVAILABLE' && store.confirmPaused?.() === true) return { monitoring: false, historyUnavailable: true };
        throw error;
      }
    }
    try {
      return store.setMonitoring(value);
    } finally {
      // A failed Start or Resume can have reached disk. The worker verifies the
      // durable decision before acquisition and cancels itself if it finds a pause.
      if (value === true) schedule();
    }
  }

  function withFlagMutation(value, save) {
    if (typeof value !== 'boolean') throw Object.assign(new Error('Invalid decision.'), { code: 'BUZZ_INVALID' });
    if (value && (!enabled() || resumeRequired)) {
      pause(); // Persist the explicit resume requirement before revealing access.
    }
    const result = save();
    if (!value) {
      resumeRequired = true;
      pause();
    }
    return result;
  }

  function access(operation, ...args) {
    requireFeature();
    return store[operation](...args);
  }

  return {
    start, stop, setMonitoring, withFlagMutation,
    snapshot: () => access('snapshot'),
    review: (input, actor) => access('review', input, actor),
    mute: (input, actor) => access('mute', input, actor),
    unmute: (input, actor) => access('unmute', input, actor)
  };
}

module.exports = { createBuzzService };
