'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSensorsService } = require('../lib/services/sensors');
const { createTrendWindowResolver } = require('../lib/trend-window');
const {
  dateLabelsBetween,
  readSensorCacheRange,
  readSensorCacheForDates,
  addSensorCacheMetadata
} = require('../lib/sensors-cache-reader');

describe('reports diligence sensors cache acquisition outcome (Defect 1)', () => {
  let root;
  let defaultResolver;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'reports-diligence-cache-'));
    defaultResolver = createTrendWindowResolver({
      timezone: 'Etc/UTC',
      now: () => Date.parse('2026-10-08T12:00:00.000Z')
    });
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function makeDeps(overrides = {}) {
    const resolver = {
      resolveDescriptor: ({ producerId, recordedLabel, label }) => ({
        series_id: `series-${recordedLabel || label || producerId || 'probe'}`,
        name: `Probe ${recordedLabel || label || producerId || 'probe'}`,
        recorded_label: recordedLabel || label || producerId || 'probe'
      })
    };
    return {
      fs,
      path,
      notesDir: path.join(root, 'notes'),
      terrariumIdPattern: /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/,
      trendWindowResolver: defaultResolver,
      logicalSeriesResolver: resolver,
      selectedSource: 'cache',
      ...overrides
    };
  }

  const windowQuery = {
    as_of: '2026-10-08T00:00:00.000Z',
    range: '7d'
  };

  describe('readSensorCacheForDates captureOutcome contract', () => {
    test('legacy mode (captureOutcome=false) preserves legacy return shape without acquisition_status', () => {
      const res = readSensorCacheForDates(null, ['2026-10-02'], { fs, path, captureOutcome: false });
      expect(res).toEqual({ rows: [], expectedDays: 1, daysWithRows: 0, available: false });
      expect(res.acquisition_status).toBeUndefined();
    });

    test('captureOutcome=true handles missing sensorsDir or invalid dates', () => {
      const missingDir = readSensorCacheForDates(null, ['2026-10-02'], { fs, path, captureOutcome: true });
      expect(missingDir.acquisition_status).toBe('unavailable');

      const invalidDates = readSensorCacheForDates('/some/dir', null, { fs, path, captureOutcome: true });
      expect(invalidDates.acquisition_status).toBe('unavailable');
    });

    test('captureOutcome=true treats ENOENT as positive absence returning empty', () => {
      const missingPath = path.join(root, 'non-existent-dir');
      const res = readSensorCacheForDates(missingPath, ['2026-10-02'], { fs, path, captureOutcome: true });
      expect(res.acquisition_status).toBe('empty');
      expect(res.rows).toEqual([]);
    });

    test('captureOutcome=true treats blank file as empty', () => {
      const dir = path.join(root, 'empty-dir');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, '2026-10-02-sensors.jsonl'), '\n   \n');
      const res = readSensorCacheForDates(dir, ['2026-10-02'], { fs, path, captureOutcome: true });
      expect(res.acquisition_status).toBe('empty');
      expect(res.rows).toEqual([]);
    });

    test('captureOutcome=true returns available when valid rows are read', () => {
      const dir = path.join(root, 'valid-dir');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, '2026-10-02-sensors.jsonl'),
        JSON.stringify({ timestamp: '2026-10-02T10:00:00.000Z', readings: { temp: 24 } }) + '\n'
      );
      const res = readSensorCacheForDates(dir, ['2026-10-02'], { fs, path, captureOutcome: true });
      expect(res.acquisition_status).toBe('available');
      expect(res.rows).toHaveLength(1);
    });

    test('captureOutcome=true catches EACCES as unavailable', () => {
      const mockFs = {
        readFileSync: jest.fn(() => {
          throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
        })
      };
      const res = readSensorCacheForDates('/mock/dir', ['2026-10-02'], { fs: mockFs, path, captureOutcome: true });
      expect(res.acquisition_status).toBe('unavailable');
    });

    test('captureOutcome=true catches corrupt JSON lines as unavailable', () => {
      const dir = path.join(root, 'corrupt-dir');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, '2026-10-02-sensors.jsonl'), '{ corrupt json line\n');
      const res = readSensorCacheForDates(dir, ['2026-10-02'], { fs, path, captureOutcome: true });
      expect(res.acquisition_status).toBe('unavailable');
    });

    test('captureOutcome=true conservatively returns unavailable on partial error while preserving valid rows', () => {
      const dir = path.join(root, 'partial-dir');
      fs.mkdirSync(dir, { recursive: true });
      // Day 1 valid, Day 2 corrupt
      fs.writeFileSync(
        path.join(dir, '2026-10-02-sensors.jsonl'),
        JSON.stringify({ timestamp: '2026-10-02T10:00:00.000Z', readings: { temp: 24 } }) + '\n'
      );
      fs.writeFileSync(path.join(dir, '2026-10-03-sensors.jsonl'), 'corrupt line\n');
      const res = readSensorCacheForDates(dir, ['2026-10-02', '2026-10-03'], { fs, path, captureOutcome: true });
      expect(res.acquisition_status).toBe('unavailable');
      // Preserved raw read rows for caller unaffected
      expect(res.rows).toHaveLength(1);
    });

    test('legacy mode readSensorCacheForDates branches: missing file, corrupt line, and default captureOutcome parameter', () => {
      const dir = path.join(root, 'legacy-test-dir');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, '2026-10-02-sensors.jsonl'), 'corrupt line\n' + JSON.stringify({ ts: '2026-10-02T10:00:00Z', val: 1 }) + '\n');
      // 2026-10-03 file does not exist
      const res = readSensorCacheForDates(dir, ['2026-10-02', '2026-10-03'], { fs, path });
      expect(res.available).toBe(true);
      expect(res.rows).toHaveLength(1);
      expect(res.daysWithRows).toBe(1);
    });

    test('dateLabelsBetween helper generates inclusive civil date labels', () => {
      const start = new Date('2026-10-01T12:00:00');
      const end = new Date('2026-10-03T12:00:00');
      const pad = n => String(n).padStart(2, '0');
      const getLocalDateStr = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      const labels = dateLabelsBetween(start, end, getLocalDateStr);
      expect(labels).toEqual(['2026-10-01', '2026-10-02', '2026-10-03']);
    });

    test('readSensorCacheRange branches: missing dir, missing file, corrupt row, out of range, valid rows', () => {
      const pad = n => String(n).padStart(2, '0');
      const getLocalDateStr = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

      // Missing dir
      const missing = readSensorCacheRange(null, new Date(0), new Date(1000), { fs, path, getLocalDateStr });
      expect(missing).toEqual({ rows: [], expectedDays: 1, daysWithRows: 0, available: false });

      // Valid dir with files
      const dir = path.join(root, 'range-dir');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, '2026-10-02-sensors.jsonl'),
        'invalid json\n' +
        JSON.stringify({ val: 0 }) + '\n' + // missing timestamp
        JSON.stringify({ timestamp: 'invalid-time', val: 1 }) + '\n' +
        JSON.stringify({ timestamp: '2026-10-01T10:00:00.000Z', val: 2 }) + '\n' + // before start
        JSON.stringify({ timestamp: '2026-10-04T10:00:00.000Z', val: 2.5 }) + '\n' + // after end
        JSON.stringify({ ts: '2026-10-02T10:00:00.000Z', val: 3 }) + '\n' + // row.ts in range
        JSON.stringify({ observed_at_utc: '2026-10-02T11:00:00.000Z', val: 4 }) + '\n' // row.observed_at_utc in range
      );
      // 2026-10-03 missing file
      const start = new Date('2026-10-02T00:00:00.000Z');
      const end = new Date('2026-10-03T23:59:59.000Z');
      const res = readSensorCacheRange(dir, start, end, { fs, path, getLocalDateStr });
      expect(res.available).toBe(true);
      expect(res.rows).toHaveLength(2);
      expect(res.rows[0].val).toBe(3);
      expect(res.rows[1].val).toBe(4);
      expect(res.daysWithRows).toBe(1);
    });

    test('addSensorCacheMetadata handles defaults and custom overrides', () => {
      const defaultMeta = addSensorCacheMetadata({}, null, null);
      expect(defaultMeta.metadata.source_policy).toBe('local_sensor_cache');
      expect(defaultMeta.metadata.source_detail).toBe('restored_local_cache');
      expect(defaultMeta.metadata.ambient_source).toBe('unavailable');

      const customMeta = addSensorCacheMetadata(
        { source: 'existing' },
        { expectedDays: 7, daysWithRows: 5, available: true },
        { available: true },
        {
          source_policy: 'custom_policy',
          source_detail: 'custom_detail',
          live_pi_available: true,
          live_pi_unavailable: false,
          live_pi_error: 'E_FAIL'
        }
      );
      expect(customMeta.source).toBe('existing');
      expect(customMeta.metadata.source_policy).toBe('custom_policy');
      expect(customMeta.metadata.cache_partial).toBe(true);
      expect(customMeta.metadata.live_pi_available).toBe(true);
      expect(customMeta.metadata.live_pi_error).toBe('E_FAIL');
      expect(customMeta.metadata.ambient_source).toBe('local_sensor_cache');
    });
  });

  describe('loadRestoredCacheWindow real injected fs outcomes', () => {
    test('missing ambient directory (ENOENT) is positive absence => empty', async () => {
      const terrDir = path.join(root, 'notes', 'encl-enoent', 'sensors');
      fs.mkdirSync(terrDir, { recursive: true });
      fs.writeFileSync(
        path.join(terrDir, '2026-10-02-sensors.jsonl'),
        JSON.stringify({ timestamp: '2026-10-02T10:00:00.000Z', readings: { upper: 25 } }) + '\n'
      );

      const service = createSensorsService(makeDeps());
      const loaded = await service.loadSensorHistoryWindow({
        query: windowQuery,
        tPaths: { terrarium: { id: 'encl-enoent', has_sensors: false } },
        referenceZoneId: 'ambient-missing-dir',
        includeReference: true
      });

      expect(loaded.metadata.ambient_acquisition).toEqual({
        source_id: 'ambient-missing-dir',
        status: 'empty'
      });
      expect(loaded.ambientHistory.rows).toHaveLength(0);
    });

    test('existing ambient directory with blank/0-row file => empty', async () => {
      const terrDir = path.join(root, 'notes', 'encl-blank', 'sensors');
      const ambDir = path.join(root, 'notes', 'amb-blank', 'sensors');
      fs.mkdirSync(terrDir, { recursive: true });
      fs.mkdirSync(ambDir, { recursive: true });
      fs.writeFileSync(
        path.join(terrDir, '2026-10-02-sensors.jsonl'),
        JSON.stringify({ timestamp: '2026-10-02T10:00:00.000Z', readings: { upper: 25 } }) + '\n'
      );
      fs.writeFileSync(path.join(ambDir, '2026-10-02-sensors.jsonl'), '\n   \n');

      const service = createSensorsService(makeDeps());
      const loaded = await service.loadSensorHistoryWindow({
        query: windowQuery,
        tPaths: { terrarium: { id: 'encl-blank', has_sensors: false } },
        referenceZoneId: 'amb-blank',
        includeReference: true
      });

      expect(loaded.metadata.ambient_acquisition).toEqual({
        source_id: 'amb-blank',
        status: 'empty'
      });
    });

    test('injected EACCES read failure on ambient file => unavailable (not empty or not_configured)', async () => {
      const terrDir = path.join(root, 'notes', 'encl-eacces', 'sensors');
      const ambDir = path.join(root, 'notes', 'amb-eacces', 'sensors');
      fs.mkdirSync(terrDir, { recursive: true });
      fs.mkdirSync(ambDir, { recursive: true });
      fs.writeFileSync(
        path.join(terrDir, '2026-10-02-sensors.jsonl'),
        JSON.stringify({ timestamp: '2026-10-02T10:00:00.000Z', readings: { upper: 25 } }) + '\n'
      );

      const injectedFs = {
        ...fs,
        readFileSync: jest.fn((filePath, encoding) => {
          if (String(filePath).includes('amb-eacces')) {
            throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
          }
          return fs.readFileSync(filePath, encoding);
        })
      };

      const service = createSensorsService(makeDeps({ fs: injectedFs }));
      const loaded = await service.loadSensorHistoryWindow({
        query: windowQuery,
        tPaths: { terrarium: { id: 'encl-eacces', has_sensors: false } },
        referenceZoneId: 'amb-eacces',
        includeReference: true
      });

      expect(loaded.metadata.ambient_acquisition).toEqual({
        source_id: 'amb-eacces',
        status: 'unavailable'
      });
    });

    test('corrupt JSON on ambient file => unavailable', async () => {
      const terrDir = path.join(root, 'notes', 'encl-corrupt', 'sensors');
      const ambDir = path.join(root, 'notes', 'amb-corrupt', 'sensors');
      fs.mkdirSync(terrDir, { recursive: true });
      fs.mkdirSync(ambDir, { recursive: true });
      fs.writeFileSync(
        path.join(terrDir, '2026-10-02-sensors.jsonl'),
        JSON.stringify({ timestamp: '2026-10-02T10:00:00.000Z', readings: { upper: 25 } }) + '\n'
      );
      fs.writeFileSync(path.join(ambDir, '2026-10-02-sensors.jsonl'), '{ malformed json line\n');

      const service = createSensorsService(makeDeps());
      const loaded = await service.loadSensorHistoryWindow({
        query: windowQuery,
        tPaths: { terrarium: { id: 'encl-corrupt', has_sensors: false } },
        referenceZoneId: 'amb-corrupt',
        includeReference: true
      });

      expect(loaded.metadata.ambient_acquisition).toEqual({
        source_id: 'amb-corrupt',
        status: 'unavailable'
      });
    });

    test('includeReference=false and Demo mode NEVER access ambient files', async () => {
      const terrDir = path.join(root, 'notes', 'encl-demo', 'sensors');
      fs.mkdirSync(terrDir, { recursive: true });
      fs.writeFileSync(
        path.join(terrDir, '2026-10-02-sensors.jsonl'),
        JSON.stringify({ timestamp: '2026-10-02T10:00:00.000Z', readings: { upper: 25 } }) + '\n'
      );

      const readSpy = jest.spyOn(fs, 'readFileSync');

      // 1. includeReference = false
      const service = createSensorsService(makeDeps());
      const loadedNoRef = await service.loadSensorHistoryWindow({
        query: windowQuery,
        tPaths: { terrarium: { id: 'encl-demo', has_sensors: false } },
        referenceZoneId: 'some-ambient',
        includeReference: false
      });
      expect(loadedNoRef.metadata.ambient_acquisition).toEqual({
        source_id: null,
        status: 'not_acquired'
      });

      // 2. Demo mode
      const loadedDemo = await service.loadSensorHistoryWindow({
        query: windowQuery,
        tPaths: {
          terrarium: { id: 'demo-encl', has_sensors: false },
          demo: true,
          sensorsDir: terrDir
        },
        referenceZoneId: 'secret-ambient',
        includeReference: true
      });
      expect(loadedDemo.metadata.ambient_acquisition).toEqual({
        source_id: null,
        status: 'not_acquired'
      });

      // Ambient paths were never read
      const calls = readSpy.mock.calls.map(([f]) => String(f));
      expect(calls.some(c => c.includes('some-ambient') || c.includes('secret-ambient'))).toBe(false);
      readSpy.mockRestore();
    });
  });

  describe('Pi fallback mode with injected fs failures', () => {
    test('Pi failure falling back to cache reflects corrupt ambient file as unavailable', async () => {
      const terrDir = path.join(root, 'notes', 'encl-pi-fallback', 'sensors');
      const ambDir = path.join(root, 'notes', 'amb-pi-corrupt', 'sensors');
      fs.mkdirSync(terrDir, { recursive: true });
      fs.mkdirSync(ambDir, { recursive: true });
      fs.writeFileSync(
        path.join(terrDir, '2026-10-02-sensors.jsonl'),
        JSON.stringify({ timestamp: '2026-10-02T10:00:00.000Z', readings: { upper: 25 } }) + '\n'
      );
      fs.writeFileSync(path.join(ambDir, '2026-10-02-sensors.jsonl'), '{ bad json\n');

      const service = createSensorsService(makeDeps({
        selectedSource: 'pi',
        trendFetchPiHistoryRange: jest.fn(async () => { throw new Error('Pi down'); })
      }));

      const loaded = await service.loadSensorHistoryWindow({
        query: windowQuery,
        tPaths: { terrarium: { id: 'encl-pi-fallback', has_sensors: true } },
        referenceZoneId: 'amb-pi-corrupt',
        includeReference: true
      });

      expect(loaded.metadata.ambient_acquisition).toEqual({
        source_id: 'amb-pi-corrupt',
        status: 'unavailable'
      });
    });

    test('Pi failure falling back to cache reflects healthy empty ambient as empty', async () => {
      const terrDir = path.join(root, 'notes', 'encl-pi-fallback-2', 'sensors');
      fs.mkdirSync(terrDir, { recursive: true });
      fs.writeFileSync(
        path.join(terrDir, '2026-10-02-sensors.jsonl'),
        JSON.stringify({ timestamp: '2026-10-02T10:00:00.000Z', readings: { upper: 25 } }) + '\n'
      );

      const service = createSensorsService(makeDeps({
        selectedSource: 'pi',
        trendFetchPiHistoryRange: jest.fn(async () => { throw new Error('Pi down'); })
      }));

      const loaded = await service.loadSensorHistoryWindow({
        query: windowQuery,
        tPaths: { terrarium: { id: 'encl-pi-fallback-2', has_sensors: true } },
        referenceZoneId: 'amb-enoent-healthy',
        includeReference: true
      });

      expect(loaded.metadata.ambient_acquisition).toEqual({
        source_id: 'amb-enoent-healthy',
        status: 'empty'
      });
    });

    test('exactCacheInfo with includeEndBoundary: true when endpointDate is outside intersecting_dates', async () => {
      const terrDir = path.join(root, 'notes', 'encl-boundary-outside', 'sensors');
      fs.mkdirSync(terrDir, { recursive: true });
      fs.writeFileSync(
        path.join(terrDir, '2026-10-02-sensors.jsonl'),
        JSON.stringify({ timestamp: '2026-10-02T10:00:00.000Z', readings: { upper: 25 } }) + '\n'
      );
      fs.writeFileSync(
        path.join(terrDir, '2026-10-03-sensors.jsonl'),
        JSON.stringify({ timestamp: '2026-10-03T00:00:00.000Z', readings: { upper: 25.5 } }) + '\n'
      );

      const service = createSensorsService(makeDeps({ selectedSource: 'cache' }));
      const customWindow = {
        civil_start_date: '2026-10-02',
        civil_end_date: '2026-10-02',
        start_ms: Date.parse('2026-10-02T00:00:00.000Z'),
        end_ms: Date.parse('2026-10-03T00:00:00.000Z'),
        intersecting_dates: ['2026-10-02']
      };
      const loaded = await service.loadSensorHistoryWindow({
        window: customWindow,
        tPaths: { terrarium: { id: 'encl-boundary-outside', has_sensors: false } },
        includeEndBoundary: true,
        includeReference: false
      });
      expect(loaded.metadata.cache_available).toBe(true);
      expect(loaded.terrariumHistory.rows.length).toBeGreaterThan(0);

      // Window with non-finite end_ms when includeEndBoundary is true
      const loadedNonFinite = await service.loadSensorHistoryWindow({
        window: { ...customWindow, end_ms: NaN },
        tPaths: { terrarium: { id: 'encl-boundary-outside', has_sensors: false } },
        includeEndBoundary: true,
        includeReference: false
      });
      expect(loadedNonFinite.metadata.cache_available).toBe(true);

      // Window with endpointDate already in intersecting_dates when includeEndBoundary is true
      const loadedInside = await service.loadSensorHistoryWindow({
        window: {
          civil_start_date: '2026-10-02',
          civil_end_date: '2026-10-02',
          start_ms: Date.parse('2026-10-02T00:00:00.000Z'),
          end_ms: Date.parse('2026-10-02T12:00:00.000Z'),
          intersecting_dates: ['2026-10-02']
        },
        tPaths: { terrarium: { id: 'encl-boundary-outside', has_sensors: false } },
        includeEndBoundary: true,
        includeReference: false
      });
      expect(loadedInside.metadata.cache_available).toBe(true);
    });
  });
});
