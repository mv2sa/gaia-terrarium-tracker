'use strict';

const { randomUUID: defaultUUID } = require('crypto');
const net = require('net');
const { withFileMutationLock } = require('../fs-mutation-lock');
const { createSmartPlugStore } = require('../smart-plug-sync/state');
const { createSmartPlugAuditLog } = require('../smart-plug-sync/audit-log');
const { createPlugHealthCache, createPlugTelemetryObserver } = require('../smart-plug-sync/telemetry');
const { planManualOverride, isOverrideActive } = require('../smart-plug-sync/override');
const {
  MAX_REGISTERED_PLUGS, isHardwareTarget, isValidTarget, validIntervals, validTriggers,
  projectTargetDesired, sameDesiredProjection, targetHardwareType, legacyFanRowKey
} = require('../smart-plug-sync/timing');
const { createSmartPlugSyncWorker } = require('../smart-plug-sync/worker');
const { isValidIanaTimezone } = require('../trend-window');
const { TRIGGER_PRECEDENCES } = require('../hardware-cards');

const error = (code, extra) => Object.assign(new Error(code), { code }, extra || {});
const validText = (s, max) => typeof s === 'string' && s.length > 0 && s.length <= max && !/[\x00-\x1f\x7f]/.test(s);
const plain = value => value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
const validExpectedSchedule = value => plain(value) && Object.keys(value).sort().join(',') === 'intervals,timezone' &&
  validIntervals(value.intervals) && value.intervals.every((item, i, items) => plain(item) &&
    Object.keys(item).sort().join(',') === 'end,start' && (!i ||
    (items[i - 1].start.localeCompare(item.start) || items[i - 1].end.localeCompare(item.end)) <= 0)) &&
  typeof value.timezone === 'string' && value.timezone.trim() === value.timezone && isValidIanaTimezone(value.timezone);

const validExpectedSteady = value => plain(value) && Object.keys(value).join(',') === 'output' && typeof value.output === 'boolean';

function validExpectedTrigger(value) {
  if (!plain(value)) return false;
  if (typeof value.timezone !== 'string' || value.timezone.trim() !== value.timezone || !isValidIanaTimezone(value.timezone)) return false;
  if (value.kind === 'trigger') {
    return Object.keys(value).sort().join(',') === 'kind,timezone,triggers' && validTriggers(value.triggers);
  }
  if (value.kind === 'timer_and_trigger') {
    return Object.keys(value).sort().join(',') === 'intervals,kind,precedence,timezone,triggers' &&
      validIntervals(value.intervals) && validTriggers(value.triggers) && TRIGGER_PRECEDENCES.includes(value.precedence);
  }
  return false;
}

