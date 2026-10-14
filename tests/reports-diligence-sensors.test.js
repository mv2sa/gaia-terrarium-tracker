'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSensorsService } = require('../lib/services/sensors');
const { createTrendWindowResolver } = require('../lib/trend-window');
const { CONTRACT_VERSION_V2 } = require('../lib/sensor-series-adapters');

describe('reports diligence sensors requirements B & C', () => {
  let root;
  let defaultResolver;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'reports-diligence-sensors-'));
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
      selectedSource: 'server',
      ...overrides
    };
  }

  describe('Requirement B: fetchAllCanonicalHistory empty progress and honest envelope', () => {
    test('empty first page { rows: [], nextCursor: null } calls onProgress with null timestamp and zero counts without throwing', async () => {
      const canonicalPageReader = jest.fn(async () => ({
        rows: [],
        nextCursor: null
      }));

      const service = createSensorsService(makeDeps({ canonicalPageReader }));
      const progressCalls = [];
      const onProgress = jest.fn(payload => {
        progressCalls.push({ ...payload });
      });

      const result = await service.fetchAllCanonicalHistory(
        'encl-1',
        '2026-10-01T00:00:00.000Z',
        '2026-10-08T00:00:00.000Z',
        { format: 'v2', onProgress }
      );

      // Reader called exactly once — no second acquisition
      expect(canonicalPageReader).toHaveBeenCalledTimes(1);

      // Honest guard: progress reported zero counts and null currentTimestamp
      expect(onProgress).toHaveBeenCalledTimes(1);
      expect(progressCalls[0]).toEqual({
        rowCount: 0,
        rawEventCount: 0,
        currentTimestamp: null,
        startISO: '2026-10-01T00:00:00.000Z',
        endISO: '2026-10-08T00:00:00.000Z',
        hasMore: false
      });

      // Returns honest empty V2 envelope
      expect(result).toEqual({
        contract_version: CONTRACT_VERSION_V2,
        probe_series: [],
        rows: []
      });
    });

    test('positive page unchanged: onProgress receives rowCount and lastRow.timestamp', async () => {
      const canonicalPageReader = jest.fn(async () => ({
        rows: [
          {
            observed_at_utc: '2026-10-01T00:10:00.000Z',
            rowid: 1,
            event_type: 'reading',
            label: 'upper',
            raw_unit: 'C',
            raw_value: 24.5,
            producer_id: 'p-1',
            calibration_revision_id: 'c-1'
          }
        ],
        nextCursor: null
      }));

      const service = createSensorsService(makeDeps({ canonicalPageReader }));
      const progressCalls = [];
      const onProgress = jest.fn(payload => progressCalls.push({ ...payload }));

      const result = await service.fetchAllCanonicalHistory(
        'encl-1',
        '2026-10-01T00:00:00.000Z',
        '2026-10-08T00:00:00.000Z',
        { format: 'v2', onProgress }
      );

      expect(canonicalPageReader).toHaveBeenCalledTimes(1);
      expect(onProgress).toHaveBeenCalledTimes(1);
      expect(progressCalls[0]).toEqual({
        rowCount: 1,
        rawEventCount: 1,
        currentTimestamp: '2026-10-01T00:10:00.000Z',
        startISO: '2026-10-01T00:00:00.000Z',
        endISO: '2026-10-08T00:00:00.000Z',
        hasMore: false
      });
      expect(result.rows).toHaveLength(1);
      expect(result.rows[0].timestamp).toBe('2026-10-01T00:10:00.000Z');
    });

    test('throws SENSOR_LOGICAL_SERIES_UNRESOLVED when resolver returns legacy_unresolved descriptor', async () => {
      const canonicalPageReader = jest.fn(async () => ({
        rows: [
          {
            observed_at_utc: '2026-10-01T00:10:00.000Z',
            rowid: 1,
            event_type: 'reading',
            label: 'unmapped',
            raw_unit: 'C',
            raw_value: 24.5,
            producer_id: 'p-legacy',
            calibration_revision_id: 'c-1'
          }
        ],
        nextCursor: null
      }));

      const service = createSensorsService(makeDeps({
        canonicalPageReader,
        logicalSeriesResolver: {
          resolveDescriptor: () => ({
            series_id: 'series-legacy',
            recorded_label: 'unmapped',
            metadata_status: 'legacy_unresolved'
          })
        }
      }));

      await expect(service.fetchAllCanonicalHistory(
        'encl-1',
        '2026-10-01T00:00:00.000Z',
        '2026-10-08T00:00:00.000Z',
        { format: 'v2' }
      )).rejects.toMatchObject({
        code: 'SENSOR_LOGICAL_SERIES_UNRESOLVED'
      });
    });

    test('non-v2 format with empty page returns empty rows array', async () => {
      const canonicalPageReader = jest.fn(async () => ({
        rows: [],
        nextCursor: null
      }));
      const service = createSensorsService(makeDeps({ canonicalPageReader }));
      const result = await service.fetchAllCanonicalHistory(
        'encl-1',
        '2026-10-01T00:00:00.000Z',
        '2026-10-08T00:00:00.000Z'
      );
      expect(result).toEqual([]);
    });
  });

  describe('Requirement C: ALL retained history reader ambient_acquisition metadata interface', () => {
    const windowQuery = {
      as_of: '2026-10-08T00:00:00.000Z',
      range: '7d'
    };
    const tPaths = {
      terrarium: { id: 'encl-1', name: 'Enclosure 1', has_sensors: true }
    };

    test('canonical server mode: ambient available with rows', async () => {
      const canonicalPageReader = jest.fn(async ({ terrariumId }) => {
        if (terrariumId === 'encl-1') {
          return {
            rows: [
              {
                observed_at_utc: '2026-10-02T10:00:00.000Z',
                rowid: 1,
                event_type: 'reading',
                label: 'upper',
                raw_unit: 'C',
                raw_value: 25.0,
                producer_id: 'prod-1',
                calibration_revision_id: 'cal-1'
              }
            ],
            nextCursor: null
          };
        }
        if (terrariumId === 'room-ref') {
          return {
            rows: [
              {
                observed_at_utc: '2026-10-02T10:00:00.000Z',
                rowid: 2,
                event_type: 'reading',
                label: 'ambient-probe',
                raw_unit: 'C',
                raw_value: 20.0,
                producer_id: 'prod-amb',
                calibration_revision_id: 'cal-amb'
              }
            ],
            nextCursor: null
          };
        }
        return { rows: [], nextCursor: null };
      });

      const service = createSensorsService(makeDeps({
        selectedSource: 'server',
        canonicalPageReader
      }));

      const loaded = await service.loadSensorHistoryWindow({
        query: windowQuery,
        tPaths,
        referenceZoneId: 'room-ref'
      });

      expect(loaded.metadata.ambient_acquisition).toEqual({
        source_id: 'room-ref',
        status: 'available'
      });
      expect(loaded.metadata.selected_acquisition).toBeUndefined();
    });

    test('canonical server mode: ambient empty (0 rows) reports status empty, not failure', async () => {
      const canonicalPageReader = jest.fn(async ({ terrariumId }) => {
        if (terrariumId === 'encl-1') {
          return {
            rows: [
              {
                observed_at_utc: '2026-10-02T10:00:00.000Z',
                rowid: 1,
                event_type: 'reading',
                label: 'upper',
                raw_unit: 'C',
                raw_value: 25.0,
                producer_id: 'prod-1',
                calibration_revision_id: 'cal-1'
              }
            ],
            nextCursor: null
          };
        }
        // Ambient reader returns empty list successfully
        return { rows: [], nextCursor: null };
      });

      const service = createSensorsService(makeDeps({
        selectedSource: 'server',
        canonicalPageReader
      }));

      const loaded = await service.loadSensorHistoryWindow({
        query: windowQuery,
        tPaths,
        referenceZoneId: 'room-ref'
      });

      expect(loaded.metadata.ambient_acquisition).toEqual({
        source_id: 'room-ref',
        status: 'empty'
      });
    });

    test('canonical server mode: ambient reader throws reports status unavailable without crashing enclosure report', async () => {
      const canonicalPageReader = jest.fn(async ({ terrariumId }) => {
        if (terrariumId === 'encl-1') {
          return {
            rows: [
              {
                observed_at_utc: '2026-10-02T10:00:00.000Z',
                rowid: 1,
                event_type: 'reading',
                label: 'upper',
                raw_unit: 'C',
                raw_value: 25.0,
                producer_id: 'prod-1',
                calibration_revision_id: 'cal-1'
              }
            ],
            nextCursor: null
          };
        }
        throw new Error('Synthetic ambient failure');
      });

      const service = createSensorsService(makeDeps({
        selectedSource: 'server',
        canonicalPageReader
      }));

      const loaded = await service.loadSensorHistoryWindow({
        query: windowQuery,
        tPaths,
        referenceZoneId: 'room-ref'
      });

      expect(loaded.metadata.ambient_acquisition).toEqual({
        source_id: 'room-ref',
        status: 'unavailable'
      });
      expect(loaded.terrariumHistory.rows).toHaveLength(1);
    });

    test('Pi mode: live Pi reader with ambient success and ambient failure', async () => {
      const readPiRangeSuccess = jest.fn(async (scope) => {
        if (scope === 'encl-1') {
          return [{ timestamp: '2026-10-02T10:00:00.000Z', readings: { upper: 24 } }];
        }
        if (scope === 'room-pi') {
          return [{ timestamp: '2026-10-02T10:00:00.000Z', readings: { ambient: 21 } }];
        }
        return [];
      });

      const serviceSuccess = createSensorsService(makeDeps({
        selectedSource: 'pi',
        trendFetchPiHistoryRange: readPiRangeSuccess
      }));

      const loadedSuccess = await serviceSuccess.loadSensorHistoryWindow({
        query: windowQuery,
        tPaths,
        referenceZoneId: 'room-pi'
      });

      expect(loadedSuccess.metadata.ambient_acquisition).toEqual({
        source_id: 'room-pi',
        status: 'available'
      });

      // Pi ambient read throws: retain unavailable
      const readPiRangeFail = jest.fn(async (scope) => {
        if (scope === 'encl-1') {
          return [{ timestamp: '2026-10-02T10:00:00.000Z', readings: { upper: 24 } }];
        }
        throw new Error('Pi ambient sensor down');
      });

      const serviceFail = createSensorsService(makeDeps({
        selectedSource: 'pi',
        trendFetchPiHistoryRange: readPiRangeFail
      }));

      const loadedFail = await serviceFail.loadSensorHistoryWindow({
        query: windowQuery,
        tPaths,
        referenceZoneId: 'room-pi'
      });

      expect(loadedFail.metadata.ambient_acquisition).toEqual({
        source_id: 'room-pi',
        status: 'unavailable'
      });
      expect(loadedFail.terrariumHistory.rows).toHaveLength(1);

      // Live Pi with includeEndBoundary: true
      const piSuccessMock = jest.fn(async () => [{ timestamp: '2026-10-02T10:00:00.000Z', readings: { upper: 22 } }]);
      const piEndBoundaryService = createSensorsService(makeDeps({
        selectedSource: 'pi',
        trendFetchPiHistoryRange: piSuccessMock
      }));
      await piEndBoundaryService.loadSensorHistoryWindow({
        query: windowQuery,
        tPaths,
        referenceZoneId: 'ambient',
        includeEndBoundary: true
      });
      expect(piSuccessMock).toHaveBeenCalled();
    });

    test('referenceContext parameter allows parent to opt out when not registered or override referenceZone', async () => {
      const canonicalPageReader = jest.fn(async () => ({
        rows: [
          {
            observed_at_utc: '2026-10-02T10:00:00.000Z',
            rowid: 1,
            event_type: 'reading',
            label: 'upper',
            raw_unit: 'C',
            raw_value: 25.0,
            producer_id: 'prod-1',
            calibration_revision_id: 'cal-1'
          }
        ],
        nextCursor: null
      }));

      const service = createSensorsService(makeDeps({
        selectedSource: 'server',
        canonicalPageReader
      }));

      // 1. Explicit referenceContext opting out: referenceZone: null
      const loadedOptOut = await service.loadSensorHistoryWindow({
        query: windowQuery,
        tPaths,
        referenceZoneId: 'ambient',
        referenceContext: { referenceZone: null }
      });
      expect(loadedOptOut.metadata.ambient_acquisition).toEqual({
        source_id: null,
        status: 'not_acquired'
      });

      // 2. Explicit referenceContext opting out: registered: false
      const loadedUnregistered = await service.loadSensorHistoryWindow({
        query: windowQuery,
        tPaths,
        referenceZoneId: 'ambient',
        referenceContext: { registered: false }
      });
      expect(loadedUnregistered.metadata.ambient_acquisition).toEqual({
        source_id: null,
        status: 'not_acquired'
      });

      // 3. Custom registered reference zone via referenceContext
      const loadedCustom = await service.loadSensorHistoryWindow({
        query: windowQuery,
        tPaths,
        referenceContext: { referenceZone: { id: 'room-custom', name: 'Custom Room' } }
      });
      expect(loadedCustom.metadata.ambient_acquisition.source_id).toBe('room-custom');

      // 4. Pi mode with referenceContext opting out
      const readPi = jest.fn(async () => [{ timestamp: '2026-10-02T10:00:00.000Z', readings: { upper: 24 } }]);
      const piService = createSensorsService(makeDeps({
        selectedSource: 'pi',
        trendFetchPiHistoryRange: readPi
      }));
      const loadedPiOptOut = await piService.loadSensorHistoryWindow({
        query: windowQuery,
        tPaths,
        referenceContext: { referenceZone: null }
      });
      expect(loadedPiOptOut.metadata.ambient_acquisition).toEqual({
        source_id: null,
        status: 'not_acquired'
      });

      // 5. Cache fallback mode with referenceContext opting out
      const terrDir = path.join(root, 'notes', 'encl-pi-fail', 'sensors');
      fs.mkdirSync(terrDir, { recursive: true });
      fs.writeFileSync(
        path.join(terrDir, '2026-10-02-sensors.jsonl'),
        JSON.stringify({ timestamp: '2026-10-02T10:00:00.000Z', readings: { upper: 25 } }) + '\n'
      );
      const piFailService = createSensorsService(makeDeps({
        selectedSource: 'pi',
        trendFetchPiHistoryRange: jest.fn(async () => { throw new Error('Pi down'); })
      }));
      const loadedCacheOptOut = await piFailService.loadSensorHistoryWindow({
        query: windowQuery,
        tPaths: { terrarium: { id: 'encl-pi-fail', has_sensors: true } },
        referenceContext: { referenceZone: null }
      });
      expect(loadedCacheOptOut.metadata.ambient_acquisition).toEqual({
        source_id: null,
        status: 'not_acquired'
      });

      // 6. has_sensors: false and no cache with referenceContext opting out
      const noSensorService = createSensorsService(makeDeps({
        selectedSource: 'pi'
      }));
      const loadedNoSensorOptOut = await noSensorService.loadSensorHistoryWindow({
        query: windowQuery,
        tPaths: { terrarium: { id: 'encl-no-sensor', has_sensors: false } },
        referenceContext: { referenceZone: null }
      });
      expect(loadedNoSensorOptOut.metadata.ambient_acquisition).toEqual({
        source_id: null,
        status: 'not_acquired'
      });
    });

    test('Reference seam: includeReference=false skips ALL ambient reads and returns empty ambient with not_acquired', async () => {
      const canonicalPageReader = jest.fn(async ({ terrariumId }) => {
        if (terrariumId === 'encl-1') {
          return {
            rows: [
              {
                observed_at_utc: '2026-10-02T10:00:00.000Z',
                rowid: 1,
                event_type: 'reading',
                label: 'upper',
                raw_unit: 'C',
                raw_value: 25.0,
                producer_id: 'prod-1',
                calibration_revision_id: 'cal-1'
              }
            ],
            nextCursor: null
          };
        }
        throw new Error('Ambient reader should not be called when includeReference=false');
      });

      const service = createSensorsService(makeDeps({
        selectedSource: 'server',
        canonicalPageReader
      }));

      const loaded = await service.loadSensorHistoryWindow({
        query: windowQuery,
        tPaths,
        referenceZoneId: 'room-configured',
        includeReference: false
      });

      // Ambient read was completely skipped
      expect(canonicalPageReader).toHaveBeenCalledTimes(1);
      expect(canonicalPageReader).toHaveBeenCalledWith(expect.objectContaining({ terrariumId: 'encl-1' }));

      // Empty ambient history + metadata contract
      expect(loaded.ambientHistory).toEqual({
        contract_version: CONTRACT_VERSION_V2,
        probe_series: [],
        rows: []
      });
      expect(loaded.metadata.ambient_available).toBe(false);
      expect(loaded.metadata.ambient_acquisition).toEqual({
        source_id: null,
        status: 'not_acquired'
      });
    });

    test('falsy referenceZoneId does not reactivate default ambient', async () => {
      const canonicalPageReader = jest.fn(async ({ terrariumId }) => ({
        rows: [
          {
            observed_at_utc: '2026-10-02T10:00:00.000Z',
            rowid: 1,
            event_type: 'reading',
            label: 'upper',
            raw_unit: 'C',
            raw_value: 25.0,
            producer_id: 'prod-1',
            calibration_revision_id: 'cal-1'
          }
        ],
        nextCursor: null
      }));

      const service = createSensorsService(makeDeps({
        selectedSource: 'server',
        canonicalPageReader
      }));

      // 1. Explicit referenceZoneId: null
      const loadedNull = await service.loadSensorHistoryWindow({
        query: windowQuery,
        tPaths,
        referenceZoneId: null,
        includeReference: true
      });
      expect(canonicalPageReader).toHaveBeenCalledTimes(1);
      expect(canonicalPageReader).toHaveBeenCalledWith(expect.objectContaining({ terrariumId: 'encl-1' }));
      expect(loadedNull.metadata.ambient_acquisition).toEqual({
        source_id: null,
        status: 'not_acquired'
      });

      // 2. Explicit referenceZoneId: ''
      canonicalPageReader.mockClear();
      const loadedEmptyStr = await service.loadSensorHistoryWindow({
        query: windowQuery,
        tPaths,
        referenceZoneId: '',
        includeReference: true
      });
      expect(canonicalPageReader).toHaveBeenCalledTimes(1);
      expect(loadedEmptyStr.metadata.ambient_acquisition).toEqual({
        source_id: null,
        status: 'not_acquired'
      });

      // 3. Omitted referenceZoneId defaults to 'ambient'
      canonicalPageReader.mockClear();
      const loadedDefault = await service.loadSensorHistoryWindow({
        query: windowQuery,
        tPaths
      });
      expect(canonicalPageReader.mock.calls.map(([call]) => call.terrariumId).sort()).toEqual(['ambient', 'encl-1']);
      expect(loadedDefault.metadata.ambient_acquisition.source_id).toBe('ambient');
    });

    test('fetchLatest coverage: string terrarium id, object with sensor_id, and getSensorTerrariumParam function', async () => {
      // 1. fetchLatest with object having sensor_id
      const piClientGet = jest.fn(async () => ({ probes: { upper: { temp_c: 24 } } }));
      const latestService = createSensorsService(makeDeps({
        piClient: { getJson: piClientGet },
        getSensorTerrariumParam: null
      }));
      const latest = await latestService.fetchLatest({ sensor_id: 'sensor-xyz' }, { format: 'v2' });
      expect(latest.timestamp).toBeDefined();

      // 2. fetchLatest with string terrarium id and getSensorTerrariumParam function
      const piClientGetStr = jest.fn(async () => ({ probes: { upper: { temp_c: 24 } } }));
      const latestStrService = createSensorsService(makeDeps({
        piClient: { getJson: piClientGetStr },
        getSensorTerrariumParam: jest.fn(() => 'mapped-terrarium-param')
      }));
      const latestStr = await latestStrService.fetchLatest('terrarium-string-id', { format: 'v2' });
      expect(latestStr.timestamp).toBeDefined();

      const latestObj = await latestStrService.fetchLatest({ id: 't-obj' }, { format: 'v2' });
      expect(latestObj.timestamp).toBeDefined();
    });
  });
});
