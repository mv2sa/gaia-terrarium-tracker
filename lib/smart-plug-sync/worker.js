'use strict';

const { isHardwareTarget, projectTargetDesired, sameDesiredProjection, targetHardwareType } = require('./timing');
const { reconcileTriggerShelly } = require('./trigger-engine');
const { reconcileOverrideShelly, endManualOverride } = require('./override');
const { createPlugTelemetryObserver, isSensitivePlugError } = require('./telemetry');

const reasons = new Set(['unavailable', 'unknown-mutation', 'ownership', 'foreign-job', 'timer', 'plug-fault', 'cooldown',
  'configuration', 'clock-or-edge', 'slots', 'identity', 'model', 'auth-disabled', 'challenge', 'auth', 'credentials',
  'address', 'host-policy', 'baseline-changed', 'baseline-unavailable', 'legacy-binding', 'feature-disabled',
  'external-override-interrupted']);

const DEVICE_METHODS = ['getSwitch', 'getConfig', 'getClock', 'listJobs', 'createJob', 'updateJob', 'deleteJob', 'setOutput'];

function sameOverrideIntent(left, right) {
  return left?.id === right?.id && (left?.state === 'cancelling') === (right?.state === 'cancelling') &&
    (left?.state === 'resuming') === (right?.state === 'resuming');
}

function observeDeviceFailures(outlet, reportFailure) {
  if (!outlet) return outlet;
  const observed = { ...outlet };
  for (const method of DEVICE_METHODS) {
    if (typeof outlet[method] !== 'function') continue;
    observed[method] = async (...args) => {
      try { return await outlet[method](...args); }
      catch (error) {
        if (error?.code !== 'aborted') reportFailure(error);
        throw error;
      }
    };
  }
  return observed;
}
function emitReconcileEvent(auditLog, ctx, evt) {
  if (!auditLog || !evt?.event) return;
  if (evt.event === 'trigger_inhibited') {
    auditLog.record({
      severity: 'info', category: 'trigger', event: 'trigger_inhibited', outcome: 'inhibited',
      actor: { type: 'system', userId: null }, ...ctx, reason: evt.reason || null, details: evt.details
    }, { coalesceKey: `inhibit:${ctx.bindingId}:${evt.reason || 'none'}` });
    return;
  }
  if (evt.event === 'schedule_edge_deferred') {
    auditLog.record({
      severity: 'info', category: 'schedule', event: 'schedule_edge_deferred', outcome: 'pending',
      actor: { type: 'system', userId: null }, ...ctx, reason: 'clock-or-edge', details: evt.details
    }, { coalesceKey: `edge:${ctx.bindingId}` });
    return;
  }
  const category = evt.event.startsWith('trigger_') ? 'trigger'
    : evt.event.startsWith('steady_') ? 'lifecycle' : 'schedule';
  auditLog.record({
    severity: 'info', category, event: evt.event, outcome: 'ok',
    actor: { type: 'system', userId: null }, ...ctx, details: evt.details
  });
}

