'use strict';

const { randomUUID: defaultUUID } = require('crypto');
const net = require('net');
const { withFileMutationLock } = require('../fs-mutation-lock');
const { createSmartPlugStore } = require('../smart-plug-sync/state');
const { projectFanTiming } = require('../smart-plug-sync/timing');
const { createSmartPlugSyncWorker } = require('../smart-plug-sync/worker');
const { isValidIanaTimezone } = require('../trend-window');

const error = code => Object.assign(new Error(code), { code });
const validText = (s, max) => typeof s === 'string' && s.length > 0 && s.length <= max && !/[\x00-\x1f\x7f]/.test(s);
const same = (a, b) => Boolean(a && b && a.start === b.start && a.end === b.end && a.timezone === b.timezone);
const validExpected = value => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype &&
  Object.keys(value).sort().join(',') === 'end,start,timezone' &&
  [value.start, value.end].every(time => typeof time === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) &&
  value.start !== value.end && typeof value.timezone === 'string' && value.timezone.trim() === value.timezone &&
  isValidIanaTimezone(value.timezone);
const publicReasons = new Set(['unknown-mutation', 'unavailable', 'ownership', 'foreign-job',
  'timer', 'configuration', 'clock-or-edge', 'slots', 'identity', 'model', 'auth-disabled', 'challenge', 'auth', 'credentials',
  'address', 'host-policy', 'baseline-changed', 'baseline-unavailable']);
const connectErrors = {
  address: 'SMART_PLUG_SYNC_HOST_NOT_ALLOWED',
  'auth-disabled': 'SMART_PLUG_SYNC_AUTH_REQUIRED',
  model: 'SMART_PLUG_SYNC_UNSUPPORTED_DEVICE',
  identity: 'SMART_PLUG_SYNC_UNSUPPORTED_DEVICE',
  challenge: 'SMART_PLUG_SYNC_UNSUPPORTED_DEVICE',
  auth: 'SMART_PLUG_SYNC_AUTH_FAILED',
  credentials: 'SMART_PLUG_SYNC_INVALID',
  transport: 'SMART_PLUG_SYNC_DEVICE_UNREACHABLE',
  response: 'SMART_PLUG_SYNC_DEVICE_UNREACHABLE'
};
const privateAddress = address => {
  if (typeof address !== 'string' || net.isIP(address) !== 4) return false;
  const [a, b] = address.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
};

