'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createFleetReviewService } = require('../lib/services/fleet-review');
const { createFleetReviewStore } = require('../lib/fleet-review-store');
const { mountFleetReviewRoutes } = require('../lib/route-wiring/fleet-review-routes');
const { createSensorsService } = require('../lib/services/sensors');
const { createPiClient } = require('../lib/pi-fetch');

function createFixture(overrides = {}) {
  const notesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-cancel-'));
  const store = createFleetReviewStore({ fs, path, crypto, notesDir });
  const now = overrides.now || (() => Date.parse('2026-12-14T12:00:00Z'));
  const service = createFleetReviewService({
    fs,
    path,
    crypto,
    notesDir,
    store,
    now,
    listTerrariums: () => [{ id: 'canopy', name: 'Canopy', has_sensors: true, has_camera: false }],
    readBaseline: () => ({}),
    readConfig: () => ({}),
    readSensors: async () => null,
    readSensorHistory: async () => null,
    readCameras: async () => ({}),
    ...overrides
  });
  return { service, notesDir };
}

const tempDirs = [];
afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe('Fleet Review getSnapshot cancellation and shared-scan isolation', () => {
  test('rejects pre-aborted signals and signals aborted while reading Buzz without starting a scan', async () => {
    const readSensors = jest.fn(async () => null);
    let releaseBuzz;
    const buzzPending = new Promise(resolve => { releaseBuzz = resolve; });
    const { service, notesDir } = createFixture({
      readSensors,
      readBuzzSnapshot: () => buzzPending
    });
    tempDirs.push(notesDir);

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(service.getSnapshot({ readOnly: true, signal: preAborted.signal }))
      .rejects.toMatchObject({ code: 'FLEET_REVIEW_ABORTED', name: 'AbortError' });
    expect(readSensors).not.toHaveBeenCalled();

    const duringBuzz = new AbortController();
    const pending = service.getSnapshot({ readOnly: true, signal: duringBuzz.signal });
    duringBuzz.abort();
    releaseBuzz(null);
    await expect(pending).rejects.toMatchObject({ code: 'FLEET_REVIEW_ABORTED', name: 'AbortError' });
    expect(readSensors).not.toHaveBeenCalled();
  });

  test('cancels sole-waiter in-flight scan immediately and never caches the cancelled partial result', async () => {
    const signals = [];
    let scanCount = 0;
    const { service, notesDir } = createFixture({
      readSensors: jest.fn(async (_terrarium, opts) => {
        scanCount += 1;
        if (scanCount === 1) {
          signals.push(opts?.signal);
          return new Promise(resolve => {
            opts?.signal?.addEventListener('abort', () => resolve(null), { once: true });
          });
        }
        return {
          status: 'available',
          timestamp: '2026-12-14T11:55:00Z',
          probe_series: [{ series_id: 'p1', label: 'Warm', role: 'enclosure' }],
          readings: { p1: { temp_c: 26, timestamp: '2026-12-14T11:55:00Z' } }
        };
      }),
      readSensorHistory: jest.fn(async (_terrarium, _win, { signal }) => {
        if (scanCount === 1) {
          return new Promise(resolve => {
            signal.addEventListener('abort', () => resolve(null), { once: true });
          });
        }
        return { probe_series: [], rows: [] };
      })
    });
    tempDirs.push(notesDir);

    const ac = new AbortController();
    const first = service.getSnapshot({ readOnly: true, signal: ac.signal });
    await new Promise(resolve => setImmediate(resolve));
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(false);

    ac.abort();
    await expect(first).rejects.toMatchObject({ code: 'FLEET_REVIEW_ABORTED', name: 'AbortError' });
    expect(signals[0].aborted).toBe(true);

    // Wait a tick for the cancelled scan to finish unwinding, then verify cache was NOT poisoned.
    await new Promise(resolve => setImmediate(resolve));
    const healthy = await service.getSnapshot({ readOnly: true });
    expect(scanCount).toBe(2);
    expect(healthy.degraded).toBe(false);
    expect(healthy.enclosures[0].checks.sensor_source.status).toBe('available');
  });

  test('preserves isolation when callers share an in-flight scan and cancels only once all waiters abort', async () => {
    let releaseScan;
    let scanSignal = null;
    const readSensors = jest.fn((_terrarium, opts) => {
      scanSignal = opts?.signal;
      return new Promise(resolve => {
        releaseScan = resolve;
        opts?.signal?.addEventListener('abort', () => resolve(null), { once: true });
      });
    });
    const { service, notesDir } = createFixture({ readSensors });
    tempDirs.push(notesDir);

    // Order 1: caller with signal starts scan; caller without signal joins; first caller aborts -> scan stays alive!
    const ac1 = new AbortController();
    const p1 = service.getSnapshot({ readOnly: true, signal: ac1.signal });
    const p2 = service.getSnapshot({ readOnly: true });
    await new Promise(resolve => setImmediate(resolve));
    expect(readSensors).toHaveBeenCalledTimes(1);

    ac1.abort();
    await expect(p1).rejects.toMatchObject({ code: 'FLEET_REVIEW_ABORTED', name: 'AbortError' });
    expect(scanSignal.aborted).toBe(false);

    releaseScan({
      status: 'available',
      timestamp: '2026-12-14T11:55:00Z',
      probe_series: [{ series_id: 'p1', label: 'Warm', role: 'enclosure' }],
      readings: { p1: { temp_c: 26, timestamp: '2026-12-14T11:55:00Z' } }
    });
    const completed = await p2;
    expect(completed.degraded).toBe(false);
    expect(completed.enclosures[0].checks.sensor_source.status).toBe('available');

    // Order 2: fresh shared scan with two signalled callers -> aborting one keeps scan alive, aborting both cancels it!
    const acA = new AbortController();
    const acB = new AbortController();
    const pA = service.getSnapshot({ readOnly: true, fresh: true, signal: acA.signal });
    const pB = service.getSnapshot({ readOnly: true, fresh: true, signal: acB.signal });
    await new Promise(resolve => setImmediate(resolve));
    expect(readSensors).toHaveBeenCalledTimes(2);

    acA.abort();
    await expect(pA).rejects.toMatchObject({ code: 'FLEET_REVIEW_ABORTED', name: 'AbortError' });
    expect(scanSignal.aborted).toBe(false);

    acB.abort();
    await expect(pB).rejects.toMatchObject({ code: 'FLEET_REVIEW_ABORTED', name: 'AbortError' });
    expect(scanSignal.aborted).toBe(true);
  });

  test('resolves and rejects normally when caller passes a non-aborted signal', async () => {
    const okFixture = createFixture();
    tempDirs.push(okFixture.notesDir);
    const acOk = new AbortController();
    const snap = await okFixture.service.getSnapshot({ readOnly: true, signal: acOk.signal });
    expect(snap.contract_version).toBe('fleet-review-v1');

    const failFixture = createFixture({ listTerrariums: () => null });
    tempDirs.push(failFixture.notesDir);
    const acFail = new AbortController();
    await expect(failFixture.service.getSnapshot({ readOnly: true, signal: acFail.signal }))
      .rejects.toMatchObject({ code: 'FLEET_REVIEW_UNAVAILABLE', status: 503 });

    // Non-shared restore-blocked scan still aborts cleanly when sole waiter cancels
    let blockedSignal = null;
    const blockedFixture = createFixture({
      restoreBlocked: () => true,
      readSensors: (_t, opts) => {
        blockedSignal = opts?.signal;
        return new Promise(resolve => { opts?.signal?.addEventListener('abort', () => resolve(null), { once: true }); });
      }
    });
    tempDirs.push(blockedFixture.notesDir);
    const acBlocked = new AbortController();
    const blockedPending = blockedFixture.service.getSnapshot({ readOnly: true, signal: acBlocked.signal });
    await new Promise(resolve => setImmediate(resolve));
    acBlocked.abort();
    await expect(blockedPending).rejects.toMatchObject({ code: 'FLEET_REVIEW_ABORTED', name: 'AbortError' });
    expect(blockedSignal.aborted).toBe(true);
  });

  test('production wiring propagates Fleet Review cancellation through fleet-review-routes and sensorsService to piClient while isolating shared callers', async () => {
    const notesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-prod-cancel-'));
    tempDirs.push(notesDir);
    fs.mkdirSync(path.join(notesDir, 'canopy'), { recursive: true });
    fs.writeFileSync(path.join(notesDir, 'canopy', 'enclosure_baseline.json'), '{}');

    const httpSignals = [];
    const resolvers = [];
    const fetchImpl = jest.fn((_url, init) => new Promise((resolve, reject) => {
      httpSignals.push(init?.signal || null);
      const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      init?.signal?.addEventListener('abort', onAbort, { once: true });
      resolvers.push(payload => {
        init?.signal?.removeEventListener('abort', onAbort);
        resolve({ ok: true, status: 200, json: async () => payload });
      });
    }));

    const piClient = createPiClient({ baseUrl: 'http://127.0.0.1:8080', fetchImpl });
    const sensorsService = createSensorsService({
      selectedSource: 'pi',
      piClient,
      latestCacheTtlMs: 30000,
      loadSensorHistoryWindow: async () => ({ probe_series: [], rows: [] })
    });

    const fleetService = mountFleetReviewRoutes({
      core: { fs, path, crypto },
      paths: { NOTES_DIR: notesDir },
      constants: { INSTALLATION_TIMEZONE: 'Etc/UTC' },
      registry: {
        loadRegistry: () => ({ terrariums: [{ id: 'canopy', name: 'Canopy', has_sensors: true, has_camera: false }] }),
        getRegistryTerrariums: reg => reg.terrariums,
        isReferenceZone: () => false,
        getTerrariumPaths: id => ({
          terrariumId: id,
          demo: false,
          baselineJsonFile: path.join(notesDir, id, 'enclosure_baseline.json'),
          configFile: path.join(notesDir, id, 'config.json')
        })
      },
      helpers: { loadConfig: () => ({}) },
      services: { sensorsService },
      timelapse: { findLatestImage: () => null },
      buzz: { snapshot: () => null },
      hardwareCardsEnabled: () => false,
      restoreBlocked: () => false,
      restoredInstallationContext: { enabled: false },
      auth: { localAuthEnabled: () => false },
      createFleetReviewService,
      createFleetReviewRouter: () => () => {},
      routeRuntime: {}
    }, () => {});

    // 1. Sole Fleet Review waiter cancels -> real HTTP fetch to /api/sensors/latest is aborted immediately
    const acSolo = new AbortController();
    const soloSnap = fleetService.getSnapshot({ readOnly: true, signal: acSolo.signal });
    await new Promise(resolve => setImmediate(resolve));
    expect(httpSignals).toHaveLength(1);
    expect(httpSignals[0]).toBeTruthy();
    expect(httpSignals[0].aborted).toBe(false);

    acSolo.abort();
    await expect(soloSnap).rejects.toMatchObject({ code: 'FLEET_REVIEW_ABORTED', name: 'AbortError' });
    expect(httpSignals[0].aborted).toBe(true);

    // 2. Shared latest-sensor request: Fleet Review waiter cancels, but direct sensorsService caller keeps HTTP fetch alive!
    const acFleet = new AbortController();
    const sharedSnap = fleetService.getSnapshot({ readOnly: true, signal: acFleet.signal });
    await new Promise(resolve => setImmediate(resolve));
    expect(httpSignals).toHaveLength(2);
    const directLatest = sensorsService.fetchLatest(
      { id: 'canopy', name: 'Canopy', has_sensors: true, has_camera: false },
      { format: 'v2', timeoutMs: 4000 }
    );
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    acFleet.abort();
    await expect(sharedSnap).rejects.toMatchObject({ code: 'FLEET_REVIEW_ABORTED', name: 'AbortError' });
    expect(httpSignals[1].aborted).toBe(false);

    resolvers[1]({
      timestamp: '2026-12-14T11:55:00Z',
      probes: { Warm: { temp_c: 26.5, humidity_pct: 60 } }
    });
    const latestPayload = await directLatest;
    expect(latestPayload.contract_version).toBe('sensor-telemetry-v2');
    expect(latestPayload.probe_series).toHaveLength(1);

    // 3. Direct sensorsService.fetchLatest edge cases: pre-aborted signal, bypassCache with signal, non-aborted signal error & resolve
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(sensorsService.fetchLatest('canopy', { format: 'v2', signal: preAborted.signal }))
      .rejects.toMatchObject({ name: 'AbortError', code: 'SENSOR_REQUEST_ABORTED' });

    const acBypass = new AbortController();
    const bypassPromise = sensorsService.fetchLatest('other-zone', { format: 'v2', noCache: true, signal: acBypass.signal });
    expect(httpSignals).toHaveLength(3);
    acBypass.abort();
    await expect(bypassPromise).rejects.toMatchObject({ name: 'AbortError' });
    expect(httpSignals[2].aborted).toBe(true);

    // Non-aborted signalled fetchLatest that resolves after another signalled caller cancels, plus error path
    const acKeep = new AbortController();
    const acDrop = new AbortController();
    const keepPromise = sensorsService.fetchLatest('third-zone', { format: 'v2', signal: acKeep.signal });
    const dropPromise = sensorsService.fetchLatest('third-zone', { format: 'v2', signal: acDrop.signal });
    expect(httpSignals).toHaveLength(4);
    acDrop.abort();
    await expect(dropPromise).rejects.toMatchObject({ name: 'AbortError', code: 'SENSOR_REQUEST_ABORTED' });
    expect(httpSignals[3].aborted).toBe(false);
    resolvers[3]({ timestamp: '2026-12-14T11:56:00Z', probes: { Cool: { temp_c: 22 } } });
    const thirdResult = await keepPromise;
    expect(thirdResult.probe_series).toHaveLength(1);

    // Signalled fetchLatest whose underlying piClient rejects cleanly evicts cache and rejects waiter
    const errClient = { getJson: jest.fn(async () => { throw new Error('pi down'); }) };
    const errSensors = createSensorsService({ selectedSource: 'pi', piClient: errClient, latestCacheTtlMs: 30000 });
    await expect(errSensors.fetchLatest('err-zone', { signal: new AbortController().signal })).rejects.toThrow('pi down');
    expect(errClient.getJson).toHaveBeenCalledTimes(1);

    // Sole signalled caller cancels while piClient ignores signal and resolves later -> must not poison cache
    let resolveIgnored;
    const ignoreClient = {
      getJson: jest.fn(() => new Promise(resolve => { resolveIgnored = resolve; }))
    };
    const ignoreSensors = createSensorsService({ selectedSource: 'pi', piClient: ignoreClient, latestCacheTtlMs: 30000 });
    const acIgnore = new AbortController();
    const ignoredCall = ignoreSensors.fetchLatest('late-zone', { signal: acIgnore.signal });
    acIgnore.abort();
    await expect(ignoredCall).rejects.toMatchObject({ name: 'AbortError', code: 'SENSOR_REQUEST_ABORTED' });
    resolveIgnored({ timestamp: '2026-12-14T11:50:00Z', probes: {} });
    await new Promise(resolve => setImmediate(resolve));
    ignoreClient.getJson.mockResolvedValueOnce({ timestamp: '2026-12-14T11:59:00Z', probes: {} });
    const freshAfterCancel = await ignoreSensors.fetchLatest('late-zone');
    expect(freshAfterCancel.timestamp).toBe('2026-12-14T11:59:00Z');
    expect(ignoreClient.getJson).toHaveBeenCalledTimes(2);
  });
});
