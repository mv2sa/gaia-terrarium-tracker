'use strict';

const { createSensorsService } = require('../lib/services/sensors');
const { adaptLatestToV2 } = require('../lib/sensor-series-adapters');
const { sensorChannel } = require('../lib/overview-channels');
const { latestRows, readingCapture } = require('../lib/diagnostic-telemetry-presentation');
const { roomSnapshot } = require('../lib/report-room-snapshot');

describe('P1 Issue #747: Live probe readings - Jest suite', () => {
  describe('lib/services/sensors.js fetchLatest TTL cache', () => {
    test('coalesces concurrent requests to a single in-flight Pi client call', async () => {
      let fetchCount = 0;
      let resolvePi;
      const piPromise = new Promise(resolve => { resolvePi = resolve; });
      const piClient = {
        getJson: jest.fn(() => {
          fetchCount++;
          return piPromise;
        })
      };

      const service = createSensorsService({
        selectedSource: 'pi',
        piClient,
        latestCacheTtlMs: 30000,
        now: () => 100000
      });

      const p1 = service.fetchLatest('primary');
      const p2 = service.fetchLatest('primary');

      expect(fetchCount).toBe(1);
      resolvePi({ timestamp: '2026-09-22T10:00:00Z', probes: {}, mode: 'live' });

      const [res1, res2] = await Promise.all([p1, p2]);
      expect(res1).toBe(res2);
      expect(piClient.getJson).toHaveBeenCalledTimes(1);
    });

    test('serves cached result within TTL and refetches after expiry', async () => {
      let currentTime = 1000;
      const piClient = {
        getJson: jest.fn()
          .mockResolvedValueOnce({ timestamp: '2026-09-22T10:00:00Z', probes: {}, count: 1 })
          .mockResolvedValueOnce({ timestamp: '2026-09-22T10:01:00Z', probes: {}, count: 2 })
      };

      const service = createSensorsService({
        selectedSource: 'pi',
        piClient,
        latestCacheTtlMs: 30000,
        now: () => currentTime
      });

      const first = await service.fetchLatest('primary');
      expect(first.count).toBe(1);
      expect(piClient.getJson).toHaveBeenCalledTimes(1);

      // Call at +10s (within 30s TTL)
      currentTime += 10000;
      const cached = await service.fetchLatest('primary');
      expect(cached.count).toBe(1);
      expect(piClient.getJson).toHaveBeenCalledTimes(1);

      // Call at +31s from start (expired)
      currentTime += 21000; // now 32000 > 1000 + 30000
      const refreshed = await service.fetchLatest('primary');
      expect(refreshed.count).toBe(2);
      expect(piClient.getJson).toHaveBeenCalledTimes(2);
    });

    test('disabled cache (ttl 0) always refetches and does not retain a value', async () => {
      const piClient = {
        getJson: jest.fn()
          .mockResolvedValueOnce({ timestamp: '2026-09-22T10:00:00Z', probes: {}, count: 1 })
          .mockResolvedValueOnce({ timestamp: '2026-09-22T10:01:00Z', probes: {}, count: 2 })
      };
      const service = createSensorsService({
        selectedSource: 'pi',
        piClient,
        latestCacheTtlMs: 0,
        now: () => 1000
      });

      const first = await service.fetchLatest('primary');
      const second = await service.fetchLatest('primary');
      expect(first.count).toBe(1);
      expect(second.count).toBe(2);
      expect(piClient.getJson).toHaveBeenCalledTimes(2);
    });

    test('defaults the clock to Date.now when the injected clock is not a function', async () => {
      const piClient = {
        getJson: jest.fn().mockResolvedValue({ timestamp: '2026-09-22T10:00:00Z', probes: {}, count: 1 })
      };
      const service = createSensorsService({ selectedSource: 'pi', piClient, latestCacheTtlMs: 30000, now: null });

      await service.fetchLatest('primary');
      await service.fetchLatest('primary');
      expect(piClient.getJson).toHaveBeenCalledTimes(1);
    });

    test('falls back to the default TTL when the configured TTL is not a number', async () => {
      const piClient = {
        getJson: jest.fn().mockResolvedValue({ timestamp: '2026-09-22T10:00:00Z', probes: {}, count: 1 })
      };
      const service = createSensorsService({ selectedSource: 'pi', piClient, latestCacheTtlMs: null, now: () => 1000 });

      await service.fetchLatest('primary');
      await service.fetchLatest('primary');
      expect(piClient.getJson).toHaveBeenCalledTimes(1);
    });

    test('never caches errors on failed fetch', async () => {
      const piClient = {
        getJson: jest.fn()
          .mockRejectedValueOnce(new Error('Network error'))
          .mockResolvedValueOnce({ timestamp: '2026-09-22T10:00:00Z', probes: {}, success: true })
      };

      const service = createSensorsService({
        selectedSource: 'pi',
        piClient,
        latestCacheTtlMs: 30000,
        now: () => 1000
      });

      await expect(service.fetchLatest('primary')).rejects.toThrow('Network error');
      expect(piClient.getJson).toHaveBeenCalledTimes(1);

      // Subsequent call immediately succeeds without serving cached error
      const result = await service.fetchLatest('primary');
      expect(result.success).toBe(true);
      expect(piClient.getJson).toHaveBeenCalledTimes(2);
    });

    test('separates cache by terrarium param and format', async () => {
      const piClient = {
        getJson: jest.fn()
          .mockResolvedValueOnce({ timestamp: '2026-09-22T10:00:00Z', probes: { a: { temp_c: 20 } } })
          .mockResolvedValueOnce({ timestamp: '2026-09-22T10:00:00Z', probes: { b: { temp_c: 25 } } })
          .mockResolvedValueOnce({ timestamp: '2026-09-22T10:00:00Z', probes: { a: { temp_c: 20 } } })
      };

      const service = createSensorsService({
        selectedSource: 'pi',
        piClient,
        latestCacheTtlMs: 30000,
        now: () => 1000
      });

      const res1 = await service.fetchLatest('terra-1');
      const res2 = await service.fetchLatest('terra-2');
      const resV2 = await service.fetchLatest('terra-1', { format: 'v2' });

      expect(piClient.getJson).toHaveBeenCalledTimes(3);
      expect(res1.probes.a.temp_c).toBe(20);
      expect(res2.probes.b.temp_c).toBe(25);
      expect(resV2.contract_version).toBe('sensor-telemetry-v2');
    });

    test('bypasses cache when noCache or refresh option is set', async () => {
      let isOnline = true;
      const piClient = {
        getJson: jest.fn(async () => {
          if (!isOnline) throw new Error('Pi is offline');
          return { timestamp: '2026-09-22T10:00:00Z', probes: { upper: { temp_c: 24 } } };
        })
      };

      const service = createSensorsService({
        selectedSource: 'pi',
        piClient,
        latestCacheTtlMs: 30000,
        now: () => 1000
      });

      // Normal call caches
      const cached = await service.fetchLatest('primary');
      expect(cached.probes.upper.temp_c).toBe(24);
      expect(piClient.getJson).toHaveBeenCalledTimes(1);

      // Subsequent normal call uses cache
      const fromCache = await service.fetchLatest('primary');
      expect(fromCache).toBe(cached);
      expect(piClient.getJson).toHaveBeenCalledTimes(1);

      // Pi goes offline
      isOnline = false;

      // Normal call within TTL still receives cached result
      const stillCached = await service.fetchLatest('primary');
      expect(stillCached).toBe(cached);
      expect(piClient.getJson).toHaveBeenCalledTimes(1);

      // Call with noCache: true bypasses cache, hits offline Pi and throws
      await expect(service.fetchLatest('primary', { noCache: true })).rejects.toThrow('Pi is offline');
      expect(piClient.getJson).toHaveBeenCalledTimes(2);

      // Call with refresh: true also bypasses cache and throws
      await expect(service.fetchLatest('primary', { refresh: true })).rejects.toThrow('Pi is offline');
      expect(piClient.getJson).toHaveBeenCalledTimes(3);

      // The unexpired cache entry for normal callers was NOT destroyed by the bypass call
      const normalStillWorks = await service.fetchLatest('primary');
      expect(normalStillWorks).toBe(cached);
      expect(piClient.getJson).toHaveBeenCalledTimes(3);
    });

    test('diagnostic evidence path passes noCache and degrades when Pi goes offline despite prior cache', async () => {
      const { createDiagnosticTelemetryReport } = require('../lib/diagnostic-telemetry');
      let isOnline = true;
      const piClient = {
        getJson: jest.fn(async () => {
          if (!isOnline) throw new Error('Pi offline error');
          return {
            contract_version: 'sensor-telemetry-v2',
            probe_series: [{ series_id: 's1', name: 'Upper' }],
            readings: { s1: { temp_c: 24, humidity_pct: 60 } },
            timestamp: '2026-09-22T10:00:00Z'
          };
        })
      };

      const sensorsService = createSensorsService({
        selectedSource: 'pi',
        piClient,
        latestCacheTtlMs: 30000,
        now: () => 1000
      });

      // Normal caller (e.g. Overview) populates the cache
      await sensorsService.fetchLatest('primary', { format: 'v2' });
      expect(piClient.getJson).toHaveBeenCalledTimes(1);

      // Create diagnostic report using the same sensorsService
      const report = createDiagnosticTelemetryReport({
        sensorsService,
        loadSensorHistoryWindow: jest.fn().mockResolvedValue({
          source: 'pi',
          rows: [],
          diagnostics: []
        }),
        dateFactory: () => new Date('2026-09-22T12:00:00Z')
      });

      const terrarium = { id: 'primary', has_sensors: true };
      const options = { timeframe: 14, asOf: '2026-09-22T12:00:00Z' };

      // While online, diagnostic report fetches live telemetry
      const onlineMd = await report.buildSensorTelemetryMarkdown(terrarium, options);
      expect(onlineMd).toContain('**Latest status:** ok');
      expect(onlineMd).toContain('24.0 °C');
      // Notice: diagnostic passed noCache: true so piClient was invoked again!
      expect(piClient.getJson).toHaveBeenCalledTimes(2);

      // Pi goes offline
      isOnline = false;

      // Diagnostic report MUST NOT use the 30s cache; it must degrade
      const offlineMd = await report.buildSensorTelemetryMarkdown(terrarium, options);
      expect(offlineMd).toContain('Latest readings unavailable — no live telemetry');
      expect(offlineMd).toContain('**Latest status:** unavailable');
      expect(piClient.getJson).toHaveBeenCalledTimes(3);
    });
  });

  describe('lib/sensor-series-adapters.js adaptLatestToV2 mode forwarding', () => {
    test('forwards mode field additively into v2 envelope', () => {
      const livePayload = {
        timestamp: '2026-09-22T10:00:00Z',
        mode: 'live',
        probes: {
          upper: { temp_c: 25.5, humidity_pct: 60 }
        }
      };

      const adapted = adaptLatestToV2(livePayload, { terrariumId: 'primary', allowLegacy: true });
      expect(adapted.mode).toBe('live');
      expect(adapted.contract_version).toBe('sensor-telemetry-v2');

      const cyclingPayload = {
        timestamp: '2026-09-22T10:00:00Z',
        mode: 'cycling',
        probes: {
          upper: { temp_c: 25.5, humidity_pct: 60 }
        }
      };
      const adaptedCycling = adaptLatestToV2(cyclingPayload, { terrariumId: 'primary', allowLegacy: true });
      expect(adaptedCycling.mode).toBe('cycling');
    });

    test('does not invent mode field when absent in legacy payload', () => {
      const payload = {
        timestamp: '2026-09-22T10:00:00Z',
        probes: {
          upper: { temp_c: 25.5, humidity_pct: 60 }
        }
      };

      const adapted = adaptLatestToV2(payload, { terrariumId: 'primary', allowLegacy: true });
      expect(adapted).not.toHaveProperty('mode');
    });

    test('preserves mode when already v2 payload', () => {
      const alreadyV2 = {
        contract_version: 'sensor-telemetry-v2',
        probe_series: [{ series_id: 's1', name: 'Upper' }],
        readings: { s1: { temp_c: 24 } },
        timestamp: '2026-09-22T10:00:00Z',
        mode: 'live'
      };

      const adapted = adaptLatestToV2(alreadyV2);
      expect(adapted.mode).toBe('live');
    });
  });

  describe('lib/overview-channels.js sensorChannel live_basis mapping', () => {
    const basePayload = (timestamp, mode) => ({
      contract_version: 'sensor-telemetry-v2',
      probe_series: [{ series_id: 's1', name: 'Upper' }],
      readings: { s1: { temp_c: 25, humidity_pct: 55 } },
      timestamp,
      ...(mode ? { mode } : {})
    });

    const now = Date.parse('2026-09-22T12:00:00.000Z');

    test.each([null, '', 'not a timestamp', '2026-09-22T12:05:01Z', '2026-09-22T11:29:59.999Z'])('cycling requires recent evidence (%s)', timestamp => {
      const channel = sensorChannel(basePayload(timestamp, 'cycling'), now);
      expect(channel.live_basis).toBe('offline');
      expect(channel.probes[0].live_basis).toBe('offline');
    });

    test.each(['live', 'cycling'])('a failed daemon probe has no capture in %s; partial measurements keep their time', mode => {
      const timestamp = new Date(now).toISOString();
      const data = adaptLatestToV2({ mode, timestamp, probes: {
        Failed: { temp_c: null, humidity_pct: null }, Temperature: { temp_c: 0, humidity_pct: null },
        Humidity: { temp_c: null, humidity_pct: 55 }
      } }, { terrariumId: 'primary', allowLegacy: true });
      const projected = sensorChannel(data, now).probes;
      const report = latestRows(data);
      expect(projected).toHaveLength(3);
      expect(projected.find(p => p.recorded_label === 'Failed')).toMatchObject({ observed_at: null, live_basis: 'offline' });
      for (const row of report) {
        const probe = projected.find(p => p.series_id === row.descriptor.series_id);
        const expected = probe.recorded_label === 'Failed' ? null : timestamp;
        expect(probe.observed_at).toBe(expected);
        expect(readingCapture(data, row.reading, timestamp).observed_at).toBe(expected);
      }
      for (const sample of Object.values(data.readings)) Object.assign(sample, { timestamp, temp_c: null, humidity_pct: null });
      expect(sensorChannel(data, now)).toMatchObject({ live_basis: 'offline', observed_at: null });
      expect(sensorChannel(data, now).probes.every(p => p.live_basis === 'offline' && p.observed_at === null)).toBe(true);
      expect(latestRows(data).every(row => readingCapture(data, row.reading, timestamp).observed_at === null)).toBe(true);
    });

    test.each(['live', 'cycling'])('keeps each probe’s own clock and last reading in %s mode', mode => {
      const payload = basePayload(new Date(now).toISOString(), mode);
      const ages = [120000, 120001, 1800000, 1800001, 7200000];
      payload.probe_series = ages.map(age => ({ series_id: `p${age}` }));
      payload.readings = Object.fromEntries(ages.map(age => [`p${age}`, { timestamp: new Date(now - age).toISOString(), temp_c: 23.5 }]));
      payload.probe_series.push({ series_id: 'unknown' }, { series_id: 'missing' });
      payload.readings.unknown = { temp_c: 20 };
      const { probes } = sensorChannel(payload, now);
      const recent = mode === 'cycling' ? 'cycling' : 'logged';
      expect(probes.map(p => p.live_basis)).toEqual([mode, recent, recent, 'offline', 'offline', 'offline', 'offline']);
      expect(probes[4]).toMatchObject({ observed_at: '2026-09-22T10:00:00.000Z', freshness: 'stale', temperature_c: 23.5 });
      expect(probes[5].observed_at).toBeNull();
    });

    test('a legacy feed dates ordinary readings, not an explicit gap or a missing probe', () => {
      const timestamp = new Date(now).toISOString();
      const stale = new Date(now - 7200000).toISOString();
      const payload = basePayload(timestamp);
      payload.probe_series.push({ series_id: 'old' }, { series_id: 'gap' }, { series_id: 'absent' });
      payload.readings.old = { timestamp: stale, temp_c: 21 };
      payload.readings.gap = { timestamp: null, temp_c: 26 };
      const { probes } = sensorChannel(payload, now);
      expect(probes).toMatchObject([
        { live_basis: 'logged', observed_at: timestamp, freshness: 'fresh' },
        { live_basis: 'offline', observed_at: stale, freshness: 'stale' },
        { live_basis: 'offline', observed_at: null, freshness: 'unknown' },
        { live_basis: 'offline', observed_at: null, freshness: 'unknown' }
      ]);
    });

    test.each([['live', null], [undefined, 25]])('reports and Overview use the same mixed-feed evidence with mode %s', (mode, mean) => {
      const instant = new Date(now).toISOString();
      const payload = basePayload(instant, mode);
      payload.probe_series.push({ series_id: 'older' }, { series_id: 'absent' });
      payload.readings.older = { temp_c: 33, timestamp: new Date(now - 7200000).toISOString() };
      const captures = latestRows(payload).map(({ reading }) => readingCapture(payload, reading, instant));
      expect(captures).toEqual(sensorChannel(payload, now).probes.map(({ freshness, observed_at }) => ({ freshness, observed_at })));
      expect(roomSnapshot(payload, basePayload(instant), now).enclMean).toBe(mean);
    });

    test.each(['timestamp', 'observed_at'])('descriptor %s is a probe clock across reports and Overview', key => {
      const instant = new Date(now).toISOString();
      for (const mode of ['live', 'cycling', undefined]) {
        const payload = basePayload(instant, mode);
        payload.probe_series[0][key] = instant;
        payload.probe_series.push({ series_id: 'undated' });
        payload.readings.undated = { humidity_pct: 44 };
        const times = [instant, mode ? null : instant];
        expect(sensorChannel(payload, now).probes.map(p => p.observed_at)).toEqual(times);
        expect(latestRows(payload).map(row => readingCapture(payload, row.reading, instant).observed_at)).toEqual(times);
      }
    });

    test('emits cycling when mode === "cycling"', () => {
      // fresh timestamp
      const freshTimestamp = new Date(now - 30000).toISOString();
      const channel = sensorChannel(basePayload(freshTimestamp, 'cycling'), now);
      expect(channel.live_basis).toBe('cycling');

      // older timestamp but within 30 min
      const olderTimestamp = new Date(now - 600000).toISOString();
      const channelOlder = sensorChannel(basePayload(olderTimestamp, 'cycling'), now);
      expect(channelOlder.live_basis).toBe('cycling');
    });

    test('emits live when mode === "live" and timestamp is fresh within ~2 minutes', () => {
      const fresh1m = new Date(now - 60000).toISOString();
      const channel = sensorChannel(basePayload(fresh1m, 'live'), now);
      expect(channel.live_basis).toBe('live');

      const fresh119s = new Date(now - 119000).toISOString();
      const channel119s = sensorChannel(basePayload(fresh119s, 'live'), now);
      expect(channel119s.live_basis).toBe('live');
    });

    test('emits logged when fresh within 30 minutes but older than 2 minutes (mode: live)', () => {
      const time5m = new Date(now - 300000).toISOString();
      const channel = sensorChannel(basePayload(time5m, 'live'), now);
      expect(channel.live_basis).toBe('logged');
    });

    test('emits logged when mode is missing but timestamp is fresh within 30 minutes (back-compat not-live)', () => {
      // Even within 2 minutes, missing mode is not live!
      const time30s = new Date(now - 30000).toISOString();
      const channelRecent = sensorChannel(basePayload(time30s), now);
      expect(channelRecent.live_basis).toBe('logged');

      const time15m = new Date(now - 900000).toISOString();
      const channel15m = sensorChannel(basePayload(time15m), now);
      expect(channel15m.live_basis).toBe('logged');
    });

    test('emits offline when timestamp is older than 30 minutes (stale)', () => {
      const time35m = new Date(now - 2100000).toISOString();
      const channel = sensorChannel(basePayload(time35m, 'live'), now);
      expect(channel.live_basis).toBe('offline');

      const channelNoMode = sensorChannel(basePayload(time35m), now);
      expect(channelNoMode.live_basis).toBe('offline');
    });

    test('emits offline when timestamp is unknown or invalid', () => {
      const channelNull = sensorChannel(basePayload(null, 'live'), now);
      expect(channelNull.live_basis).toBe('offline');

      const channelInvalid = sensorChannel(basePayload('not-a-date', 'live'), now);
      expect(channelInvalid.live_basis).toBe('offline');

      const channelEmpty = sensorChannel(basePayload('', 'live'), now);
      expect(channelEmpty.live_basis).toBe('offline');

      const channelFutureSkew = sensorChannel(basePayload(new Date(now + 600000).toISOString(), 'live'), now);
      expect(channelFutureSkew.live_basis).toBe('offline');
    });
  });
});

