'use strict';

const { createBuzzStore } = require('../buzz-store');
const { CHECK_INTERVAL_MS } = require('../buzz-evaluator');
const { createBuzzAcquisition } = require('../buzz-acquisition');
const { createBuzzPushStore } = require('../buzz-push-store');
const { createPushIntents } = require('../buzz-push-intents');
const { createBuzzPushSender } = require('../buzz-push-sender');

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

function livePiOpening(ep) {
  return ep.kind === 'hub' || ep.kind === 'probe';
}

function eligibleOpenings(next, restoreBlocked) {
  if (!next || next.monitoring !== true) return [];
  if (next.coverage === 'unknown' || next.coverage === 'unconfigured') return [];
  if (!Array.isArray(next.episodes) || next.episodes.length === 0) return [];
  const muted = new Set(Array.isArray(next.mutes) ? next.mutes.map(item => item.rule) : []);
  return next.episodes.filter(ep => (
    ep &&
    (!restoreBlocked || livePiOpening(ep)) &&
    ep.alertEligible === true &&
    ep.recoveredAt === null &&
    ep.retiredAt === null &&
    ep.reviewedAt === null &&
    ep.historyOnly !== true &&
    ep.grouped !== true &&
    !muted.has(ep.rule)
  ));
}

function createBuzzService(deps) {
  const { runtimeLifecycle, featureEnabled, logger = console, setIntervalFn = setInterval, clearIntervalFn = clearInterval } = deps;
  const isRestoreBlocked = () => Boolean(deps.restoreBlocked?.());
  const readRestoreEpoch = () => (typeof deps.restoreEpoch === 'function' ? deps.restoreEpoch() : 0);
  const hasEligibilityChecker = typeof deps.readPushEligibleUsers === 'function';
  const readPushEligibleUsers = hasEligibilityChecker
    ? deps.readPushEligibleUsers
    : () => ({ verified: false, eligibleIds: new Set() });
  const store = deps.store || createBuzzStore(deps);
  const hasPushStorage = Boolean(deps.pushStore || (deps.fs && deps.path && deps.notesDir));
  const pushIntents = createPushIntents(deps.pushClock);
  const pushStore = deps.pushStore || (hasPushStorage ? createBuzzPushStore({ ...deps, onBindingChange: pushIntents.invalidate }) : null);
  const pushSender = deps.pushSender || (pushStore ? createBuzzPushSender({
    fetchImpl: deps.fetch,
    resolveHost: deps.resolvePushHost,
    subject: deps.vapidSubject,
    now: deps.now,
    logger
  }) : null);
  const acquire = deps.acquire || createBuzzAcquisition({ ...deps, hubFor: store.hubFor });
  let started = false, stopped = false, timer = null, inFlight = null, pushInFlight = null, interrupted = true;
  // Each opening retains its original restore fence even when it waits behind
  // another batch. Live Pi evidence is independent of restored files.
  const pushPending = new Map();
  const expiredPushHashes = new Set();
  let expiryWarning = false;
  let restoreFence = new AbortController();
  let resumeRequired = false, retryTimer = null, lastRestoreEpoch = null;
  let cleanupTimer = null;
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
    pushPending.clear();
    pushInFlight?.abort();
    pushInFlight = null;
    pushSender?.resetLogState?.();
    interrupted = true;
  }

  function ensurePushKeysBestEffort() {
    if (!pushStore || !enabled()) return;
    try {
      pushStore.ensureVapidKeypair();
    } catch {
      logger.warn?.('[buzz-push] Could not initialize Web Push VAPID keys.');
    }
  }

  function readVerifiedEligibility() {
    try {
      const eligibility = readPushEligibleUsers();
      if (eligibility?.verified === true && eligibility.eligibleIds instanceof Set) {
        return eligibility;
      }
    } catch { /* Fail closed when local account authority cannot be verified. */ }
    return { verified: false, eligibleIds: new Set() };
  }

  function retryPushCleanup() {
    if (!started || stopped || !hasEligibilityChecker || cleanupTimer !== null) return;
    cleanupTimer = setIntervalFn(reconcilePushSubscriptions, CHECK_INTERVAL_MS);
    cleanupTimer.unref?.();
  }

  function pendingPushCleanup(accounts) {
    const eligibility = readVerifiedEligibility();
    const retained = eligibility.retainedIds ?? eligibility.eligibleIds;
    const retired = accounts.filter(a => a.disabled || a.removed || (a.revocation_pending && !retained.has(a.id)));
    if (!retired.length || !pushStore) return new Set();
    try {
      const saved = new Set(pushStore.listSubscriptions().map(row => row.userId));
      return new Set(retired.filter(a => saved.has(a.id) || pushStore.cleanupUnconfirmed?.(a.id)).map(a => a.id));
    } catch { return new Set(retired.map(a => a.id)); }
  }

  function reconcilePushSubscriptions() {
    if (!pushStore) return 0;
    const eligibility = readVerifiedEligibility();
    if (!eligibility.verified) {
      // At startup and while paused there may be no monitoring tick to try again.
      // Wait for a verified roster before touching any subscription.
      if (timer === null) retryPushCleanup();
      return 0;
    }
    try {
      const removed = pushStore.pruneIneligibleUsers(eligibility.retainedIds ?? eligibility.eligibleIds, expiredPushHashes);
      if (cleanupTimer !== null) clearIntervalFn(cleanupTimer);
      cleanupTimer = null;
      return removed;
    } catch {
      retryPushCleanup();
      return 0;
    }
  }

  function isMonitoringCurrentlyActive() {
    if (stopped || resumeRequired || timer === null || !enabled()) return false;
    try { return store.snapshot().monitoring === true; } catch { return false; }
  }

  function canSendOpening(sub, openingId, signal) {
    if (signal.aborted || stopped || resumeRequired || timer === null || !enabled()) return false;
    const live = readVerifiedEligibility();
    if (!live.verified || !live.eligibleIds.has(sub.userId)) return false;
    try {
      return eligibleOpenings(store.snapshot(), isRestoreBlocked()).some(ep => ep.id === openingId && sub.createdAt < ep.openedAt) &&
        pushStore.hasActiveSubscription(sub.id, sub.userId, sub.endpointHash);
    } catch {
      return false;
    }
  }

  function pruneExpired() {
    if (!expiredPushHashes.size) {
      expiryWarning = false;
      return;
    }
    try {
      const pruned = pushStore.pruneByHashes([...expiredPushHashes]);
      expiredPushHashes.clear();
      expiryWarning = false;
      if (pruned > 0) logger.info?.(`[buzz-push] Pruned ${pruned} expired push subscription(s).`);
    } catch {
      if (!expiryWarning) logger.warn?.('[buzz-push] Expired subscription cleanup deferred.');
      expiryWarning = true;
    }
  }

  async function dispatchPush(openings) {
    const eligibility = readVerifiedEligibility();
    if (!eligibility.verified) return;
    const controller = new AbortController();
    pushInFlight = controller;
    try {
      // Account cleanup is best-effort in evaluate(). The per-send authority
      // check remains mandatory even when a cleanup write fails.
      const vapid = pushStore.ensureVapidKeypair();
      const subscriptions = pushStore.listSubscriptions(controller.signal);
      // Account handoff changes the row ID, not the provider endpoint.
      const present = new Set(subscriptions.map(sub => sub.endpointHash));
      for (const hash of expiredPushHashes) if (!present.has(hash)) expiredPushHashes.delete(hash);
      let targets = subscriptions.filter(sub => !expiredPushHashes.has(sub.endpointHash));
      pruneExpired();
      if (!targets.length) return;
      // Each opening gets its own fan-out. Await it before starting another so the
      // subscription worker limit applies across simultaneous and pending openings.
      for (const [openingId, fence] of openings) {
        if (controller.signal.aborted) break;
        if (fence?.aborted) continue;
        const signal = fence ? AbortSignal.any([controller.signal, fence]) : controller.signal;
        const result = await pushSender.sendBatch(targets, vapid, {
          signal,
          onGone: hash => {
            // Publish expiry before any other worker or account can reuse the endpoint.
            expiredPushHashes.add(hash);
            pushIntents.invalidate(null, hash);
            pruneExpired();
          },
          canSend: sub => canSendOpening(sub, openingId, signal)
        });
        if (result.goneIds.length > 0) {
          targets = targets.filter(sub => !result.goneIds.includes(sub.id));
          if (!targets.length) break;
        }
      }
    } catch {
      logger.warn?.('[buzz-push] Closed-tab push dispatch unavailable.');
    } finally {
      const cancelled = controller.signal.aborted;
      controller.abort();
      if (pushInFlight === controller) pushInFlight = null;
      if (pushPending.size && !cancelled && isMonitoringCurrentlyActive()) {
        const pending = new Map(pushPending);
        pushPending.clear();
        schedulePushDispatch(pending);
      }
    }
  }

  function schedulePushDispatch(openings) {
    if (!pushStore || !pushSender || !isMonitoringCurrentlyActive()) return;
    if (runtimeLifecycle && !runtimeLifecycle.isAccepting()) return;
    if (pushInFlight) {
      for (const [id, fence] of openings) pushPending.set(id, fence);
      return;
    }
    const run = () => dispatchPush(openings);
    void (runtimeLifecycle ? runtimeLifecycle.run('buzz-push', run) : run()).catch(() => {});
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
    pushIntents.invalidate();
    resumeRequired = true;
    // Access is already denied. Persist the pause with its normal retry,
    // without reporting storage failure as a temporary loss of push status.
    if (timer !== null) retryPause();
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
    const beforeIds = pushStore
      ? new Set((store.snapshot()?.episodes || []).map(ep => ep.id))
      : null;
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
    if (pushStore) {
      reconcilePushSubscriptions();
      // Restore fences server history and camera evidence, not independent live Pi checks.
      const openings = new Map();
      for (const ep of eligibleOpenings(next, restoreSpanned)) {
        if (!beforeIds.has(ep.id)) openings.set(ep.id, livePiOpening(ep) ? null : restoreFence.signal);
      }
      if (openings.size) schedulePushDispatch(openings);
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
    if (cleanupTimer !== null) clearIntervalFn(cleanupTimer);
    cleanupTimer = null;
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
    // An interrupted removal can finish during startup without a browser request. A paused
    // monitor has no acquisition tick to reconcile those accounts. Never contact a device here.
    reconcilePushSubscriptions();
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
      const result = decorate(store.setMonitoring(value));
      if (value === true) ensurePushKeysBestEffort();
      return result;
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
    if (!value || !enabled()) pushIntents.invalidate();
    if (value && (!enabled() || resumeRequired)) {
      pause(); // Persist the explicit resume requirement before revealing access.
    }
    const result = save();
    if (!value) {
      resumeRequired = true;
      pause();
    } else {
      ensurePushKeysBestEffort();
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

  function requirePushStore({ enroll = false } = {}) {
    // Status and revocation use independent storage. Only new enrollment must
    // wait for an outstanding pause to reconcile the incident ledger.
    requireFeature(enroll);
    if (!pushStore) throw Object.assign(new Error('Web Push is unavailable.'), { code: 'BUZZ_UNAVAILABLE' });
    return pushStore;
  }

  function pushIntent(userId, session, operation, ticket, target, revision) {
    const storeRef = requirePushStore();
    if (operation !== 'settle') {
      const owned = operation === 'subscribe' ? [] : storeRef.statusForUser(userId, expiredPushHashes).endpointHashes;
      return pushIntents.prepare(userId, session, operation, target, revision, owned, () => {
        // Do not cancel a competing enrollment on the strength of a proposal
        // we already know the writer would reject. No key regeneration here.
        const { retainedIds } = enrollmentKey(userId, target.publicKey, true);
        storeRef.checkEnrollmentTarget(userId, target.endpoint, expiredPushHashes, target.reuse === true, retainedIds);
      });
    }
    pushIntents.settle(userId, session, ticket);
    assertPushSettled(userId);
    return { settled: true };
  }

  function assertPushSettled(userId) {
    if (pushIntents.active(userId)) throw Object.assign(new Error('Push change pending.'), { code: 'BUZZ_PUSH_PENDING' });
  }

  function pushStatus(userId, includeDelivery = false) {
    const storeRef = requirePushStore();
    if (!includeDelivery) assertPushSettled(userId);
    reconcilePushSubscriptions();
    const vapid = storeRef.ensureVapidKeypair();
    const status = storeRef.statusForUser(userId, expiredPushHashes);
    let monitoring = false;
    try { monitoring = !resumeRequired && store.snapshot().monitoring === true; } catch { monitoring = false; }
    if (pushIntents.active(userId)) return { publicKey: vapid.publicKey, ...status, monitoring, writePending: true };
    return { publicKey: vapid.publicKey, ...status, monitoring };
  }

  function enrollmentKey(userId, expectedKey, preparing = false) {
    const storeRef = requirePushStore({ enroll: true });
    const eligibility = readVerifiedEligibility();
    if (hasEligibilityChecker && !eligibility.verified) {
      throw Object.assign(new Error('Monitoring incident state is unavailable.'), { code: 'BUZZ_UNAVAILABLE' });
    }
    if (eligibility.verified) {
      if (!preparing) storeRef.pruneIneligibleUsers(eligibility.retainedIds ?? eligibility.eligibleIds, expiredPushHashes);
      if (!eligibility.eligibleIds.has(userId)) {
        throw Object.assign(new Error('Forbidden.'), { code: 'BUZZ_FORBIDDEN' });
      }
    }
    const vapid = preparing ? storeRef.readVapidKeypair() : storeRef.ensureVapidKeypair();
    if (!vapid || (expectedKey !== undefined && expectedKey !== vapid.publicKey)) {
      throw Object.assign(new Error('Push signing key changed.'), { code: 'BUZZ_PUSH_STALE' });
    }
    return { vapid, retainedIds: eligibility.verified ? eligibility.retainedIds ?? eligibility.eligibleIds : null };
  }

  function subscribePush(userId, input, expectedKey) {
    const { vapid } = enrollmentKey(userId, expectedKey);
    const status = pushStore.subscribe(userId, input, expiredPushHashes);
    return { publicKey: vapid.publicKey, ...status, subscribed: true };
  }

  function removalResult(status) {
    // The mutation already committed. Optional signing metadata cannot undo it.
    let publicKey = null;
    try { publicKey = pushStore.readVapidKeypair()?.publicKey ?? null; }
    catch { /* A broken signing key still blocks enrollment and delivery. */ }
    return { publicKey, ...status, subscribed: false };
  }

  function unsubscribePush(userId, input) {
    return removalResult(requirePushStore().unsubscribe(userId, input?.endpoint, expiredPushHashes));
  }

  function revokeUserPush(userId) {
    return removalResult(requirePushStore().revokeUser(userId, expiredPushHashes));
  }

  function notifyRestoreMutation() {
    pushIntents.invalidate();
    interrupted = true;
    clearReason();
    inFlight?.abort();
    restoreFence.abort();
    restoreFence = new AbortController();
  }

  return {
    start, stop, setMonitoring, withFlagMutation, notifyRestoreMutation,
    reconcilePushSubscriptions,
    pendingPushCleanup,
    revokeDisabledPush: userId => {
      pushIntents.invalidate(userId);
      try { return pushStore?.revokeUser(userId, expiredPushHashes, true); }
      catch (error) { retryPushCleanup(); throw error; }
    },
    snapshot: () => access('snapshot'),
    review: (input, actor) => access('review', input, actor),
    mute: (input, actor) => access('mute', input, actor),
    unmute: (input, actor) => access('unmute', input, actor),
    pushStatus, pushIntent,
    pushRevision: (id, session) => !stopped && enabled() ? pushIntents.observe(id, session) : null,
    consumePushIntent: (...args) => {
      requirePushStore();
      return pushIntents.consume(...args);
    },
    subscribePush,
    unsubscribePush,
    revokeUserPush
  };
}

module.exports = { createBuzzService };
