'use strict';

const {
  POWER_WHILE_OFF_THRESHOLD_W,
  extractSwitchTelemetry,
  defaultPlugHealth,
  createPlugHealthCache,
  createPlugTelemetryObserver
} = require('../lib/smart-plug-sync/telemetry');

describe('Smart Plug Sync live power/load telemetry and plug-health observability', () => {
  test('extracts finite Shelly Switch.GetStatus electrical fields without coercing null to zero', () => {
    const now = Date.parse('2026-12-14T12:00:00Z');
    expect(extractSwitchTelemetry(null, now)).toBeNull();
    expect(extractSwitchTelemetry({ id: 0 }, now)).toBeNull();

    const minimal = extractSwitchTelemetry({ id: 0, output: true }, now);
    expect(minimal).toEqual({
      sampledAtMs: now, output: true,
      apowerW: null, aenergyWh: null, voltageV: null, currentA: null,
      pf: null, freqHz: null, internalTempC: null, errors: [], source: null
    });

    const full = extractSwitchTelemetry({
      id: 0, output: true, source: 'schedule',
      apower: 22.346, voltage: 120.44, current: 0.1864, pf: 0.996, freq: 60.01,
      aenergy: { total: 145.6789, by_minute: [10, 10, 10], minute_ts: 1700000000 },
      temperature: { tC: 38.44, tF: 101.2 },
      errors: ['overtemp', 'overtemp', 'unexpected_vendor_code', '']
    }, now);
    expect(full).toEqual({
      sampledAtMs: now, output: true, source: 'schedule',
      apowerW: 22.35, aenergyWh: 145.679, voltageV: 120.4, currentA: 0.186,
      pf: 1, freqHz: 60, internalTempC: 38.4,
      errors: ['overtemp', 'unknown-device-error']
    });

    // Zero watts when ON stays exact 0, not null or fault; non-finite numbers become null; unknown source becomes null
    const zeroOn = extractSwitchTelemetry({
      id: 0, output: true, apower: 0, voltage: Infinity, current: NaN, source: 'unknown-origin',
      temperature: { tC: null }, errors: [123, '   ']
    }, 'not-a-number');
    expect(zeroOn.apowerW).toBe(0);
    expect(zeroOn.voltageV).toBeNull();
    expect(zeroOn.currentA).toBeNull();
    expect(zeroOn.source).toBeNull();
    expect(zeroOn.internalTempC).toBeNull();
    expect(zeroOn.errors).toEqual([]);
    expect(Number.isFinite(zeroOn.sampledAtMs)).toBe(true);
    expect(createPlugHealthCache().recordReadback('p1', { invalid: true })).toBeNull();
  });

  test('tracks reachability, outage recovery, Shelly fault transitions, and power-while-off anomalies in memory', () => {
    let now = Date.parse('2026-12-14T12:00:00Z');
    const cache = createPlugHealthCache({ nowMs: () => now });
    expect(cache.get('missing')).toEqual({ health: defaultPlugHealth(), telemetry: null });
    expect(cache.hasActiveElectricalFault('missing')).toBe(false);
    expect(cache.recordReadback('', { output: false })).toBeNull();
    expect(cache.recordFailure('', 'transport')).toBeNull();

    // First failure -> unreachable
    const fail1 = cache.recordFailure('p1', 'transport', { latencyMs: 5000 });
    expect(fail1.transitions).toEqual({ becameUnreachable: true, consecutiveFailures: 1, errorCode: 'transport' });
    expect(cache.get('p1').health).toMatchObject({ reachability: 'unreachable', consecutiveFailures: 1, lastErrorCode: 'transport' });

    // Second failure -> unknown code sanitized to unavailable
    now += 30000;
    const fail2 = cache.recordFailure('p1', 'raw-secret-message');
    expect(fail2.transitions).toEqual({ becameUnreachable: false, consecutiveFailures: 2, errorCode: 'unavailable' });

    // Recovery with overtemp fault
    now += 30000;
    const rec1 = cache.recordReadback('p1', {
      output: true, apower: 45.2, voltage: 119.8, temperature: { tC: 82.1 }, errors: ['overtemp']
    }, { latencyMs: 18 });
    expect(rec1.transitions.recoveredFromOutage).toEqual({ consecutiveFailures: 2, outageDurationSec: 60 });
    expect(rec1.transitions.newFaults).toEqual(['overtemp']);
    expect(rec1.transitions.clearedFaults).toEqual([]);
    expect(rec1.transitions.powerWhileOff).toBe(false);
    expect(cache.hasActiveElectricalFault('p1')).toBe(true);

    // Repeat same fault -> no duplicate newFaults transition
    now += 5000;
    const rec2 = cache.recordReadback('p1', {
      output: true, apower: 45.1, voltage: 119.9, temperature: { tC: 82.0 }, errors: ['overtemp']
    });
    expect(rec2.transitions.newFaults).toEqual([]);
    expect(rec2.transitions.recoveredFromOutage).toBeNull();

    // Fault clears + power while off anomaly triggers once
    now += 5000;
    const rec3 = cache.recordReadback('p1', {
      output: false, apower: POWER_WHILE_OFF_THRESHOLD_W + 3.5, voltage: 120.1, errors: []
    });
    expect(rec3.transitions.clearedFaults).toEqual(['overtemp']);
    expect(rec3.transitions.powerWhileOff).toBe(true);
    expect(cache.hasActiveElectricalFault('p1')).toBe(false);

    // Consecutive power-while-off tick does not spam transition
    now += 5000;
    const rec4 = cache.recordReadback('p1', { output: false, apower: 5.0 });
    expect(rec4.transitions.powerWhileOff).toBe(false);

    // Remove clears memory cleanly
    cache.remove('p1');
    expect(cache.get('p1').health.reachability).toBe('unobserved');
  });

  test('retries an unwritten electrical fault on unchanged readback before recording clearance', () => {
    const observedAt = Date.parse('2026-12-14T12:00:00Z');
    let now = observedAt;
    const telemetryCache = createPlugHealthCache({ nowMs: () => now });
    const record = jest.fn().mockReturnValue({ written: true }).mockReturnValueOnce({ written: false, error: true });
    const observer = createPlugTelemetryObserver({ auditLog: { record }, telemetryCache });
    const ctx = { plugId: 'p1' };
    const fault = { output: true, errors: ['overtemp'] };
    observer.readback(ctx, fault);
    expect(telemetryCache.hasActiveElectricalFault(ctx.plugId)).toBe(true);
    now += 5000;
    observer.readback(ctx, fault);
    observer.readback(ctx, { output: false, errors: [] });
    expect(record.mock.calls.map(([event]) => [event.event, event.tsMs])).toEqual([
      ['power_fault_detected', observedAt],
      ['power_fault_detected', observedAt],
      ['power_fault_cleared', now]
    ]);
  });
});
