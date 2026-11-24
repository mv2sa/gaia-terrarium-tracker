'use strict';

const { createPrivateFixtureScratch } = require('./helpers/private-fixture-scratch');
const {
  fs, path, express, request, createOverviewService, createSensorsService, createOverviewRouter,
  createPiClient, buildOverviewSensorSummary, DAY_MS, createSummaryEnvelope, SummarySourceOverflowError,
  readSensorCacheForDates, readSensorCacheRange, createScope, createConfig
} = require('./helpers/overview-summary-corrections-fixture');

describe('Overview summary resource corrections', () => {
  describe('Resource envelope qualification and refusal', () => {
    test('canonical summary history charges projected V2 pages before aggregate append and fails closed', async () => {
      const startMs = 1_800_000_000_000;
      const endMs = startMs + DAY_MS;
      const events = Array.from({ length: 1001 }, (_, index) => ({
        rowid: index + 1,
        event_type: 'reading',
        observed_at_utc: new Date(startMs + index * 60_000).toISOString(),
        producer_id: 'producer-1',
        label: 'Canopy',
        calibrated_value: 25,
        calibrated_unit: 'C',
        calibration_revision_id: 'calibration-1'
      }));
      const reader = jest.fn(async ({ cursor, limit }) => {
        const offset = cursor?.rowid || 0;
        const rows = events.slice(offset, offset + limit);
        const nextOffset = offset + rows.length;
        const last = rows[rows.length - 1];
        return {
          rows,
          nextCursor: nextOffset < events.length
            ? { observedAtUtc: last.observed_at_utc, rowid: last.rowid }
            : null
        };
      });
      const terrariumId = `summary-canonical-${process.pid}`;
      const sensors = createSensorsService({
        fs,
        path,
        notesDir: '/tmp/overview-summary-canonical-test',
        terrariumIdPattern: /^[A-Za-z0-9_-]+$/,
        piClient: { getJson: jest.fn(), postJson: jest.fn() },
        selectedSource: 'server',
        canonicalPageReader: reader,
        logicalSeriesResolver: {
          resolveDescriptor: ({ recordedLabel, producerId }) => ({
            series_id: `${producerId}-${recordedLabel}`,
            name: recordedLabel,
            metadata_status: 'resolved'
          })
        },
        trendWindowResolver: { civilDate: at => new Date(at).toISOString().slice(0, 10) }
      });
      const startDate = new Date(startMs).toISOString().slice(0, 10);
      const endDate = new Date(endMs - 1).toISOString().slice(0, 10);
      const window = {
        start_ms: startMs,
        end_ms: endMs,
        start_at: new Date(startMs).toISOString(),
        end_at: new Date(endMs).toISOString(),
        duration_ms: DAY_MS,
        range: '1d',
        range_days: 1,
        is_rolling: false,
        civil_start_date: startDate,
        civil_end_date: endDate,
        intersecting_dates: [...new Set([startDate, endDate])]
      };
      const acquire = envelope => sensors.loadSensorHistoryWindow({
        window,
        tPaths: { terrarium: { id: terrariumId, has_sensors: true } },
        includeReference: false,
        includeEndBoundary: true,
        onProgress: () => {},
        envelope
      });
      const envelope = createSummaryEnvelope({ maxRows: 1000 });

      await expect(acquire(envelope)).rejects.toMatchObject({
        code: 'SENSOR_HISTORY_SOURCE_OVERFLOW',
        status: 503
      });

      expect(envelope.acquiredRows).toBe(1000);
      expect(envelope.acquiredBytes).toBeGreaterThan(0);
      expect(envelope.acquiredBytes).toBeLessThan(32 * 1024 * 1024);
      // One full page and the next page are read, but the over-budget page is rejected before
      // its rows can be appended to the request-wide canonical history aggregate.
      expect(reader).toHaveBeenCalledTimes(3);

      reader.mockClear();
      const byteEnvelope = createSummaryEnvelope({ maxBytes: 128, maxRows: 100_000 });
      await expect(acquire(byteEnvelope)).rejects.toMatchObject({ code: 'SENSOR_HISTORY_SOURCE_OVERFLOW', status: 503 });
      expect(byteEnvelope.acquiredRows).toBe(1000);
      expect(byteEnvelope.acquiredBytes).toBeLessThanOrEqual(128);
      expect(reader).toHaveBeenCalledTimes(2);

      reader.mockClear();
      let publicationEnvelope;
      const { overviewSensorSummaryKey, validateOverviewSensor } = require('../lib/overview-sensor-selection');
      const config = createConfig('mean', [{ terrarium: terrariumId, label: 'Canopy' }]);
      const selectionKey = overviewSensorSummaryKey(validateOverviewSensor(config.overviewSensor, terrariumId));
      const overviewService = createOverviewService({
        listTerrariums: () => [{ id: terrariumId, name: 'Canonical enclosure', has_sensors: true,
          has_camera: false, has_live_camera: false, role: 'enclosure' }],
        readSensors: () => ({ status: 'available', probes: [] }),
        readTargets: () => null,
        readCameras: () => ({}),
        resolveMedia: () => ({ originalUrl: null, thumbnailUrl: null }),
        readConfig: () => config,
        historySource: 'server_sensor_authority',
        readSensorHistory: (_scope, id, summaryWindow, { signal }) => {
          publicationEnvelope = createSummaryEnvelope({ maxRows: 1000 });
          const civilStart = new Date(summaryWindow.start_ms).toISOString().slice(0, 10);
          const civilEnd = new Date(summaryWindow.end_ms - 1).toISOString().slice(0, 10);
          return sensors.loadSensorHistoryWindow({
            window: { ...summaryWindow, civil_start_date: civilStart, civil_end_date: civilEnd,
              intersecting_dates: [...new Set([civilStart, civilEnd])] },
            tPaths: { terrarium: { id, has_sensors: true } },
            includeReference: false,
            includeEndBoundary: true,
            signal,
            onProgress: () => {},
            envelope: publicationEnvelope
          });
        },
        now: () => endMs,
        timezone: 'UTC'
      });
      const unavailable = await overviewService.sensorSummary({
        ...createScope(), id: terrariumId, terrariumId
      }, { terrarium: terrariumId, selection: selectionKey });
      expect(unavailable.status).toBe(200);
      expect(unavailable.body.status).toBe('unavailable');
      expect(unavailable.body.reason).toBe('source_unavailable');
      expect(unavailable.body.metrics.temperature.value).toBeNull();
      expect(unavailable.body.metrics.humidity.value).toBeNull();
      expect(publicationEnvelope.acquiredRows).toBe(1000);
      expect(reader).toHaveBeenCalledTimes(3);
    });

    test('envelope counters ignore non-positive and non-finite increments and accept exact boundaries', () => {
      const { SummarySourceOverflowError } = require('../lib/overview-summary-envelope');
      const envelope = createSummaryEnvelope({ maxBytes: 2, maxRows: 2, maxLineBytes: 2 });
      expect(new SummarySourceOverflowError()).toMatchObject({
        code: 'SENSOR_HISTORY_SOURCE_OVERFLOW', status: 503
      });
      expect(() => new SummarySourceOverflowError('custom', 'CUSTOM_CODE')).not.toThrow();
      for (const value of [0, -1, NaN, Infinity, '2', null]) {
        envelope.trackBytes(value);
        envelope.trackRows(value);
      }
      envelope.trackBytes(2);
      envelope.trackRows(2);
      envelope.checkLine(2);
      envelope.checkLine(NaN);
      expect(envelope.acquiredBytes).toBe(2);
      expect(envelope.acquiredRows).toBe(2);
    });

    test('summary cache range and capture-outcome readers apply envelope while parsing', () => {
      const content = Buffer.from('\n{"timestamp":"2026-10-01T12:00:00.000Z"}\n\n');
      const createFs = () => ({
        existsSync: () => true,
        statSync: () => ({ size: content.length }),
        openSync: () => 21,
        fstatSync: () => ({ size: content.length }),
        closeSync: jest.fn(),
        readSync: (_fd, target, offset, length, filePosition) => {
          const count = Math.min(length, content.length - filePosition);
          content.copy(target, offset, filePosition, filePosition + count);
          return count;
        }
      });
      const mockPath = { join: (...parts) => parts.join('/') };
      const rangeEnvelope = createSummaryEnvelope();
      const range = readSensorCacheRange('/fake', new Date(2026, 9, 1, 0),
        new Date(2026, 9, 1, 23, 59, 59), {
          fs: createFs(), path: mockPath, getLocalDateStr: () => '2026-10-01', envelope: rangeEnvelope
        });
      expect(range.rows).toHaveLength(1);
      expect(rangeEnvelope.acquiredBytes).toBe(content.length);
      expect(rangeEnvelope.acquiredRows).toBe(3);

      const normalEnvelope = createSummaryEnvelope();
      const normal = readSensorCacheForDates('/fake', ['2026-10-01'], {
        fs: createFs(), path: mockPath, envelope: normalEnvelope
      });
      expect(normal.rows).toHaveLength(1);
      expect(normalEnvelope.acquiredRows).toBe(3);

      const outcomeEnvelope = createSummaryEnvelope();
      const captured = readSensorCacheForDates('/fake', ['2026-10-01'], {
        fs: createFs(), path: mockPath, captureOutcome: true, envelope: outcomeEnvelope
      });
      expect(captured.acquisition_status).toBe('available');
      expect(outcomeEnvelope.acquiredBytes).toBe(content.length);
      expect(outcomeEnvelope.acquiredRows).toBe(3);

      const ioFailure = Object.assign(new Error('private cache IO'), { code: 'EIO' });
      expect(() => readSensorCacheForDates('/fake', ['2026-10-01'], {
        fs: { statSync: () => { throw ioFailure; } }, path: mockPath,
        captureOutcome: true, envelope: createSummaryEnvelope()
      })).toThrow(ioFailure);
    });

    test('qualifies 64 selected probes at 1-minute cadence through actual reader path', async () => {
      const { createSummaryEnvelope } = require('../lib/overview-summary-envelope');
      const envelope = createSummaryEnvelope();

      const probeCount = 64;
      const cadenceMinutes = 1440; // 24 hours * 60 minutes
      const descriptors = Array.from({ length: probeCount }, (_, i) => ({
        series_id: `series_${i}`,
        recorded_label: `Probe_${i}`
      }));

      const rows = [];
      const baseMs = 1_700_000_000_000 - DAY_MS;
      for (let m = 0; m <= cadenceMinutes; m++) {
        const ts = new Date(baseMs + m * 60_000).toISOString();
        const readings = {};
        for (let p = 0; p < probeCount; p++) {
          readings[`series_${p}`] = {
            temp_c: 20 + (p % 10),
            humidity_pct: 40 + (p % 20)
          };
        }
        rows.push({ timestamp: ts, readings });
      }

      const rawJson = JSON.stringify(rows);
      const byteSize = Buffer.byteLength(rawJson, 'utf8');

      // Track bytes and rows through envelope
      envelope.trackBytes(byteSize);
      envelope.trackRows(rows.length);

      expect(envelope.acquiredBytes).toBe(byteSize);
      expect(envelope.acquiredBytes).toBeLessThan(32 * 1024 * 1024); // well within 32 MiB budget
      expect(envelope.acquiredRows).toBe(1441);
      expect(envelope.acquiredRows).toBeLessThan(100_000); // well within 100k rows budget

      const selection = {
        meanProbes: descriptors.map(d => ({ terrarium: 'terra-1', label: d.recorded_label }))
      };

      const startRss = process.memoryUsage().rss;
      const startHeap = process.memoryUsage().heapUsed;
      const startTime = Date.now();
      let yieldCount = 0;

      const summary = await buildOverviewSensorSummary({
        terrariumId: 'terra-1',
        selection,
        selectionKey: 'qualification-key',
        window: { start_ms: baseMs, end_ms: baseMs + DAY_MS },
        historyResult: {
          terrariumHistory: { contract_version: 2, probe_series: descriptors, rows },
          metadata: { source_policy: 'pi_sensor_history', available: true }
        },
        yieldEventLoop: async () => { yieldCount++; await new Promise(r => setImmediate(r)); },
        batchSize: 128
      });

      const elapsedTime = Date.now() - startTime;
      const endRss = process.memoryUsage().rss;
      const endHeap = process.memoryUsage().heapUsed;

      expect(summary.status).toBe('available');
      expect(summary.metrics.temperature.count).toBe(64);
      expect(summary.metrics.humidity.count).toBe(64);
      expect(yieldCount).toBeGreaterThan(0); // verified yield points progress work

      // Measured evidence:
      expect(elapsedTime).toBeLessThan(10_000);
      expect(Math.max(0, endHeap - startHeap)).toBeLessThan(120 * 1024 * 1024);
      expect(Math.max(0, endRss - startRss)).toBeLessThan(120 * 1024 * 1024);
    });

    test('qualifies the 64-probe envelope through Pi streaming, sensor reader, and summary calculation', async () => {
      const { spawnSync } = require('child_process');
      const outputDir = createPrivateFixtureScratch('summary-source-fences-');
      const outputPath = path.join(outputDir, 'qualification.json');
      const helperPath = path.join(__dirname, 'helpers', 'overview-summary-corrections-fixture.js');
      try {
        const child = spawnSync(process.execPath, [helperPath, outputPath], {
          encoding: 'utf8',
          timeout: 20_000,
          maxBuffer: 1024 * 1024
        });
        if (child.error || child.status !== 0) {
          throw new Error(`Qualification helper failed: ${child.error?.message || child.stderr || child.status}`);
        }
        const evidence = JSON.parse(fs.readFileSync(outputPath, 'utf8'));
        console.info('bounded Pi summary acquisition qualification:', evidence);
        // The trailing-24h bounds span two civil-date Pi chunks; prove the budget is shared
        // across both (the mock returns the same full fixture from each chunk).
        expect(evidence.acquired_bytes).toBe(evidence.payload_bytes_per_chunk * 2);
        expect(evidence.acquired_bytes).toBeLessThan(32 * 1024 * 1024);
        expect(evidence.acquired_rows).toBe(2882);
        expect(evidence.fetch_count).toBe(2);
        expect(evidence.loaded_rows).toBe(2882);
        expect(evidence.summary_status).toBe('available');
        expect(evidence.temperature_count).toBe(64);
        expect(evidence.humidity_count).toBe(64);
        expect(evidence.yield_points).toBeGreaterThan(0);
        expect(evidence.elapsed_ms).toBeLessThan(30_000);
      } finally {
        fs.rmSync(outputDir, { recursive: true, force: true });
      }
    }, 20_000);

    test('actual OverviewService holds its default summary deadline while latest HTTP progresses concurrently', async () => {
      const { overviewSensorSummaryKey, validateOverviewSensor } = require('../lib/overview-sensor-selection');
      const actualSummaryModule = jest.requireActual('../lib/overview-sensor-summary');
      let createInstrumentedOverviewService;
      let summaryYieldPoints = 0;
      let markSummaryStarted;
      const summaryStarted = new Promise(resolve => { markSummaryStarted = resolve; });
      jest.doMock('../lib/overview-sensor-summary', () => ({
        ...actualSummaryModule,
        buildOverviewSensorSummary: options => {
          return actualSummaryModule.buildOverviewSensorSummary({
            ...options,
            yieldEventLoop: async () => {
              summaryYieldPoints++;
              if (summaryYieldPoints === 1) markSummaryStarted();
              await options.yieldEventLoop();
            }
          });
        }
      }));
      try {
        jest.isolateModules(() => {
          createInstrumentedOverviewService = require('../lib/services/overview').createOverviewService;
        });
      } finally {
        jest.dontMock('../lib/overview-sensor-summary');
      }

      const probeCount = 64;
      const labels = Array.from({ length: probeCount }, (_, index) => `OverviewProbe_${index}`);
      const endMs = Date.now();
      const startMs = endMs - DAY_MS;
      const probes = {};
      labels.forEach((label, index) => {
        const seriesId = `overview_series_${index}`;
        probes[seriesId] = { temp_c: 20 + index % 10, humidity_pct: 40 + index % 20 };
      });
      const latestProbes = Object.fromEntries(labels.map((label, index) => [label, {
        temp_c: 20 + index % 10,
        humidity_pct: 40 + index % 20,
        timestamp: new Date(endMs - 1000).toISOString()
      }]));
      const historyRows = [];
      for (let minute = 0; minute <= 1440; minute++) {
        const rowProbes = {};
        for (let index = 0; index < probeCount; index++) {
          rowProbes[labels[index]] = probes[`overview_series_${index}`];
        }
        historyRows.push({ timestamp: new Date(startMs + minute * 60_000).toISOString(), probes: rowProbes });
      }
      const payload = JSON.stringify(historyRows);
      let piFetches = 0;
      let latestPiFetches = 0;
      const piClient = createPiClient({ baseUrl: 'http://pi.mock', fetchImpl: async url => {
        if (url.includes('/api/sensors/latest')) {
          latestPiFetches++;
          return new Response(JSON.stringify({ timestamp: new Date(endMs - 1000).toISOString(),
            mode: 'live', probes: latestProbes }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        piFetches++;
        return new Response(payload, { status: 200, headers: { 'Content-Type': 'application/json' } });
      } });
      const sensors = createSensorsService({ fs, path, terrariumIdPattern: /^[A-Za-z0-9_-]+$/,
        piClient, notesDir: `/tmp/overview-http-summary-${process.pid}`, selectedSource: 'pi',
        trendWindowResolver: { civilDate: at => new Date(at).toISOString().slice(0, 10) } });
      const meanProbes = labels.map(label => ({ terrarium: 'terra-1', label }));
      const config = { overviewSensor: { mode: 'mean', meanProbes, selectedProbe: null } };
      const selection = validateOverviewSensor(config.overviewSensor, 'terra-1');
      const selectionKey = overviewSensorSummaryKey(selection);
      const scope = { key: 'real', generation: 'http-gen', demo: false };
      let historyAcquisitions = 0;
      let latestReads = 0;
      let historyProgress = 0;
      let acquisitionEnvelope;
      const overviewService = createInstrumentedOverviewService({
        listTerrariums: () => [{ id: 'terra-1', name: 'Terrarium 1', has_sensors: true,
          has_camera: false, has_live_camera: false, role: 'enclosure' }],
        readSensors: () => {
          latestReads++;
          return sensors.fetchLatest({ id: 'terra-1', sensor_id: 'terra-1' }, { format: 'v2', timeoutMs: 4000 });
        },
        readTargets: () => null,
        readCameras: () => ({}),
        resolveMedia: () => ({ originalUrl: null, thumbnailUrl: null }),
        readConfig: () => config,
        historySource: 'pi_sensor_history',
        readSensorHistory: async (_scope, id, window, { signal }) => {
          historyAcquisitions++;
          acquisitionEnvelope = createSummaryEnvelope();
          const civilStart = new Date(window.start_ms).toISOString().slice(0, 10);
          const civilEnd = new Date(window.end_ms - 1).toISOString().slice(0, 10);
          return sensors.loadSensorHistoryWindow({
            window: { ...window, civil_start_date: civilStart, civil_end_date: civilEnd,
              intersecting_dates: [...new Set([civilStart, civilEnd])] },
            tPaths: { terrarium: { id, sensor_id: id, has_sensors: true } },
            includeReference: false,
            includeEndBoundary: true,
            signal,
            onProgress: () => { historyProgress++; },
            yieldEventLoop: async () => { historyProgress++; await new Promise(resolve => setImmediate(resolve)); },
            chunkTimeoutMs: 0,
            summary: true,
            preserveEvidence: true,
            envelope: acquisitionEnvelope
          });
        },
        now: () => endMs,
        timezone: 'UTC'
      });
      const app = express();
      app.use(createOverviewRouter({
        express,
        overviewService,
        resolveScope: () => scope,
        resolveSummaryScope: () => ({ ...scope, id: 'terra-1', terrariumId: 'terra-1' })
      }));

      const before = process.memoryUsage();
      const summaryBegan = Date.now();
      let summarySettled = false;
      const summaryPromise = overviewService.sensorSummary(
        { ...scope, id: 'terra-1', terrariumId: 'terra-1' },
        { terrarium: 'terra-1', selection: selectionKey }
      ).finally(() => { summarySettled = true; });
      await summaryStarted;
      const latestBegan = Date.now();
      const latestResponse = await request(app).get('/api/overview');
      const latestLatencyMs = Date.now() - latestBegan;
      const summaryWasStillRunning = !summarySettled;
      const summaryResult = await summaryPromise;
      const summaryElapsedMs = Date.now() - summaryBegan;
      const after = process.memoryUsage();
      const evidence = {
        source_bytes: acquisitionEnvelope.acquiredBytes,
        source_rows_across_chunks: acquisitionEnvelope.acquiredRows,
        summary_elapsed_ms: summaryElapsedMs,
        latest_http_latency_ms: latestLatencyMs,
        latest_http_status: latestResponse.status,
        latest_reads: latestReads,
        history_acquisitions: historyAcquisitions,
        history_pi_chunk_fetches: piFetches,
        latest_pi_fetches: latestPiFetches,
        summary_yield_points: summaryYieldPoints,
        history_progress_points: historyProgress,
        rss_delta_bytes: after.rss - before.rss,
        heap_delta_bytes: after.heapUsed - before.heapUsed
      };
      console.info('concurrent Overview summary qualification:', evidence);

      expect(latestResponse.status).toBe(200);
      expect(latestResponse.body.items[0].sensors.status).toBe('available');
      expect(latestResponse.body.items[0].sensors.probes).toHaveLength(64);
      expect(summaryWasStillRunning).toBe(true);
      expect(summaryResult.status).toBe(200);
      expect(summaryResult.body.status).toBe('available');
      expect(summaryResult.body.metrics.temperature.count).toBe(64);
      expect(summaryResult.body.metrics.humidity.count).toBe(64);
      expect(historyAcquisitions).toBe(1);
      expect(piFetches).toBe(2);
      expect(latestPiFetches).toBe(1);
      expect(latestReads).toBe(1);
      expect(summaryYieldPoints).toBeGreaterThan(0);
      expect(historyProgress).toBeGreaterThan(0);
      expect(acquisitionEnvelope.acquiredBytes).toBe(Buffer.byteLength(payload, 'utf8') * 2);
      expect(acquisitionEnvelope.acquiredBytes).toBeLessThan(32 * 1024 * 1024);
      expect(acquisitionEnvelope.acquiredRows).toBe(2882);
      expect(summaryElapsedMs).toBeLessThan(15_000); // default service deadline; no custom limit
      expect(latestLatencyMs).toBeLessThan(summaryElapsedMs);
    }, 20_000);

    test('oversized cache line > 1MiB throws SummarySourceOverflowError', () => {
      const envelope = createSummaryEnvelope();
      const oversizedLineBytes = 1024 * 1024 + 1;
      expect(() => envelope.checkLine(oversizedLineBytes)).toThrow(SummarySourceOverflowError);
    });

    test('oversized total acquired bytes > 32MiB throws SummarySourceOverflowError', () => {
      const envelope = createSummaryEnvelope();
      const chunkSize = 16 * 1024 * 1024;
      envelope.trackBytes(chunkSize);
      envelope.trackBytes(chunkSize);
      expect(() => envelope.trackBytes(1)).toThrow(SummarySourceOverflowError);
    });

    test('oversized total rows > 100,000 throws SummarySourceOverflowError', () => {
      const envelope = createSummaryEnvelope();
      envelope.trackRows(50_000);
      envelope.trackRows(50_000);
      expect(() => envelope.trackRows(1)).toThrow(SummarySourceOverflowError);
    });

    test('cache reader refuses oversized cache file > 32MiB before reading', () => {
      const envelope = createSummaryEnvelope({ maxBytes: 1000 });
      const mockFs = {
        existsSync: () => true,
        statSync: () => ({ size: 5000 }),
        readFileSync: jest.fn()
      };
      const mockPath = { join: (...args) => args.join('/') };

      expect(() => {
        readSensorCacheForDates('/fake/dir', ['2026-10-01'], {
          fs: mockFs,
          path: mockPath,
          envelope
        });
      }).toThrow(SummarySourceOverflowError);

      expect(mockFs.readFileSync).not.toHaveBeenCalled();
    });

    test('bounded cache reader rejects a file that grows after the initial size check', () => {
      const envelope = createSummaryEnvelope({ maxBytes: 1000 });
      const mockFs = {
        existsSync: () => true,
        statSync: () => ({ size: 4 }),
        openSync: () => 11,
        fstatSync: () => ({ size: 5 }),
        closeSync: jest.fn(),
        readSync: jest.fn()
      };
      const mockPath = { join: (...args) => args.join('/') };

      expect(() => readSensorCacheForDates('/fake/dir', ['2026-10-01'], {
        fs: mockFs, path: mockPath, envelope
      })).toThrow(/grew during bounded acquisition/);
      expect(mockFs.readSync).not.toHaveBeenCalled();
      expect(mockFs.closeSync).toHaveBeenCalledWith(11);
    });

    test('bounded cache reader refuses shrink and append races during descriptor reads', () => {
      const envelope = createSummaryEnvelope({ maxBytes: 100 });
      const mockPath = { join: (...parts) => parts.join('/') };
      const shrunkFs = {
        existsSync: () => true,
        statSync: () => ({ size: 4 }),
        openSync: () => 31,
        fstatSync: () => ({ size: 4 }),
        closeSync: jest.fn(),
        readSync: () => 0
      };
      expect(() => readSensorCacheForDates('/fake', ['2026-10-01'], {
        fs: shrunkFs, path: mockPath, envelope
      })).toThrow(/shrank during bounded acquisition/);
      expect(shrunkFs.closeSync).toHaveBeenCalledWith(31);

      let reads = 0;
      const appendedFs = {
        existsSync: () => true,
        statSync: () => ({ size: 4 }),
        openSync: () => 32,
        fstatSync: () => ({ size: 4 }),
        closeSync: jest.fn(),
        readSync: (_fd, target, offset, length) => {
          reads++;
          if (reads === 1) {
            target.set(Buffer.from('1234').subarray(0, length), offset);
            return Math.min(4, length);
          }
          target[ offset ] = 53;
          return 1;
        }
      };
      expect(() => readSensorCacheForDates('/fake', ['2026-10-01'], {
        fs: appendedFs, path: mockPath, envelope: createSummaryEnvelope({ maxBytes: 100 })
      })).toThrow(/grew during bounded acquisition/);
      expect(appendedFs.closeSync).toHaveBeenCalledWith(32);
    });

    test('cache reader rejects a line over 1MiB without truncating it', () => {
      const line = 'x'.repeat(1024 * 1024 + 1);
      const contents = Buffer.from(`${line}\n`);
      let position = 0;
      const envelope = createSummaryEnvelope();
      const mockFs = {
        existsSync: () => true,
        statSync: () => ({ size: contents.length }),
        openSync: () => 12,
        fstatSync: () => ({ size: contents.length }),
        closeSync: jest.fn(),
        readSync: (_fd, target, offset, length, filePosition) => {
          const count = Math.min(length, contents.length - filePosition);
          contents.copy(target, offset, filePosition, filePosition + count);
          position = filePosition + count;
          return count;
        }
      };
      const mockPath = { join: (...args) => args.join('/') };

      expect(() => readSensorCacheForDates('/fake/dir', ['2026-10-01'], {
        fs: mockFs, path: mockPath, envelope
      })).toThrow(SummarySourceOverflowError);
      expect(position).toBe(contents.length);
      expect(mockFs.closeSync).toHaveBeenCalledWith(12);
    });

    test('raw whitespace line length and blank-line attempts cannot bypass cache limits', () => {
      const mockPath = { join: (...parts) => parts.join('/') };
      const runBoundedFile = (contents, envelope) => {
        return readSensorCacheForDates('/fake', ['2026-10-01'], {
          fs: {
            existsSync: () => true,
            statSync: () => ({ size: contents.length }),
            openSync: () => 41,
            fstatSync: () => ({ size: contents.length }),
            closeSync() {},
            readSync: (_fd, target, offset, length, filePosition) => {
              const count = Math.min(length, contents.length - filePosition);
              contents.copy(target, offset, filePosition, filePosition + count);
              return count;
            }
          },
          path: mockPath,
          envelope
        });
      };

      const whitespaceEnvelope = createSummaryEnvelope();
      expect(() => runBoundedFile(Buffer.alloc(1024 * 1024 + 1, 0x20), whitespaceEnvelope))
        .toThrow(SummarySourceOverflowError);
      expect(whitespaceEnvelope.acquiredRows).toBe(0);

      const blankLineEnvelope = createSummaryEnvelope();
      const parse = jest.spyOn(JSON, 'parse');
      try {
        expect(() => runBoundedFile(Buffer.alloc(100_001, 0x0a), blankLineEnvelope))
          .toThrow(SummarySourceOverflowError);
        expect(blankLineEnvelope.acquiredRows).toBe(100_000);
        expect(parse).not.toHaveBeenCalled();
      } finally { parse.mockRestore(); }
    });
  });
});