function createSmartPlugSyncService(deps) {
  const { fs, path, notesDir, timezone, available, hostMode = 'allowlist', featureEnabled, canRun, connect, reconcile,
    readBaseline, assertBaselineReady, nowMs = Date.now, randomUUID = defaultUUID } = deps;
  const store = deps.store || createSmartPlugStore({ fs, path, notesDir });
  const projection = deps.projectFanTiming || projectFanTiming;
  const makeWorker = deps.makeWorker || createSmartPlugSyncWorker;
  const baselineLock = deps.withBaselineMutationLock || withFileMutationLock;
  const enabled = () => { try { return featureEnabled() === true; } catch (_) { return false; } };
  const runtimeReady = () => { try { return canRun() === true; } catch (_) { return false; } };
  const operational = () => available === true && runtimeReady();
  const hostPolicyBlocked = b => hostMode === 'private-lan' && b.hostMode !== 'private-lan';
  const worker = makeWorker({ store, canRun: operational, featureEnabled: enabled, connect, reconcile, nowMs, readBaseline, timezone, hostMode });
  const admit = () => { if (!enabled() || !operational()) throw error('SMART_PLUG_SYNC_UNAVAILABLE'); };
  const assertIssuer = issuer => {
    try {
      if (typeof issuer?.isLive === 'function' && typeof issuer?.run === 'function' && issuer.isLive() === true) return;
    } catch (_) { /* fail closed */ }
    throw error('SMART_PLUG_SYNC_FORBIDDEN');
  };
  const project = (baseline, id) => projection(baseline, id, timezone, nowMs());
  const locked = fn => store.withLock(fn);
  const input = value => { if (!validText(value, 128)) throw error('SMART_PLUG_SYNC_INVALID'); };
  const checkScope = tPaths => {
    if (!tPaths || !validText(tPaths.terrariumId, 128) || !validText(tPaths.baselineJsonFile, 4096) ||
        tPaths.demo === true || tPaths.terrarium?.role === 'reference') throw error('SMART_PLUG_SYNC_INVALID');
  };
  const view = state => {
    let binding = null;
    if (state.binding) {
      const b = state.binding;
      binding = { terrariumId: b.terrariumId, timingId: b.timingId, plugId: b.plugId,
        status: b.stopping && b.status !== 'attention' ? 'stop_pending' : b.status };
      if (b.journal?.inFlight) {
        binding.status = 'attention'; binding.reason = 'unknown-mutation';
      } else if (hostPolicyBlocked(b)) {
        binding.status = 'attention'; binding.reason = 'host-policy';
      } else if (!b.stopping) {
        try {
          if (!same(project(readBaseline(b.terrariumId), b.timingId), b.desired)) {
            binding.status = 'attention'; binding.reason = 'baseline-changed';
          }
        } catch (_) { binding.status = 'attention'; binding.reason = 'baseline-unavailable'; }
      }
      if (binding.status === 'synced' && typeof b.output === 'boolean') binding.output = b.output;
      if (!binding.reason && publicReasons.has(b.reason)) binding.reason = b.reason;
    }
    return { available: operational(), timezone: typeof timezone === 'string' && timezone === timezone.trim() && isValidIanaTimezone(timezone) ? timezone : null,
      plugs: state.plugs.map(({ id, name, model }) => ({ id, name, model })), binding };
  };
  async function snapshot() {
    if (!enabled()) throw error('SMART_PLUG_SYNC_UNAVAILABLE');
    return view(store.read());
  }
  async function register(body, issuer) {
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    if (!body || !validText(name, 64) || !validText(body.password, 128) || !privateAddress(body.address)) {
      throw error('SMART_PLUG_SYNC_INVALID');
    }
    return locked(async () => {
      admit();
      assertIssuer(issuer);
      const state = store.read();
      const lowerName = name.toLowerCase();
      if (state.plugs.some(p => p.address === body.address || p.name.trim().toLowerCase() === lowerName)) {
        throw error('SMART_PLUG_SYNC_CONFLICT');
      }
      if (state.plugs.length >= 5) throw error('SMART_PLUG_SYNC_PLUG_LIMIT');
      let outlet;
      try { outlet = await connect({ address: body.address, password: body.password }); }
      catch (err) { throw error(connectErrors[err?.code] || 'SMART_PLUG_SYNC_UNAVAILABLE'); }
      if (!outlet || outlet.model !== 'S4PL-00116US' || !/^[a-z0-9-]{1,100}$/.test(outlet.deviceId || '')) {
        throw error('SMART_PLUG_SYNC_UNSUPPORTED_DEVICE');
      }
      if (state.plugs.some(p => p.deviceId === outlet.deviceId)) throw error('SMART_PLUG_SYNC_CONFLICT');
      return issuer.run(() => {
        admit();
        const next = { ...state, plugs: [...state.plugs, { id: randomUUID(), name, model: outlet.model,
          address: body.address, password: body.password, deviceId: outlet.deviceId }] };
        assertIssuer(issuer);
        store.write(next);
        return view(next);
      });
    });
  }
  async function remove(body, issuer) {
    input(body?.plugId);
    return locked(() => {
      if (!enabled() || !runtimeReady()) throw error('SMART_PLUG_SYNC_UNAVAILABLE');
      assertIssuer(issuer);
      const state = store.read();
      if (!state.plugs.some(p => p.id === body.plugId)) throw error('SMART_PLUG_SYNC_NOT_FOUND');
      if (state.binding?.plugId === body.plugId) throw error('SMART_PLUG_SYNC_ACTIVE');
      return issuer.run(() => {
        if (!enabled() || !runtimeReady()) throw error('SMART_PLUG_SYNC_UNAVAILABLE');
        assertIssuer(issuer);
        const next = { ...state, plugs: state.plugs.filter(p => p.id !== body.plugId) };
        store.write(next);
        return view(next);
      });
    });
  }
  async function bind(tPaths, body, issuer) {
    checkScope(tPaths);
    if (!body || body.bulbOnly !== true || !validExpected(body.expectedTiming)) throw error('SMART_PLUG_SYNC_INVALID');
    input(body.timingId); input(body.plugId);
    try {
      return await baselineLock(`${tPaths.baselineJsonFile}.mutation-lock`, async () => {
        if (assertBaselineReady) await assertBaselineReady(tPaths);
        return locked(() => {
          admit();
          assertIssuer(issuer);
          const state = store.read();
          if (state.binding) throw error('SMART_PLUG_SYNC_CONFLICT');
          if (!state.plugs.some(p => p.id === body.plugId)) throw error('SMART_PLUG_SYNC_NOT_FOUND');
          return issuer.run(() => {
            admit();
            const timing = project(readBaseline(tPaths.terrariumId), body.timingId);
            if (!timing) throw error('SMART_PLUG_SYNC_TIMING_INELIGIBLE');
            if (!same(timing, body.expectedTiming)) throw error('SMART_PLUG_SYNC_TIMING_CHANGED');
            const next = { ...state, binding: { terrariumId: tPaths.terrariumId, timingId: body.timingId, plugId: body.plugId,
              hostMode: hostMode === 'private-lan' ? 'private-lan' : 'allowlist',
              desired: { ...timing, generation: randomUUID() }, stopping: false, journal: null, status: 'pending' } };
            assertIssuer(issuer);
            store.write(next);
            return view(next);
          });
        });
      }, { fsImpl: fs });
    } catch (err) { if (err.code === 'FILE_LOCK_BUSY') throw error('SMART_PLUG_SYNC_BUSY'); throw err; }
  }
  async function stop(tPaths, body) {
    checkScope(tPaths);
    input(body?.timingId);
    return locked(() => {
      const state = store.read(), b = state.binding;
      if (!b || b.terrariumId !== tPaths.terrariumId || b.timingId !== body.timingId) throw error('SMART_PLUG_SYNC_NOT_FOUND');
      b.stopping = true;
      if (b.journal?.inFlight) { b.status = 'attention'; b.reason = 'unknown-mutation'; }
      else if (b.status !== 'attention') { b.status = 'stop_pending'; delete b.reason; }
      delete b.output;
      store.write(state);
      return view(state);
    });
  }
  async function withFlagMutation(value, commit) {
    if (typeof value !== 'boolean') throw error('SMART_PLUG_SYNC_INVALID');
    return locked(async () => {
      if (!value && store.read().binding) throw error('SMART_PLUG_SYNC_ACTIVE');
      return commit();
    });
  }
  async function mutateBaseline({ terrariumId, baseline, owner }, commit) {
    const current = store.read().binding;
    if (!current || current.terrariumId !== terrariumId) return commit();
    // The caller holds this enclosure's baseline lock. Bind and linked edits require the
    // same lock; stop can only inhibit/remove the grant and cannot change its desired timing.
    let unchanged = false;
    try {
      const submitted = project(baseline, current.timingId);
      const saved = project(readBaseline(terrariumId), current.timingId);
      unchanged = same(submitted, current.desired) && same(saved, current.desired);
    } catch (_) { /* Changed or uncertain projections must take the protected lock. */ }
    if (unchanged) return commit();
    return locked(async () => {
      const state = store.read(), b = state.binding;
      if (!b || b.terrariumId !== terrariumId) return commit();
      const timing = project(baseline, b.timingId);
      if (!timing) throw error('SMART_PLUG_SYNC_ACTIVE');
      let previous = null;
      try { previous = project(readBaseline(terrariumId), b.timingId); } catch (_) { /* fail closed below */ }
      if (same(timing, b.desired) && same(timing, previous)) return commit();
      if (owner !== true) throw error('SMART_PLUG_SYNC_FORBIDDEN');
      if (b.stopping) throw error('SMART_PLUG_SYNC_ACTIVE');
      admit();
      const result = await commit();
      if (same(timing, b.desired)) return result;
      b.desired = { ...timing, generation: randomUUID() };
      b.status = 'pending';
      delete b.output; delete b.reason;
      // The baseline is already authoritative. A failed seal must not misreport that save.
      try { store.write(state); } catch (_) { /* strict readback detects the mismatch */ }
      return result;
    });
  }
  async function assertRestoreAllowed(ids) {
    if (!Array.isArray(ids) || ids.some(id => !validText(id, 128))) throw error('SMART_PLUG_SYNC_INVALID');
    // The caller holds the affected baseline locks, which also precede bind's store lock.
    const b = store.read().binding;
    if (b && ids.includes(b.terrariumId)) throw error('SMART_PLUG_SYNC_RESTORE_BLOCKED');
  }
  function assertTerrariumDeletionAllowed(id) {
    input(id);
    // The lifecycle caller holds this enclosure's baseline lock, fencing bind.
    const b = store.read().binding;
    if (b && b.terrariumId === id) throw error('SMART_PLUG_SYNC_ACTIVE');
  }
  return { snapshot, register, remove, bind, stop, runOnce: worker.runOnce, withFlagMutation, mutateBaseline,
    assertRestoreAllowed, assertTerrariumDeletionAllowed };
}

module.exports = { createSmartPlugSyncService };
