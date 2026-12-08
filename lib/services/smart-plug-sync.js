'use strict';

const { randomUUID: defaultUUID } = require('crypto');
const net = require('net');
const { withFileMutationLock } = require('../fs-mutation-lock');
const { createSmartPlugStore } = require('../smart-plug-sync/state');
const { SMART_PLUG_TARGETS, projectTargetSchedule, legacyFanRowKey, isValidTarget, validIntervals } = require('../smart-plug-sync/timing');
const { createSmartPlugSyncWorker } = require('../smart-plug-sync/worker');
const { isValidIanaTimezone } = require('../trend-window');

const error = code => Object.assign(new Error(code), { code });
const validText = (s, max) => typeof s === 'string' && s.length > 0 && s.length <= max && !/[\x00-\x1f\x7f]/.test(s);
const same = (a, b) => Boolean(a && b && a.timezone === b.timezone && Array.isArray(a.intervals) &&
  Array.isArray(b.intervals) && a.intervals.length === b.intervals.length &&
  a.intervals.every((item, i) => item.start === b.intervals[i].start && item.end === b.intervals[i].end));
const plain = value => value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
const validExpected = value => plain(value) && Object.keys(value).sort().join(',') === 'intervals,timezone' &&
  validIntervals(value.intervals) && value.intervals.every((item, i, items) => plain(item) &&
    Object.keys(item).sort().join(',') === 'end,start' && (!i ||
    (items[i - 1].start.localeCompare(item.start) || items[i - 1].end.localeCompare(item.end)) <= 0)) &&
  typeof value.timezone === 'string' && value.timezone.trim() === value.timezone && isValidIanaTimezone(value.timezone);
