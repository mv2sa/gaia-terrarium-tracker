'use strict';

const { createBuzzStore } = require('../buzz-store');
const { CHECK_INTERVAL_MS } = require('../buzz-evaluator');
const { createBuzzAcquisition } = require('../buzz-acquisition');

const REASON_MESSAGES = {
  pi_url_invalid: 'The configured Pi address is invalid.',
  pi_http_error: 'The Pi returned an HTTP error.',
  pi_invalid_response: 'The Pi returned an invalid status response.',
  pi_redirect_rejected: 'The Pi status request was redirected.',
  pi_unreachable: 'The Pi could not be reached.',
  pi_cached_response: 'The Pi returned a stale status response.',
  pi_upgrade_required: 'The Pi needs an update for monitoring.',
  pi_node_id_missing: 'The Pi identity is missing or invalid.',
  pi_transition_pending: 'A sensor authority transition is pending.',
  pi_inventory_invalid: 'The sensor inventory is invalid or ambiguous.'
};

function createBuzzService(deps) {
  const { runtimeLifecycle, featureEnabled, logger = console, setIntervalFn = setInterval, clearIntervalFn = clearInterval } = deps;
  const store = deps.store || createBuzzStore(deps);
  const acquire = deps.acquire || createBuzzAcquisition({ ...deps, hubFor: store.hubFor });
  let started = false, stopped = false, timer = null, inFlight = null, interrupted = true;
  let resumeRequired = false, retryTimer = null;
  let coverageReason = null, reasonEpoch = null, loggedKey = null;

  function clearReason() {
    coverageReason = null;
    reasonEpoch = null;
    loggedKey = null;
  }

  function decorate(snap) {
    if (coverageReason && reasonEpoch !== null && snap?.epoch !== reasonEpoch) {
      clearReason();
      return snap;
    }
    return snap && snap.monitoring === true && (snap.coverage === 'unknown' || snap.coverage === 'partial') && coverageReason
      ? { ...snap, coverageReason } : snap;
  }

  function enabled() {
    try { return featureEnabled() === true; } catch { return false; }
  }

  function cancel() {
    clearReason();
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
    let outcome = 'applied';
    const next = store.observe(observation, value => { outcome = value; });
    if (outcome === 'ignored') return;
    if (outcome === 'rejected') {
      clearReason();
      return;
    }
    const partialReason = ['pi_transition_pending', 'pi_inventory_invalid'].includes(observation?.reason);
    if (next?.monitoring && (next.coverage === 'unknown' || next.coverage === 'partial') &&
        typeof observation?.reason === 'string' && Object.hasOwn(REASON_MESSAGES, observation.reason) &&
        (next.coverage === 'partial' ? partialReason || observation.reason === 'pi_unreachable' : !partialReason)) {
      coverageReason = observation.reason;
      reasonEpoch = next.epoch ?? null;
      const key = `${next.coverage}:${coverageReason}`;
      if (key !== loggedKey) {
        loggedKey = key;
        logger.warn?.(`[buzz] Monitoring ${next.coverage === 'unknown' ? 'status unavailable' : 'coverage partial'} (${coverageReason}): ${REASON_MESSAGES[coverageReason]}`);
      }
    } else {
      coverageReason = null;
      reasonEpoch = null;
      if (next?.monitoring && next.coverage === 'available' && loggedKey !== null) {
        logger.info?.('[buzz] Monitoring status available.');
      }
      loggedKey = null;
    }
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
      clearReason();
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
      try { return decorate(pause()); } catch (error) {
        // The local retry keeps reconciling history while the Owner receives the saved decision.
        if (error?.code === 'BUZZ_UNAVAILABLE' && store.confirmPaused?.() === true) return { monitoring: false, historyUnavailable: true };
        throw error;
      }
    }
    try {
      return decorate(store.setMonitoring(value));
    } catch (error) {
      if (error?.code === 'BUZZ_UNAVAILABLE') clearReason();
      throw error;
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
    try { return decorate(store[operation](...args)); } catch (error) {
      if (error?.code === 'BUZZ_UNAVAILABLE') clearReason();
      throw error;
    }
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
