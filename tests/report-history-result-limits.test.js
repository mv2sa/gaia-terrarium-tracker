'use strict';

const { createSensorsService } = require('../lib/services/sensors');
const { DEFAULT_DECODED_LIMIT } = require('../lib/report-artifact-codec');

describe('Report history result limits and bounded acquisition', () => {
  describe('SensorsService historyResultLimits constructor validation', () => {
    test('strictly validates injected historyResultLimits object structure and bounds', () => {
      // Missing or undefined: valid, remains default null
      expect(() => createSensorsService({ selectedSource: 'server' })).not.toThrow();
      expect(() => createSensorsService({ selectedSource: 'server', historyResultLimits: undefined })).not.toThrow();

      // Null, array, or primitive types
      expect(() => createSensorsService({ selectedSource: 'server', historyResultLimits: null }))
        .toThrow(expect.objectContaining({ code: 'SENSOR_HISTORY_CONFIG_INVALID' }));
      expect(() => createSensorsService({ selectedSource: 'server', historyResultLimits: [] }))
        .toThrow(expect.objectContaining({ code: 'SENSOR_HISTORY_CONFIG_INVALID' }));
      expect(() => createSensorsService({ selectedSource: 'server', historyResultLimits: 'bounded-report' }))
        .toThrow(expect.objectContaining({ code: 'SENSOR_HISTORY_CONFIG_INVALID' }));
      expect(() => createSensorsService({ selectedSource: 'server', historyResultLimits: 512 }))
        .toThrow(expect.objectContaining({ code: 'SENSOR_HISTORY_CONFIG_INVALID' }));
      expect(() => createSensorsService({ selectedSource: 'server', historyResultLimits: true }))
        .toThrow(expect.objectContaining({ code: 'SENSOR_HISTORY_CONFIG_INVALID' }));

      // Invalid mode
      expect(() => createSensorsService({ selectedSource: 'server', historyResultLimits: { mode: 'unlimited', maxProjectedBytes: 1024 } }))
        .toThrow(expect.objectContaining({ code: 'SENSOR_HISTORY_CONFIG_INVALID' }));
      expect(() => createSensorsService({ selectedSource: 'server', historyResultLimits: { mode: 'report', maxProjectedBytes: 1024 } }))
        .toThrow(expect.objectContaining({ code: 'SENSOR_HISTORY_CONFIG_INVALID' }));

      // Invalid maxProjectedBytes: negative, zero, fraction, non-integer, non-numeric
      expect(() => createSensorsService({ selectedSource: 'server', historyResultLimits: { mode: 'bounded-report', maxProjectedBytes: 0 } }))
        .toThrow(expect.objectContaining({ code: 'SENSOR_HISTORY_CONFIG_INVALID' }));
      expect(() => createSensorsService({ selectedSource: 'server', historyResultLimits: { mode: 'bounded-report', maxProjectedBytes: -50 } }))
        .toThrow(expect.objectContaining({ code: 'SENSOR_HISTORY_CONFIG_INVALID' }));
      expect(() => createSensorsService({ selectedSource: 'server', historyResultLimits: { mode: 'bounded-report', maxProjectedBytes: 1024.5 } }))
        .toThrow(expect.objectContaining({ code: 'SENSOR_HISTORY_CONFIG_INVALID' }));
      expect(() => createSensorsService({ selectedSource: 'server', historyResultLimits: { mode: 'bounded-report', maxProjectedBytes: '512MiB' } }))
        .toThrow(expect.objectContaining({ code: 'SENSOR_HISTORY_CONFIG_INVALID' }));
      expect(() => createSensorsService({ selectedSource: 'server', historyResultLimits: { mode: 'bounded-report', maxProjectedBytes: NaN } }))
        .toThrow(expect.objectContaining({ code: 'SENSOR_HISTORY_CONFIG_INVALID' }));
      expect(() => createSensorsService({ selectedSource: 'server', historyResultLimits: { mode: 'bounded-report', maxProjectedBytes: Infinity } }))
        .toThrow(expect.objectContaining({ code: 'SENSOR_HISTORY_CONFIG_INVALID' }));

      // Valid configuration succeeds
      expect(() => createSensorsService({
        selectedSource: 'server',
        historyResultLimits: { mode: 'bounded-report', maxProjectedBytes: DEFAULT_DECODED_LIMIT }
      })).not.toThrow();
    });
  });

  describe('Default external callers 400k event cap enforcement', () => {
    test('rejects acquisition exceeding 400k raw events when historyResultLimits is absent', async () => {
      const TOTAL_EVENTS = 405000;
      async function canonicalPageReader({ cursor, limit = 1000 }) {
        const start = cursor ? cursor.rowid : 0;
        const count = Math.min(limit, TOTAL_EVENTS - start);
        const rows = [];
        for (let i = 1; i <= count; i++) {
          const rowid = start + i;
          rows.push({
            rowid,
            observed_at_utc: new Date(1770000000000 + rowid * 1000).toISOString(),
            event_type: 'reading',
            label: 'temp',
            calibrated_value: 20.0,
            calibrated_unit: 'C'
          });
        }
        const hasMore = (start + count) < TOTAL_EVENTS;
        const last = rows[rows.length - 1];
        return {
          rows,
          nextCursor: hasMore && last ? { observedAtUtc: last.observed_at_utc, rowid: last.rowid } : null
        };
      }

      const service = createSensorsService({
        selectedSource: 'server',
        canonicalPageReader
      });

      await expect(service.fetchAllCanonicalHistory('terra-1', '2026-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z'))
        .rejects.toThrow(expect.objectContaining({ code: 'SENSOR_HISTORY_RESULT_TOO_LARGE' }));
    });
  });

  describe('Trusted report instance bounded acquisition of 840,960 raw events', () => {
    test('accepts complete 365d history of 840,960 raw metric events across 105,120 timestamp groups', async () => {
      const TOTAL_EVENTS = 840960;
      const EVENTS_PER_GROUP = 8;
      const TOTAL_GROUPS = TOTAL_EVENTS / EVENTS_PER_GROUP; // 105,120 groups
      const BASE_TS = Date.parse('2025-01-01T00:00:00.000Z');

      // Plain async reader without mock retention (memory and time efficient)
      async function canonicalPageReader({ cursor, limit = 1000 }) {
        const startEvent = cursor ? cursor.rowid : 0;
        const count = Math.min(limit, TOTAL_EVENTS - startEvent);
        const rows = [];
        for (let i = 1; i <= count; i++) {
          const eventIndex = startEvent + i;
          const groupIndex = Math.floor((eventIndex - 1) / EVENTS_PER_GROUP);
          const probeIndex = Math.floor(((eventIndex - 1) % EVENTS_PER_GROUP) / 2);
          const metricIndex = (eventIndex - 1) % 2;
          const ts = new Date(BASE_TS + groupIndex * 300000).toISOString();
          rows.push({
            rowid: eventIndex,
            observed_at_utc: ts,
            event_type: 'reading',
            terrarium_id: 'terra-1',
            producer_id: `prod-${probeIndex}`,
            label: `probe-${probeIndex}`,
            calibration_revision_id: `cal-${probeIndex}`,
            calibrated_value: metricIndex === 0 ? 23.0 : 60.0,
            calibrated_unit: metricIndex === 0 ? 'C' : '%'
          });
        }
        const hasMore = (startEvent + count) < TOTAL_EVENTS;
        const last = rows[rows.length - 1];
        return {
          rows,
          nextCursor: hasMore && last ? { observedAtUtc: last.observed_at_utc, rowid: last.rowid } : null
        };
      }

      const mockResolver = {
        resolveDescriptor: ({ recordedLabel }) => ({
          series_id: `series-${recordedLabel}`,
          name: `Sensor ${recordedLabel}`,
          purpose: 'climate',
          recorded_label: recordedLabel,
          metadata_status: 'resolved'
        })
      };

      let callbackCounter = 0;
      const capturedCheckpoints = [];
      const onProgress = payload => {
        callbackCounter++;
        if (callbackCounter === 1 || callbackCounter === 200 || callbackCounter === 400 || callbackCounter === 600) {
          capturedCheckpoints.push({ ...payload });
        }
      };

      const service = createSensorsService({
        selectedSource: 'server',
        canonicalPageReader,
        logicalSeriesResolver: mockResolver,
        historyResultLimits: {
          mode: 'bounded-report',
          maxProjectedBytes: DEFAULT_DECODED_LIMIT
        }
      });

      const result = await service.fetchAllCanonicalHistory(
        'terra-1',
        '2025-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z',
        { format: 'v2', onProgress }
      );

      // Returns exact complete 105,120 timestamp groups
      expect(result.rows).toHaveLength(TOTAL_GROUPS);
      expect(result.probe_series).toHaveLength(4);

      // Verify first and last group bounds
      expect(result.rows[0].timestamp).toBe('2025-01-01T00:00:00.000Z');
      expect(result.rows[result.rows.length - 1].timestamp).toBe('2025-12-31T23:55:00.000Z');

      // Verify all 4 probes present in a group with both metric values and valid lineage
      const firstGroupReadings = result.rows[0].readings;
      expect(Object.keys(firstGroupReadings)).toHaveLength(4);
      const probe0 = firstGroupReadings['series-probe-0'];
      expect(probe0.temp_c).toBe(23.0);
      expect(probe0.humidity_pct).toBe(60.0);
      expect(probe0._lineage.temp_c).toMatchObject({
        metric: 'temp_c',
        producer_id: 'prod-0',
        calibration_revision_id: 'cal-0',
        available: true,
        conflict: false
      });
      expect(probe0._lineage.humidity_pct).toMatchObject({
        metric: 'humidity_pct',
        producer_id: 'prod-0',
        calibration_revision_id: 'cal-0',
        available: true,
        conflict: false
      });

      // Verify checkpoint progress updates: captured at least 3 distinct non-terminal checkpoints
      expect(capturedCheckpoints.length).toBeGreaterThanOrEqual(3);
      expect(capturedCheckpoints[0].currentTimestamp).toBe('2025-01-01T10:20:00.000Z');
      expect(capturedCheckpoints[0].rawEventCount).toBe(1000);
      expect(capturedCheckpoints[1].rawEventCount).toBeGreaterThan(1000);
      expect(capturedCheckpoints[2].rawEventCount).toBeGreaterThan(capturedCheckpoints[1].rawEventCount);
      const uniqueTimestamps = new Set(capturedCheckpoints.map(c => c.currentTimestamp));
      expect(uniqueTimestamps.size).toBe(capturedCheckpoints.length);
      for (const cp of capturedCheckpoints) {
        expect(typeof cp.currentTimestamp).toBe('string');
      }
    }, 45000);

    test('rejects acquisition when serialized projected row bytes exceed maxProjectedBytes', async () => {
      // Small overflow fixture test
      async function canonicalPageReader({ limit = 1000 }) {
        const rows = [];
        for (let i = 1; i <= 50; i++) {
          rows.push({
            rowid: i,
            observed_at_utc: new Date(1770000000000 + i * 1000).toISOString(),
            event_type: 'reading',
            label: 'temp',
            calibrated_value: 21.5,
            calibrated_unit: 'C'
          });
        }
        return { rows, nextCursor: null };
      }

      const service = createSensorsService({
        selectedSource: 'server',
        canonicalPageReader,
        historyResultLimits: {
          mode: 'bounded-report',
          maxProjectedBytes: 100 // 50 serialized rows will exceed 100 bytes
        }
      });

      await expect(service.fetchAllCanonicalHistory('terra-1', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z'))
        .rejects.toThrow(expect.objectContaining({ code: 'SENSOR_HISTORY_RESULT_TOO_LARGE' }));
    });

    test.each([
      { policy: 'external compatibility', limits: undefined, expectedResolutions: 3 },
      { policy: 'bounded report', limits: { mode: 'bounded-report', maxProjectedBytes: DEFAULT_DECODED_LIMIT }, expectedResolutions: 1 }
    ])('resolves descriptors across distinct projected pages under $policy', async ({ limits, expectedResolutions }) => {
      const totalEvents = 3000;
      let pageReads = 0;
      async function canonicalPageReader({ cursor, limit }) {
        pageReads++;
        const start = cursor ? cursor.rowid : 0;
        const count = Math.min(limit, totalEvents - start);
        const rows = Array.from({ length: count }, (_, index) => {
          const rowid = start + index + 1;
          return {
            rowid, event_type: 'reading',
            observed_at_utc: new Date(Date.parse('2026-01-01T00:00:00.000Z') + rowid * 1000).toISOString(),
            terrarium_id: 'terra-1', producer_id: 'p-1', label: 'temp',
            calibration_revision_id: 'cal-1', calibrated_value: 20, calibrated_unit: 'C'
          };
        });
        const last = rows.at(-1);
        return {
          rows,
          nextCursor: start + count < totalEvents ? { observedAtUtc: last.observed_at_utc, rowid: last.rowid } : null
        };
      }

      let resolveCount = 0;
      const resolver = {
        resolveDescriptor: () => {
          resolveCount++;
          return { series_id: 's-temp', name: 'Temp', purpose: null, recorded_label: 'temp', metadata_status: 'resolved' };
        }
      };

      const service = createSensorsService({
        selectedSource: 'server',
        canonicalPageReader,
        logicalSeriesResolver: resolver,
        historyResultLimits: limits
      });

      // Every timestamp differs, so three projection calls are required. Timestamp-group
      // lookahead reads cannot make this pass using only a single page-local cache.
      const result = await service.fetchAllCanonicalHistory('terra-1', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', { format: 'v2' });
      expect(result.rows).toHaveLength(totalEvents);
      expect(pageReads).toBeGreaterThan(3);
      expect(resolveCount).toBe(expectedResolutions);
    });
  });
});
