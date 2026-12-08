'use strict';

const { projectTargetSchedule } = require('./timing');

const reasons = new Set(['unavailable', 'unknown-mutation', 'ownership', 'foreign-job', 'timer',
  'configuration', 'clock-or-edge', 'slots', 'identity', 'model', 'auth-disabled', 'challenge', 'auth', 'credentials',
  'address', 'host-policy', 'baseline-changed', 'baseline-unavailable', 'legacy-binding']);
const sensitiveErrors = new Set(['identity', 'model', 'auth-disabled', 'challenge', 'auth', 'credentials', 'address', 'configuration', 'response']);

function createSmartPlugSyncWorker({ store, canRun, featureEnabled, connect, reconcile, nowMs, readBaseline, timezone,
  hostMode = 'allowlist', lockRetryDelayMs = 40, lockRetryAttempts = 50 }) {
  async function admitted() {
    try { return await featureEnabled() === true && await canRun() === true; } catch (_) { return false; }
  }
  function publicResult(binding) {
    return { status: binding.status, ...(binding.reason ? { reason: binding.reason } : {}),
      ...(typeof binding.output === 'boolean' ? { output: binding.output } : {}) };
  }
  function update(state, index, result) {
    const binding = state.bindings[index];
    const reason = reasons.has(result.reason) ? result.reason : result.reason ? 'unavailable' : undefined;
    const next = { ...binding, status: result.status };
    delete next.reason;
    delete next.output;
    if (reason) next.reason = reason;
    if (typeof result.output === 'boolean') next.output = result.output;
    if (JSON.stringify(publicResult(binding)) !== JSON.stringify(publicResult(next))) {
      state.bindings[index] = next;
      store.write(state);
    }
    return publicResult(next);
  }
  function projectionFailure(binding) {
    try {
      const current = projectTargetSchedule(readBaseline(binding.terrariumId), binding.target, timezone, nowMs());
      return current && current.timezone === binding.desired?.timezone && JSON.stringify(current.intervals) === JSON.stringify(binding.desired?.intervals)
        ? null : 'baseline-changed';
    } catch (_) { return 'baseline-unavailable'; }
  }
  function prepare(state, index) {
    const binding = state.bindings[index];
    if (binding.journal?.inFlight) return { result: update(state, index, { status: 'attention', reason: 'unknown-mutation' }) };
    if (binding.stopping && binding.journal === null) {
      state.bindings.splice(index, 1); store.write(state); return { result: { status: 'stopped' } };
    }
    let reason;
    if (hostMode === 'private-lan' && binding.hostMode !== 'private-lan') reason = 'host-policy';
    else if (!binding.stopping && binding.legacyTimingId) reason = 'legacy-binding';
    else if (!binding.stopping) reason = projectionFailure(binding);
    if (reason) return { result: update(state, index, { status: 'attention', reason }) };
    const plug = state.plugs.find(item => item.id === binding.plugId);
    if (!plug) return { result: update(state, index, { status: 'attention', reason: 'ownership' }) };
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
  async function persist(key, journal) {
    return withStateLock(() => {
      const state = store.read(), index = locate(state, key);
      if (index < 0) throw Object.assign(new Error('Binding disappeared'), { code: 'ownership' });
      state.bindings[index].journal = journal;
      store.write(state);
    });
  }
  function finish(state, index, binding, result) {
    const fresh = state.bindings[index];
    if (fresh.journal?.inFlight) return update(state, index, { status: 'attention', reason: 'unknown-mutation' });
    if (binding.stopping && result?.status === 'stopped') {
      state.bindings.splice(index, 1); store.write(state); return { status: 'stopped' };
    }
    if (!binding.stopping && fresh.stopping && result?.status !== 'attention') {
      return update(state, index, { status: 'stop_pending' });
    }
    if (!binding.stopping && !fresh.stopping && fresh.desired?.generation !== binding.desired?.generation) {
      return update(state, index, { status: 'pending' });
    }
    const allowed = ['synced', 'pending', 'attention'].includes(result?.status);
    const status = allowed ? result.status : 'attention';
    return update(state, index, { ...result, output: status === 'synced' && !fresh.stopping ? result.output : undefined,
      status: fresh.stopping && status === 'pending' ? 'stop_pending' : status });
  }
  async function work(key) {
    const prepared = await store.withLock(async () => {
      if (!await admitted()) return { result: { status: 'disabled' } };
      const state = store.read(), index = locate(state, key);
      return index < 0 ? null : prepare(state, index);
    });
    if (!prepared) return null;
    if (prepared.result) return prepared.result;
    const { binding, plug } = prepared;
    let connected = false, result, failure;
    const intentCurrent = () => {
      if (binding.stopping) return true;
      const fresh = store.read().bindings.find(b => b.id === key.id);
      return Boolean(fresh && !fresh.stopping && fresh.desired?.generation === binding.desired?.generation);
    };
    try {
      const outlet = await connect({ address: plug.address, password: plug.password, deviceId: plug.deviceId });
      connected = true;
      if (intentCurrent()) {
        result = await reconcile({ outlet, desired: binding.stopping ? null : binding.desired, journal: binding.journal,
          nowMs, persist: journal => persist(key, journal), checkIntent: intentCurrent });
      }
    } catch (error) { failure = error; }
    return withStateLock(() => {
      const state = store.read(), index = locate(state, key);
      if (index < 0) return null;
      if (failure) {
        const fresh = state.bindings[index];
        if (fresh.journal?.inFlight) return update(state, index, { status: 'attention', reason: 'unknown-mutation' });
        const attention = connected || sensitiveErrors.has(failure?.code);
        return update(state, index, { status: attention ? 'attention' : fresh.stopping ? 'stop_pending' : 'pending',
          reason: attention && reasons.has(failure.code) ? failure.code : 'unavailable' });
      }
      return finish(state, index, binding, result);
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
