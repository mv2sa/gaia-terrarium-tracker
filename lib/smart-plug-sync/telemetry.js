'use strict';

const SHELLY_ERROR_FLAGS = Object.freeze([
  'overtemp', 'overpower', 'overvoltage', 'undervoltage', 'overcurrent'
]);
const ALLOWED_ERROR_SET = new Set(SHELLY_ERROR_FLAGS);
const ALLOWED_SOURCES = new Set([
  'init', 'http', 'WS_in', 'schedule', 'timer', 'button', 'loopback',
  'power_restore_delay', 'MQTT', 'script'
]);
const ALLOWED_ERROR_CODES = new Set([
  'transport', 'response', 'timeout', 'auth', 'auth-disabled', 'challenge', 'credentials',
  'identity', 'model', 'address', 'host-policy', 'configuration', 'ownership',
  'foreign-job', 'timer', 'slots', 'unavailable'
]);
const POWER_WHILE_OFF_THRESHOLD_W = 2.0;

function safeOffConfiguration(config) {
  return config?.initial_state === 'off' && config.auto_on === false && config.auto_off === false;
}

function verifiedOff(sw) {
  return sw?.output === false && !electricalFault(sw) && Number.isFinite(sw.apower) &&
    sw.timer_started_at == null && sw.timer_duration == null;
}

function electricalFault(sw) {
  return typeof sw?.output !== 'boolean' ||
    (sw.errors !== undefined && (!Array.isArray(sw.errors) || sw.errors.length > 0)) ||
    (sw.apower !== undefined && (!Number.isFinite(sw.apower) ||
      (!sw.output && Math.abs(sw.apower) > POWER_WHILE_OFF_THRESHOLD_W)));
}
const AUTH_FAULT_CODES = new Set(['auth', 'auth-disabled', 'challenge', 'credentials']);
const IDENTITY_FAULT_CODES = new Set(['identity', 'model', 'address', 'host-policy']);
const CONFIG_FAULT_CODES = new Set(['configuration', 'ownership', 'foreign-job', 'timer', 'slots']);
const CRITICAL_ELECTRICAL_FAULTS = new Set(['overtemp', 'overpower', 'overcurrent']);
const MAX_PENDING_TRANSITIONS = 32;
const SENSITIVE_ERROR_CODES = new Set(['identity', 'model', 'auth-disabled', 'challenge', 'auth', 'credentials', 'address', 'configuration', 'response']);
const isSensitivePlugError = code => SENSITIVE_ERROR_CODES.has(code);

function finiteNumber(value, decimals = 2) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function sanitizeErrors(errors) {
  if (!Array.isArray(errors) || !errors.length) return [];
  const out = [];
  const seen = new Set();
  for (const item of errors) {
    if (typeof item !== 'string' || !item.trim()) continue;
    const token = ALLOWED_ERROR_SET.has(item) ? item : 'unknown-device-error';
    if (!seen.has(token)) {
      seen.add(token);
      out.push(token);
    }
  }
  return out;
}

function extractSwitchTelemetry(sw, nowMs = Date.now()) {
  if (!sw || typeof sw !== 'object' || typeof sw.output !== 'boolean') return null;
  const sampledAtMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  return {
    sampledAtMs,
    output: sw.output,
    apowerW: finiteNumber(sw.apower, 2),
    aenergyWh: finiteNumber(sw.aenergy?.total, 3),
    voltageV: finiteNumber(sw.voltage, 1),
    currentA: finiteNumber(sw.current, 3),
    pf: finiteNumber(sw.pf, 2),
    freqHz: finiteNumber(sw.freq, 1),
    internalTempC: finiteNumber(sw.temperature?.tC, 1),
    errors: sanitizeErrors(sw.errors),
    source: typeof sw.source === 'string' && ALLOWED_SOURCES.has(sw.source) ? sw.source : null
  };
}

function defaultPlugHealth() {
  return {
    reachability: 'unobserved',
    lastSeenMs: null,
    lastCheckedMs: null,
    lastLatencyMs: null,
    consecutiveFailures: 0,
    lastErrorCode: null,
    hasElectricalFault: false
  };
}

