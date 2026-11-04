'use strict';

const {
  fs, path, express, request, createOverviewService, createSensorsService, createOverviewRouter,
  createPiClient, buildOverviewSensorSummary, DAY_MS, createSummaryEnvelope, SummarySourceOverflowError,
  readSensorCacheForDates, readSensorCacheRange, createScope, createConfig
} = require('./helpers/overview-summary-corrections-fixture');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe('Overview summary transport corrections', () => {
  describe('P1: Composed transport ownership and slot holding', () => {
    test('Pi range collector forwards summary timeout mode, signal, and shared envelope options', async () => {
      const { collectPiHistoryChunks } = require('../lib/pi-history-chunks');
      const window = { civil_start_date: '2026-10-01', civil_end_date: '2026-10-01' };
      const controller = new AbortController();
      const envelope = createSummaryEnvelope();
      const readPi = jest.fn(async () => []);
      await collectPiHistoryChunks({ terrariumParam: 'terra-1', referenceZoneId: null, window,
        options: { chunkTimeoutMs: 0, signal: controller.signal, envelope, summary: true }, readPi });
      expect(readPi).toHaveBeenCalledWith('terra-1', expect.any(String), expect.any(String), {
        timeoutMs: 0, signal: controller.signal, envelope
      });
      const timeoutOnlyRead = jest.fn(async () => []);
      await collectPiHistoryChunks({ terrariumParam: 'terra-1', referenceZoneId: null, window,
        options: { chunkTimeoutMs: 25 }, readPi: timeoutOnlyRead });
      expect(timeoutOnlyRead).toHaveBeenCalledWith('terra-1', expect.any(String), expect.any(String), { timeoutMs: 25 });
      const progressRead = jest.fn(async () => []);
      await collectPiHistoryChunks({ terrariumParam: 'terra-1', referenceZoneId: null, window,
        options: { onProgress: () => {}, summary: true }, readPi: progressRead });
      expect(progressRead).toHaveBeenCalledWith('terra-1', expect.any(String), expect.any(String), {
        timeoutMs: 0
      });
      const reportRead = jest.fn(async () => []);
      await collectPiHistoryChunks({ terrariumParam: 'terra-1', referenceZoneId: null, window,
        options: { onProgress: () => {} }, readPi: reportRead });
      expect(reportRead).toHaveBeenCalledWith('terra-1', expect.any(String), expect.any(String), {
        timeoutMs: 15_000
      });
      const envelopeOnlyRead = jest.fn(async () => []);
      await collectPiHistoryChunks({ terrariumParam: 'terra-1', referenceZoneId: null, window,
        options: { onProgress: () => {}, envelope }, readPi: envelopeOnlyRead });
      expect(envelopeOnlyRead).toHaveBeenCalledWith('terra-1', expect.any(String), expect.any(String), {
        timeoutMs: 15_000, envelope
      });
    });

    test('holds history slot through request deadlines and until abort-ignored response body settles', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate'] });
      const firstFetchStarted = deferred();
      const firstBodyRead = deferred();
      const firstTransport = deferred();
      const firstBody = deferred();
      const secondRequestConfigRead = deferred();
      const thirdRequestConfigRead = deferred();
      const fourthRequestConfigRead = deferred();
      const nextTransportStarted = deferred();
      const historyRows = [
        { timestamp: new Date(1_700_000_000_000 - 20_000_000).toISOString(), probes: { Canopy: { temp_c: 24, humidity_pct: 50 } } },
        { timestamp: new Date(1_700_000_000_000 - 15_000_000).toISOString(), probes: { Canopy: { temp_c: 24, humidity_pct: 50 } } },
        { timestamp: new Date(1_700_000_000_000 - 10_000_000).toISOString(), probes: { Canopy: { temp_c: 24, humidity_pct: 50 } } },
        { timestamp: new Date(1_700_000_000_000 - 5_000_000).toISOString(), probes: { Canopy: { temp_c: 24, humidity_pct: 50 } } },
        { timestamp: new Date(1_700_000_000_000 - 1000).toISOString(), probes: { Canopy: { temp_c: 24, humidity_pct: 50 } } }
      ];
      const responseWithDeferredBody = () => ({
        ok: true,
        json: () => { firstBodyRead.resolve(); return firstBody.promise; }
      });
      let fetchCount = 0;
      let actualTransportSignal;
      const fakeFetch = jest.fn((_url, init) => {
        fetchCount++;
        if (fetchCount === 1) {
          actualTransportSignal = init?.signal;
          firstFetchStarted.resolve();
          return firstTransport.promise;
        }
        if (fetchCount === 2) nextTransportStarted.resolve();
        return Promise.resolve({ ok: true, json: async () => historyRows });
      });
      const piClient = createPiClient({ baseUrl: 'http://pi.mock', fetchImpl: fakeFetch });
      const sensorsService = createSensorsService({
        fs,
        path,
        terrariumIdPattern: /^[A-Za-z0-9_-]+$/,
        piClient,
        notesDir: '/tmp',
        selectedSource: 'pi',
        trendWindowResolver: { civilDate: at => new Date(at).toISOString().slice(0, 10) }
      });
      let configReads = 0;
      const overviewService = createOverviewService({
        listTerrariums: () => [{ id: 'terra-1', name: 'Terrarium 1', has_sensors: true,
          has_camera: false, has_live_camera: false, role: 'enclosure' }],
        readSensors: () => ({ status: 'available', probes: [] }),
        readTargets: () => null,
        readCameras: () => ({}),
        resolveMedia: () => ({ originalUrl: null, thumbnailUrl: null }),
        readConfig: () => {
          configReads++;
          if (configReads === 3) secondRequestConfigRead.resolve();
          if (configReads === 4) thirdRequestConfigRead.resolve();
          if (configReads === 5) fourthRequestConfigRead.resolve();
          return createConfig();
        },
        historySource: 'pi_sensor_history',
        readSensorHistory: async (scope, id, window, { signal }) => {
          const civilStart = new Date(window.start_ms).toISOString().slice(0, 10);
          const civilEnd = new Date(window.end_ms - 1).toISOString().slice(0, 10);
          return sensorsService.loadSensorHistoryWindow({
            window: { ...window, civil_start_date: civilStart, civil_end_date: civilEnd,
              intersecting_dates: [...new Set([civilStart, civilEnd])] },
            tPaths: { terrarium: { id, sensor_id: id, has_sensors: true } },
            includeReference: false,
            includeEndBoundary: true,
            signal,
            onProgress: () => {},
            chunkTimeoutMs: 0,
            summary: true
          });
        },
        now: () => 1_700_000_000_000,
        timezone: 'UTC',
        limits: { summaryDeadlineMs: 100 }
      });
      const scope = createScope();
      const selectionKey = require('../lib/overview-sensor-selection').overviewSensorSummaryKey(
        require('../lib/overview-sensor-selection').validateOverviewSensor(createConfig().overviewSensor, 'terra-1')
      );
      const requests = [];
      try {
        const firstPromise = overviewService.sensorSummary(scope, { terrarium: 'terra-1', selection: selectionKey });
        requests.push(firstPromise);
        await firstFetchStarted.promise;
        expect(fetchCount).toBe(1);

        // The absolute request deadline expires, but the raw fetch still ignores the abort.
        await jest.advanceTimersByTimeAsync(100);
        const first = await firstPromise;
        expect(first.status).toBe(503);
        expect(first.body.error.code).toBe('OVERVIEW_TIMEOUT');
        expect(actualTransportSignal.aborted).toBe(true);

        // A second caller also expires while waiting; no transport can be admitted yet.
        const secondPromise = overviewService.sensorSummary(scope, { terrarium: 'terra-1', selection: selectionKey });
        requests.push(secondPromise);
        await secondRequestConfigRead.promise;
        await jest.advanceTimersByTimeAsync(0);
        await jest.advanceTimersByTimeAsync(100);
        const second = await secondPromise;
        expect(second.status).toBe(503);
        expect(fetchCount).toBe(1);

        const thirdPromise = overviewService.sensorSummary(scope, { terrarium: 'terra-1', selection: selectionKey });
        requests.push(thirdPromise);
        await thirdRequestConfigRead.promise;
        await jest.advanceTimersByTimeAsync(0);
        await jest.advanceTimersByTimeAsync(100);
        const third = await thirdPromise;
        expect(third.status).toBe(503);
        expect(fetchCount).toBe(1);

        // Settle fetch headers, but keep the actual response body pending as a separate owner.
        firstTransport.resolve(responseWithDeferredBody());
        await firstBodyRead.promise;
        const fourthPromise = overviewService.sensorSummary(scope, { terrarium: 'terra-1', selection: selectionKey });
        requests.push(fourthPromise);
        await fourthRequestConfigRead.promise;
        await jest.advanceTimersByTimeAsync(0);
        await jest.advanceTimersByTimeAsync(100);
        const fourth = await fourthPromise;
        expect(fourth.status).toBe(503);
        expect(fetchCount).toBe(1);

        // Capacity is released only after the actual body settles; a fresh caller can then start.
        firstBody.resolve(historyRows);
        const fifthPromise = overviewService.sensorSummary(scope, { terrarium: 'terra-1', selection: selectionKey });
        requests.push(fifthPromise);
        await nextTransportStarted.promise;
        const fifth = await fifthPromise;
        expect(fifth.status).toBe(200);
        expect(fetchCount).toBeGreaterThan(1);
      } finally {
        firstTransport.resolve(responseWithDeferredBody());
        firstBody.resolve(historyRows);
        await jest.runOnlyPendingTimersAsync();
        await Promise.allSettled(requests);
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    });

    test('abort-aware fake fetch gets actual signal aborted when request deadline fires', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate'] });
      let abortedSignalObserved = false;
      const fetchStarted = deferred();
      const fakeFetch = jest.fn((_url, init) => {
        return new Promise((_resolve, reject) => {
          if (init?.signal) {
            init.signal.addEventListener('abort', () => {
              abortedSignalObserved = true;
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            });
          }
          fetchStarted.resolve();
        });
      });

      const piClient = createPiClient({
        baseUrl: 'http://pi.mock',
        fetchImpl: fakeFetch
      });

      const sensorsService = createSensorsService({
        fs,
        path,
        terrariumIdPattern: /^[A-Za-z0-9_-]+$/,
        piClient,
        notesDir: '/tmp',
        selectedSource: 'pi',
        trendWindowResolver: { civilDate: at => new Date(at).toISOString().slice(0, 10) }
      });

      let simulatedNow = 1_700_000_000_000;
      const clock = () => simulatedNow;

      const overviewService = createOverviewService({
        listTerrariums: () => [{ id: 'terra-1', name: 'Terrarium 1', has_sensors: true, has_camera: false, has_live_camera: false, role: 'enclosure' }],
        readSensors: () => ({ status: 'available', probes: [] }),
        readTargets: () => null,
        readCameras: () => ({}),
        resolveMedia: () => ({ originalUrl: null, thumbnailUrl: null }),
        readConfig: () => createConfig(),
        historySource: 'pi_sensor_history',
        readSensorHistory: async (scope, id, window, { signal }) => {
          const civilStart = new Date(window.start_ms).toISOString().slice(0, 10);
          const civilEnd = new Date(window.end_ms - 1).toISOString().slice(0, 10);
          const explicitWindow = {
            ...window,
            civil_start_date: civilStart,
            civil_end_date: civilEnd,
            intersecting_dates: [civilStart, civilEnd]
          };
          return sensorsService.loadSensorHistoryWindow({
            window: explicitWindow,
            tPaths: { terrarium: { id, sensor_id: id, has_sensors: true } },
            referenceZoneId: null,
            includeReference: false,
            includeEndBoundary: true,
            signal,
            onProgress: () => {},
            chunkTimeoutMs: 0,
            summary: true
          });
        },
        now: clock,
        timezone: 'UTC',
        limits: { summaryDeadlineMs: 50 }
      });

      const scope = createScope();
      const selectionKey = require('../lib/overview-sensor-selection').overviewSensorSummaryKey(
        require('../lib/overview-sensor-selection').validateOverviewSensor(createConfig().overviewSensor, 'terra-1')
      );

      const reqPromise = overviewService.sensorSummary(scope, { terrarium: 'terra-1', selection: selectionKey });
      try {
        await fetchStarted.promise;
        await jest.advanceTimersByTimeAsync(50);
        const result = await reqPromise;
        expect(result.status).toBe(503);
        expect(abortedSignalObserved).toBe(true);
      } finally {
        await jest.runOnlyPendingTimersAsync();
        await Promise.allSettled([reqPromise]);
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    });

    test('revoked scope late work cannot populate cache', async () => {
      const historyStarted = deferred();
      const historyDeferred = deferred();
      let acquisitions = 0;
      let simulatedNow = 1_700_000_000_000;
      const clock = () => simulatedNow;

      const overviewService = createOverviewService({
        listTerrariums: () => [{ id: 'terra-1', name: 'Terrarium 1', has_sensors: true, has_camera: false, has_live_camera: false, role: 'enclosure' }],
        readSensors: () => ({ status: 'available', probes: [] }),
        readTargets: () => null,
        readCameras: () => ({}),
        resolveMedia: () => ({ originalUrl: null, thumbnailUrl: null }),
        readConfig: () => createConfig(),
        historySource: 'pi_sensor_history',
        readSensorHistory: () => {
          acquisitions++;
          if (acquisitions === 1) {
            historyStarted.resolve();
            return historyDeferred.promise;
          }
          return {
            terrariumHistory: {
              contract_version: 2,
              probe_series: [{ recorded_label: 'Canopy', series_id: 'canopy_1' }],
              rows: [0, 1, 2, 3].map(index => ({
                timestamp: new Date(simulatedNow - 4 * 60_000 + index * 60_000).toISOString(),
                readings: { canopy_1: { temp_c: 25, humidity_pct: 60 } }
              }))
            },
            metadata: { source_policy: 'pi_sensor_history', available: true }
          };
        },
        now: clock,
        timezone: 'UTC',
        limits: { summaryDeadlineMs: 5000 }
      });

      const scope = createScope();
      const selectionKey = require('../lib/overview-sensor-selection').overviewSensorSummaryKey(
        require('../lib/overview-sensor-selection').validateOverviewSensor(createConfig().overviewSensor, 'terra-1')
      );

      const reqPromise = overviewService.sensorSummary(scope, { terrarium: 'terra-1', selection: selectionKey });
      try {
        await historyStarted.promise;
        // Revoke scope while history reading is demonstrably in flight.
        overviewService.revokeScope(scope);
        historyDeferred.resolve({
          terrariumHistory: {
            contract_version: 2,
            probe_series: [{ recorded_label: 'Canopy', series_id: 'canopy_1' }],
            rows: [{ timestamp: new Date(simulatedNow - 1000).toISOString(), readings: { canopy_1: { temp_c: 25, humidity_pct: 60 } } }]
          },
          metadata: { source_policy: 'pi_sensor_history', available: true }
        });
        const result = await reqPromise;
        expect(result.status).toBe(409);

        // Same service/cache: a fresh call must acquire again rather than receive the revoked result.
        const retry = await overviewService.sensorSummary(scope, { terrarium: 'terra-1', selection: selectionKey });
        expect(retry.status).toBe(200);
        expect(acquisitions).toBe(2);
      } finally {
        historyDeferred.resolve(null);
        await Promise.allSettled([reqPromise]);
      }
    });
  });
});
