'use strict';

const {
  evaluateLineageContinuity,
  countContributingSamples,
  buildComparisonRow,
  resolveSeriesData,
  resolveSeriesDataAsync,
  buildClimateComparisonsContainer,
  buildClimateComparisonsContainerAsync,
  buildReferenceComparisonsContainer,
  buildReferenceComparisonsContainerAsync
} = require('../lib/report-changes-climate');
const { buildReportChanges, buildReportChangesAsync } = require('../lib/report-changes');

describe('report-changes-climate module', () => {
  const period = {
    startMs: Date.parse('2026-10-01T00:00:00.000Z'),
    endMs: Date.parse('2026-10-08T00:00:00.000Z'),
    timezone: 'Etc/UTC'
  };

  describe('countContributingSamples', () => {
    test('counts day samples and carried over interval sample', () => {
      const prepared = {
        supportedIntervals: [
          { startMs: period.startMs - 5000, endMs: period.startMs + 500, value: 20 },
          { startMs: period.startMs + 1000, endMs: period.startMs + 1500, value: 21 },
          { startMs: period.startMs + 2000, endMs: period.startMs + 3000, value: 22 }
        ]
      };
      const bounds = { startMs: period.startMs, endMs: period.startMs + 86400000 };
      const samples = [
        { tsMs: period.startMs - 5000 },
        { tsMs: period.startMs + 1000 },
        { tsMs: period.startMs + 2000 }
      ];

      expect(countContributingSamples(prepared, bounds, samples)).toBe(3);
      expect(countContributingSamples(prepared, bounds, [])).toBe(0);
      expect(countContributingSamples({ supportedIntervals: [] }, bounds, samples)).toBe(0);
    });
  });

  describe('evaluateLineageContinuity', () => {
    test('returns series_continuity_unavailable if lineageData is missing or empty', () => {
      expect(evaluateLineageContinuity(null)).toBe('series_continuity_unavailable');
      expect(evaluateLineageContinuity({})).toBe('series_continuity_unavailable');
      expect(evaluateLineageContinuity({ entries: [] })).toBe('series_continuity_unavailable');
    });

    test('returns series_continuity_unavailable if unlineagedCount > 0 or entry unavailable/conflict', () => {
      const unlineaged = {
        entries: [{ tsMs: period.startMs + 1000, producer_id: 'p1', calibration_revision_id: 'c1', available: true, conflict: false }],
        unlineagedCount: 1
      };
      expect(evaluateLineageContinuity(unlineaged)).toBe('series_continuity_unavailable');

      const conflictData = {
        entries: [{ tsMs: period.startMs + 1000, producer_id: 'p1', calibration_revision_id: 'c1', available: true, conflict: true }],
        unlineagedCount: 0
      };
      expect(evaluateLineageContinuity(conflictData)).toBe('series_continuity_unavailable');

      const missingCalib = {
        entries: [{ tsMs: period.startMs + 1000, producer_id: 'p1', calibration_revision_id: '', available: true, conflict: false }],
        unlineagedCount: 0
      };
      expect(evaluateLineageContinuity(missingCalib)).toBe('series_continuity_unavailable');
    });

    test('returns series_changed when producer_id or calibration_revision_id changes', () => {
      const changedProd = {
        entries: [
          { tsMs: period.startMs + 1000, producer_id: 'p1', calibration_revision_id: 'c1', available: true, conflict: false },
          { tsMs: period.startMs + 2000, producer_id: 'p2', calibration_revision_id: 'c1', available: true, conflict: false }
        ],
        unlineagedCount: 0
      };
      expect(evaluateLineageContinuity(changedProd)).toBe('series_changed');

      const changedCalib = {
        entries: [
          { tsMs: period.startMs + 1000, producer_id: 'p1', calibration_revision_id: 'c1', available: true, conflict: false },
          { tsMs: period.startMs + 2000, producer_id: 'p1', calibration_revision_id: 'c2', available: true, conflict: false }
        ],
        unlineagedCount: 0
      };
      expect(evaluateLineageContinuity(changedCalib)).toBe('series_changed');
    });

    test('returns continuous when all entries match identical producer and calibration', () => {
      const continuous = {
        entries: [
          { tsMs: period.startMs + 1000, producer_id: 'p1', calibration_revision_id: 'c1', available: true, conflict: false },
          { tsMs: period.startMs + 2000, producer_id: 'p1', calibration_revision_id: 'c1', available: true, conflict: false }
        ],
        unlineagedCount: 0
      };
      expect(evaluateLineageContinuity(continuous)).toBe('continuous');
    });

    test('supports array of raw entry objects without daySamples and array of endpoints', () => {
      const rawEntries = [
        null,
        'non-object',
        { tsMs: period.startMs + 1000, producer_id: 'p1', calibration_revision_id: 'c1', available: true, conflict: false },
        { tsMs: period.startMs + 2000, producer_id: 'p1', calibration_revision_id: 'c1', available: true, conflict: false }
      ];
      expect(evaluateLineageContinuity(rawEntries)).toBe('continuous');

      const endpoints = [
        {
          daySamples: [
            { tsMs: period.startMs + 1000, lineage: { producer_id: 'p1', calibration_revision_id: 'c1' } },
            { tsMs: period.startMs + 2000, lineage: { producer_id: 'p1', calibration_revision_id: 'c1' } }
          ]
        }
      ];
      expect(evaluateLineageContinuity(endpoints)).toBe('continuous');

      const endpointsUnlineaged = [
        {
          daySamples: [
            { tsMs: period.startMs + 1000, lineage: null },
            { tsMs: period.startMs + 2000, lineage: { producer_id: 'p1' } }
          ]
        }
      ];
      expect(evaluateLineageContinuity(endpointsUnlineaged)).toBe('series_continuity_unavailable');
    });

    test('uses preceding sample if no relevant entries fall inside startMs', () => {
      const lineageData = {
        entries: [
          { tsMs: period.startMs - 5000, producer_id: 'p1', calibration_revision_id: 'c1', available: true, conflict: false }
        ],
        unlineagedCount: 0
      };
      const firstBounds = { startMs: period.startMs };
      const lastBounds = { endMs: period.startMs + 86400000 };
      expect(evaluateLineageContinuity(lineageData, firstBounds, lastBounds)).toBe('continuous');
    });

    test('returns series_continuity_unavailable if no entries exist in range and no preceding entry', () => {
      const lineageData = {
        entries: [
          { tsMs: period.endMs + 10000, producer_id: 'p1', calibration_revision_id: 'c1', available: true, conflict: false }
        ],
        unlineagedCount: 0
      };
      const firstBounds = { startMs: period.startMs };
      const lastBounds = { endMs: period.endMs };
      expect(evaluateLineageContinuity(lineageData, firstBounds, lastBounds)).toBe('series_continuity_unavailable');
    });
  });

  describe('buildComparisonRow', () => {
    const descriptor = { series_id: 'series-upper', name: 'Upper Canopy' };

    test('returns unavailable if seriesData is missing or cadence is unavailable', () => {
      const row1 = buildComparisonRow({ descriptor, metric: 'temp_c', seriesData: null, period });
      expect(row1.status).toBe('unavailable');
      expect(row1.reason).toBe('no_metric_series');

      const row2 = buildComparisonRow({ descriptor, metric: 'temp_c', seriesData: { cadence: { available: false } }, period });
      expect(row2.status).toBe('unavailable');
      expect(row2.reason).toBe('cadence_unavailable');
    });

    test('uses descriptor.recorded_label or series_id if name is missing', () => {
      const row = buildComparisonRow({
        descriptor: { series_id: 'only-id' },
        metric: 'humidity_pct',
        seriesData: null,
        period
      });
      expect(row.name).toBe('only-id');
      expect(row.unit).toBe('%RH');
      expect(row.delta_unit).toBe('percentage_points');
    });

    test('handles empty period startMs/endMs and missing seriesData.samples', () => {
      const row = buildComparisonRow({
        descriptor: { series_id: 's1', recorded_label: 'rec-lbl' },
        metric: 'temp_c',
        seriesData: { cadence: { available: true, cadence_ms: 1000 }, supportedIntervals: [], samples: null },
        period: {}
      });
      expect(row.name).toBe('rec-lbl');
      expect(row.expected_complete_dates).toBe(0);
      expect(row.comparable_complete_dates).toBe(0);
    });

    test('handles series_changed and series_continuity_unavailable in buildComparisonRow', () => {
      const startMs = period.startMs;
      const day2Start = startMs + 86400000;

      // Changed
      const seriesDataChanged = {
        cadence: { available: true, cadence_ms: 60000 },
        supportedIntervals: [
          { startMs: startMs + 1000, endMs: startMs + 5000, value: 24 },
          { startMs: day2Start + 1000, endMs: day2Start + 5000, value: 26 }
        ],
        samples: [{ tsMs: startMs + 1000, value: 24 }, { tsMs: day2Start + 1000, value: 26 }],
        _lineage: {
          entries: [
            { tsMs: startMs + 1000, producer_id: 'p1', calibration_revision_id: 'c1', available: true, conflict: false },
            { tsMs: day2Start + 1000, producer_id: 'p2', calibration_revision_id: 'c1', available: true, conflict: false }
          ],
          unlineagedCount: 0
        }
      };

      const rowChanged = buildComparisonRow({ descriptor, metric: 'temp_c', seriesData: seriesDataChanged, period });
      expect(rowChanged.status).toBe('unavailable');
      expect(rowChanged.continuity).toBe('series_changed');
      expect(rowChanged.reason).toBe('series_changed');

      // Continuity unavailable
      const seriesDataUnavail = {
        cadence: { available: true, cadence_ms: 60000 },
        supportedIntervals: [
          { startMs: startMs + 1000, endMs: startMs + 5000, value: 24 },
          { startMs: day2Start + 1000, endMs: day2Start + 5000, value: 26 }
        ],
        samples: [{ tsMs: startMs + 1000, value: 24 }, { tsMs: day2Start + 1000, value: 26 }],
        _lineage: {
          entries: [
            { tsMs: startMs + 1000, producer_id: 'p1', calibration_revision_id: 'c1', available: false, conflict: false }
          ],
          unlineagedCount: 1
        }
      };

      const rowUnavail = buildComparisonRow({ descriptor, metric: 'temp_c', seriesData: seriesDataUnavail, period });
      expect(rowUnavail.status).toBe('unavailable');
      expect(rowUnavail.continuity).toBe('series_continuity_unavailable');
      expect(rowUnavail.reason).toBe('series_continuity_unavailable');
    });

    test('falls back to samples with lineage if _lineage is not on seriesData', () => {
      const startMs = period.startMs;
      const day2Start = startMs + 86400000;

      const seriesData = {
        cadence: { available: true, cadence_ms: 60000 },
        supportedIntervals: [
          { startMs: startMs + 1000, endMs: startMs + 5000, value: 24 },
          { startMs: day2Start + 1000, endMs: day2Start + 5000, value: 26 }
        ],
        samples: [
          { tsMs: startMs + 1000, value: 24, lineage: { producer_id: 'p1', calibration_revision_id: 'c1' } },
          { tsMs: day2Start + 1000, value: 26, lineage: { producer_id: 'p1', calibration_revision_id: 'c1' } }
        ]
      };

      const row = buildComparisonRow({ descriptor, metric: 'temp_c', seriesData, period });
      expect(row.status).toBe('available');
      expect(row.continuity).toBe('continuous');
      expect(row.delta).toBe(2);
    });

    test('partial start date: bounds.startMs < startMs excluded from completeDates', () => {
      const partialPeriod = {
        startMs: Date.parse('2026-10-01T12:00:00.000Z'),
        endMs: Date.parse('2026-10-04T00:00:00.000Z'),
        timezone: 'Etc/UTC'
      };
      const seriesData = {
        cadence: { available: true, cadence_ms: 60000 },
        supportedIntervals: [],
        samples: []
      };
      const row = buildComparisonRow({ descriptor, metric: 'temp_c', seriesData, period: partialPeriod });
      expect(row.expected_complete_dates).toBe(2);
    });

    test('returns unavailable with single endpoint if comparableCompleteDates < 2 and 1 qualifying window', () => {
      const startMs = period.startMs;
      const seriesDataOneDay = {
        cadence: { available: true, cadence_ms: 60000 },
        supportedIntervals: [
          { startMs: startMs + 1000, endMs: startMs + 5000, value: 20 }
        ],
        samples: [{ tsMs: startMs + 1000, value: 20 }],
        _lineage: {
          entries: [
            { tsMs: startMs + 1000, producer_id: 'p1', calibration_revision_id: 'c1', available: true, conflict: false }
          ],
          unlineagedCount: 0
        }
      };

      const row = buildComparisonRow({ descriptor, metric: 'temp_c', seriesData: seriesDataOneDay, period });
      expect(row.status).toBe('unavailable');
      expect(row.reason).toBe('insufficient_qualifying_dates');
      expect(row.comparable_complete_dates).toBe(1);
      expect(row.supported_window_count).toBe(1);
      expect(row.comparison_basis).toBe('limited_windows');
      expect(row.coverage_limited).toBe(true);
      expect(row.limitations).toContain('limited_temporal_coverage');
      expect(row.from).toMatchObject({
        date: '2026-10-01',
        value: 20,
        partial_date: false,
        start_ms: startMs,
        end_ms: startMs + 86400000
      });
      expect(row.to).toBeNull();
      expect(row.delta).toBeNull();
    });

    test('returns unavailable with null endpoints if 0 qualifying windows exist', () => {
      const seriesDataEmpty = {
        cadence: { available: true, cadence_ms: 60000 },
        supportedIntervals: [],
        samples: []
      };

      const row = buildComparisonRow({ descriptor, metric: 'temp_c', seriesData: seriesDataEmpty, period });
      expect(row.status).toBe('unavailable');
      expect(row.reason).toBe('insufficient_qualifying_dates');
      expect(row.comparable_complete_dates).toBe(0);
      expect(row.supported_window_count).toBe(0);
      expect(row.comparison_basis).toBe('limited_windows');
      expect(row.coverage_limited).toBe(true);
      expect(row.from).toBeNull();
      expect(row.to).toBeNull();
      expect(row.delta).toBeNull();
    });

    test('computes valid delta and endpoints when continuity is continuous', () => {
      const startMs = period.startMs;
      const day2Start = startMs + 86400000;

      const seriesData = {
        cadence: { available: true, cadence_ms: 60000 },
        supportedIntervals: [
          { startMs: startMs + 1000, endMs: startMs + 5000, value: 20 },
          { startMs: day2Start + 1000, endMs: day2Start + 5000, value: 22 }
        ],
        samples: [
          { tsMs: startMs + 1000, value: 20 },
          { tsMs: day2Start + 1000, value: 22 }
        ],
        _lineage: {
          entries: [
            { tsMs: startMs + 1000, producer_id: 'p1', calibration_revision_id: 'c1', available: true, conflict: false },
            { tsMs: day2Start + 1000, producer_id: 'p1', calibration_revision_id: 'c1', available: true, conflict: false }
          ],
          unlineagedCount: 0
        }
      };

      const row = buildComparisonRow({ descriptor, metric: 'temp_c', seriesData, period });
      expect(row.status).toBe('available');
      expect(row.reason).toBeNull();
      expect(row.continuity).toBe('continuous');
      expect(row.delta).toBe(2);
      expect(row.from.date).toBe('2026-10-01');
      expect(row.from.value).toBe(20);
      expect(row.to.date).toBe('2026-10-02');
      expect(row.to.value).toBe(22);
    });
  });

  describe('resolveSeriesData', () => {
    test('resolves from evidence windows (selected or fallback) and history fallback', () => {
      const mockData = { cadence: { available: true } };
      const evidenceSelected = {
        windows: [{ window: { id: 'selected_7d' }, series: [{ series_id: 's1', metrics: { temp_c: { _seriesData: mockData } } }] }]
      };
      expect(resolveSeriesData({ series_id: 's1' }, 'temp_c', evidenceSelected, null, null, 'Etc/UTC')).toBe(mockData);

      const evidenceFallbackWindow = {
        windows: [{ window: { id: 'fallback_window' }, series: [{ series_id: 's1', metrics: { temp_c: { _seriesData: mockData } } }] }]
      };
      expect(resolveSeriesData({ series_id: 's1' }, 'temp_c', evidenceFallbackWindow, null, null, 'Etc/UTC')).toBe(mockData);

      const evidenceNoData = {
        windows: [{ window: { id: 'selected_7d' }, series: [{ series_id: 's1', metrics: { temp_c: {} } }] }]
      };
      expect(resolveSeriesData({ series_id: 's1' }, 'temp_c', evidenceNoData, null, null, 'Etc/UTC')).toBeNull();

      const history = {
        contract_version: 'sensor-telemetry-v2',
        probe_series: [{ series_id: 's1', recorded_label: 'p1' }],
        rows: [{ timestamp: '2026-10-02T10:00:00Z', readings: { s1: { temp_c: 24 } } }]
      };
      expect(resolveSeriesData({ series_id: 's1', recorded_label: 'p1' }, 'temp_c', null, history, null, 'Etc/UTC')).toBeDefined();
    });
  });

  describe('buildClimateComparisonsContainer', () => {
    test('climate deselected or has_sensors false or descriptors empty', async () => {
      expect(buildClimateComparisonsContainer({ inclusions: { includeSensors: false } })).toMatchObject({
        status: 'not_included',
        reason: 'deselected'
      });
      await expect(buildClimateComparisonsContainerAsync({ inclusions: { includeSensors: false } }))
        .resolves.toMatchObject({ status: 'not_included', reason: 'deselected' });
      expect(buildClimateComparisonsContainer({ terrarium: { has_sensors: false } })).toMatchObject({
        status: 'not_measured',
        reason: 'not_configured'
      });
      expect(buildClimateComparisonsContainer({ evidence: { descriptors: [] } })).toMatchObject({
        status: 'unavailable',
        reason: 'source_unavailable'
      });
    });

    test('computes all available, partial, and all unavailable comparisons with row-wise async parity', async () => {
      const startMs = period.startMs;
      const day2Start = startMs + 86400000;
      const makeAvailData = () => ({
        cadence: { available: true, cadence_ms: 60000 },
        supportedIntervals: [
          { startMs: startMs + 1000, endMs: startMs + 5000, value: 20 },
          { startMs: day2Start + 1000, endMs: day2Start + 5000, value: 25 }
        ],
        samples: [{ tsMs: startMs + 1000, value: 20 }, { tsMs: day2Start + 1000, value: 25 }],
        _lineage: {
          entries: [
            { tsMs: startMs + 1000, producer_id: 'p1', calibration_revision_id: 'c1', available: true, conflict: false },
            { tsMs: day2Start + 1000, producer_id: 'p1', calibration_revision_id: 'c1', available: true, conflict: false }
          ],
          unlineagedCount: 0
        }
      });

      // All available
      const allAvailEvidence = {
        descriptors: [{ series_id: 's1', name: 'Probe 1' }],
        windows: [{
          window: { id: 'selected_7d' },
          series: [{ series_id: 's1', metrics: { temp_c: { _seriesData: makeAvailData() }, humidity_pct: { _seriesData: makeAvailData() } } }]
        }]
      };
      const allAvailArgs = {
        evidence: allAvailEvidence,
        period,
        timezone: 'Etc/UTC',
        inclusions: { includeSensors: true },
        terrarium: { id: 't1', has_sensors: true }
      };
      const resAll = buildClimateComparisonsContainer(allAvailArgs);
      expect(resAll.status).toBe('available');
      expect(resAll.reason).toBeNull();
      const rowYields = jest.fn(async () => {});
      await expect(buildClimateComparisonsContainerAsync(allAvailArgs, rowYields)).resolves.toEqual(resAll);
      expect(rowYields).toHaveBeenCalledTimes(1);
      await expect(buildClimateComparisonsContainerAsync(allAvailArgs)).resolves.toEqual(resAll);

      // Partial
      const partialEvidence = {
        descriptors: [{ series_id: 's1', name: 'Probe 1' }],
        windows: [{
          window: { id: 'selected_7d' },
          series: [{ series_id: 's1', metrics: { temp_c: { _seriesData: makeAvailData() }, humidity_pct: { _seriesData: { cadence: { available: false } } } } }]
        }]
      };
      const resPartial = buildClimateComparisonsContainer({
        evidence: partialEvidence,
        period,
        timezone: 'Etc/UTC',
        inclusions: { includeSensors: true },
        terrarium: { id: 't1', has_sensors: true }
      });
      expect(resPartial.status).toBe('partial');
      expect(resPartial.reason).toBeNull();

      // All unavailable
      const unavailEvidence = {
        descriptors: [{ series_id: 's1', name: 'Probe 1' }],
        windows: [{
          window: { id: 'selected_7d' },
          series: [{ series_id: 's1', metrics: { temp_c: { _seriesData: { cadence: { available: false } } }, humidity_pct: { _seriesData: { cadence: { available: false } } } } }]
        }]
      };
      const resUnavail = buildClimateComparisonsContainer({
        evidence: unavailEvidence,
        period,
        timezone: 'Etc/UTC',
        inclusions: { includeSensors: true },
        terrarium: { id: 't1', has_sensors: true }
      });
      expect(resUnavail.status).toBe('unavailable');
      expect(resUnavail.reason).toBe('cadence_unavailable');

      // Fallback window when evidence is null
      const history = {
        contract_version: 'sensor-telemetry-v2',
        probe_series: [{ series_id: 's1', recorded_label: 'p1' }],
        rows: [
          { timestamp: '2026-10-01T10:00:00Z', readings: { s1: { temp_c: 20 } } },
          { timestamp: '2026-10-02T10:00:00Z', readings: { s1: { temp_c: 25 } } }
        ]
      };
      const resFallback = buildClimateComparisonsContainer({
        evidence: null,
        history,
        period,
        timezone: 'Etc/UTC',
        inclusions: { includeSensors: true },
        terrarium: { id: 't1', has_sensors: true }
      });
      expect(resFallback.comparisons).toBeDefined();

      const resFallbackAsync = await buildClimateComparisonsContainerAsync({
        evidence: null,
        history,
        period,
        timezone: 'Etc/UTC',
        inclusions: { includeSensors: true },
        terrarium: { id: 't1', has_sensors: true }
      });
      expect(resFallbackAsync.comparisons).toBeDefined();

      const seriesAsyncWithHistory = await resolveSeriesDataAsync(
        { series_id: 's1', recorded_label: 'p1' },
        'temp_c',
        null,
        history,
        null,
        'Etc/UTC'
      );
      expect(seriesAsyncWithHistory).toBeDefined();
      expect(seriesAsyncWithHistory.samples).toBeDefined();

      const seriesAsyncNull = await resolveSeriesDataAsync(
        { series_id: 's1', recorded_label: 'p1' },
        'temp_c',
        null,
        null,
        null,
        'Etc/UTC'
      );
      expect(seriesAsyncNull).toBeNull();

      // Fallback window without selected_ id and missing _seriesData
      const seriesFallbackWin = await resolveSeriesDataAsync(
        { series_id: 's1', recorded_label: 'p1' },
        'temp_c',
        { windows: [{ window: { id: 'other_window' }, series: [{ series_id: 's1', metrics: {} }] }] },
        history,
        null,
        'Etc/UTC'
      );
      expect(seriesFallbackWin).toBeDefined();

      // Default args for containers
      expect(buildClimateComparisonsContainer()).toMatchObject({ status: 'unavailable' });
      expect(buildReferenceComparisonsContainer()).toMatchObject({ status: 'not_measured' });
      await expect(buildClimateComparisonsContainerAsync()).resolves.toMatchObject({ status: 'unavailable' });
      await expect(buildReferenceComparisonsContainerAsync()).resolves.toMatchObject({ status: 'not_measured' });

      const resEmpty = buildClimateComparisonsContainer({
        evidence: null,
        history: null,
        period,
        timezone: 'Etc/UTC',
        inclusions: { includeSensors: true },
        terrarium: { id: 't1', has_sensors: true }
      });
      expect(resEmpty.status).toBe('unavailable');
      expect(resEmpty.reason).toBe('source_unavailable');
    });
  });

  describe('buildReferenceComparisonsContainer', () => {
    test('reference deselected, reference scope, or referenceZone missing', async () => {
      expect(buildReferenceComparisonsContainer({ inclusions: { includeSensors: false } })).toMatchObject({
        status: 'not_included',
        reason: 'deselected'
      });
      await expect(buildReferenceComparisonsContainerAsync({ inclusions: { includeSensors: false } }))
        .resolves.toMatchObject({ status: 'not_included', reason: 'deselected' });
      expect(buildReferenceComparisonsContainer({ isReference: true })).toMatchObject({
        status: 'not_included',
        reason: 'reference_scope'
      });
      expect(buildReferenceComparisonsContainer({ referenceZone: null, referenceLoadStatus: 'not_configured' })).toMatchObject({
        status: 'not_measured',
        reason: 'not_configured'
      });
      expect(buildReferenceComparisonsContainer({ referenceZone: { id: 'ambient' }, referenceLoadStatus: 'empty' })).toMatchObject({
        status: 'unavailable',
        reason: 'no_rows'
      });
      expect(buildReferenceComparisonsContainer({ referenceZone: { id: 'ambient' }, referenceLoadStatus: 'unavailable' })).toMatchObject({
        status: 'unavailable',
        reason: 'source_unavailable'
      });
      expect(buildReferenceComparisonsContainer({ referenceZone: { id: 'ambient', name: 'Ambient Room' }, referenceLoadStatus: 'unavailable' })).toMatchObject({
        source_id: 'ambient',
        source_name: 'Ambient Room',
        status: 'unavailable',
        reason: 'source_unavailable'
      });
      expect(buildReferenceComparisonsContainer({ referenceZone: null, referenceLoadStatus: 'unavailable' })).toMatchObject({
        source_id: null,
        source_name: null,
        status: 'unavailable',
        reason: 'source_unavailable'
      });
      expect(buildReferenceComparisonsContainer({ referenceZone: { id: 'ambient' }, ambientEvidence: { descriptors: [] } })).toMatchObject({
        status: 'unavailable',
        reason: 'source_unavailable'
      });
      expect(buildReferenceComparisonsContainer({ referenceZone: { id: 'ambient' }, ambientEvidence: null, ambientHistory: null })).toMatchObject({
        status: 'unavailable',
        reason: 'source_unavailable'
      });
    });

    test('computes reference all available, partial, and all unavailable comparisons with row-wise async parity', async () => {
      const startMs = period.startMs;
      const day2Start = startMs + 86400000;
      const makeAvailData = () => ({
        cadence: { available: true, cadence_ms: 60000 },
        supportedIntervals: [
          { startMs: startMs + 1000, endMs: startMs + 5000, value: 20 },
          { startMs: day2Start + 1000, endMs: day2Start + 5000, value: 25 }
        ],
        samples: [{ tsMs: startMs + 1000, value: 20 }, { tsMs: day2Start + 1000, value: 25 }],
        _lineage: {
          entries: [
            { tsMs: startMs + 1000, producer_id: 'p1', calibration_revision_id: 'c1', available: true, conflict: false },
            { tsMs: day2Start + 1000, producer_id: 'p1', calibration_revision_id: 'c1', available: true, conflict: false }
          ],
          unlineagedCount: 0
        }
      });

      // All available
      const allAvail = {
        descriptors: [{ series_id: 'amb-1', name: 'Ambient 1' }],
        windows: [{
          window: { id: 'selected_7d' },
          series: [{ series_id: 'amb-1', metrics: { temp_c: { _seriesData: makeAvailData() }, humidity_pct: { _seriesData: makeAvailData() } } }]
        }]
      };
      const allAvailArgs = {
        referenceZone: { id: 'ambient', name: 'Room Ambient' },
        ambientEvidence: allAvail,
        period,
        timezone: 'Etc/UTC',
        inclusions: { includeSensors: true }
      };
      const resAll = buildReferenceComparisonsContainer(allAvailArgs);
      expect(resAll.status).toBe('available');
      expect(resAll.source_id).toBe('ambient');
      expect(resAll.source_name).toBe('Room Ambient');
      const referenceYields = jest.fn(async () => {});
      await expect(buildReferenceComparisonsContainerAsync(allAvailArgs, referenceYields)).resolves.toEqual(resAll);
      expect(referenceYields).toHaveBeenCalledTimes(1);

      // Partial
      const partialEvidence = {
        descriptors: [{ series_id: 'amb-1' }],
        windows: [{
          window: { id: 'fallback_window' },
          series: [{ series_id: 'amb-1', metrics: { temp_c: { _seriesData: makeAvailData() }, humidity_pct: { _seriesData: { cadence: { available: false } } } } }]
        }]
      };
      const resPartial = buildReferenceComparisonsContainer({
        referenceZone: { id: 'amb-zone' },
        ambientEvidence: partialEvidence,
        period,
        timezone: 'Etc/UTC',
        inclusions: { includeSensors: true }
      });
      expect(resPartial.status).toBe('partial');
      expect(resPartial.source_name).toBe('amb-zone');

      // All unavailable
      const unavailEvidence = {
        descriptors: [{ series_id: 'amb-1', recorded_label: 'amb-rec' }],
        windows: [{
          window: { id: 'selected_7d' },
          series: [{ series_id: 'amb-1', metrics: { temp_c: { _seriesData: { cadence: { available: false } } }, humidity_pct: { _seriesData: { cadence: { available: false } } } } }]
        }]
      };
      const resUnavail = buildReferenceComparisonsContainer({
        referenceZone: { id: 'amb-zone' },
        ambientEvidence: unavailEvidence,
        period,
        timezone: 'Etc/UTC',
        inclusions: { includeSensors: true }
      });
      expect(resUnavail.status).toBe('unavailable');
      expect(resUnavail.reason).toBe('cadence_unavailable');

      // Fallback window when ambientEvidence is null
      const ambientHistory = {
        contract_version: 'sensor-telemetry-v2',
        probe_series: [{ series_id: 'amb-1', recorded_label: 'amb' }],
        rows: [
          { timestamp: '2026-10-01T10:00:00Z', readings: { 'amb-1': { temp_c: 20 } } },
          { timestamp: '2026-10-02T10:00:00Z', readings: { 'amb-1': { temp_c: 22 } } }
        ]
      };
      const resAmbientFallback = buildReferenceComparisonsContainer({
        referenceZone: { id: 'ambient', name: 'Ambient' },
        ambientEvidence: null,
        ambientHistory,
        period,
        timezone: 'Etc/UTC',
        inclusions: { includeSensors: true }
      });
      expect(resAmbientFallback.comparisons).toBeDefined();
    });
  });

  describe('buildReportChanges complete integration', () => {
    test('builds climate, reference, and configuration containers together with sync and async parity', async () => {
      const args = {
        period,
        baseline: {
          enclosure_change_log: [
            { timestamp: '2026-10-02T10:00:00Z', category: 'plants', field: 'plants.ground[0]', action: 'added' }
          ]
        },
        inclusions: { includeSensors: true, includePlants: true },
        terrarium: { id: 't1', has_sensors: true },
        referenceZone: { id: 'ambient', name: 'Ambient Reference' }
      };
      const res = buildReportChanges(args);
      const asyncRes = await buildReportChangesAsync(args, async () => {});
      expect(res.climate).toBeDefined();
      expect(res.reference).toBeDefined();
      expect(res.configuration).toBeDefined();
      expect(res.configuration.status).toBe('available');
      expect(asyncRes).toEqual(res);
    });
  });
});
