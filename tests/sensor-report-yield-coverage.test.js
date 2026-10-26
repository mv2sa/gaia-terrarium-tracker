'use strict';

const {
  isLightsOnAt,
  splitIntervalsByBoundaries,
  splitIntervalsByBoundariesAsync,
  computeWarmOpportunityEvidence,
  computeWarmOpportunityEvidenceAsync,
  getTemperatureBandKey,
  normalizeMainLightsSchedule,
  expandMainLightsSchedule,
  findSubIntervalsInRange
} = require('../lib/sensor-report-daily-evidence');

const {
  buildCoverageGapProvenanceAsync,
  parseMetricRows,
  parseMetricRowsAsync,
  scopeSamplesToWindow,
  scopeSamplesToWindowAsync,
  extractMetricRows,
  extractMetricRowsAsync,
  buildMetricIntervals,
  buildMetricIntervalsAsync,
  buildMetricSeries,
  buildMetricSeriesAsync,
  availableMetricDurationAsync,
  deduplicateAndFilterSamples,
  formatExclusionAndGapMarkdown
} = require('../lib/sensor-report-series');

describe('Sensor Report Yield & Defensive Branch Coverage', () => {
  describe('sensor-report-daily-evidence branches', () => {
    test('isLightsOnAt binary search branches with snake_case and camelCase interval properties', () => {
      // Default intervals argument (line 214)
      expect(isLightsOnAt(1500)).toBe(false);

      // <= 4 intervals with snake_case and camelCase (lines 218-219)
      expect(isLightsOnAt(1500, [{ start_ms: 1000, end_ms: 2000 }])).toBe(true);
      expect(isLightsOnAt(1500, [{ startMs: 1000, endMs: 2000 }])).toBe(true);
      expect(isLightsOnAt(2500, [{ start_ms: 1000, end_ms: 2000 }])).toBe(false);
      expect(isLightsOnAt(2500, [{ startMs: 1000, endMs: 2000 }])).toBe(false);

      // Binary search triggers when intervals.length > 4
      const intervalsSnake = [
        { start_ms: 1000, end_ms: 2000 },
        { start_ms: 3000, end_ms: 4000 },
        { start_ms: 5000, end_ms: 6000 },
        { start_ms: 7000, end_ms: 8000 },
        { start_ms: 9000, end_ms: 10000 }
      ];
      expect(isLightsOnAt(3500, intervalsSnake)).toBe(true);
      expect(isLightsOnAt(2500, intervalsSnake)).toBe(false);
      expect(isLightsOnAt(500, intervalsSnake)).toBe(false);
      expect(isLightsOnAt(11000, intervalsSnake)).toBe(false);

      const intervalsCamel = [
        { startMs: 1000, endMs: 2000 },
        { startMs: 3000, endMs: 4000 },
        { startMs: 5000, endMs: 6000 },
        { startMs: 7000, endMs: 8000 },
        { startMs: 9000, endMs: 10000 }
      ];
      expect(isLightsOnAt(3500, intervalsCamel)).toBe(true);
      expect(isLightsOnAt(2500, intervalsCamel)).toBe(false);
    });

    test('splitIntervalsByBoundaries and splitIntervalsByBoundariesAsync default and multi-batch branches', async () => {
      // Default parameters (lines 348-350, 396)
      expect(splitIntervalsByBoundaries()).toEqual([]);

      // Non-array supportedIntervals
      expect(splitIntervalsByBoundaries({ supportedIntervals: null })).toEqual([]);

      // Multi-batch sync splitIntervalsByBoundaries
      const intervals = [
        { startMs: 1000, endMs: 2000, value: 20 },
        { startMs: 3000, endMs: 4000, value: 21 }
      ];
      const splitResult = splitIntervalsByBoundaries({
        supportedIntervals: intervals,
        batchSize: 1,
        timezone: 'UTC'
      });
      expect(splitResult.length).toBeGreaterThan(0);

      // splitIntervalsByBoundariesAsync with yieldFn
      let splitYields = 0;
      const asyncSplit = await splitIntervalsByBoundariesAsync({
        supportedIntervals: intervals,
        batchSize: 1,
        timezone: 'UTC',
        yieldEventLoop: async () => { splitYields++; }
      });
      expect(asyncSplit).toEqual(splitResult);
      expect(splitYields).toBeGreaterThan(0);
    });

    test('computeWarmOpportunityEvidence non-overlapping subInterval filter branch', () => {
      // SubInterval that does not overlap with the scheduled day window (line 589)
      const dayIntervals = [
        { start_ms: Date.parse('2026-08-20T08:00:00Z'), end_ms: Date.parse('2026-08-20T20:00:00Z') }
      ];
      const subIntervals = [
        {
          startMs: Date.parse('2026-08-20T10:00:00Z'),
          endMs: Date.parse('2026-08-20T12:00:00Z'),
          value: 26.0
        },
        {
          startMs: Date.parse('2026-08-20T06:00:00Z'),
          endMs: Date.parse('2026-08-20T07:00:00Z'),
          value: 25.0
        }
      ];
      const res = computeWarmOpportunityEvidence({
        window: {
          mode: 'selected_period',
          start_ms: Date.parse('2026-08-20T00:00:00Z'),
          end_ms: Date.parse('2026-08-21T00:00:00Z')
        },
        dayIntervals,
        subIntervals,
        scheduleAvailable: true,
        durationAvailable: true,
        timezone: 'UTC'
      });
      expect(res.available).toBe(true);
      expect(res.periods[0].has_covered_data).toBe(true);
    });

    test('computeWarmOpportunityEvidence default and yield branches', async () => {
      // Default parameter on computeWarmOpportunityEvidence (line 625)
      expect(computeWarmOpportunityEvidence()).toBeUndefined();

      // Default parameter on computeWarmOpportunityEvidenceAsync (line 714)
      await expect(computeWarmOpportunityEvidenceAsync()).resolves.toBeUndefined();

      // computeWarmOpportunityEvidenceAsync with yield and without yield
      const validOptions = {
        window: { mode: 'selected_period', start_ms: 1000, end_ms: 86400000 + 1000 },
        scheduleAvailable: true,
        durationAvailable: true,
        dayIntervals: [{ start_ms: 10000, end_ms: 20000 }],
        subIntervals: [{ startMs: 12000, endMs: 18000, value: 26 }],
        timezone: 'UTC'
      };

      // Without yieldFn (line 720 false arm)
      const resNoYield = await computeWarmOpportunityEvidenceAsync(validOptions);
      expect(resNoYield.available).toBe(true);

      // With yieldFn (line 720 true arm)
      let warmYields = 0;
      const resWithYield = await computeWarmOpportunityEvidenceAsync({
        ...validOptions,
        yieldFn: async () => { warmYields++; },
        batchSize: 1
      });
      expect(resWithYield.available).toBe(true);
      expect(warmYields).toBeGreaterThan(0);
    });

    test('schedule parsing, band keys, and overnight expansion branches', async () => {
      // getTemperatureBandKey gt_29 (line 431)
      expect(getTemperatureBandKey(30.5)).toBe('gt_29');

      // normalizeMainLightsSchedule with nested schedules.main_lights (line 139)
      const nestedSched = normalizeMainLightsSchedule({
        schedules: {
          main_lights: [{ start_time: '08:00', end_time: '20:00' }]
        }
      });
      expect(nestedSched.available).toBe(true);

      // Action ON without end/duration followed by action OFF (lines 159-160, 164)
      const onOffSched = normalizeMainLightsSchedule([
        { action: 'ON', start_time: '08:00' },
        { action: 'OFF', start_time: '20:00' }
      ]);
      expect(onOffSched.available).toBe(true);
      expect(onOffSched.entries[0].startMinutes).toBe(480);
      expect(onOffSched.entries[0].endMinutes).toBe(1200);

      // Overnight schedule where startMinutes >= endMinutes (lines 303-304)
      const overnightExpanded = expandMainLightsSchedule({
        schedule: [{ start_time: '20:00', end_time: '08:00' }],
        startMs: Date.parse('2026-08-20T00:00:00Z'),
        endMs: Date.parse('2026-08-22T00:00:00Z'),
        timezone: 'UTC'
      });
      expect(overnightExpanded.available).toBe(true);
      expect(overnightExpanded.intervals.length).toBeGreaterThan(0);

      // Inverted schedule timestamps (line 269 : null)
      const invertedTimes = expandMainLightsSchedule({
        schedule: [{ start_ms: 2000, end_ms: 1000 }],
        startMs: 500,
        endMs: 3000,
        timezone: 'UTC'
      });
      expect(invertedTimes.intervals).toEqual([]);

      // findSubIntervalsInRange empty and null checks (line 540)
      expect(findSubIntervalsInRange([], 1000, 2000)).toEqual([]);
      expect(findSubIntervalsInRange(null, 1000, 2000)).toEqual([]);

      // splitIntervalsByBoundariesAsync with no arguments (line 403)
      await expect(splitIntervalsByBoundariesAsync()).resolves.toEqual([]);
    });

    test('computeWarmOpportunityEvidence zero covered count branches', () => {
      // Zero covered count (lines 672, 680)
      const zeroCoveredRes = computeWarmOpportunityEvidence({
        window: {
          mode: 'selected_period',
          start_ms: Date.parse('2026-08-20T00:00:00Z'),
          end_ms: Date.parse('2026-08-21T00:00:00Z')
        },
        scheduleAvailable: true,
        durationAvailable: true,
        dayIntervals: [{ start_ms: Date.parse('2026-08-20T08:00:00Z'), end_ms: Date.parse('2026-08-20T20:00:00Z') }],
        subIntervals: [],
        timezone: 'UTC'
      });
      expect(zeroCoveredRes.available).toBe(true);
      expect(zeroCoveredRes.covered_dates).toBe(0);
      expect(zeroCoveredRes.median_coverage_pct).toBeNull();
      expect(zeroCoveredRes.median_hours_ge_24).toBeNull();
    });
  });

  describe('sensor-report-series branches', () => {
    test('deduplicateAndFilterSamples identical value duplicates branch', () => {
      // Duplicate events with identical value (lines 479-482)
      const dedupRes = deduplicateAndFilterSamples([
        { tsMs: 1000, tsIso: '2026-08-20T10:00:00.000Z', value: 22.5 },
        { tsMs: 1000, tsIso: '2026-08-20T10:00:00.000Z', value: 22.5 }
      ]);
      expect(dedupRes.samples).toHaveLength(1);
      expect(dedupRes.duplicateCount).toBe(1);
      expect(dedupRes.duplicateEvents).toHaveLength(1);
    });
    test('buildCoverageGapProvenanceAsync cached, array, object, null, and batch yield branches', async () => {
      const window = {
        start_ms: Date.parse('2026-08-20T00:00:00Z'),
        end_ms: Date.parse('2026-08-20T23:59:59Z')
      };

      // 1. History as null (exercises line 211 false arm)
      await expect(buildCoverageGapProvenanceAsync(null, window)).resolves.toEqual([]);

      // 2. History as raw array (exercises line 201 array arm)
      const arrayHistory = [
        { timestamp: '2026-08-20T10:00:00Z', instrumentation_gap: { reason: 'wifi_drop' } },
        { timestamp: '2026-08-20T10:01:00Z' }
      ];
      let arrayYields = 0;
      const arrayRes = await buildCoverageGapProvenanceAsync(arrayHistory, window, {
        batchSize: 1,
        yieldFn: async () => { arrayYields++; }
      });
      expect(arrayRes).toHaveLength(1);
      expect(arrayYields).toBeGreaterThan(0);

      // 3. Cached _gapRows on history object
      const cachedHistory = {
        _gapRows: [{ timestamp: '2026-08-20T10:00:00Z', instrumentation_gap: { reason: 'wifi_drop' } }]
      };
      const cachedRes = await buildCoverageGapProvenanceAsync(cachedHistory, window);
      expect(cachedRes).toHaveLength(1);

      // 4. Default options and function options (lines 261-262)
      const objHistory = {
        rows: [{ timestamp: '2026-08-20T10:00:00Z', instrumentation_gap: { reason: 'wifi_drop' } }]
      };
      await expect(buildCoverageGapProvenanceAsync(objHistory, window)).resolves.toHaveLength(1);

      // Default batchSize when yieldEventLoop is undefined (line 197)
      await expect(buildCoverageGapProvenanceAsync(objHistory, window, { yieldEventLoop: undefined })).resolves.toHaveLength(1);

      let fnYields = 0;
      await expect(buildCoverageGapProvenanceAsync(objHistory, window, async () => { fnYields++; })).resolves.toHaveLength(1);
    });

    test('parseMetricRows boundary yields and parseMetricRows default parameters', async () => {
      // parseMetricRows and parseMetricRowsAsync default args (lines 287, 356, 363)
      expect(parseMetricRows().records).toEqual([]);
      await expect(parseMetricRowsAsync()).resolves.toMatchObject({ records: [] });

      // Boundary yields for invalid row, missing reading, non-finite value, out-of-range humidity (lines 300, 322, 333, 343)
      const edgeRows = [
        null, // line 300
        { timestamp: '2026-08-20T10:00:00Z', readings: {} }, // line 322 (missing reading for s1)
        { timestamp: '2026-08-20T10:01:00Z', readings: { s1: { humidity_pct: NaN } } }, // line 333
        { timestamp: '2026-08-20T10:02:00Z', readings: { s1: { humidity_pct: 200 } } } // line 343
      ];
      const parsedEdge = parseMetricRows({
        history: { rows: edgeRows },
        seriesId: 's1',
        metric: 'humidity_pct',
        batchSize: 1
      });
      expect(parsedEdge.excludedEvents.length).toBeGreaterThan(0);

      // Multi-row sync parseMetricRows while loop (line 359)
      const multiHistory = {
        rows: [
          { timestamp: '2026-08-20T10:00:00Z', readings: { s1: { temp_c: 20 } } },
          { timestamp: '2026-08-20T10:01:00Z', readings: { s1: { temp_c: 21 } } }
        ]
      };
      const parsedMulti = parseMetricRows({ history: multiHistory, seriesId: 's1', metric: 'temp_c', batchSize: 1 });
      expect(parsedMulti.records).toHaveLength(2);
    });

    test('scopeSamplesToWindowAsync default options and scopeSamplesToWindow multi-batch', async () => {
      const parsed = {
        records: [
          { tsMs: 1000, value: 20 },
          { tsMs: 2000, value: 21 }
        ],
        excludedEvents: []
      };
      const window = { start_ms: 500, end_ms: 2500 };

      // Default options (line 447)
      const asyncScoped = await scopeSamplesToWindowAsync(parsed, window);
      expect(asyncScoped.inRecords).toHaveLength(2);

      // Sync scopeSamplesToWindow multi-batch while loop
      const syncScoped = scopeSamplesToWindow(parsed, window);
      expect(syncScoped.inRecords).toHaveLength(2);
    });

    test('extractMetricRows and extractMetricRowsAsync with null window and predecessor/successor groups', async () => {
      const history = {
        rows: [
          { timestamp: '2026-08-20T08:00:00Z', readings: { s1: { temp_c: 19 } } },
          { timestamp: '2026-08-20T10:00:00Z', readings: { s1: { temp_c: 22 } } },
          { timestamp: '2026-08-20T12:00:00Z', readings: { s1: { temp_c: 25 } } }
        ]
      };

      // extractMetricRows with window: null
      const syncNullWin = extractMetricRows({
        history,
        seriesId: 's1',
        metric: 'temp_c',
        window: null
      });
      expect(syncNullWin.samples).toHaveLength(3);

      // extractMetricRowsAsync with window: null
      const asyncNullWin = await extractMetricRowsAsync({
        history,
        seriesId: 's1',
        metric: 'temp_c',
        window: null
      });
      expect(asyncNullWin.samples).toHaveLength(3);

      // extractMetricRowsAsync with bounded window having predecessor and successor
      const windowWithBounds = {
        start_ms: Date.parse('2026-08-20T09:00:00Z'),
        end_ms: Date.parse('2026-08-20T11:00:00Z'),
        is_rolling: false
      };
      const boundedRes = await extractMetricRowsAsync({
        history,
        seriesId: 's1',
        metric: 'temp_c',
        window: windowWithBounds
      });
      expect(boundedRes.samples).toHaveLength(1);
      expect(boundedRes.predecessor).toBeDefined();
      expect(boundedRes.successor).toBeDefined();

      // Conflicting predecessor and successor groups where all samples are dropped (lines 659, 662)
      const conflictHistory = {
        rows: [
          { timestamp: '2026-08-20T08:00:00Z', readings: { s1: { temp_c: 20 } } },
          { timestamp: '2026-08-20T08:00:00Z', readings: { s1: { temp_c: 21 } } },
          { timestamp: '2026-08-20T10:00:00Z', readings: { s1: { temp_c: 22 } } },
          { timestamp: '2026-08-20T12:00:00Z', readings: { s1: { temp_c: 25 } } },
          { timestamp: '2026-08-20T12:00:00Z', readings: { s1: { temp_c: 26 } } }
        ]
      };
      const conflictRes = await extractMetricRowsAsync({
        history: conflictHistory,
        seriesId: 's1',
        metric: 'temp_c',
        window: windowWithBounds
      });
      expect(conflictRes.samples).toHaveLength(1);
      expect(conflictRes.predecessor).toBeNull();
      expect(conflictRes.successor).toBeNull();
    });

    test('buildMetricIntervals array and set barrier permutations', () => {
      const samples = [
        { tsMs: 1000, value: 20 },
        { tsMs: 2000, value: 21 },
        { tsMs: 3000, value: 22 }
      ];

      // Empty array (line 724)
      const resEmptyArr = buildMetricIntervals({
        samples,
        cadenceMs: 2000,
        barrierTimestamps: [],
        windowStartMs: 500,
        windowEndMs: 3500
      });
      expect(resEmptyArr.supportedIntervals.length).toBe(2);

      // Multi-element array with comparator (lines 724, 735)
      const resMultiArr = buildMetricIntervals({
        samples,
        cadenceMs: 2000,
        barrierTimestamps: [2500, 1500],
        windowStartMs: 500,
        windowEndMs: 3500
      });
      expect(resMultiArr.internalGaps.length).toBe(2);

      // Set and empty Set barriers (lines 735, 736)
      const resSet = buildMetricIntervals({
        samples,
        cadenceMs: 2000,
        barrierTimestamps: new Set([1500]),
        windowStartMs: 500,
        windowEndMs: 3500
      });
      expect(resSet.internalGaps.length).toBe(1);

      const resEmptySet = buildMetricIntervals({
        samples,
        cadenceMs: 2000,
        barrierTimestamps: new Set([]),
        windowStartMs: 500,
        windowEndMs: 3500
      });
      expect(resEmptySet.supportedIntervals.length).toBe(2);

      // Null barrier
      const resNull = buildMetricIntervals({
        samples,
        cadenceMs: 2000,
        barrierTimestamps: null,
        windowStartMs: 500,
        windowEndMs: 3500
      });
      expect(resNull.supportedIntervals.length).toBe(2);
    });

    test('formatExclusionAndGapMarkdown exclusion count zero and non-zero branches', () => {
      const md = formatExclusionAndGapMarkdown({
        series: [
          {
            name: 'P1',
            metrics: {
              temp_c: {
                hygiene: {
                  exclusion_details: {
                    by_reason: {
                      heater_active: { count: 1, reason: 'heater_active', first_at: '2026-08-20T10:00:00Z', last_at: '2026-08-20T10:00:00Z', description: 'Sensor heater active' },
                      duplicate: { count: 0, reason: 'duplicate' }
                    }
                  }
                }
              }
            }
          }
        ]
      });
      expect(md).toContain('Reading exclusions:');
      expect(md).toContain('heater_active');
      expect(md).not.toContain('`duplicate`:');
    });

    test('buildMetricSeries and buildMetricSeriesAsync cadence available and unavailable branches', async () => {
      // 1. Cadence available (needs >= 4 samples for >= 3 intervals)
      const goodHistory = {
        rows: [
          { timestamp: '2026-08-20T10:00:00Z', readings: { s1: { temp_c: 20 } } },
          { timestamp: '2026-08-20T10:05:00Z', readings: { s1: { temp_c: 21 } } },
          { timestamp: '2026-08-20T10:10:00Z', readings: { s1: { temp_c: 22 } } },
          { timestamp: '2026-08-20T10:15:00Z', readings: { s1: { temp_c: 23 } } }
        ]
      };
      const window = {
        start_ms: Date.parse('2026-08-20T09:00:00Z'),
        end_ms: Date.parse('2026-08-20T11:00:00Z')
      };

      const syncGood = buildMetricSeries({
        history: goodHistory,
        seriesId: 's1',
        metric: 'temp_c',
        window
      });
      expect(syncGood.cadence.available).toBe(true);
      expect(Array.isArray(syncGood.supportedIntervals)).toBe(true);

      const asyncGood = await buildMetricSeriesAsync({
        history: goodHistory,
        seriesId: 's1',
        metric: 'temp_c',
        window
      });
      expect(asyncGood.cadence.available).toBe(true);
      expect(Array.isArray(asyncGood.supportedIntervals)).toBe(true);

      // 2. Cadence unavailable (insufficient intervals)
      const sparseHistory = {
        rows: [{ timestamp: '2026-08-20T10:00:00Z', readings: { s1: { temp_c: 20 } } }]
      };
      const syncSparse = buildMetricSeries({
        history: sparseHistory,
        seriesId: 's1',
        metric: 'temp_c',
        window
      });
      expect(syncSparse.cadence.available).toBe(false);
      expect(Array.isArray(syncSparse.supportedIntervals)).toBe(true);
      expect(syncSparse.supportedIntervals.length).toBe(0);

      const asyncSparse = await buildMetricSeriesAsync({
        history: sparseHistory,
        seriesId: 's1',
        metric: 'temp_c',
        window
      });
      expect(asyncSparse.cadence.available).toBe(false);
      expect(Array.isArray(asyncSparse.supportedIntervals)).toBe(true);
      expect(asyncSparse.supportedIntervals.length).toBe(0);

      // 3. availableMetricDurationAsync with knownDurationMs === 0 (null coverage_pct)
      const zeroDur = await availableMetricDurationAsync({
        samples: [],
        predecessor: null,
        successor: null,
        barrierTimestamps: new Set(),
        cadence: { available: true, cadence_ms: 60000 },
        window: { start_ms: 1000, end_ms: 5000 },
        dayIntervals: [],
        timezone: 'UTC'
      });
      expect(zeroDur.duration.known_duration_ms).toBe(0);
      expect(zeroDur.duration.coverage_pct).toBeNull();
    });
  });
});
