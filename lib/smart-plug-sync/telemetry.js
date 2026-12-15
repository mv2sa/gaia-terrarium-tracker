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

  function recordReadback(plugId, sw, { latencyMs = null } = {}) {
    if (typeof plugId !== 'string' || !plugId) return null;
    const now = nowMs();
    const telemetry = extractSwitchTelemetry(sw, now);
    if (!telemetry) return null;
    const prev = entries.get(plugId);
    const prevFaults = new Set(prev?.telemetry?.errors || []);
    const nextFaults = new Set(telemetry.errors);
    const newFaults = telemetry.errors.filter(f => !prevFaults.has(f));
    const clearedFaults = [...prevFaults].filter(f => !nextFaults.has(f));
    const recoveredFromOutage = prev?.health?.reachability === 'unreachable'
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
      reachability: 'reachable',
      lastSeenMs: now,
      lastCheckedMs: now,
      lastLatencyMs: finiteNumber(latencyMs, 0),
      consecutiveFailures: 0,
      lastErrorCode: null,
      hasElectricalFault: telemetry.errors.length > 0
    };
    entries.set(plugId, { health, telemetry, outageStartedMs: null, powerWhileOff: powerWhileOffNow });
    return { health, telemetry, transitions: { recoveredFromOutage, newFaults, clearedFaults, powerWhileOff } };
  }

  function recordFailure(plugId, rawCode, { latencyMs = null } = {}) {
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

module.exports = {
  POWER_WHILE_OFF_THRESHOLD_W,
  extractSwitchTelemetry,
  defaultPlugHealth,
  createPlugHealthCache
};
