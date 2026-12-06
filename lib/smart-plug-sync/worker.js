'use strict';

const { projectFanTiming } = require('./timing');

const reasons = new Set(['unavailable', 'unknown-mutation', 'ownership', 'foreign-job', 'timer',
  'configuration', 'clock-or-edge', 'slots', 'identity', 'model', 'auth-disabled', 'challenge', 'auth', 'credentials',
  'address', 'host-policy', 'baseline-changed', 'baseline-unavailable']);
const sensitiveErrors = new Set(['identity', 'model', 'auth-disabled', 'challenge', 'auth', 'credentials', 'address', 'configuration', 'response']);

function createSmartPlugSyncWorker({ store, canRun, featureEnabled, connect, reconcile, nowMs, readBaseline, timezone, hostMode = 'allowlist' }) {
  async function admitted() {
    try { return await featureEnabled() === true && await canRun() === true; } catch (_) { return false; }
  }
  function publicResult(binding) {
    return { status: binding.status, ...(binding.reason ? { reason: binding.reason } : {}),
      ...(typeof binding.output === 'boolean' ? { output: binding.output } : {}) };
  }
  function update(state, result) {
    const binding = state.binding;
    const reason = reasons.has(result.reason) ? result.reason : result.reason ? 'unavailable' : undefined;
    const next = { ...binding, status: result.status };
    delete next.reason;
    delete next.output;
    if (reason) next.reason = reason;
    if (typeof result.output === 'boolean') next.output = result.output;
    if (JSON.stringify(publicResult(binding)) !== JSON.stringify(publicResult(next))) {
      state.binding = next;
      store.write(state);
    }
    return publicResult(next);
  }
  function projectionFailure(binding) {
    try {
      const current = projectFanTiming(readBaseline(binding.terrariumId), binding.timingId, timezone, nowMs());
      return current && ['start', 'end', 'timezone'].every(key => current[key] === binding.desired?.[key])
        ? null : 'baseline-changed';
    } catch (_) { return 'baseline-unavailable'; }
  }
  async function work(state) {
    const binding = state.binding;
    if (!binding) return { status: 'idle' };
    if (binding.journal?.inFlight) return update(state, { status: 'attention', reason: 'unknown-mutation' });
    if (binding.stopping && binding.journal === null) {
      state.binding = null;
      store.write(state);
      return { status: 'stopped' };
    }
    // Preserve prior server-env inhibition across upgrades: a legacy or allowlist-created binding
    // must never silently resume device contact just because SMART_PLUG_SYNC_BENCH_HOSTS is unset.
    if (hostMode === 'private-lan' && binding.hostMode !== 'private-lan') {
      return update(state, { status: 'attention', reason: 'host-policy' });
    }
    if (!binding.stopping) {
      const reason = projectionFailure(binding);
      if (reason) return update(state, { status: 'attention', reason });
    }
    const plug = state.plugs.find(item => item.id === binding.plugId);
    if (!plug) return update(state, { status: 'attention', reason: 'ownership' });
    let connected = false;
    try {
      const outlet = await connect({ address: plug.address, password: plug.password, deviceId: plug.deviceId });
      connected = true;
      const result = await reconcile({
        outlet, desired: binding.stopping ? null : binding.desired, journal: state.binding.journal, nowMs,
        persist: async journal => {
          state.binding = { ...state.binding, journal };
          store.write(state);
        }
      });
      if (binding.stopping && result?.status === 'stopped' && !state.binding.journal?.inFlight) {
        state.binding = null;
        store.write(state);
        return { status: 'stopped' };
      }
      const allowed = ['synced', 'pending', 'attention'].includes(result?.status);
      const status = allowed ? result.status : 'attention';
      return update(state, { ...result, output: status === 'synced' && !binding.stopping ? result.output : undefined,
        status: binding.stopping && status === 'pending' ? 'stop_pending' : status });
    } catch (error) {
      if (state.binding.journal?.inFlight) return update(state, { status: 'attention', reason: 'unknown-mutation' });
      const attention = connected || sensitiveErrors.has(error?.code);
      return update(state, { status: attention ? 'attention' : binding.stopping ? 'stop_pending' : 'pending',
        reason: attention && reasons.has(error.code) ? error.code : 'unavailable' });
    }
  }
  async function runOnce() {
    if (!await admitted()) return { status: 'disabled' };
    try {
      if (!store.read()?.binding) return { status: 'idle' };
      return await store.withLock(async () => {
        if (!await admitted()) return { status: 'disabled' };
        return work(store.read());
      });
    } catch (_) { return { status: 'attention', reason: 'unavailable' }; }
  }
  return { runOnce };
}

module.exports = { createSmartPlugSyncWorker };