function createSmartPlugSyncWorker({
  store, canRun, featureEnabled, hardwareCardsEnabled = () => true,
  connect, reconcile, reconcileTrigger = reconcileTriggerShelly, reconcileOverride = reconcileOverrideShelly,
  readTelemetry = null, auditLog = null, telemetryCache = null,
  telemetryObserver = createPlugTelemetryObserver({ auditLog, telemetryCache }),
  nowMs, readBaseline, timezone, hostMode = 'allowlist', lockRetryDelayMs = 40, lockRetryAttempts = 50
}) {
  async function admitted() {
    try { return await featureEnabled() === true && await canRun() === true; } catch (_) { return false; }
  }
  function hardwareEnabled() {
    try { return hardwareCardsEnabled() === true; } catch (_) { return false; }
  }
  function publicResult(binding) {
    return { status: binding.status, ...(binding.reason ? { reason: binding.reason } : {}),
      ...(typeof binding.output === 'boolean' ? { output: binding.output } : {}) };
  }
  function eventContext(binding, plugName = null) {
    return {
      terrariumId: binding.terrariumId, target: binding.target,
      bindingId: binding.id, plugId: binding.plugId, plugName
    };
  }
  function logStatusChange(prev, next, plugName) {
    if (!auditLog) return;
    const ctx = eventContext(next, plugName);
    if (next.status === 'attention' && (prev.status !== 'attention' || prev.reason !== next.reason)) {
      const event = next.reason === 'unknown-mutation' ? 'journal_in_flight_quarantined' : 'attention_entered';
      auditLog.record({
        severity: next.reason === 'unknown-mutation' ? 'critical' : 'error',
        category: 'journal', event, outcome: 'failed',
        actor: { type: 'system', userId: null }, ...ctx, reason: next.reason || null,
        details: {
          previousStatus: prev.status,
          ...(next.journal?.inFlight?.action ? { inFlightAction: next.journal.inFlight.action } : {})
        }
      });
    } else if (prev.status === 'attention' && next.status !== 'attention') {
      auditLog.record({
        severity: 'info', category: 'journal', event: 'attention_cleared', outcome: 'recovered',
        actor: { type: 'system', userId: null }, ...ctx,
        details: { previousReason: prev.reason || null, nextStatus: next.status }
      });
    }
    if (next.status === 'stop_pending' && next.reason &&
        (prev.status !== 'stop_pending' || prev.reason !== next.reason)) {
      auditLog.record({
        severity: 'warn', category: 'lifecycle', event: 'binding_stop_deferred', outcome: 'pending',
        actor: { type: 'system', userId: null }, ...ctx, reason: next.reason
      }, { coalesceKey: `stop-defer:${ctx.bindingId}:${next.reason}` });
    }
  }
  function update(state, index, result, plugName = null) {
    const binding = state.bindings[index];
    const reason = reasons.has(result.reason) ? result.reason : result.reason ? 'unavailable' : undefined;
    const next = { ...binding, status: result.status };
    delete next.reason;
    delete next.output;
    if (result.retireOverride) delete next.override;
    if (reason) next.reason = reason;
    if (typeof result.output === 'boolean') next.output = result.output;
    if (result.triggerState !== undefined) next.triggerState = result.triggerState;
    const resultChanged = JSON.stringify(publicResult(binding)) !== JSON.stringify(publicResult(next));
    const triggerChanged = result.triggerState !== undefined &&
      JSON.stringify(binding.triggerState || null) !== JSON.stringify(next.triggerState || null);
    if (resultChanged || triggerChanged || result.retireOverride) {
      state.bindings[index] = next;
      store.write(state);
      logStatusChange(binding, next, plugName);
    }
    return publicResult(next);
  }
  function projectionFailure(binding) {
    if (isHardwareTarget(binding.target) && !hardwareEnabled()) return 'feature-disabled';
    try {
      const current = projectTargetDesired(readBaseline(binding.terrariumId), binding.target, timezone, nowMs());
      return sameDesiredProjection(current, binding.desired) ? null : 'baseline-changed';
    } catch (_) { return 'baseline-unavailable'; }
  }
  function prepare(state, index) {
    const binding = state.bindings[index];
    const plug = state.plugs.find(item => item.id === binding.plugId) || null;
    const plugName = plug?.name || null;
    if (binding.journal?.inFlight) return { result: update(state, index, { status: 'attention', reason: 'unknown-mutation' }, plugName) };
    if (binding.stopping && binding.journal === null) {
      state.bindings.splice(index, 1); store.write(state);
      auditLog?.record({
        severity: 'info', category: 'lifecycle', event: 'binding_released_locally', outcome: 'ok',
        actor: { type: 'system', userId: null }, ...eventContext(binding, plugName)
      });
      return { result: { status: 'stopped' } };
    }
    if (!binding.stopping && binding.reason === 'external-override-interrupted') {
      return { result: publicResult(binding) };
    }
    let reason;
    if (hostMode === 'private-lan' && binding.hostMode !== 'private-lan') reason = 'host-policy';
    else if (!binding.stopping && binding.legacyTimingId) reason = 'legacy-binding';
    else if (!binding.stopping) reason = projectionFailure(binding);
    if (reason) return { result: update(state, index, { status: 'attention', reason }, plugName) };
    if (!plug) return { result: update(state, index, { status: 'attention', reason: 'ownership' }, plugName) };
    return { binding: structuredClone(binding), plug: { ...plug } };
  }
  const locate = (state, key) => state.bindings.findIndex(b => b.id === key.id);
  async function withStateLock(fn) {
    for (let attempt = 0; ; attempt++) {
      try { return await store.withLock(fn); }
      catch (err) {
        if (err?.code !== 'SMART_PLUG_SYNC_BUSY' || attempt >= lockRetryAttempts) throw err;
        await new Promise(resolve => setTimeout(resolve, lockRetryDelayMs));
      }
    }
  }
  async function persist(key, journal, triggerState, appliedOverride) {
    return withStateLock(() => {
      const state = store.read(), index = locate(state, key);
      if (index < 0) throw Object.assign(new Error('Binding disappeared'), { code: 'ownership' });
      const current = state.bindings[index];
      const activeRuleId = current.journal?.activeTrigger?.ruleId || current.triggerState?.activeRuleId;
      current.journal = journal;
      if (triggerState !== undefined) {
        if (triggerState === null) delete current.triggerState;
        else current.triggerState = triggerState;
      }
      if (appliedOverride) {
        const { id, appliedAtMs } = appliedOverride;
        const currentOverride = current.override?.id === id;
        if (currentOverride) {
          const overrideState = current.override.state === 'cancelling' ? 'cancelling' : 'active';
          current.override = { ...current.override, state: overrideState, appliedAtMs };
        }
        if (['trigger', 'timer_and_trigger'].includes(current.desired.kind)) {
          current.triggerState = {
            ...current.triggerState,
            activeRuleId: null, activeUntilMs: null, activeTimerStartedAt: null, activeTimerDuration: null,
            ...(activeRuleId ? { lastEndedMs: Math.max(current.triggerState?.lastEndedMs ?? 0, appliedAtMs) } : {}),
            inhibitedReason: currentOverride ? 'manual-override' : null
          };
        }
      }
      store.write(state);
      if (appliedOverride && activeRuleId) {
        const plug = state.plugs.find(item => item.id === current.plugId);
        emitReconcileEvent(auditLog, eventContext(current, plug?.name), {
          event: 'trigger_released', details: { ruleId: activeRuleId, endCause: 'manual-override' }
        });
      }
    });
  }
  async function settleOverrideInState(key, binding, { interrupted = false, resume = false } = {}) {
    let hardwareType = null;
    try { hardwareType = targetHardwareType(readBaseline(binding.terrariumId), binding.target); }
    catch (_) { /* Treat an unclassified trigger binding conservatively. */ }
    let nextBinding = null;
    await withStateLock(() => {
      const state = store.read(), index = locate(state, key);
      if (index < 0) return;
      const fresh = state.bindings[index];
      // Saving settings or requesting resume cannot erase a physical stop observed on this binding.
      // An already requested Stop sync still owns verified disarm.
      if (interrupted ? fresh.stopping : !sameOverrideIntent(fresh.override, binding.override)) return;
      if (fresh.override?.state !== 'resuming' || !resume) {
        const endedAtMs = fresh.override?.state === 'cancelling' ? Math.max(nowMs(), fresh.override.expiresAtMs) : nowMs();
        endManualOverride(fresh, { hardwareType, endedAtMs, resume });
      }
      if (interrupted) {
        update(state, index, { status: 'attention', reason: 'external-override-interrupted' });
      } else {
        store.write(state);
      }
      nextBinding = structuredClone(state.bindings[index]);
    });
    return nextBinding;
  }
  async function pauseInterruptedOverride(key, binding, ctx, readback) {
    auditLog?.record({
      severity: 'warn', category: 'relay', event: 'relay_anomaly_detected', outcome: 'failed',
      actor: { type: 'device', userId: null }, ...ctx, reason: 'external-override-interrupted',
      details: { overrideId: binding.override.id, output: readback.output, source: readback.source }
    });
    auditLog?.record({
      severity: 'warn', category: 'override', event: 'override_cancelled', outcome: 'ok',
      actor: { type: 'device', userId: null }, ...ctx, reason: 'external-override-interrupted',
      details: { overrideId: binding.override.id, resumeTarget: binding.desired?.kind || 'schedule' }
    });
    const refreshed = await settleOverrideInState(key, binding, { interrupted: true });
    return refreshed ? publicResult(refreshed) : { status: 'pending' };
  }
  function finish(state, index, binding, result, plugName) {
    const fresh = state.bindings[index];
    if (fresh.journal?.inFlight) return update(state, index, { status: 'attention', reason: 'unknown-mutation' }, plugName);
    if (!fresh.stopping && fresh.reason === 'external-override-interrupted') return publicResult(fresh);
    if (binding.stopping && result?.status === 'stopped') {
      state.bindings.splice(index, 1); store.write(state);
      auditLog?.record({
        severity: 'info', category: 'lifecycle', event: 'binding_stop_verified', outcome: 'ok',
        actor: { type: 'system', userId: null }, ...eventContext(binding, plugName),
        details: { verifiedOutput: false }
      });
      return { status: 'stopped' };
    }
    if (!binding.stopping && fresh.stopping && result?.status !== 'attention') {
      return update(state, index, { status: 'stop_pending' }, plugName);
    }
    if (!binding.stopping && !fresh.stopping && fresh.desired?.generation !== binding.desired?.generation) {
      return update(state, index, { status: 'pending' }, plugName);
    }
    if (!binding.stopping && !fresh.stopping && !sameOverrideIntent(fresh.override, binding.override)) {
      return update(state, index, { status: 'pending' }, plugName);
    }
    const allowed = ['synced', 'pending', 'attention'].includes(result?.status);
    const retryResume = fresh.override?.state === 'resuming' && result?.status === 'synced' &&
      (fresh.journal?.activeOverride || typeof result.output !== 'boolean');
    const status = retryResume ? 'pending' : allowed ? result.status : 'attention';
    const nextPatch = {
      ...result,
      output: status === 'synced' && !fresh.stopping ? result.output : undefined,
      status: fresh.stopping && status === 'pending' ? 'stop_pending' : status,
      retireOverride: fresh.override?.state === 'resuming' && status === 'synced'
    };
    if (result?.overrideApplied && fresh.override && fresh.override.id === binding.override?.id) {
      auditLog?.record({
        severity: 'info', category: 'override', event: 'override_applied', outcome: 'ok',
        actor: { type: 'system', userId: null }, ...eventContext(fresh, plugName),
        details: {
          overrideId: fresh.override.id, output: fresh.override.output,
          hardwareToggleAfterSec: result.overrideApplied.hardwareToggleAfterSec
        }
      });
    }
    return update(state, index, nextPatch, plugName);
  }
  async function executeReconcile({ key, activeBinding, outlet, intentCurrent, onTelemetry, onEvent }) {
    const isTriggerKind = activeBinding.desired?.kind === 'trigger' || activeBinding.desired?.kind === 'timer_and_trigger';
    if (isTriggerKind) {
      return reconcileTrigger({
        outlet, desired: activeBinding.stopping ? null : activeBinding.desired, journal: activeBinding.journal, nowMs,
        persist: (journal, nextTriggerState) => persist(key, journal, nextTriggerState), checkIntent: intentCurrent,
        readTelemetry, terrariumId: activeBinding.terrariumId, triggerState: activeBinding.triggerState,
        onTelemetry, onEvent
      });
    }
    return reconcile({
      outlet, desired: activeBinding.stopping ? null : activeBinding.desired, journal: activeBinding.journal,
      nowMs, persist: journal => persist(key, journal), checkIntent: intentCurrent,
      onTelemetry, onEvent
    });
  }
  async function work(key) {
    const prepared = await withStateLock(async () => {
      if (!await admitted()) return { result: { status: 'disabled' } };
      const state = store.read(), index = locate(state, key);
      return index < 0 ? null : prepare(state, index);
    });
    if (!prepared) return null;
    if (prepared.result) return prepared.result;
    let { binding } = prepared;
    const { plug } = prepared;
    const ctx = eventContext(binding, plug.name);
    let connected = false, result, failure;
    const secrets = [plug.password, plug.address];
    const startedMs = nowMs();
    let latestReadback;
    const onTelemetry = (sw, latencyMs) => {
      if (typeof sw?.output !== 'boolean') return;
      latestReadback = { sw, latencyMs };
      telemetryObserver.readback(ctx, sw, { latencyMs, secrets, recovery: 'deferred' });
    };
    let reportedFailure;
    const reportFailure = (error, reconcileFault = true) => {
      reportedFailure = error;
      telemetryObserver.failure(ctx, error?.code, { latencyMs: Math.max(0, nowMs() - startedMs), secrets, reconcileFault });
    };
    const onEvent = evt => emitReconcileEvent(auditLog, ctx, evt);
    let resumeInterruption;
    const intentCurrent = () => {
      if (binding.stopping) return true;
      const fresh = store.read().bindings.find(b => b.id === key.id);
      return Boolean(fresh && !fresh.stopping && !resumeInterruption &&
        fresh.desired?.generation === binding.desired?.generation &&
        sameOverrideIntent(fresh.override, binding.override));
    };
    try {
      const client = await connect({ address: plug.address, password: plug.password, deviceId: plug.deviceId });
      const outlet = observeDeviceFailures(client, reportFailure);
      connected = true;
      onTelemetry(outlet?.initialSwitch, Math.max(0, nowMs() - startedMs));
      // An active override needs readback even if a save changed its intent while connecting.
      // The active path cannot dispatch an override write, and expiry still requires a matching ID.
      if (intentCurrent() || (!binding.stopping && binding.override?.state === 'active')) {
        if (!binding.stopping && binding.override) {
          const ovRes = await reconcileOverride({
            hardwareType: binding.override.state === 'pending' && binding.override.output
              ? targetHardwareType(readBaseline(binding.terrariumId), binding.target) : null,
            outlet, binding, persist: (journal, appliedOverride) => persist(key, journal, undefined, appliedOverride),
            checkIntent: intentCurrent, nowMs, onTelemetry
          });
          if (ovRes?.status === 'override_expired' || ovRes?.status === 'override_resume_ready') {
            const refreshed = await settleOverrideInState(key, binding, { resume: true });
            if (refreshed && ovRes.status === 'override_expired') auditLog?.record({
              severity: 'info', category: 'override', event: 'override_expired', outcome: 'ok',
              actor: { type: 'system', userId: null }, ...ctx,
              details: {
                overrideId: binding.override.id, expiredCause: ovRes.expiredCause,
                resumeTarget: binding.desired?.kind || 'schedule'
              }
            });
            if (refreshed) {
              binding = refreshed;
              const monitorResume = sw => {
                onTelemetry(sw);
                if (binding.override.appliedAtMs != null && sw?.output === false && sw.source === 'button') resumeInterruption = sw;
              };
              result = await executeReconcile({ key, activeBinding: binding, outlet, intentCurrent, onTelemetry: monitorResume, onEvent });
              if (resumeInterruption) result = await pauseInterruptedOverride(key, binding, ctx, resumeInterruption);
            } else {
              result = { status: 'pending' };
            }
          } else if (ovRes?.status === 'override_refused_fault') {
            auditLog?.record({
              severity: 'error', category: 'override', event: 'override_refused', outcome: 'refused',
              actor: { type: 'device', userId: null }, ...ctx, reason: 'plug-fault',
              details: {
                overrideId: binding.override.id, output: binding.override.output,
                faults: Array.isArray(ovRes.faults) ? ovRes.faults : []
              }
            });
            const refreshed = await settleOverrideInState(key, binding);
            if (refreshed) binding = refreshed;
            result = { status: 'pending' };
          } else if (ovRes?.status === 'override_interrupted') {
            result = await pauseInterruptedOverride(key, binding, ctx, ovRes);
          } else {
            result = ovRes;
          }
        } else {
          result = await executeReconcile({ key, activeBinding: binding, outlet, intentCurrent, onTelemetry, onEvent });
        }
      }
      if (latestReadback && !reportedFailure && ['synced', 'stopped'].includes(result?.status)) {
        const { sw, latencyMs } = latestReadback;
        telemetryObserver.readback(ctx, sw, { latencyMs, secrets, recovery: 'reconciled' });
      }
    } catch (error) { failure = error; }
    return withStateLock(() => {
      const state = store.read(), index = locate(state, key);
      if (index < 0) return null;
      if (failure) {
        const fresh = state.bindings[index];
        if (failure !== reportedFailure) reportFailure(failure, connected);
        if (fresh.journal?.inFlight) return update(state, index, { status: 'attention', reason: 'unknown-mutation' }, plug.name);
        const attention = connected || isSensitivePlugError(failure?.code);
        return update(state, index, {
          status: attention ? 'attention' : fresh.stopping ? 'stop_pending' : 'pending',
          reason: attention && reasons.has(failure.code) ? failure.code : 'unavailable'
        }, plug.name);
      }
      return finish(state, index, binding, result, plug.name);
    });
  }
  async function runOnce({ stopsOnly = false } = {}) {
    if (!await admitted()) return { status: 'disabled' };
    let keys;
    try {
      keys = store.read().bindings.filter(b => !stopsOnly || b.stopping)
        .sort((a, b) => Number(b.stopping) - Number(a.stopping))
        .map(({ id, terrariumId, target, plugId }) => ({ id, terrariumId, target, plugId }));
    }
    catch (_) { return { status: 'attention', reason: 'unavailable' }; }
    if (!keys.length) return { status: 'idle' };
    const results = new Array(keys.length);
    let cursor = 0;
    let disabled = false;
    async function lane() {
      while (!disabled && cursor < keys.length) {
        const index = cursor++;
        const key = keys[index];
        try {
          const result = await (store.withPlugLock ? store.withPlugLock(key.plugId, () => work(key)) : work(key));
          if (result?.status === 'disabled') disabled = true;
          if (result) results[index] = { ...key, ...result };
        } catch (_) { results[index] = { ...key, status: 'attention', reason: 'unavailable' }; }
      }
    }
    await Promise.all(Array.from({ length: Math.min(keys.length, 4) }, lane));
    return disabled ? { status: 'disabled' } : { status: 'ok', results: results.filter(Boolean) };
  }
  return { runOnce };
}

module.exports = { createSmartPlugSyncWorker };
