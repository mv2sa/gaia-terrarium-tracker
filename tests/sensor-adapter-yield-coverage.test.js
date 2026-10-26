'use strict';

const {
  adaptHistoryToV2,
  adaptHistoryToV2Async,
  adaptLatestToV2,
  untrustedSensorMetadataBlock,
  resolveDescriptor
} = require('../lib/sensor-series-adapters');

const {
  aggregateSensorTrends,
  filterSensorHistoryForWindow,
  filterSensorHistoryForWindowAsync
} = require('../lib/sensor-trends');

describe('Sensor Adapter & Trends Yield and Branch Coverage', () => {
  describe('sensor-series-adapters branches', () => {
    test('resolveDescriptor throws on invalid logical series resolver interface and handles null purpose', () => {
      expect(() => resolveDescriptor('p1', { logicalSeriesResolver: {} })).toThrow('Invalid logical series resolver interface.');
      expect(untrustedSensorMetadataBlock([])).toBe('');

      // Purpose === 'Basking' and purpose === null (line 74)
      const descPurposeString = resolveDescriptor('p1', {
        logicalSeriesResolver: {
          resolveDescriptor: () => ({ series_id: 'p1', purpose: 'Basking' })
        }
      });
      expect(descPurposeString.purpose).toBe('Basking');

      const descNullPurpose = resolveDescriptor('p1', {
        logicalSeriesResolver: {
          resolveDescriptor: () => ({ series_id: 'p1', purpose: null })
        }
      });
      expect(descNullPurpose.purpose).toBeNull();

      // adaptLatestToV2 probe/latest metadata mapping (lines 132, 143)
      const latestWithMeta = adaptLatestToV2({
        timestamp: '2026-08-20T10:00:00Z',
        fault: 'none',
        role: 'primary',
        probes: {
          p1: { fault: 'none', role: 'basking', temp_c: 25 }
        }
      }, { allowLegacy: true, terrariumId: 't1' });
      expect(latestWithMeta.fault).toBe('none');
      expect(Object.values(latestWithMeta.readings)[0].fault).toBe('none');
    });

    test('adaptHistoryToV2 and adaptHistoryToV2Async default parameters and batch yielding', async () => {
      const rawHistory = [
        {
          timestamp: '2026-08-20T10:00:00Z',
          readings: { temp_c: 24.5, humidity_pct: 60 }
        },
        {
          timestamp: '2026-08-20T10:01:00Z',
          readings: { temp_c: 24.6, humidity_pct: 61 }
        }
      ];

      // adaptHistoryToV2 with default options (line 254)
      const adaptedSync = adaptHistoryToV2(rawHistory);
      expect(adaptedSync.contract_version).toBe('sensor-telemetry-v2');
      expect(adaptedSync.rows).toHaveLength(2);

      // adaptHistoryToV2Async with default options (line 260)
      const adaptedAsyncDefault = await adaptHistoryToV2Async(rawHistory);
      expect(adaptedAsyncDefault.contract_version).toBe('sensor-telemetry-v2');

      // adaptHistoryToV2Async with batch yielding
      let yields = 0;
      const adaptedAsyncYield = await adaptHistoryToV2Async(rawHistory, {
        batchSize: 1,
        yieldEventLoop: async () => { yields++; }
      });
      expect(adaptedAsyncYield.rows).toHaveLength(2);
      expect(yields).toBeGreaterThan(0);

      // Already V2 history with valid source_exclusion_provenance
      const v2History = {
        contract_version: 'sensor-telemetry-v2',
        probe_series: [{ series_id: 'p1', recorded_label: 'p1' }],
        rows: [],
        source_exclusion_provenance: [
          { reason: 'heater_active', count: 2, scope: { type: 'report' }, first_at: '2026-08-20T10:00:00Z', last_at: '2026-08-20T10:01:00Z' }
        ]
      };
      const v2Sync = adaptHistoryToV2(v2History);
      expect(v2Sync.source_exclusion_provenance).toHaveLength(1);

      let v2Yields = 0;
      const v2Async = await adaptHistoryToV2Async(v2History, {
        yieldEventLoop: async () => { v2Yields++; }
      });
      expect(v2Async.source_exclusion_provenance).toHaveLength(1);
      expect(v2Yields).toBe(1);
    });
  });

  describe('sensor-trends branches', () => {
    test('filterSensorHistoryForWindow and filterSensorHistoryForWindowAsync default and multi-batch branches', async () => {
      const historyEnvelope = {
        rows: [
          { timestamp: '2026-08-20T10:00:00Z', temp_c: 20 },
          { timestamp: '2026-08-20T10:05:00Z', temp_c: 21 },
          { timestamp: '2026-08-20T10:10:00Z', temp_c: 22 }
        ]
      };
      const window = {
        start_ms: Date.parse('2026-08-20T10:00:00Z'),
        end_ms: Date.parse('2026-08-20T10:08:00Z')
      };

      // Missing bounds fallback (line 281)
      expect(filterSensorHistoryForWindow(historyEnvelope, null)).toBe(historyEnvelope);
      expect(filterSensorHistoryForWindow(historyEnvelope, {})).toBe(historyEnvelope);
      expect(filterSensorHistoryForWindow(historyEnvelope, { start_ms: 1000 })).toBe(historyEnvelope);

      // Default options (line 308)
      const syncFiltered = filterSensorHistoryForWindow(historyEnvelope, window);
      expect(syncFiltered.rows).toHaveLength(2);

      // Default options async (line 315)
      const asyncFilteredDefault = await filterSensorHistoryForWindowAsync(historyEnvelope, window);
      expect(asyncFilteredDefault.rows).toHaveLength(2);

      // Async with batchSize 1 and yieldEventLoop
      let trendYields = 0;
      const asyncFilteredYield = await filterSensorHistoryForWindowAsync(historyEnvelope, window, {
        batchSize: 1,
        yieldEventLoop: async () => { trendYields++; }
      });
      expect(asyncFilteredYield.rows).toHaveLength(2);
      expect(trendYields).toBeGreaterThan(0);

      // Raw array history input
      const rawArray = [
        { timestamp: '2026-08-20T10:00:00Z', temp_c: 20 },
        { timestamp: '2026-08-20T10:05:00Z', temp_c: 21 }
      ];
      const filteredArray = filterSensorHistoryForWindow(rawArray, window);
      expect(Array.isArray(filteredArray)).toBe(true);
      expect(filteredArray).toHaveLength(2);

      // aggregateSensorTrends with format: v2, raw array history, and descriptor fallback (lines 153, 162)
      const trendV2Res = aggregateSensorTrends(
        [{ timestamp: '2026-08-20T10:00:00Z', readings: { p1: { temp_c: 22, humidity_pct: 60 } } }],
        null,
        { format: 'v2', allowLegacy: true, terrariumId: 't1' }
      );
      expect(trendV2Res.contract_version).toBe('sensor-telemetry-v2');
      expect(trendV2Res.probe_series).toBeDefined();
    });
  });
});
