'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createFleetReviewService } = require('../lib/services/fleet-review');
const { createFleetReviewStore } = require('../lib/fleet-review-store');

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
});