function createPlugHealthCache({ nowMs = Date.now } = {}) {
  const entries = new Map();

  function recordReadback(plugId, sw, { latencyMs = null, recovery = 'probe' } = {}) {
    if (typeof plugId !== 'string' || !plugId) return null;
    const now = nowMs();
    const telemetry = extractSwitchTelemetry(sw, now);
    if (!telemetry) return null;
    const prev = entries.get(plugId);
    const prevFaults = new Set(prev?.telemetry?.errors || []);
    const nextFaults = new Set(telemetry.errors);
    const newFaults = telemetry.errors.filter(f => !prevFaults.has(f));
    const clearedFaults = [...prevFaults].filter(f => !nextFaults.has(f));
    const wasUnreachable = prev?.health?.reachability === 'unreachable';
    const needsMoreEvidence = wasUnreachable && (recovery === 'deferred' || (prev.reconcileFault && recovery !== 'reconciled'));
    const recoveredFromOutage = wasUnreachable && !needsMoreEvidence
      ? {
        consecutiveFailures: prev.health.consecutiveFailures,
        outageDurationSec: Number.isFinite(prev.outageStartedMs)
          ? Math.max(0, Math.round((now - prev.outageStartedMs) / 1000))
          : 0
      }
      : null;
    const powerWhileOffNow = telemetry.output === false &&
      telemetry.apowerW !== null && telemetry.apowerW > POWER_WHILE_OFF_THRESHOLD_W;
    const powerWhileOff = powerWhileOffNow && prev?.powerWhileOff !== true;

    const health = {
      reachability: needsMoreEvidence ? 'unreachable' : 'reachable',
      lastSeenMs: now,
      lastCheckedMs: now,
      lastLatencyMs: finiteNumber(latencyMs, 0),
      consecutiveFailures: needsMoreEvidence ? prev.health.consecutiveFailures : 0,
      lastErrorCode: needsMoreEvidence ? prev.health.lastErrorCode : null,
      hasElectricalFault: telemetry.errors.length > 0
    };
    entries.set(plugId, {
      health, telemetry, outageStartedMs: needsMoreEvidence ? prev.outageStartedMs : null,
      reconcileFault: needsMoreEvidence && prev.reconcileFault, powerWhileOff: powerWhileOffNow
    });
    return { health, telemetry, transitions: { recoveredFromOutage, newFaults, clearedFaults, powerWhileOff } };
  }

  function recordFailure(plugId, rawCode, { latencyMs = null, reconcileFault = false } = {}) {
    if (typeof plugId !== 'string' || !plugId) return null;
    const now = nowMs();
    const errorCode = ALLOWED_ERROR_CODES.has(rawCode) ? rawCode : 'unavailable';
    const prev = entries.get(plugId);
    const becameUnreachable = prev?.health?.reachability !== 'unreachable';
    const consecutiveFailures = (prev?.health?.consecutiveFailures || 0) + 1;
    const outageStartedMs = prev?.health?.reachability === 'unreachable' && Number.isFinite(prev.outageStartedMs)
      ? prev.outageStartedMs
      : now;
    const prevTelemetry = prev?.telemetry || null;
    const health = {
      reachability: 'unreachable',
      lastSeenMs: prev?.health?.lastSeenMs ?? null,
      lastCheckedMs: now,
      lastLatencyMs: finiteNumber(latencyMs, 0),
      consecutiveFailures,
      lastErrorCode: errorCode,
      hasElectricalFault: Boolean(prevTelemetry?.errors?.length)
    };
    entries.set(plugId, {
      health,
      telemetry: prevTelemetry,
      outageStartedMs,
      reconcileFault: reconcileFault || prev?.reconcileFault,
      powerWhileOff: Boolean(prev?.powerWhileOff)
    });
    return { health, telemetry: prevTelemetry, transitions: { becameUnreachable, consecutiveFailures, errorCode } };
  }

  function get(plugId) {
    const entry = entries.get(plugId);
    if (!entry) return { health: defaultPlugHealth(), telemetry: null };
    return {
      health: { ...entry.health },
      telemetry: entry.telemetry ? { ...entry.telemetry, errors: [...entry.telemetry.errors] } : null
    };
  }

  function hasActiveElectricalFault(plugId) {
    const entry = entries.get(plugId);
    return Boolean(entry?.telemetry?.errors?.length > 0);
  }

  function remove(plugId) {
    entries.delete(plugId);
  }

  return { recordReadback, recordFailure, get, hasActiveElectricalFault, remove };
}

function faultEventForCode(code) {
  if (AUTH_FAULT_CODES.has(code)) return 'plug_auth_fault';
  if (IDENTITY_FAULT_CODES.has(code)) return 'plug_identity_fault';
  if (CONFIG_FAULT_CODES.has(code)) return 'plug_config_fault';
  return 'plug_unreachable';
}

