'use strict';

const { isHardwareTarget, projectTargetDesired, sameDesiredProjection, targetHardwareType } = require('./timing');
const { reconcileTriggerShelly } = require('./trigger-engine');
const { reconcileOverrideShelly, isWaterLoad } = require('./override');

const reasons = new Set(['unavailable', 'unknown-mutation', 'ownership', 'foreign-job', 'timer',
  'configuration', 'clock-or-edge', 'slots', 'identity', 'model', 'auth-disabled', 'challenge', 'auth', 'credentials',
  'address', 'host-policy', 'baseline-changed', 'baseline-unavailable', 'legacy-binding', 'feature-disabled',
  'external-override-interrupted']);
const sensitiveErrors = new Set(['identity', 'model', 'auth-disabled', 'challenge', 'auth', 'credentials', 'address', 'configuration', 'response']);
const AUTH_FAULT_CODES = new Set(['auth', 'auth-disabled', 'challenge', 'credentials']);
const IDENTITY_FAULT_CODES = new Set(['identity', 'model', 'address', 'host-policy']);
const CONFIG_FAULT_CODES = new Set([
  'configuration', 'ownership', 'foreign-job', 'timer', 'slots',
  'baseline-changed', 'baseline-unavailable', 'legacy-binding', 'feature-disabled'
]);
const CRITICAL_ELECTRICAL_FAULTS = new Set(['overtemp', 'overpower', 'overcurrent']);

function faultEventForCode(code) {
  if (AUTH_FAULT_CODES.has(code)) return 'plug_auth_fault';
  if (IDENTITY_FAULT_CODES.has(code)) return 'plug_identity_fault';
  if (CONFIG_FAULT_CODES.has(code)) return 'plug_config_fault';
  return 'plug_unreachable';
}

