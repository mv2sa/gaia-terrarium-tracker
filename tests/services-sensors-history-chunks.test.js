'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSensorsService } = require('../lib/services/sensors');
const { computePiHistoryChunks, collectPiHistoryChunks } = require('../lib/pi-history-chunks');
const { createTelemetryProgressTracker } = require('../lib/diagnostic-telemetry-presentation');
const { createTrendWindowResolver } = require('../lib/trend-window');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'services-sensors-history-chunks-'));

function resetRoot() {
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
}

function localDate(date = new Date('2026-07-10T12:00:00')) {
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function sensorDeps(overrides = {}) {
  const defaultResolver = createTrendWindowResolver({
    timezone: 'Etc/UTC',
    now: () => Date.parse('2026-06-19T12:00:00.000Z')
  });
  return {
    fs,
    path,
    notesDir: path.join(root, 'notes'),
    terrariumIdPattern: /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/,
    piClient: { getJson: jest.fn(async () => []), postJson: jest.fn(async () => ({ probes: [] })) },
    piOfflinePayload: jest.fn(message => ({ message })),
    getSensorTerrariumParam: jest.fn(terrarium => terrarium.sensor_id || terrarium.id),
    sensorMapTargetsReference: jest.fn(() => true),
    ensureReferenceZone: jest.fn(() => 'ensured'),
    writeSensorLogAtomic: jest.fn(() => 'written'),
    getLocalDateStr: jest.fn(localDate),
    trendWindowResolver: defaultResolver,
    ...overrides
  };
}

beforeEach(resetRoot);
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('sensors service Pi history report-progress lane chunking', () => {
  function isoDate(date) {
    return date.toISOString().slice(0, 10);
  }

  function addDays(dateStr, days) {
    const [y, m, d] = String(dateStr).slice(0, 10).split('-').map(Number);
    return isoDate(new Date(Date.UTC(y, m - 1, d + days)));
  }

  function buildWindow(civilStart, civilEnd, includeEndBoundary = false) {
    const intersecting = [];
    for (let cur = civilStart; cur <= civilEnd; cur = addDays(cur, 1)) intersecting.push(cur);
    return {
      id: 'selected_period',
      mode: 'selected_period',
      start_at: `${civilStart}T00:00:00.000Z`,
      end_at: `${civilEnd}T23:59:59.999Z`,
      start_ms: Date.parse(`${civilStart}T00:00:00.000Z`),
      end_ms: Date.parse(`${civilEnd}T23:59:59.999Z`),
      civil_start_date: civilStart,
      civil_end_date: civilEnd,
      include_end_boundary: includeEndBoundary,
      intersecting_dates: intersecting
    };
  }

  // Simulates the Pi server's SQL TEXT comparison: `>= start AND < end` over stored local ISO
  // strings, so timezone-offset suffixes and microseconds sort lexically.
  function makeLexicalRangeReader(dataset, calls) {
    return jest.fn(async (terrariumParam, startISO, endISO, options) => {
      const rows = dataset.filter(row => row.timestamp >= startISO && row.timestamp < endISO);
      calls.push({ terrariumParam, startISO, endISO, options, rows });
      return rows;
    });
  }

  function progressPayloads(onProgress, target) {
    return onProgress.mock.calls
      .map(call => call[0])
      .filter(payload => payload && payload.target === target);
  }

  // Real production callback: feed raw helper progress through the real tracker and capture the
  // staged setProgress output the UI consumes.
  function makeTrackerHarness(options = {}) {
    const payloads = [];
    const steps = [];
    const tracker = createTelemetryProgressTracker((step, action, pct, totalSteps, work) => {
      steps.push({ step, action, pct, totalSteps, work });
    }, true, options);
    return {
      payloads,
      steps,
      onProgress: payload => {
        payloads.push(payload);
        tracker(payload);
      }
    };
  }

  test('chunks the range on half-open local-midnight boundaries with the final boundary identical to widenedEnd', async () => {
    const calls = [];
    const readPi = makeLexicalRangeReader([], calls);
    const onProgress = jest.fn();
    const service = createSensorsService(sensorDeps({ selectedSource: 'pi', trendFetchPiHistoryRange: readPi }));

    await service.loadSensorHistoryWindow({
      window: buildWindow('2026-10-01', '2026-10-06'),
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      referenceZoneId: 'ambient',
      includeReference: false,
      onProgress,
      yieldEventLoop: async () => {}
    });

    const enclosureCalls = calls.filter(c => c.terrariumParam === 'primary');
    expect(enclosureCalls).toHaveLength(6);
    // First chunk starts at the widened start; each later chunk starts exactly where the prior ended.
    expect(enclosureCalls[0].startISO).toBe('2026-10-01T00:00:00');
    for (let i = 1; i < enclosureCalls.length; i++) {
      expect(enclosureCalls[i].startISO).toBe(enclosureCalls[i - 1].endISO);
    }
    expect(enclosureCalls.map(c => c.endISO)).toEqual([
      '2026-10-02T00:00:00', '2026-10-03T00:00:00', '2026-10-04T00:00:00',
      '2026-10-05T00:00:00', '2026-10-06T00:00:00', '2026-10-07T00:00:00'
    ]);
    // Final boundary is byte-identical to the current widenedEnd (no fabricated end).
    expect(enclosureCalls.at(-1).endISO).toBe('2026-10-07T00:00:00');

    // Truthful cursor dates on the real scanned range; no raw row-count cursor.
    const enclosureProgress = progressPayloads(onProgress, 'enclosure');
    expect(enclosureProgress.map(p => p.cursor_date)).toEqual([
      '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05', '2026-10-06'
    ]);
    expect(enclosureProgress.every(p => p.hasMore === (p.cursor_date !== '2026-10-06'))).toBe(true);
    expect(enclosureProgress.every(p => typeof p.cursor_date === 'string')).toBe(true);
  });

  test('final boundary honours includeEndBoundary with the T00:00:01 offset', async () => {
    const calls = [];
    const readPi = makeLexicalRangeReader([], calls);
    const service = createSensorsService(sensorDeps({ selectedSource: 'pi', trendFetchPiHistoryRange: readPi }));

    await service.loadSensorHistoryWindow({
      window: buildWindow('2026-10-01', '2026-10-03', true),
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      includeReference: false,
      includeEndBoundary: true,
      onProgress: jest.fn(),
      yieldEventLoop: async () => {}
    });

    const enclosureCalls = calls.filter(c => c.terrariumParam === 'primary');
    expect(enclosureCalls.at(-1).endISO).toBe('2026-10-04T00:00:01');
  });

  test('preserves half-open lexical semantics across offset suffixes, microseconds, and tied timestamps without duplicates or omissions', async () => {
    const dataset = [
      { timestamp: '2026-10-01T23:59:59.999999+00:00', probes: { Upper: { temp_c: 20 } } },
      { timestamp: '2026-10-02T00:00:00+00:00', probes: { Upper: { temp_c: 21 } } },
      { timestamp: '2026-10-02T00:00:00-05:00', probes: { Upper: { temp_c: 22 } } },
      { timestamp: '2026-10-02T00:00:00.000001+00:00', probes: { Upper: { temp_c: 23 } } },
      { timestamp: '2026-10-02T12:30:00+00:00', probes: { Upper: { temp_c: 24 } } },
      { timestamp: '2026-10-06T23:59:59+00:00', probes: { Upper: { temp_c: 25 } } }
    ];
    const calls = [];
    const readPi = makeLexicalRangeReader(dataset, calls);
    const service = createSensorsService(sensorDeps({ selectedSource: 'pi', trendFetchPiHistoryRange: readPi }));

    const result = await service.loadSensorHistoryWindow({
      window: buildWindow('2026-10-01', '2026-10-06'),
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      includeReference: false,
      onProgress: jest.fn(),
      yieldEventLoop: async () => {}
    });

    // Union across chunks equals the source set exactly: no duplicates, no omissions.
    const enclosureCalls = calls.filter(c => c.terrariumParam === 'primary');
    const collected = enclosureCalls.flatMap(call => call.rows);
    expect(collected.map(r => r.timestamp)).toEqual(dataset.map(r => r.timestamp));
    expect(new Set(collected.map(r => r.timestamp)).size).toBe(dataset.length);

    // The exact start boundary lands in the second chunk, not the first.
    expect(enclosureCalls[0].rows.map(r => r.timestamp)).toEqual(['2026-10-01T23:59:59.999999+00:00']);
    expect(result.terrariumHistory.rows).toHaveLength(dataset.length);
  });

  test('advances the cursor through empty and loaded chunks without fabricating a cursor', async () => {
    const dataset = [
      { timestamp: '2026-10-01T06:00:00+00:00', probes: { Upper: { temp_c: 20 } } },
      { timestamp: '2026-10-05T06:00:00+00:00', probes: { Upper: { temp_c: 21 } } }
    ];
    const calls = [];
    const readPi = makeLexicalRangeReader(dataset, calls);
    const onProgress = jest.fn();
    const service = createSensorsService(sensorDeps({ selectedSource: 'pi', trendFetchPiHistoryRange: readPi }));

    await service.loadSensorHistoryWindow({
      window: buildWindow('2026-10-01', '2026-10-06'),
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      includeReference: false,
      onProgress,
      yieldEventLoop: async () => {}
    });

    const enclosureProgress = progressPayloads(onProgress, 'enclosure');
    expect(enclosureProgress).toHaveLength(6);
    // Empty chunks still advance the cursor and never invent a "total rows" cursor.
    expect(enclosureProgress.map(p => p.cursor_date)).toEqual([
      '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05', '2026-10-06'
    ]);
    expect(enclosureProgress.map(p => p.rowCount)).toEqual([1, 1, 1, 1, 2, 2]);
    expect(enclosureProgress.every(p => !('totalRows' in p) && !('total_rows' in p))).toBe(true);
  });

  test('threads the per-chunk timeout into the Pi read and never swallows enclosure errors', async () => {
    const calls = [];
    const readPi = makeLexicalRangeReader([], calls);
    const service = createSensorsService(sensorDeps({ selectedSource: 'pi', trendFetchPiHistoryRange: readPi }));

    await service.loadSensorHistoryWindow({
      window: buildWindow('2026-10-01', '2026-10-03'),
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      includeReference: false,
      onProgress: jest.fn(),
      yieldEventLoop: async () => {}
    });
    expect(calls.every(c => c.options && c.options.timeoutMs === 15000)).toBe(true);

    // Enclosure chunk failure must surface (no cache available -> unavailable), not silently return partial rows.
    const failing = createSensorsService(sensorDeps({
      selectedSource: 'pi',
      trendFetchPiHistoryRange: jest.fn(async () => { throw Object.assign(new Error('chunk timeout'), { code: 'PI_TIMEOUT' }); })
    }));
    await expect(failing.loadSensorHistoryWindow({
      window: buildWindow('2026-10-01', '2026-10-03'),
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      includeReference: false,
      onProgress: jest.fn(),
      yieldEventLoop: async () => {}
    })).rejects.toMatchObject({ status: 503 });
  });

  test('progress-lane chunk failure degrades to the restored cache instead of throwing', async () => {
    const terrDir = path.join(root, 'notes', 'primary', 'sensors');
    fs.mkdirSync(terrDir, { recursive: true });
    for (const date of ['2026-10-01', '2026-10-02', '2026-10-03']) {
      fs.writeFileSync(
        path.join(terrDir, `${date}-sensors.jsonl`),
        JSON.stringify({ timestamp: `${date}T06:00:00.000Z`, probes: { Upper: { temp_c: 24 } } }) + '\n'
      );
    }
    const service = createSensorsService(sensorDeps({
      selectedSource: 'pi',
      trendFetchPiHistoryRange: jest.fn(async () => { throw Object.assign(new Error('chunk timeout'), { code: 'PI_TIMEOUT' }); })
    }));

    const result = await service.loadSensorHistoryWindow({
      window: buildWindow('2026-10-01', '2026-10-03'),
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      includeReference: false,
      onProgress: jest.fn(),
      yieldEventLoop: async () => {}
    });

    expect(result.source).toBe('restored_sensor_cache');
    expect(result.metadata.live_pi_unavailable).toBe(true);
    expect(result.terrariumHistory.rows.length).toBe(3);
  });

  test('reference chunk failure preserves enclosure rows and emits an unavailable reference state', async () => {
    const calls = [];
    const readPi = jest.fn(async (terrariumParam, startISO, endISO, options) => {
      calls.push({ terrariumParam, startISO, endISO, options });
      if (terrariumParam === 'ambient') throw Object.assign(new Error('reference down'), { code: 'PI_TIMEOUT' });
      const rows = [{ timestamp: '2026-10-02T06:00:00+00:00', probes: { Upper: { temp_c: 21 } } }];
      return rows.filter(row => row.timestamp >= startISO && row.timestamp < endISO);
    });
    const onProgress = jest.fn();
    const service = createSensorsService(sensorDeps({ selectedSource: 'pi', trendFetchPiHistoryRange: readPi }));

    const result = await service.loadSensorHistoryWindow({
      window: buildWindow('2026-10-01', '2026-10-03'),
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      referenceZoneId: 'ambient',
      includeReference: true,
      onProgress,
      yieldEventLoop: async () => {}
    });

    expect(result.terrariumHistory.rows).toHaveLength(1);
    expect(result.metadata.ambient_acquisition.status).toBe('unavailable');
    const referenceFailure = progressPayloads(onProgress, 'reference').find(p => p.failed === true);
    expect(referenceFailure).toBeDefined();
    expect(referenceFailure.hasMore).toBe(false);
  });

  test('reports overall-range acquisition percentage, not chunk-local 99%, across a 90-day scan', async () => {
    const calls = [];
    const readPi = makeLexicalRangeReader([], calls);
    const harness = makeTrackerHarness({ hasReference: false });
    const service = createSensorsService(sensorDeps({ selectedSource: 'pi', trendFetchPiHistoryRange: readPi }));

    await service.loadSensorHistoryWindow({
      window: buildWindow('2026-01-01', '2026-03-31'),
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      includeReference: false,
      onProgress: harness.onProgress,
      yieldEventLoop: async () => {}
    });

    expect(harness.payloads).toHaveLength(30);
    // Progress events span the whole selected range, never the individual chunk.
    expect(harness.payloads.every(payload =>
      payload.startISO === '2026-01-01T00:00:00' && payload.endISO === '2026-04-01T00:00:00')).toBe(true);

    // Pi GETs keep their own chunk-local half-open bounds.
    const gets = calls.filter(call => call.terrariumParam === 'primary');
    expect(gets).toHaveLength(30);
    expect(gets[0]).toMatchObject({ startISO: '2026-01-01T00:00:00', endISO: '2026-01-04T00:00:00' });
    expect(gets.at(-1)).toMatchObject({ startISO: '2026-03-29T00:00:00', endISO: '2026-04-01T00:00:00' });

    // First 3-day chunk is 3/90 of the selected range (~5%), not a chunk-local 99%.
    expect(harness.steps[0].pct).toBe(5);
    expect(harness.steps[14].pct).toBe(41); // 45/90
    expect(harness.steps.at(-1).pct).toBe(80);
    const pcts = harness.steps.map(step => step.pct);
    for (let i = 1; i < pcts.length; i++) expect(pcts[i]).toBeGreaterThanOrEqual(pcts[i - 1]);
    expect(Math.max(...pcts.slice(0, -1))).toBeLessThan(80);
  });

  test('advances enclosure and reference cursors in lockstep per chunk', async () => {
    const calls = [];
    const readPi = jest.fn(async (id, startISO, endISO, options) => {
      calls.push({ id, startISO, endISO, options });
      return [];
    });
    const harness = makeTrackerHarness({ hasReference: true, referenceZoneId: 'ambient' });
    const service = createSensorsService(sensorDeps({ selectedSource: 'pi', trendFetchPiHistoryRange: readPi }));

    await service.loadSensorHistoryWindow({
      window: buildWindow('2026-01-01', '2026-01-07'),
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      referenceZoneId: 'ambient',
      includeReference: true,
      onProgress: harness.onProgress,
      yieldEventLoop: async () => {}
    });

    // Seven one-day chunks: enclosure and reference are read together before the next chunk.
    expect(calls).toHaveLength(14);
    for (let i = 0; i < calls.length; i += 2) {
      expect(calls[i].id).toBe('primary');
      expect(calls[i + 1].id).toBe('ambient');
      expect(calls[i].startISO).toBe(calls[i + 1].startISO);
    }
    expect(calls.slice(0, 4).map(call => `${call.id}:${call.startISO}`)).toEqual([
      'primary:2026-01-01T00:00:00', 'ambient:2026-01-01T00:00:00',
      'primary:2026-01-02T00:00:00', 'ambient:2026-01-02T00:00:00'
    ]);

    // Progress alternates enclosure/reference with matching cursors per chunk.
    expect(harness.payloads).toHaveLength(14);
    for (let i = 0; i < harness.payloads.length; i += 2) {
      expect(harness.payloads[i].target).toBe('enclosure');
      expect(harness.payloads[i + 1].target).toBe('reference');
      expect(harness.payloads[i].cursor_date).toBe(harness.payloads[i + 1].cursor_date);
    }
    const expectedCursors = ['2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04', '2026-01-05', '2026-01-06', '2026-01-07'];
    expect(harness.payloads.filter(p => p.target === 'enclosure').map(p => p.cursor_date)).toEqual(expectedCursors);
    expect(harness.payloads.filter(p => p.target === 'reference').map(p => p.cursor_date)).toEqual(expectedCursors);
  });

  test('reference failure does not interrupt the enclosure scan or publish partial reference data', async () => {
    const calls = [];
    const readPi = jest.fn(async (id, startISO) => {
      calls.push({ id, startISO });
      if (id === 'ambient') throw Object.assign(new Error('reference down'), { code: 'PI_TIMEOUT' });
      const startMs = Date.parse(startISO);
      return [
        { timestamp: new Date(startMs + 3600000).toISOString(), probes: { Upper: { temp_c: 21 } } },
        { timestamp: new Date(startMs + 7200000).toISOString(), probes: { Upper: { temp_c: 22 } } }
      ];
    });
    const harness = makeTrackerHarness({ hasReference: true, referenceZoneId: 'ambient' });
    const service = createSensorsService(sensorDeps({ selectedSource: 'pi', trendFetchPiHistoryRange: readPi }));

    const result = await service.loadSensorHistoryWindow({
      window: buildWindow('2026-01-01', '2026-01-07'),
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      referenceZoneId: 'ambient',
      includeReference: true,
      onProgress: harness.onProgress,
      yieldEventLoop: async () => {}
    });

    // Every enclosure chunk is still read despite the reference failure; actual rows are exact.
    expect(calls.filter(call => call.id === 'primary')).toHaveLength(7);
    expect(result.terrariumHistory.rows).toHaveLength(14);
    // Partial reference data is discarded and the reference is marked unavailable.
    expect(result.ambientHistory.rows).toHaveLength(0);
    expect(result.metadata.ambient_acquisition.status).toBe('unavailable');

    const failedEvent = harness.payloads.find(payload => payload.target === 'reference' && payload.failed === true);
    expect(failedEvent).toMatchObject({ hasMore: false, cursor_date: null, rowCount: 0 });
    expect(calls.filter(call => call.id === 'ambient')).toHaveLength(1);
    expect(harness.payloads.filter(payload => payload.target === 'reference' && !payload.failed)).toHaveLength(0);

    // Progress never decreases and the failure does not jump the bar; enclosure-only continues to 80.
    const pcts = harness.steps.map(step => step.pct);
    for (let i = 1; i < pcts.length; i++) expect(pcts[i]).toBeGreaterThanOrEqual(pcts[i - 1]);
    const failureIndex = harness.steps.findIndex(step => step.action === 'Reference acquisition unavailable');
    expect(failureIndex).toBeGreaterThanOrEqual(0);
    expect(harness.steps[failureIndex].pct).toBeLessThanOrEqual(25); // 2/7 ≈ 24, not a 50%+ jump
    expect(harness.steps.at(-1).pct).toBe(80);
  });

  test('computePiHistoryChunks and collectPiHistoryChunks support default options', async () => {
    const window = { civil_start_date: '2026-10-01', civil_end_date: '2026-10-03' };
    const { widenedStart, widenedEnd, chunks } = computePiHistoryChunks(window);
    expect(widenedStart).toBe('2026-10-01T00:00:00');
    expect(widenedEnd).toBe('2026-10-04T00:00:00');
    expect(chunks).toHaveLength(3);
    expect(chunks.map(c => c.cursorDate)).toEqual(['2026-10-01', '2026-10-02', '2026-10-03']);

    // Non-progress collection with default options and no reference keeps the unpaginated read.
    const readPi = jest.fn(async () => null);
    const result = await collectPiHistoryChunks({ terrariumParam: 'primary', referenceZoneId: null, window, readPi });
    expect(readPi).toHaveBeenCalledWith('primary', widenedStart, widenedEnd);
    expect(result.terrarium).toBeNull();
    expect(result.ambient).toEqual([]);
  });

  test('bounds chunk count near thirty and keeps cursors inside the selected period', () => {
    const ninety = computePiHistoryChunks({ civil_start_date: '2026-01-01', civil_end_date: '2026-03-31' });
    expect(ninety.chunks).toHaveLength(30);
    expect(ninety.chunks[0].startISO).toBe('2026-01-01T00:00:00');
    expect(ninety.chunks.at(-1).endISO).toBe('2026-04-01T00:00:00');
    expect(ninety.chunks.at(-1).cursorDate).toBe('2026-03-31');
    for (let i = 0; i < ninety.chunks.length; i++) {
      const chunk = ninety.chunks[i];
      expect(chunk.startISO < chunk.endISO).toBe(true);
      expect(chunk.cursorDate >= '2026-01-01' && chunk.cursorDate <= '2026-03-31').toBe(true);
      if (i > 0) expect(chunk.startISO).toBe(ninety.chunks[i - 1].endISO);
    }

    const year = computePiHistoryChunks({ civil_start_date: '2026-01-01', civil_end_date: '2026-12-31' });
    expect(year.chunks.length).toBeLessThanOrEqual(30);
    expect(year.chunks.length).toBeGreaterThanOrEqual(29);
    expect(year.chunks.at(-1).endISO).toBe('2027-01-01T00:00:00');
    expect(year.chunks.at(-1).cursorDate).toBe('2026-12-31');
  });

  test('excludes a row exactly at the widened end and includes one exactly at the start', async () => {
    const calls = [];
    const dataset = [
      { timestamp: '2026-10-01T00:00:00+00:00', probes: { Upper: { temp_c: 20 } } },
      { timestamp: '2026-10-03T12:00:00+00:00', probes: { Upper: { temp_c: 21 } } },
      { timestamp: '2026-10-04T00:00:00+00:00', probes: { Upper: { temp_c: 22 } } }
    ];
    const readPi = makeLexicalRangeReader(dataset, calls);
    const service = createSensorsService(sensorDeps({ selectedSource: 'pi', trendFetchPiHistoryRange: readPi }));

    const result = await service.loadSensorHistoryWindow({
      window: buildWindow('2026-10-01', '2026-10-03'),
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      includeReference: false,
      onProgress: jest.fn(),
      yieldEventLoop: async () => {}
    });

    const collected = calls.filter(c => c.terrariumParam === 'primary').flatMap(c => c.rows).map(row => row.timestamp);
    expect(collected).toEqual(['2026-10-01T00:00:00+00:00', '2026-10-03T12:00:00+00:00']);
    expect(collected).not.toContain('2026-10-04T00:00:00+00:00');
    expect(result.terrariumHistory.rows).toHaveLength(2);
  });

  test('non-array chunk payloads are ignored while the cursor still advances', async () => {
    const onProgress = jest.fn();
    const readPi = jest.fn(async () => null);
    const service = createSensorsService(sensorDeps({ selectedSource: 'pi', trendFetchPiHistoryRange: readPi }));

    const result = await service.loadSensorHistoryWindow({
      window: buildWindow('2026-10-01', '2026-10-02'),
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      referenceZoneId: 'ambient',
      includeReference: true,
      onProgress,
      yieldEventLoop: async () => {}
    });

    expect(result.terrariumHistory.rows).toHaveLength(0);
    const enclosureProgress = progressPayloads(onProgress, 'enclosure');
    expect(enclosureProgress.at(-1).rowCount).toBe(0);
    expect(enclosureProgress.every(p => typeof p.cursor_date === 'string')).toBe(true);
  });

  test('streams successful reference chunks with the default event-loop yield', async () => {
    const datasetByZone = {
      primary: [{ timestamp: '2026-10-02T06:00:00+00:00', probes: { Upper: { temp_c: 21 } } }],
      ambient: [{ timestamp: '2026-10-02T07:00:00+00:00', probes: { Upper: { temp_c: 19 } } }]
    };
    const calls = [];
    const readPi = jest.fn(async (terrariumParam, startISO, endISO, options) => {
      calls.push({ terrariumParam, startISO, endISO, options });
      const rows = datasetByZone[terrariumParam] || [];
      return rows.filter(row => row.timestamp >= startISO && row.timestamp < endISO);
    });
    const onProgress = jest.fn();
    const service = createSensorsService(sensorDeps({ selectedSource: 'pi', trendFetchPiHistoryRange: readPi }));

    const result = await service.loadSensorHistoryWindow({
      window: buildWindow('2026-10-01', '2026-10-03'),
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      referenceZoneId: 'ambient',
      includeReference: true,
      onProgress
      // no yieldEventLoop: exercises the default setImmediate yield
    });

    expect(result.terrariumHistory.rows).toHaveLength(1);
    expect(result.ambientHistory.rows).toHaveLength(1);
    const referenceProgress = progressPayloads(onProgress, 'reference');
    expect(referenceProgress).toHaveLength(3);
    expect(referenceProgress.at(-1).cursor_date).toBe('2026-10-03');
    expect(referenceProgress.at(-1).rowCount).toBe(1);
  });

  test('uses the internal Pi client and per-chunk timeout when no trend reader is injected', async () => {
    const getJson = jest.fn(async () => []);
    const service = createSensorsService(sensorDeps({
      selectedSource: 'pi',
      piClient: { getJson, postJson: jest.fn(async () => ({ probes: [] })) }
    }));

    await service.loadSensorHistoryWindow({
      window: buildWindow('2026-10-01', '2026-10-02'),
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      includeReference: false,
      onProgress: jest.fn(),
      yieldEventLoop: async () => {}
    });

    expect(getJson).toHaveBeenCalledTimes(2);
    expect(getJson.mock.calls.map(([, options]) => options)).toEqual([
      { timeoutMs: 15000 }, { timeoutMs: 15000 }
    ]);
  });

  test('reportOnly gating: non-progress Pi calls stay a single unpaginated fetch', async () => {
    const calls = [];
    const readPi = makeLexicalRangeReader([], calls);
    const service = createSensorsService(sensorDeps({ selectedSource: 'pi', trendFetchPiHistoryRange: readPi }));

    await service.loadSensorHistoryWindow({
      window: buildWindow('2026-10-01', '2026-10-06'),
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      referenceZoneId: 'ambient',
      includeReference: true
    });

    const enclosureCalls = calls.filter(c => c.terrariumParam === 'primary');
    expect(enclosureCalls).toHaveLength(1);
    expect(enclosureCalls[0].startISO).toBe('2026-10-01T00:00:00');
    expect(enclosureCalls[0].endISO).toBe('2026-10-07T00:00:00');
    expect(enclosureCalls[0].options).toBeUndefined();
    expect(calls.filter(c => c.terrariumParam === 'ambient')).toHaveLength(1);
  });
});