function enqueueReadbackTransitions(enqueue, ctx, readback, clearCoalesceKey) {
  const { telemetry, transitions } = readback;
  if (transitions.recoveredFromOutage) {
    enqueue({
      severity: 'info', category: 'fault', event: 'plug_recovered', outcome: 'recovered',
      actor: { type: 'system', userId: null }, ...ctx,
      details: { ...transitions.recoveredFromOutage, apowerW: telemetry.apowerW, voltageV: telemetry.voltageV }
    }, clearCoalesceKey);
  }
  if (transitions.newFaults.length) {
    const critical = transitions.newFaults.some(f => CRITICAL_ELECTRICAL_FAULTS.has(f));
    enqueue({
      severity: critical ? 'critical' : 'error', category: 'telemetry', event: 'power_fault_detected',
      outcome: 'failed', actor: { type: 'device', userId: null }, ...ctx, reason: transitions.newFaults[0],
      details: {
        faults: transitions.newFaults, apowerW: telemetry.apowerW,
        voltageV: telemetry.voltageV, internalTempC: telemetry.internalTempC
      }
    });
  }
  if (transitions.clearedFaults.length) {
    enqueue({
      severity: 'info', category: 'telemetry', event: 'power_fault_cleared', outcome: 'cleared',
      actor: { type: 'device', userId: null }, ...ctx,
      details: { faults: transitions.clearedFaults }
    });
  }
  if (transitions.powerWhileOff) {
    enqueue({
      severity: 'warn', category: 'relay', event: 'relay_anomaly_detected', outcome: 'failed',
      actor: { type: 'device', userId: null }, ...ctx, reason: 'power-while-off',
      details: { output: false, apowerW: telemetry.apowerW, voltageV: telemetry.voltageV, source: telemetry.source }
    });
  }
}

function createPlugTelemetryObserver({ auditLog, telemetryCache }) {
  const faultKey = (plugId, code) => `fault:${plugId}:${code}`;
  const pendingByPlug = new Map();
  function recordTransitions(ctx, result, secrets, previous) {
    if (!auditLog || !result) return;
    const pending = pendingByPlug.get(ctx.plugId) || [];
    const enqueue = (entry, clearCoalesceKey) => {
      if (pending.length >= MAX_PENDING_TRANSITIONS) return;
      pending.push({ entry: { ...entry, tsMs: result.telemetry.sampledAtMs }, clearCoalesceKey });
    };
    enqueueReadbackTransitions(enqueue, ctx, result, previous && faultKey(ctx.plugId, previous));
    while (pending.length) {
      const { entry, clearCoalesceKey } = pending[0];
      if (!auditLog.record(entry, { secrets, clearCoalesceKey })?.written) break;
      pending.shift();
    }
    if (pending.length) pendingByPlug.set(ctx.plugId, pending);
    else pendingByPlug.delete(ctx.plugId);
  }
  return {
    readback(ctx, sw, { latencyMs, secrets, recovery } = {}) {
      const previous = telemetryCache?.get(ctx.plugId).health.lastErrorCode;
      const result = telemetryCache?.recordReadback(ctx.plugId, sw, { latencyMs, recovery });
      recordTransitions(ctx, result, secrets, previous);
      return result;
    },
    failure(ctx, rawCode, { latencyMs, secrets, reconcileFault } = {}) {
      const code = ALLOWED_ERROR_CODES.has(rawCode) ? rawCode : 'unavailable';
      const previous = telemetryCache?.get(ctx.plugId).health.lastErrorCode;
      const failure = telemetryCache?.recordFailure(ctx.plugId, code, { latencyMs, reconcileFault });
      auditLog?.record({
        severity: isSensitivePlugError(code) ? 'error' : 'warn',
        category: 'fault', event: faultEventForCode(code), outcome: 'failed',
        actor: { type: 'system', userId: null }, ...ctx, reason: code,
        details: { errorCode: code, consecutiveFailures: failure?.health.consecutiveFailures ?? 1 }
      }, {
        secrets, coalesceKey: faultKey(ctx.plugId, code),
        clearCoalesceKey: previous && previous !== code ? faultKey(ctx.plugId, previous) : null
      });
      return code;
    },
    remove(plugId) {
      telemetryCache?.remove(plugId);
      pendingByPlug.delete(plugId);
    }
  };
}

module.exports = {
  electricalFault,
  verifiedOff,
  safeOffConfiguration,
  POWER_WHILE_OFF_THRESHOLD_W,
  extractSwitchTelemetry,
  defaultPlugHealth,
  createPlugHealthCache,
  createPlugTelemetryObserver,
  isSensitivePlugError
};