const publicReasons = new Set(['unknown-mutation', 'unavailable', 'ownership', 'foreign-job',
  'timer', 'configuration', 'clock-or-edge', 'slots', 'identity', 'model', 'auth-disabled', 'challenge', 'auth', 'credentials',
  'address', 'host-policy', 'baseline-changed', 'baseline-unavailable', 'legacy-binding']);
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
  const projection = deps.projectTargetSchedule || projectTargetSchedule;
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
    const bindings = state.bindings.map(b => {
      const binding = { id: b.id, terrariumId: b.terrariumId, target: b.target, plugId: b.plugId,
        status: b.stopping && b.status !== 'attention' ? 'stop_pending' : b.status };
      if (b.journal?.inFlight) {
        binding.status = 'attention'; binding.reason = 'unknown-mutation';
      } else if (hostPolicyBlocked(b)) {
        binding.status = 'attention'; binding.reason = 'host-policy';
      } else if (!b.stopping && b.legacyTimingId) {
        binding.status = 'attention'; binding.reason = 'legacy-binding';
      } else if (!b.stopping) {
        try {
          if (!same(project(readBaseline(b.terrariumId), b.target), b.desired)) {
            binding.status = 'attention'; binding.reason = 'baseline-changed';
          }
        } catch (_) { binding.status = 'attention'; binding.reason = 'baseline-unavailable'; }
      }
      if (binding.status === 'synced' && typeof b.output === 'boolean') binding.output = b.output;
      if (!binding.reason && publicReasons.has(b.reason)) binding.reason = b.reason;
      return binding;
    });
    return { available: operational(), timezone: typeof timezone === 'string' && timezone === timezone.trim() && isValidIanaTimezone(timezone) ? timezone : null,
      plugs: state.plugs.map(({ id, name, model }) => ({ id, name, model })), bindings };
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
    const checkRegistration = state => {
      const lowerName = name.toLowerCase();
      if (state.plugs.some(p => p.address === body.address || p.name.trim().toLowerCase() === lowerName)) {
        throw error('SMART_PLUG_SYNC_CONFLICT');
      }
      if (state.plugs.length >= SMART_PLUG_TARGETS.length) throw error('SMART_PLUG_SYNC_PLUG_LIMIT');
    };
    await locked(() => {
      admit();
      assertIssuer(issuer);
      checkRegistration(store.read());
    });
    let outlet;
    try { outlet = await connect({ address: body.address, password: body.password }); }
    catch (err) { throw error(connectErrors[err?.code] || 'SMART_PLUG_SYNC_UNAVAILABLE'); }
    if (!outlet || outlet.model !== 'S4PL-00116US' || !/^[a-z0-9-]{1,100}$/.test(outlet.deviceId || '')) {
      throw error('SMART_PLUG_SYNC_UNSUPPORTED_DEVICE');
    }
    assertIssuer(issuer);
    return issuer.run(() => locked(() => {
      admit();
      assertIssuer(issuer);
      const state = store.read();
      checkRegistration(state);
      if (state.plugs.some(p => p.deviceId === outlet.deviceId)) throw error('SMART_PLUG_SYNC_CONFLICT');
      const next = { ...state, plugs: [...state.plugs, { id: randomUUID(), name, model: outlet.model,
        address: body.address, password: body.password, deviceId: outlet.deviceId }] };
      store.write(next);
      return view(next);
    }));
  }
  async function remove(body, issuer) {
    input(body?.plugId);
    assertIssuer(issuer);
    return issuer.run(() => locked(() => {
      if (!enabled() || !runtimeReady()) throw error('SMART_PLUG_SYNC_UNAVAILABLE');
      assertIssuer(issuer);
      const state = store.read();
      if (!state.plugs.some(p => p.id === body.plugId)) throw error('SMART_PLUG_SYNC_NOT_FOUND');
      if (state.bindings.some(b => b.plugId === body.plugId)) throw error('SMART_PLUG_SYNC_ACTIVE');
      const next = { ...state, plugs: state.plugs.filter(p => p.id !== body.plugId) };
      store.write(next);
      return view(next);
    }));
  }
  async function bind(tPaths, body, issuer) {
    checkScope(tPaths);
    if (!body || body.bulbOnly !== true || !isValidTarget(body.target) || !validExpected(body.expectedSchedule)) throw error('SMART_PLUG_SYNC_INVALID');
    input(body.plugId);
    try {
      return await baselineLock(`${tPaths.baselineJsonFile}.mutation-lock`, async () => {
        if (assertBaselineReady) await assertBaselineReady(tPaths);
        assertIssuer(issuer);
        return issuer.run(() => locked(() => {
          admit();
          assertIssuer(issuer);
          const state = store.read();
          if (state.bindings.some(b => b.plugId === body.plugId || (b.terrariumId === tPaths.terrariumId && b.target === body.target))) throw error('SMART_PLUG_SYNC_CONFLICT');
          if (!state.plugs.some(p => p.id === body.plugId)) throw error('SMART_PLUG_SYNC_NOT_FOUND');
          const timing = project(readBaseline(tPaths.terrariumId), body.target);
          if (!timing) throw error('SMART_PLUG_SYNC_TIMING_INELIGIBLE');
          if (!same(timing, body.expectedSchedule)) throw error('SMART_PLUG_SYNC_TIMING_CHANGED');
          const next = { ...state, bindings: [...state.bindings, { id: randomUUID(), terrariumId: tPaths.terrariumId, target: body.target, plugId: body.plugId,
            hostMode: hostMode === 'private-lan' ? 'private-lan' : 'allowlist',
            desired: { ...timing, generation: randomUUID() }, stopping: false, journal: null, status: 'pending' }] };
          store.write(next);
          return view(next);
        }));
      }, { fsImpl: fs });
    } catch (err) { if (err.code === 'FILE_LOCK_BUSY') throw error('SMART_PLUG_SYNC_BUSY'); throw err; }
  }
  async function stop(tPaths, body) {
    checkScope(tPaths);
    if (!isValidTarget(body?.target)) throw error('SMART_PLUG_SYNC_INVALID');
    input(body?.bindingId);
    return locked(() => {
      const state = store.read(), b = state.bindings.find(item => item.terrariumId === tPaths.terrariumId && item.target === body.target && item.id === body.bindingId);
      if (!b) throw error('SMART_PLUG_SYNC_NOT_FOUND');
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
      if (!value && store.read().bindings.length > 0) throw error('SMART_PLUG_SYNC_ACTIVE');
      return commit();
    });
  }
  async function mutateBaseline({ terrariumId, baseline, owner }, commit) {
    const local = store.read().bindings.filter(b => b.terrariumId === terrariumId);
    if (!local.length) return commit();
    let unchanged = false;
    try {
      unchanged = local.every(b => !b.legacyTimingId && same(project(baseline, b.target), b.desired) &&
          same(project(readBaseline(terrariumId), b.target), b.desired));
    } catch (_) { /* Lock and fail closed on uncertainty. */ }
    if (unchanged) return commit();
    return locked(async () => {
      const state = store.read(), changed = [];
      for (const b of state.bindings.filter(item => item.terrariumId === terrariumId)) {
        if (b.legacyTimingId) {
          let unchanged = false;
          try {
            const submitted = legacyFanRowKey(baseline, b.legacyTimingId);
            const current = legacyFanRowKey(readBaseline(terrariumId), b.legacyTimingId);
            unchanged = Boolean(submitted && current && submitted === current);
          } catch (_) { /* fail closed */ }
          if (!unchanged) throw error('SMART_PLUG_SYNC_ACTIVE');
          continue;
        }
        const submitted = project(baseline, b.target);
        if (!submitted) throw error('SMART_PLUG_SYNC_ACTIVE');
        let previous = null;
        try { previous = project(readBaseline(terrariumId), b.target); } catch (_) { /* fail closed */ }
        if (!same(submitted, b.desired) || !same(submitted, previous)) {
          if (owner !== true) throw error('SMART_PLUG_SYNC_FORBIDDEN');
          if (b.stopping) throw error('SMART_PLUG_SYNC_ACTIVE');
          admit();
          changed.push({ b, submitted });
        }
      }
      if (!changed.length) return commit();
      const result = await commit();
      for (const { b, submitted } of changed) {
        if (!same(submitted, b.desired)) {
          b.desired = { ...submitted, generation: randomUUID() }; b.status = 'pending';
          delete b.output; delete b.reason;
        }
      }
      try { store.write(state); } catch (_) { /* baseline remains authoritative */ }
      return result;
    });
  }
  async function assertRestoreAllowed(ids) {
    if (!Array.isArray(ids) || ids.some(id => !validText(id, 128))) throw error('SMART_PLUG_SYNC_INVALID');
    // The caller holds the affected baseline locks, which also precede bind's store lock.
    if (store.read().bindings.some(b => ids.includes(b.terrariumId))) throw error('SMART_PLUG_SYNC_RESTORE_BLOCKED');
  }
  function assertTerrariumDeletionAllowed(id) {
    input(id);
    // The lifecycle caller holds this enclosure's baseline lock, fencing bind.
    if (store.read().bindings.some(b => b.terrariumId === id)) throw error('SMART_PLUG_SYNC_ACTIVE');
  }
  return { snapshot, register, remove, bind, stop, runOnce: worker.runOnce, withFlagMutation, mutateBaseline,
    assertRestoreAllowed, assertTerrariumDeletionAllowed };
}

module.exports = { createSmartPlugSyncService };
