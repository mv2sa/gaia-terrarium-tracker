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
  pi_inventory_invalid: 'The sensor inventory is invalid or ambiguous.',
  server_delivery_maintenance: 'Server sensor history authority is in maintenance.',
  server_delivery_unavailable: 'Server sensor history authority could not be checked.',
  delivery_lineage_unverified: 'Active probe lineage could not be matched to server history authority.',
  camera_registry_invalid: 'The enclosure registry could not be verified for camera monitoring.',
  camera_archive_unavailable: 'Camera frame storage could not be read.',
  camera_prefix_ambiguous: 'Multiple camera enclosures require unique camera prefixes.',
  camera_timestamp_future: 'The latest camera frame carries a future timestamp.',
  camera_timestamp_skew: 'Camera filename timestamp disagrees with storage time.',
  camera_timestamp_unverified: 'Camera frame timestamp could not be verified.',
  camera_schedule_unavailable: 'The enclosure lighting schedule could not be read for camera monitoring.',
  restore_in_progress: 'Backup restore is in progress; monitoring checks are paused.'
};

const PARTIAL_ONLY_REASONS = new Set([
  'pi_transition_pending', 'pi_inventory_invalid',
  'server_delivery_maintenance', 'delivery_lineage_unverified',
  'camera_prefix_ambiguous', 'camera_timestamp_future', 'camera_timestamp_skew',
  'camera_timestamp_unverified', 'camera_schedule_unavailable', 'restore_in_progress'
]);
const UNKNOWN_OR_PARTIAL_REASONS = new Set([
  'pi_unreachable', 'camera_archive_unavailable', 'server_delivery_unavailable'
]);

function validReasonForCoverage(reason, coverage) {
  if (typeof reason !== 'string' || !Object.hasOwn(REASON_MESSAGES, reason)) return false;
  if (coverage === 'partial') return PARTIAL_ONLY_REASONS.has(reason) || UNKNOWN_OR_PARTIAL_REASONS.has(reason);
  if (coverage === 'unknown') return !PARTIAL_ONLY_REASONS.has(reason);
  return false;
}

function selectCoverageDiagnostics(next, observation, diagnostics) {
  const domains = next?.domains;
  if (domains && diagnostics) {
    const order = ['sensors', 'historyDelivery', 'cameras'];
    const domainReasons = {};
    for (const key of order) {
      const domainCov = domains[key];
      const reason = diagnostics[key];
      if ((domainCov === 'unknown' || domainCov === 'partial') && validReasonForCoverage(reason, domainCov)) {
        domainReasons[key] = reason;
      }
    }
    const primary = order.find(key => domains[key] === 'unknown' && domainReasons[key]) ||
      order.find(key => domains[key] === 'partial' && domainReasons[key]);
    if (primary) return { primary: domainReasons[primary], domainReasons };
  }
  const fallback = observation?.reason;
  if (validReasonForCoverage(fallback, next?.coverage)) {
    return { primary: fallback, domainReasons: null };
  }
  return { primary: null, domainReasons: null };
}

function fenceRestoreObservation(observation) {
  if (!observation || typeof observation !== 'object') return observation;
  const next = { ...observation };
  if (Object.hasOwn(next, 'delivery') && next.delivery !== undefined) {
    next.delivery = { status: 'maintenance', reason: 'restore_in_progress', assignments: [] };
  }
  if (Object.hasOwn(next, 'cameras') && next.cameras !== undefined) {
    next.cameras = {
      status: 'partial',
      reason: 'restore_in_progress',
      timezone: next.cameras?.timezone || 'Etc/UTC',
      cameras: [],
      partial: true
    };
  }
  return next;
}

function createBuzzService(deps) {
  const { runtimeLifecycle, featureEnabled, logger = console, setIntervalFn = setInterval, clearIntervalFn = clearInterval } = deps;
  const isRestoreBlocked = () => Boolean(deps.restoreBlocked?.());
  const readRestoreEpoch = () => (typeof deps.restoreEpoch === 'function' ? deps.restoreEpoch() : 0);
  const store = deps.store || createBuzzStore(deps);
  const acquire = deps.acquire || createBuzzAcquisition({ ...deps, hubFor: store.hubFor });
  let started = false, stopped = false, timer = null, inFlight = null, interrupted = true;
  let resumeRequired = false, retryTimer = null, lastRestoreEpoch = null;
  let coverageReason = null, domainReasons = null, reasonEpoch = null, loggedKey = null;

  function clearReason() {
    coverageReason = null;
    domainReasons = null;
    reasonEpoch = null;
    loggedKey = null;
  }

  function decorate(snap) {
    if (coverageReason && reasonEpoch !== null && snap?.epoch !== reasonEpoch) {
      clearReason();
      return snap;
    }
    if (!snap || snap.monitoring !== true || (snap.coverage !== 'unknown' && snap.coverage !== 'partial') || !coverageReason) {
      return snap;
    }
    return domainReasons ? { ...snap, coverageReason, domainReasons: { ...domainReasons } } : { ...snap, coverageReason };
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
    const startRestoreEpoch = readRestoreEpoch();
    const restoreAtStart = isRestoreBlocked();
    if (lastRestoreEpoch !== null && startRestoreEpoch !== lastRestoreEpoch) interrupted = true;
    lastRestoreEpoch = startRestoreEpoch;
    if (interrupted) {
      store.interrupt();
      interrupted = false;
    }
    const rawObservation = await acquire(signal);
    if (signal.aborted) return;
    requireFeature();
    const endRestoreEpoch = readRestoreEpoch();
    const restoreSpanned = restoreAtStart || isRestoreBlocked() || endRestoreEpoch !== startRestoreEpoch;
    if (endRestoreEpoch !== startRestoreEpoch) {
      lastRestoreEpoch = endRestoreEpoch;
      store.interrupt();
    }
    const observation = restoreSpanned ? fenceRestoreObservation(rawObservation) : rawObservation;
    let outcome = 'applied';
    let diagnostics = null;
    const next = store.observe(observation, (value, diag) => { outcome = value; diagnostics = diag; });
    if (outcome === 'ignored') return;
    if (outcome === 'rejected') {
      clearReason();
      return;
    }
    const selected = next?.monitoring && (next.coverage === 'unknown' || next.coverage === 'partial')
      ? selectCoverageDiagnostics(next, observation, diagnostics)
      : { primary: null, domainReasons: null };
    if (selected.primary) {
      coverageReason = selected.primary;
      domainReasons = selected.domainReasons;
      reasonEpoch = next.epoch ?? null;
      const key = `${next.coverage}:${coverageReason}`;
      if (key !== loggedKey) {
        loggedKey = key;
        logger.warn?.(`[buzz] Monitoring ${next.coverage === 'unknown' ? 'status unavailable' : 'coverage partial'} (${coverageReason}): ${REASON_MESSAGES[coverageReason]}`);
      }
    } else {
      coverageReason = null;
      domainReasons = null;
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

  function notifyRestoreMutation() {
    interrupted = true;
    clearReason();
    inFlight?.abort();
  }

  return {
    start, stop, setMonitoring, withFlagMutation, notifyRestoreMutation,
    snapshot: () => access('snapshot'),
    review: (input, actor) => access('review', input, actor),
    mute: (input, actor) => access('mute', input, actor),
    unmute: (input, actor) => access('unmute', input, actor)
  };
}

module.exports = { createBuzzService };