describe('Regression (#747): cycling readings stay mean-eligible', () => {
  const { overviewSensorSelection } = require('../lib/overview-sensor-selection');
  const now = Date.parse('2026-09-22T19:37:00Z');
  const readAt = new Date(now - 8 * 60000).toISOString();
  const payload = (mode, heaterActive) => ({
    contract_version: 'sensor-telemetry-v2',
    timestamp: readAt,
    mode,
    heater_active: heaterActive,
    probe_series: ['p1', 'p2', 'p3'].map((label, i) => ({ series_id: `s${i + 1}`, name: label, recorded_label: label })),
    readings: { s1: { temp_c: 26, humidity_pct: 80 }, s2: { temp_c: 22, humidity_pct: 84 }, s3: { temp_c: 28, humidity_pct: 71 } }
  });
  const config = { overviewSensor: { mode: 'mean', selectedProbe: null, meanProbes: [
    { terrarium: 'gaia', label: 'p1' }, { terrarium: 'gaia', label: 'p2' }, { terrarium: 'gaia', label: 'p3' }] } };

  test('cycling preserved readings are not excluded from the mean', () => {
    const channel = sensorChannel(payload('cycling', true), now);
    expect(channel.live_basis).toBe('cycling');
    expect(channel.probes.every(probe => probe.heater_active === undefined)).toBe(true);
    const selection = overviewSensorSelection(config, channel, 'gaia');
    expect(selection.mean.temperature).toMatchObject({ status: 'available', count: 3, expected: 3 });
    expect(selection.mean.humidity).toMatchObject({ status: 'available', count: 3, expected: 3 });
  });

  test('non-cycling heater readings are still excluded from the mean', () => {
    const channel = sensorChannel({ ...payload('live', true), mode: undefined }, now);
    expect(channel.probes.every(probe => probe.heater_active === true)).toBe(true);
    const selection = overviewSensorSelection(config, channel, 'gaia');
    expect(selection.mean.temperature).toMatchObject({ status: 'unavailable', count: 0, expected: 3 });
  });
});