function logTelemetryTransitions(auditLog, ctx, readback, activeFaultKeys = null) {
  if (!auditLog || !readback) return;
  const { telemetry, transitions } = readback;
  if (transitions.recoveredFromOutage) {
    const clearKey = activeFaultKeys?.get(ctx.plugId) || `fault:${ctx.plugId}`;
    activeFaultKeys?.delete(ctx.plugId);
    auditLog.record({
      severity: 'info', category: 'fault', event: 'plug_recovered', outcome: 'recovered',
      actor: { type: 'system', userId: null }, ...ctx,
      details: {
        consecutiveFailures: transitions.recoveredFromOutage.consecutiveFailures,
        outageDurationSec: transitions.recoveredFromOutage.outageDurationSec,
        apowerW: telemetry.apowerW, voltageV: telemetry.voltageV
      }
    }, { clearCoalesceKey: clearKey });
  }
  if (transitions.newFaults.length) {
    const critical = transitions.newFaults.some(f => CRITICAL_ELECTRICAL_FAULTS.has(f));
    auditLog.record({
      severity: critical ? 'critical' : 'error', category: 'telemetry', event: 'power_fault_detected',
      outcome: 'failed', actor: { type: 'device', userId: null }, ...ctx, reason: transitions.newFaults[0],
      details: {
        faults: transitions.newFaults, apowerW: telemetry.apowerW,
        voltageV: telemetry.voltageV, internalTempC: telemetry.internalTempC
      }
    });
  }
  if (transitions.clearedFaults.length) {
    auditLog.record({
      severity: 'info', category: 'telemetry', event: 'power_fault_cleared', outcome: 'cleared',
      actor: { type: 'device', userId: null }, ...ctx,
      details: { faults: transitions.clearedFaults }
    });
  }
  if (transitions.powerWhileOff) {
    auditLog.record({
      severity: 'warn', category: 'relay', event: 'relay_anomaly_detected', outcome: 'failed',
      actor: { type: 'device', userId: null }, ...ctx, reason: 'power-while-off',
      details: { output: false, apowerW: telemetry.apowerW, voltageV: telemetry.voltageV, source: telemetry.source }
    });
  }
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
  nowMs, readBaseline, timezone, hostMode = 'allowlist', lockRetryDelayMs = 40, lockRetryAttempts = 50
}) {
  const activeFaultKeys = new Map();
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
    } else if (next.status === 'stop_pending' && prev.status !== 'stop_pending' && next.reason) {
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
    if (reason) next.reason = reason;
    if (typeof result.output === 'boolean') next.output = result.output;
    if (result.triggerState !== undefined) next.triggerState = result.triggerState;
    const resultChanged = JSON.stringify(publicResult(binding)) !== JSON.stringify(publicResult(next));
    const triggerChanged = result.triggerState !== undefined &&
      JSON.stringify(binding.triggerState || null) !== JSON.stringify(next.triggerState || null);
    if (resultChanged || triggerChanged) {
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
        severity: 'info', category: 'lifecycle', event: 'binding_stop_verified', outcome: 'ok',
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
      current.journal = journal;
      if (triggerState !== undefined) {
        if (triggerState === null) delete current.triggerState;
        else current.triggerState = triggerState;
      }
      if (appliedOverride && current.override?.id === appliedOverride.id) {
        current.override = { ...current.override, state: 'active', appliedAtMs: appliedOverride.appliedAtMs };
        if (['trigger', 'timer_and_trigger'].includes(current.desired.kind)) {
          current.triggerState = {
            ...current.triggerState,
            activeRuleId: null, activeUntilMs: null, activeTimerStartedAt: null, activeTimerDuration: null,
            inhibitedReason: 'manual-override'
          };
        }
      }
      store.write(state);
    });
  }
  async function clearOverrideInState(key, binding, { interrupted = false, applyCooldown = false } = {}) {
    let nextBinding = null;
    await withStateLock(() => {
      const state = store.read(), index = locate(state, key);
      if (index < 0) return;
      const fresh = state.bindings[index];
      if (!fresh.override || fresh.override.id !== binding.override?.id) return;
      delete fresh.override;
      if (interrupted && fresh.journal?.activeOverride) {
        fresh.journal = { ...fresh.journal, activeOverride: null };
      }
      if (fresh.triggerState) {
        const nextTs = { ...fresh.triggerState };
        if (nextTs.inhibitedReason === 'manual-override') nextTs.inhibitedReason = null;
        if (applyCooldown) nextTs.lastEndedMs = nowMs();
        fresh.triggerState = nextTs;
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
  function finish(state, index, binding, result, plugName) {
    const fresh = state.bindings[index];
    if (fresh.journal?.inFlight) return update(state, index, { status: 'attention', reason: 'unknown-mutation' }, plugName);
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
    if (!binding.stopping && !fresh.stopping && (fresh.override?.id || null) !== (binding.override?.id || null)) {
      return update(state, index, { status: 'pending' }, plugName);
    }
    const allowed = ['synced', 'pending', 'attention'].includes(result?.status);
    const status = allowed ? result.status : 'attention';
    const nextPatch = {
      ...result,
      output: status === 'synced' && !fresh.stopping ? result.output : undefined,
      status: fresh.stopping && status === 'pending' ? 'stop_pending' : status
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
    const prepared = await store.withLock(async () => {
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
    const onTelemetry = sw => {
      const readback = telemetryCache?.recordReadback(plug.id, sw);
      logTelemetryTransitions(auditLog, ctx, readback, activeFaultKeys);
    };
    const onEvent = evt => emitReconcileEvent(auditLog, ctx, evt);
    const intentCurrent = () => {
      if (binding.stopping) return true;
      const fresh = store.read().bindings.find(b => b.id === key.id);
      return Boolean(fresh && !fresh.stopping &&
        fresh.desired?.generation === binding.desired?.generation &&
        (fresh.override?.id || null) === (binding.override?.id || null));
    };
    const startedMs = nowMs();
    try {
      const outlet = await connect({ address: plug.address, password: plug.password, deviceId: plug.deviceId });
      connected = true;
      if (outlet?.initialSwitch) {
        const readback = telemetryCache?.recordReadback(plug.id, outlet.initialSwitch, { latencyMs: Math.max(0, nowMs() - startedMs) });
        logTelemetryTransitions(auditLog, ctx, readback, activeFaultKeys);
      }
      if (intentCurrent()) {
        if (!binding.stopping && binding.override) {
          const ovRes = await reconcileOverride({
            outlet, binding, persist: (journal, appliedOverride) => persist(key, journal, undefined, appliedOverride),
            checkIntent: intentCurrent, nowMs, onTelemetry
          });
          if (ovRes?.status === 'override_expired') {
            let hwType = null;
            try { hwType = targetHardwareType(readBaseline(binding.terrariumId), binding.target); } catch (_) { /* ignore */ }
            const applyCooldown = Boolean(binding.override.output === true && isWaterLoad(binding.target, hwType));
            auditLog?.record({
              severity: 'info', category: 'override', event: 'override_expired', outcome: 'ok',
              actor: { type: 'system', userId: null }, ...ctx,
              details: {
                overrideId: binding.override.id, expiredCause: ovRes.expiredCause,
                resumeTarget: binding.desired?.kind || 'schedule'
              }
            });
            const refreshed = await clearOverrideInState(key, binding, { applyCooldown });
            if (refreshed) {
              binding = refreshed;
              result = await executeReconcile({ key, activeBinding: binding, outlet, intentCurrent, onTelemetry, onEvent });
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
            const refreshed = await clearOverrideInState(key, binding);
            if (refreshed) binding = refreshed;
            result = { status: 'pending' };
          } else if (ovRes?.status === 'override_interrupted') {
            auditLog?.record({
              severity: 'warn', category: 'relay', event: 'relay_anomaly_detected', outcome: 'failed',
              actor: { type: 'device', userId: null }, ...ctx, reason: 'external-override-interrupted',
              details: { overrideId: binding.override.id, output: ovRes.output, source: ovRes.source }
            });
            auditLog?.record({
              severity: 'warn', category: 'override', event: 'override_cancelled', outcome: 'ok',
              actor: { type: 'device', userId: null }, ...ctx, reason: 'external-override-interrupted',
              details: { overrideId: binding.override.id, resumeTarget: binding.desired?.kind || 'schedule' }
            });
            const refreshed = await clearOverrideInState(key, binding, { interrupted: true });
            if (refreshed) binding = refreshed;
            result = refreshed ? publicResult(refreshed) : { status: 'pending' };
          } else {
            result = ovRes;
          }
        } else {
          result = await executeReconcile({ key, activeBinding: binding, outlet, intentCurrent, onTelemetry, onEvent });
        }
      }
    } catch (error) { failure = error; }
    return withStateLock(() => {
      const state = store.read(), index = locate(state, key);
      if (index < 0) return null;
      if (failure) {
        const fresh = state.bindings[index];
        const code = reasons.has(failure?.code) ? failure.code : (failure?.code === 'transport' || failure?.code === 'response' ? failure.code : 'unavailable');
        const failInfo = telemetryCache?.recordFailure(plug.id, code, { latencyMs: Math.max(0, nowMs() - startedMs) });
        const faultEvent = faultEventForCode(code);
        const nextFaultKey = `fault:${plug.id}:${code}`;
        const prevFaultKey = activeFaultKeys.get(plug.id);
        activeFaultKeys.set(plug.id, nextFaultKey);
        auditLog?.record({
          severity: sensitiveErrors.has(failure?.code) ? 'error' : 'warn',
          category: 'fault', event: faultEvent, outcome: 'failed',
          actor: { type: 'system', userId: null }, ...ctx, reason: code,
          details: { errorCode: code, consecutiveFailures: failInfo?.transitions?.consecutiveFailures ?? 1 }
        }, {
          coalesceKey: nextFaultKey,
          ...(prevFaultKey && prevFaultKey !== nextFaultKey ? { clearCoalesceKey: prevFaultKey } : {})
        });
        if (fresh.journal?.inFlight) return update(state, index, { status: 'attention', reason: 'unknown-mutation' }, plug.name);
        const attention = connected || sensitiveErrors.has(failure?.code);
        return update(state, index, {
          status: attention ? 'attention' : fresh.stopping ? 'stop_pending' : 'pending',
          reason: attention && reasons.has(failure.code) ? failure.code : 'unavailable'
        }, plug.name);
      }
      return finish(state, index, binding, result, plug.name);
    });
  }
  async function runOnce() {
    if (!await admitted()) return { status: 'disabled' };
    let keys;
    try { keys = store.read().bindings.map(({ id, terrariumId, target, plugId }) => ({ id, terrariumId, target, plugId })); }
    catch (_) { return { status: 'attention', reason: 'unavailable' }; }
    if (!keys.length) return { status: 'idle' };
    const results = [];
    for (const key of keys) {
      try {
        const result = await (store.withPlugLock ? store.withPlugLock(key.plugId, () => work(key)) : work(key));
        if (result?.status === 'disabled') return result;
        if (result) results.push({ ...key, ...result });
      } catch (_) { results.push({ ...key, status: 'attention', reason: 'unavailable' }); }
    }
    return { status: 'ok', results };
  }
  return { runOnce };
}

module.exports = { createSmartPlugSyncWorker };