const publicReasons = new Set(['unknown-mutation', 'unavailable', 'ownership', 'foreign-job', 'plug-fault', 'cooldown',
  'timer', 'configuration', 'clock-or-edge', 'slots', 'identity', 'model', 'auth-disabled', 'challenge', 'auth', 'credentials',
  'address', 'host-policy', 'baseline-changed', 'baseline-unavailable', 'legacy-binding', 'feature-disabled',
  'external-override-interrupted']);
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
  const { fs, path, notesDir, timezone, available, hostMode = 'allowlist', featureEnabled,
    hardwareCardsEnabled = () => true, canRun, connect, reconcile, reconcileTrigger, readTelemetry,
    readBaseline, assertBaselineReady, nowMs = Date.now, randomUUID = defaultUUID, onWakeWorker = null } = deps;
  const store = deps.store || createSmartPlugStore({ fs, path, notesDir });
  const auditStore = deps.auditLog || createSmartPlugAuditLog({ fs, path, notesDir, nowMs });
  const readAuditSecrets = () => store.read().plugs.flatMap(plug => [plug.password, plug.address]);
  const auditLog = {
    record: (entry, options) => auditStore.record(entry, { ...options, readSecrets: readAuditSecrets })
  };
  const telemetryCache = deps.telemetryCache || createPlugHealthCache({ nowMs });
  const telemetryObserver = createPlugTelemetryObserver({ auditLog, telemetryCache });
  const makeWorker = deps.makeWorker || createSmartPlugSyncWorker;
  const baselineLock = deps.withBaselineMutationLock || withFileMutationLock;
  const enabled = () => { try { return featureEnabled() === true; } catch (_) { return false; } };
  const hardwareEnabled = () => { try { return hardwareCardsEnabled() === true; } catch (_) { return false; } };
  const runtimeReady = () => { try { return canRun() === true; } catch (_) { return false; } };
  const operational = () => available === true && runtimeReady();
  const hostPolicyBlocked = b => hostMode === 'private-lan' && b.hostMode !== 'private-lan';
  const wake = (urgent = false) => { try { onWakeWorker?.(urgent); } catch (_) { /* best effort */ } };
  const ownerActor = issuer => ({ type: 'owner', userId: typeof issuer?.userId === 'string' ? issuer.userId : null });
  const plugNameOf = (state, plugId) => state.plugs.find(p => p.id === plugId)?.name || null;

  const worker = makeWorker({
    store, canRun: operational, featureEnabled: enabled, hardwareCardsEnabled: hardwareEnabled,
    connect, reconcile, ...(reconcileTrigger ? { reconcileTrigger } : {}),
    ...(readTelemetry ? { readTelemetry } : {}), auditLog, telemetryObserver, nowMs, readBaseline, timezone, hostMode
  });
  const admit = () => { if (!enabled() || !operational()) throw error('SMART_PLUG_SYNC_UNAVAILABLE'); };
  const assertIssuer = issuer => {
    try {
      if (typeof issuer?.isLive === 'function' && typeof issuer?.run === 'function' && issuer.isLive() === true) return;
    } catch (_) { /* fail closed */ }
    throw error('SMART_PLUG_SYNC_FORBIDDEN');
  };
  const project = (baseline, id) => {
    if (deps.projectTargetDesired) return deps.projectTargetDesired(baseline, id, timezone, nowMs());
    if (deps.projectTargetSchedule) {
      const res = deps.projectTargetSchedule(baseline, id, timezone, nowMs());
      return res ? (res.kind ? res : { kind: 'schedule', ...res }) : null;
    }
    return projectTargetDesired(baseline, id, timezone, nowMs());
  };
  const locked = fn => store.withLock(fn);
  const input = value => { if (!validText(value, 128)) throw error('SMART_PLUG_SYNC_INVALID'); };
  const checkScope = tPaths => {
    if (!tPaths || !validText(tPaths.terrariumId, 128) || !validText(tPaths.baselineJsonFile, 4096) ||
        tPaths.demo === true || tPaths.terrarium?.role === 'reference') throw error('SMART_PLUG_SYNC_INVALID');
  };
  const view = state => {
    const now = nowMs();
    const bindings = state.bindings.map(b => {
      const kind = b.desired?.kind || 'schedule';
      const binding = { id: b.id, terrariumId: b.terrariumId, target: b.target, plugId: b.plugId,
        status: b.stopping && b.status !== 'attention' ? 'stop_pending' : b.status };
      if (kind !== 'schedule') binding.kind = kind;
      if (kind === 'steady' && typeof b.desired?.output === 'boolean') binding.desiredOutput = b.desired.output;
      if ((kind === 'trigger' || kind === 'timer_and_trigger') && b.triggerState) {
        binding.triggerState = {
          activeRuleId: b.triggerState.activeRuleId || null,
          activeUntilMs: b.triggerState.activeUntilMs || null,
          runs24hCount: Array.isArray(b.triggerState.runs24h) ? b.triggerState.runs24h.length : 0,
          inhibitedReason: b.triggerState.inhibitedReason || null
        };
      }
      if (b.override && !b.stopping) {
        const overdue = !isOverrideActive(b.override, now);
        binding.override = {
          id: b.override.id,
          output: b.override.output,
          durationSec: b.override.durationSec,
          requestedAtMs: b.override.requestedAtMs,
          appliedAtMs: b.override.appliedAtMs ?? null,
          expiresAtMs: b.override.expiresAtMs,
          state: b.override.state,
          hardwareTimerExpected: b.override.hardwareTimerExpected,
          ...(overdue ? { overdue: true } : {})
        };
        if ((overdue || ['cancelling', 'resuming'].includes(b.override.state)) && binding.status === 'synced') binding.status = 'pending';
      }
      if (b.journal?.inFlight) {
        binding.status = 'attention'; binding.reason = 'unknown-mutation';
      } else if (hostPolicyBlocked(b)) {
        binding.status = 'attention'; binding.reason = 'host-policy';
      } else if (!b.stopping && b.legacyTimingId) {
        binding.status = 'attention'; binding.reason = 'legacy-binding';
      } else if (!b.stopping && isHardwareTarget(b.target) && !hardwareEnabled()) {
        binding.status = 'attention'; binding.reason = 'feature-disabled';
      } else if (!b.stopping) {
        try {
          if (!sameDesiredProjection(project(readBaseline(b.terrariumId), b.target), b.desired)) {
            binding.status = 'attention'; binding.reason = 'baseline-changed';
          }
        } catch (_) { binding.status = 'attention'; binding.reason = 'baseline-unavailable'; }
      }
      if (binding.status === 'synced' && typeof b.output === 'boolean') binding.output = b.output;
      if (!binding.reason && publicReasons.has(b.reason)) binding.reason = b.reason;
      return binding;
    });
    const plugs = state.plugs.map(({ id, name, model }) => {
      const obs = telemetryCache.get(id);
      return { id, name, model, health: obs.health, telemetry: obs.telemetry };
    });
    return {
      available: operational(),
      timezone: typeof timezone === 'string' && timezone === timezone.trim() && isValidIanaTimezone(timezone) ? timezone : null,
      plugs, bindings
    };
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
      if (state.plugs.length >= MAX_REGISTERED_PLUGS) throw error('SMART_PLUG_SYNC_PLUG_LIMIT');
    };
    await locked(() => {
      admit();
      assertIssuer(issuer);
      checkRegistration(store.read());
    });
    const startedMs = nowMs();
    let outlet;
    try { outlet = await connect({ address: body.address, password: body.password }); }
    catch (err) {
      const mapped = connectErrors[err?.code] || 'SMART_PLUG_SYNC_UNAVAILABLE';
      auditLog.record({
        severity: 'warn', category: 'lifecycle', event: 'plug_registered', outcome: 'failed',
        actor: ownerActor(issuer), plugName: name, reason: err?.code || 'unavailable'
      }, { secrets: [body.password, body.address] });
      throw error(mapped);
    }
    if (!outlet || outlet.model !== 'S4PL-00116US' || !/^[a-z0-9-]{1,100}$/.test(outlet.deviceId || '')) {
      auditLog.record({
        severity: 'warn', category: 'lifecycle', event: 'plug_registered', outcome: 'refused',
        actor: ownerActor(issuer), plugName: name, reason: 'model'
      }, { secrets: [body.password, body.address] });
      throw error('SMART_PLUG_SYNC_UNSUPPORTED_DEVICE');
    }
    assertIssuer(issuer);
    return issuer.run(() => locked(() => {
      admit();
      assertIssuer(issuer);
      const state = store.read();
      checkRegistration(state);
      if (state.plugs.some(p => p.deviceId === outlet.deviceId)) throw error('SMART_PLUG_SYNC_CONFLICT');
      const plugId = randomUUID();
      const next = { ...state, plugs: [...state.plugs, { id: plugId, name, model: outlet.model,
        address: body.address, password: body.password, deviceId: outlet.deviceId }] };
      store.write(next);
      auditLog.record({
        severity: 'info', category: 'lifecycle', event: 'plug_registered', outcome: 'ok',
        actor: ownerActor(issuer), plugId, plugName: name, details: { model: outlet.model }
      });
      telemetryObserver.readback({ plugId, plugName: name }, outlet.initialSwitch, {
        latencyMs: Math.max(0, nowMs() - startedMs), secrets: [body.password, body.address]
      });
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
      const targetPlug = state.plugs.find(p => p.id === body.plugId);
      if (!targetPlug) throw error('SMART_PLUG_SYNC_NOT_FOUND');
      if (state.bindings.some(b => b.plugId === body.plugId)) {
        auditLog.record({
          severity: 'warn', category: 'lifecycle', event: 'plug_removed', outcome: 'refused',
          actor: ownerActor(issuer), plugId: targetPlug.id, plugName: targetPlug.name, reason: 'active-binding'
        });
        throw error('SMART_PLUG_SYNC_ACTIVE');
      }
      const next = { ...state, plugs: state.plugs.filter(p => p.id !== body.plugId) };
      store.write(next);
      telemetryObserver.remove(targetPlug.id);
      auditLog.record({
        severity: 'info', category: 'lifecycle', event: 'plug_removed', outcome: 'ok',
        actor: ownerActor(issuer), plugId: targetPlug.id, plugName: targetPlug.name
      }, { secrets: [targetPlug.password, targetPlug.address] });
      return view(next);
    }));
  }
  async function probePlug(body, issuer) {
    if (!plain(body) || !validText(body.plugId, 128) || Object.keys(body).join(',') !== 'plugId') {
      throw error('SMART_PLUG_SYNC_INVALID');
    }
    assertIssuer(issuer);
    const admittedPlug = () => {
      admit();
      assertIssuer(issuer);
      const state = store.read();
      if (state.bindings.some(b => b.plugId === body.plugId && hostPolicyBlocked(b))) throw error('SMART_PLUG_SYNC_ACTIVE');
      const found = state.plugs.find(p => p.id === body.plugId);
      if (!found) throw error('SMART_PLUG_SYNC_NOT_FOUND');
      return { ...found };
    };
    const selected = await locked(admittedPlug);
    const probeRun = async () => {
      const plug = admittedPlug();
      const startedMs = nowMs();
      const ctx = { plugId: plug.id, plugName: plug.name };
      const secrets = [plug.password, plug.address];
      try {
        const outlet = await connect({ address: plug.address, password: plug.password, deviceId: plug.deviceId });
        const sw = outlet?.initialSwitch || (typeof outlet?.getSwitch === 'function' ? await outlet.getSwitch() : null);
        const latencyMs = Math.max(0, nowMs() - startedMs);
        const readback = telemetryObserver.readback(ctx, sw, { latencyMs, secrets });
        auditLog.record({
          severity: readback?.telemetry?.errors?.length ? 'error' : 'info',
          category: 'telemetry', event: 'plug_probe_completed', outcome: 'ok',
          actor: ownerActor(issuer), ...ctx,
          details: {
            reachable: true, latencyMs,
            ...(readback?.telemetry ? {
              output: readback.telemetry.output, apowerW: readback.telemetry.apowerW,
              voltageV: readback.telemetry.voltageV, internalTempC: readback.telemetry.internalTempC,
              ...(readback.telemetry.errors.length ? { faults: readback.telemetry.errors } : {})
            } : {})
          }
        }, { secrets });
      } catch (err) {
        const latencyMs = Math.max(0, nowMs() - startedMs);
        const code = telemetryObserver.failure(ctx, err?.code, { latencyMs, secrets });
        auditLog.record({
          severity: 'warn', category: 'telemetry', event: 'plug_probe_completed', outcome: 'failed',
          actor: ownerActor(issuer), ...ctx, reason: code,
          details: { reachable: false, latencyMs, errorCode: code }
        }, { secrets });
      }
      return view(store.read());
    };
    return store.withPlugLock ? store.withPlugLock(selected.id, probeRun) : probeRun();
  }
  function parseExpectedBind(body) {
    const hardware = isHardwareTarget(body.target);
    const hasSchedule = body.expectedSchedule !== undefined;
    const hasSteady = body.expectedSteady !== undefined;
    const hasTrigger = body.expectedTrigger !== undefined;
    if (Number(hasSchedule) + Number(hasSteady) + Number(hasTrigger) !== 1) return null;
    if (hasSchedule) {
      return validExpectedSchedule(body.expectedSchedule)
        ? { kind: 'schedule', ...body.expectedSchedule }
        : null;
    }
    if (!hardware) return null;
    if (hasSteady) {
      return validExpectedSteady(body.expectedSteady)
        ? { kind: 'steady', output: body.expectedSteady.output }
        : null;
    }
    return validExpectedTrigger(body.expectedTrigger) ? body.expectedTrigger : null;
  }
  async function bind(tPaths, body, issuer) {
    checkScope(tPaths);
    if (!body || body.bulbOnly !== true || !isValidTarget(body.target)) throw error('SMART_PLUG_SYNC_INVALID');
    const expectedDesired = parseExpectedBind(body);
    if (!expectedDesired) throw error('SMART_PLUG_SYNC_INVALID');
    input(body.plugId);
    try {
      return await baselineLock(`${tPaths.baselineJsonFile}.mutation-lock`, async () => {
        if (assertBaselineReady) await assertBaselineReady(tPaths);
        assertIssuer(issuer);
        return issuer.run(() => locked(() => {
          admit();
          if (isHardwareTarget(body.target) && !hardwareEnabled()) throw error('SMART_PLUG_SYNC_UNAVAILABLE');
          assertIssuer(issuer);
          const state = store.read();
          if (state.bindings.some(b => b.plugId === body.plugId || (b.terrariumId === tPaths.terrariumId && b.target === body.target))) throw error('SMART_PLUG_SYNC_CONFLICT');
          if (!state.plugs.some(p => p.id === body.plugId)) throw error('SMART_PLUG_SYNC_NOT_FOUND');
          const projected = project(readBaseline(tPaths.terrariumId), body.target);
          if (!projected) throw error('SMART_PLUG_SYNC_TIMING_INELIGIBLE');
          if (!sameDesiredProjection(projected, expectedDesired)) throw error('SMART_PLUG_SYNC_TIMING_CHANGED');
          const bindingId = randomUUID();
          const desired = expectedDesired.kind === 'steady'
            ? { kind: 'steady', output: expectedDesired.output, generation: randomUUID() }
            : { ...projected, generation: randomUUID() };
          const mode = hostMode === 'private-lan' ? 'private-lan' : 'allowlist';
          const next = { ...state, bindings: [...state.bindings, { id: bindingId, terrariumId: tPaths.terrariumId, target: body.target, plugId: body.plugId,
            hostMode: mode, desired, stopping: false, journal: null, status: 'pending' }] };
          store.write(next);
          auditLog.record({
            severity: 'info', category: 'lifecycle', event: 'binding_created', outcome: 'ok',
            actor: ownerActor(issuer), terrariumId: tPaths.terrariumId, target: body.target,
            bindingId, plugId: body.plugId, plugName: plugNameOf(next, body.plugId),
            details: {
              kind: desired.kind || 'schedule', bulbOnly: true, hostMode: mode,
              ...(Array.isArray(desired.intervals) ? { intervalCount: desired.intervals.length } : {}),
              ...(Array.isArray(desired.triggers) ? { triggerCount: desired.triggers.length } : {})
            }
          });
          wake();
          return view(next);
        }));
      }, { fsImpl: fs });
    } catch (err) { if (err.code === 'FILE_LOCK_BUSY') throw error('SMART_PLUG_SYNC_BUSY'); throw err; }
  }
  async function setSteadyOutput(tPaths, body, issuer) {
    checkScope(tPaths);
    if (!plain(body) || !isHardwareTarget(body.target) || !validText(body.bindingId, 128) ||
        typeof body.output !== 'boolean' || Object.keys(body).sort().join(',') !== 'bindingId,output,target') {
      throw error('SMART_PLUG_SYNC_INVALID');
    }
    assertIssuer(issuer);
    return issuer.run(() => locked(() => {
      admit();
      if (!hardwareEnabled()) throw error('SMART_PLUG_SYNC_UNAVAILABLE');
      assertIssuer(issuer);
      const state = store.read();
      const b = state.bindings.find(item => item.terrariumId === tPaths.terrariumId && item.target === body.target && item.id === body.bindingId);
      if (!b) throw error('SMART_PLUG_SYNC_NOT_FOUND');
      if (b.desired?.kind !== 'steady') throw error('SMART_PLUG_SYNC_INVALID');
      if (b.stopping || b.journal?.inFlight || hostPolicyBlocked(b) || b.reason === 'external-override-interrupted') {
        throw error('SMART_PLUG_SYNC_ACTIVE');
      }
      const projected = project(readBaseline(tPaths.terrariumId), b.target);
      if (!projected || projected.kind !== 'steady') throw error('SMART_PLUG_SYNC_TIMING_CHANGED');
      if (b.desired.output !== body.output || (b.override && !['cancelling', 'resuming'].includes(b.override.state))) {
        cancelRecordedOverride(b);
        b.desired = { kind: 'steady', output: body.output, generation: randomUUID() };
        b.status = 'pending';
        delete b.output;
        delete b.reason;
        store.write(state);
        auditLog.record({
          severity: 'info', category: 'lifecycle', event: 'steady_output_requested', outcome: 'ok',
          actor: ownerActor(issuer), terrariumId: tPaths.terrariumId, target: b.target,
          bindingId: b.id, plugId: b.plugId, plugName: plugNameOf(state, b.plugId),
          details: { desiredOutput: body.output }
        });
        wake();
      }
      return view(state);
    }));
  }
  async function startOverride(tPaths, body, issuer) {
    checkScope(tPaths);
    if (!plain(body) || !isValidTarget(body.target) || !validText(body.bindingId, 128) ||
        typeof body.output !== 'boolean' || !Number.isInteger(body.durationSec) ||
        Object.keys(body).sort().join(',') !== 'bindingId,durationSec,output,target') {
      throw error('SMART_PLUG_SYNC_INVALID');
    }
    assertIssuer(issuer);
    return issuer.run(() => locked(() => {
      admit();
      if (isHardwareTarget(body.target) && !hardwareEnabled()) throw error('SMART_PLUG_SYNC_UNAVAILABLE');
      assertIssuer(issuer);
      const state = store.read();
      const b = state.bindings.find(item => item.terrariumId === tPaths.terrariumId && item.target === body.target && item.id === body.bindingId);
      if (!b) throw error('SMART_PLUG_SYNC_NOT_FOUND');
      const plugName = plugNameOf(state, b.plugId);
      const refuse = (code, reason, extra) => {
        auditLog.record({
          severity: 'warn', category: 'override', event: 'override_refused', outcome: 'refused',
          actor: ownerActor(issuer), terrariumId: tPaths.terrariumId, target: b.target,
          bindingId: b.id, plugId: b.plugId, plugName, reason,
          details: { output: body.output, durationSec: body.durationSec }
        });
        throw error(code, extra);
      };
      if (hostPolicyBlocked(b) || b.legacyTimingId) refuse('SMART_PLUG_SYNC_ACTIVE', hostPolicyBlocked(b) ? 'host-policy' : 'legacy-binding');
      let baseline;
      try { baseline = readBaseline(tPaths.terrariumId); } catch (_) { refuse('SMART_PLUG_SYNC_ACTIVE', 'baseline-unavailable'); }
      if (!sameDesiredProjection(project(baseline, b.target), b.desired)) refuse('SMART_PLUG_SYNC_TIMING_CHANGED', 'baseline-changed');
      const hardwareType = targetHardwareType(baseline, b.target);
      const planned = planManualOverride({
        binding: b,
        output: body.output,
        durationSec: body.durationSec,
        nowMs: nowMs(),
        hardwareType,
        hasElectricalFault: telemetryCache.hasActiveElectricalFault(b.plugId),
        actorUserId: typeof issuer?.userId === 'string' ? issuer.userId : null,
        overrideId: randomUUID()
      });
      if (!planned.ok) {
        refuse(planned.code, planned.reason, planned.maxAllowedSec !== undefined ? { maxAllowedSec: planned.maxAllowedSec } : undefined);
      }
      b.override = planned.override;
      b.status = 'pending';
      delete b.output;
      delete b.reason;
      store.write(state);
      auditLog.record({
        severity: 'info', category: 'override', event: 'override_started', outcome: 'ok',
        actor: ownerActor(issuer), terrariumId: tPaths.terrariumId, target: b.target,
        bindingId: b.id, plugId: b.plugId, plugName,
        details: {
          overrideId: planned.override.id,
          output: planned.override.output,
          durationSec: planned.override.durationSec,
          hardwareToggleAfterSec: planned.override.hardwareTimerExpected ? planned.override.durationSec : null,
          expiresAt: new Date(planned.override.expiresAtMs).toISOString(),
          clampedByEdge: planned.clampedByEdge,
          loadCapApplied: planned.loadCapSec < 3600
        }
      });
      wake();
      return view(state);
    }));
  }
  async function cancelOverride(tPaths, body, issuer) {
    checkScope(tPaths);
    if (!plain(body) || !isValidTarget(body.target) || !validText(body.bindingId, 128) ||
        !validText(body.overrideId, 128) ||
        Object.keys(body).sort().join(',') !== 'bindingId,overrideId,target') {
      throw error('SMART_PLUG_SYNC_INVALID');
    }
    assertIssuer(issuer);
    return issuer.run(() => locked(() => {
      admit();
      assertIssuer(issuer);
      const state = store.read();
      const b = state.bindings.find(item => item.terrariumId === tPaths.terrariumId && item.target === body.target && item.id === body.bindingId);
      if (!b || !b.override || b.override.id !== body.overrideId) throw error('SMART_PLUG_SYNC_NOT_FOUND');
      if (['cancelling', 'resuming'].includes(b.override.state)) return view(state);
      const cancelledId = cancelRecordedOverride(b);
      if (!b.stopping && b.status !== 'attention') {
        b.status = 'pending';
        delete b.output;
        delete b.reason;
      }
      store.write(state);
      auditLog.record({
        severity: 'info', category: 'override', event: 'override_cancelled', outcome: 'ok',
        actor: ownerActor(issuer), terrariumId: tPaths.terrariumId, target: b.target,
        bindingId: b.id, plugId: b.plugId, plugName: plugNameOf(state, b.plugId),
        details: { overrideId: cancelledId, resumeTarget: b.desired?.kind || 'schedule' }
      });
      wake();
      return view(state);
    }));
  }
  function cancelRecordedOverride(binding) {
    const override = binding.override;
    if (!override || ['cancelling', 'resuming'].includes(override.state)) return null;
    const journal = binding.journal;
    const applied = override.state === 'active' || journal?.activeOverride?.overrideId === override.id;
    if (applied || journal?.inFlight?.overrideId === override.id) {
      // An applied or potentially dispatched override must be checked before any saved output resumes.
      const appliedAtMs = applied ? override.appliedAtMs ?? nowMs() : null;
      binding.override = { ...override, state: 'cancelling', appliedAtMs };
    } else {
      delete binding.override;
    }
    return override.id;
  }
  async function stop(tPaths, body, actorUserId = null) {
    checkScope(tPaths);
    if (!isValidTarget(body?.target)) throw error('SMART_PLUG_SYNC_INVALID');
    input(body?.bindingId);
    return locked(() => {
      const state = store.read(), b = state.bindings.find(item => item.terrariumId === tPaths.terrariumId && item.target === body.target && item.id === body.bindingId);
      if (!b) throw error('SMART_PLUG_SYNC_NOT_FOUND');
      const hadOverrideId = b.override?.id || null;
      if (b.override) delete b.override;
      b.stopping = true;
      if (b.journal?.inFlight) { b.status = 'attention'; b.reason = 'unknown-mutation'; }
      else if (b.status !== 'attention') { b.status = 'stop_pending'; delete b.reason; }
      delete b.output;
      store.write(state);
      const actor = { type: 'owner', userId: typeof actorUserId === 'string' ? actorUserId : null };
      if (hadOverrideId) {
        auditLog.record({
          severity: 'info', category: 'override', event: 'override_cancelled', outcome: 'ok',
          actor, terrariumId: tPaths.terrariumId, target: b.target,
          bindingId: b.id, plugId: b.plugId, plugName: plugNameOf(state, b.plugId), reason: 'stop-requested',
          details: { overrideId: hadOverrideId, resumeTarget: 'off' }
        });
      }
      auditLog.record({
        severity: 'info', category: 'lifecycle', event: 'binding_stop_requested', outcome: 'ok',
        actor, terrariumId: tPaths.terrariumId, target: b.target,
        bindingId: b.id, plugId: b.plugId, plugName: plugNameOf(state, b.plugId)
      });
      wake(true);
      return view(state);
    });
  }
  async function readAuditLog(query) {
    if (!enabled()) throw error('SMART_PLUG_SYNC_UNAVAILABLE');
    return auditStore.query(query || {}, readAuditSecrets());
  }
  async function exportAuditLog(query) {
    if (!enabled()) throw error('SMART_PLUG_SYNC_UNAVAILABLE');
    const mode = query?.mode === 'local' ? 'local' : 'sanitized';
    return { mode, ndjson: auditStore.exportNdjson({ ...(query || {}), mode }, readAuditSecrets()) };
  }
  async function withFlagMutation(value, commit) {
    if (typeof value !== 'boolean') throw error('SMART_PLUG_SYNC_INVALID');
    return locked(async () => {
      if (!value && store.read().bindings.length > 0) throw error('SMART_PLUG_SYNC_ACTIVE');
      return commit();
    });
  }
  async function withHardwareCardsFlagMutation(value, commit) {
    if (typeof value !== 'boolean') throw error('SMART_PLUG_SYNC_INVALID');
    return locked(async () => {
      if (!value && store.read().bindings.some(b => isHardwareTarget(b.target))) throw error('SMART_PLUG_SYNC_ACTIVE');
      return commit();
    });
  }
  async function mutateBaseline({ terrariumId, baseline, owner }, commit) {
    const local = store.read().bindings.filter(b => b.terrariumId === terrariumId);
    if (!local.length) return commit();
    let unchanged = false;
    try {
      const current = readBaseline(terrariumId);
      unchanged = local.every(b => !b.legacyTimingId && sameDesiredProjection(project(baseline, b.target), b.desired) &&
          sameDesiredProjection(project(current, b.target), b.desired) &&
          targetHardwareType(current, b.target) === targetHardwareType(baseline, b.target));
    } catch (_) { /* Lock and fail closed on uncertainty. */ }
    if (unchanged) return commit();
    return locked(async () => {
      const state = store.read(), changed = [];
      for (const b of state.bindings.filter(item => item.terrariumId === terrariumId)) {
        if (b.legacyTimingId) {
          let rowUnchanged = false;
          try {
            const submitted = legacyFanRowKey(baseline, b.legacyTimingId);
            const current = legacyFanRowKey(readBaseline(terrariumId), b.legacyTimingId);
            rowUnchanged = Boolean(submitted && current && submitted === current);
          } catch (_) { /* fail closed */ }
          if (!rowUnchanged) throw error('SMART_PLUG_SYNC_ACTIVE');
          continue;
        }
        const submitted = project(baseline, b.target);
        if (!submitted) throw error('SMART_PLUG_SYNC_ACTIVE');
        if ((submitted.kind || 'schedule') !== (b.desired?.kind || 'schedule')) {
          throw error('SMART_PLUG_SYNC_ACTIVE');
        }
        let current = null, previous = null;
        try { current = readBaseline(terrariumId); previous = project(current, b.target); } catch (_) { /* fail closed */ }
        if (targetHardwareType(current, b.target) !== targetHardwareType(baseline, b.target)) {
          throw error('SMART_PLUG_SYNC_ACTIVE');
        }
        if (!sameDesiredProjection(submitted, b.desired) || !sameDesiredProjection(submitted, previous)) {
          if (owner !== true) throw error('SMART_PLUG_SYNC_FORBIDDEN');
          if (b.stopping) throw error('SMART_PLUG_SYNC_ACTIVE');
          admit();
          changed.push({ b, submitted });
        }
      }
      if (!changed.length) return commit();
      const result = await commit();
      for (const { b, submitted } of changed) {
        if (!sameDesiredProjection(submitted, b.desired)) {
          const cancelledOverrideId = cancelRecordedOverride(b);
          b.desired = { ...submitted, generation: randomUUID() };
          delete b.output;
          if (b.reason !== 'external-override-interrupted') {
            b.status = 'pending';
            delete b.reason;
          }
          if (cancelledOverrideId) {
            auditLog.record({
              severity: 'info', category: 'override', event: 'override_cancelled', outcome: 'ok',
              actor: { type: 'owner', userId: null }, terrariumId, target: b.target,
              bindingId: b.id, plugId: b.plugId, plugName: plugNameOf(state, b.plugId), reason: 'baseline-changed',
              details: { overrideId: cancelledOverrideId, resumeTarget: b.desired.kind || 'schedule' }
            });
          }
          auditLog.record({
            severity: 'info', category: 'lifecycle', event: 'binding_baseline_updated', outcome: 'ok',
            actor: { type: 'owner', userId: null }, terrariumId, target: b.target,
            bindingId: b.id, plugId: b.plugId, plugName: plugNameOf(state, b.plugId),
            details: { kind: b.desired.kind || 'schedule', generation: b.desired.generation }
          });
        }
      }
      try { store.write(state); wake(); } catch (_) { /* baseline remains authoritative */ }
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
  return { snapshot, register, remove, probePlug, bind, setSteadyOutput, startOverride, cancelOverride, stop,
    readAuditLog, exportAuditLog, runOnce: worker.runOnce,
    withFlagMutation, withHardwareCardsFlagMutation, mutateBaseline,
    assertRestoreAllowed, assertTerrariumDeletionAllowed };
}

module.exports = { createSmartPlugSyncService };
