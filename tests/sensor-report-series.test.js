'use strict';

const {
  TEMP_PHYSICAL_MIN_C,
  TEMP_PHYSICAL_MAX_C,
  HUMIDITY_PHYSICAL_MIN_PCT,
  HUMIDITY_PHYSICAL_MAX_PCT,
  CADENCE_MIN_MS,
  CADENCE_MAX_MS,
  MIN_CADENCE_INTERVALS,
  KNOWN_EXCLUSION_REASONS,
  compareUtf8,
  sanitizeMarkdownCodeSpan,
  sanitizeMarkdownInline,
  normalizeSourceExclusionProvenance,
  inWindow,
  extractGapReason,
  buildCoverageGapProvenance,
  buildCoverageGapProvenanceAsync,
  parseMetricRows,
  parseMetricRowsAsync,
  scopeSamplesToWindow,
  scopeSamplesToWindowAsync,
  deduplicateAndFilterSamples,
  matchingSourceExclusions,
  buildReasonSummary,
  buildExclusionDetails,
  buildHygiene,
  extractMetricRows,
  extractMetricRowsAsync,
  estimateMetricCadence,
  buildMetricIntervals,
  buildMetricIntervalsAsync,
  unavailableMetricDuration,
  availableMetricDuration,
  availableMetricDurationAsync,
  buildMetricSeries,
  buildMetricSeriesAsync,
  formatExclusionAndGapMarkdown
} = require('../lib/sensor-report-series');

describe('Sensor Report Series Seam', () => {
  const WINDOW_24H = {
    start_ms: 1000,
    end_ms: 5000,
    duration_ms: 4000,
    is_rolling: false
  };

  test('exposes physical and cadence constants', () => {
    expect(TEMP_PHYSICAL_MIN_C).toBe(-40);
    expect(TEMP_PHYSICAL_MAX_C).toBe(125);
    expect(HUMIDITY_PHYSICAL_MIN_PCT).toBe(0);
    expect(HUMIDITY_PHYSICAL_MAX_PCT).toBe(100);
    expect(CADENCE_MIN_MS).toBe(60000);
    expect(CADENCE_MAX_MS).toBe(7200000);
    expect(MIN_CADENCE_INTERVALS).toBe(3);
    expect(KNOWN_EXCLUSION_REASONS).toContain('heater_active');
    expect(KNOWN_EXCLUSION_REASONS).toContain('missing_reading');
    expect(KNOWN_EXCLUSION_REASONS).toContain('non_finite');
  });

  test('inWindow distinguishes rolling inclusive from non-rolling half-open endpoints', () => {
    expect(inWindow(1000, WINDOW_24H)).toBe(true);
    expect(inWindow(5000, WINDOW_24H)).toBe(false);
    expect(inWindow(5000, { ...WINDOW_24H, is_rolling: true })).toBe(true);
    expect(inWindow(999, WINDOW_24H)).toBe(false);
  });

  test('extractGapReason extracts string, object reason, gap_reason, or fallback', () => {
    expect(extractGapReason({ instrumentation_gap: { reason: 'power_loss' } })).toBe('power_loss');
    expect(extractGapReason({ gap_reason: 'firmware_reboot' })).toBe('firmware_reboot');
    expect(extractGapReason({ instrumentation_gap: 'offline' })).toBe('offline');
    expect(extractGapReason({ instrumentation_gap: true })).toBe('unspecified');
    expect(extractGapReason({})).toBe('unspecified');
    expect(extractGapReason(null)).toBe('unspecified');
  });

  test('buildCoverageGapProvenance collects and sorts gap barriers in window', () => {
    const history = {
      rows: [
        { timestamp: '2026-08-24T10:00:00.000Z', instrumentation_gap: { reason: 'wifi_drop' } },
        { timestamp: '2026-08-24T10:30:00.000Z', instrumentation_gap: { reason: 'wifi_drop' } },
        { timestamp: '2026-08-24T10:15:00.000Z', instrumentation_gap: 'power_cycle' },
        { timestamp: 'invalid-time', instrumentation_gap: true }
      ]
    };
    const gaps = buildCoverageGapProvenance(history, {
      start_ms: Date.parse('2026-08-24T09:00:00.000Z'),
      end_ms: Date.parse('2026-08-24T11:00:00.000Z'),
      is_rolling: false
    });
    expect(gaps).toHaveLength(2);
    expect(gaps[0].reason).toBe('power_cycle');
    expect(gaps[0].count).toBe(1);
    expect(gaps[1].reason).toBe('wifi_drop');
    expect(gaps[1].count).toBe(2);
    expect(gaps[1].first_at).toBe('2026-08-24T10:00:00.000Z');
    expect(gaps[1].last_at).toBe('2026-08-24T10:30:00.000Z');
  });

  test('parseMetricRows extracts records, barriers, and candidate exclusions', () => {
    const rows = [
      null,
      { timestamp: 'not-a-date', readings: { p1: { temp_c: 24 } } },
      { timestamp: '2026-08-24T10:00:00Z', instrumentation_gap: true, readings: {} },
      { timestamp: '2026-08-24T10:05:00Z', heater_active: true, readings: { p1: { temp_c: 24 } } },
      { timestamp: '2026-08-24T10:10:00Z', readings: { other: { temp_c: 24 } } },
      { timestamp: '2026-08-24T10:15:00Z', readings: { p1: { temp_c: null } } },
      { timestamp: '2026-08-24T10:20:00Z', readings: { p1: { temp_c: NaN } } },
      { timestamp: '2026-08-24T10:25:00Z', readings: { p1: { temp_c: 150 } } },
      { timestamp: '2026-08-24T10:30:00Z', readings: { p1: { temp_c: 24.5, humidity_pct: 60 } } }
    ];
    const parsed = parseMetricRows({ history: { rows }, seriesId: 'p1', metric: 'temp_c' });
    expect(parsed.records).toHaveLength(1);
    expect(parsed.records[0].value).toBe(24.5);
    expect(parsed.barrierTimestamps.has(Date.parse('2026-08-24T10:00:00Z'))).toBe(true);

    const reasons = parsed.excludedEvents.map(e => e.reason);
    expect(reasons).toContain('heater_active');
    expect(reasons).toContain('missing_reading');
    expect(reasons).toContain('non_finite');
    expect(reasons).toContain('out_of_range');
  });

  test('matchingSourceExclusions filters by scope matching series and metric', () => {
    const sourceProv = [
      null,
      { reason: 'unparseable_time', scope: { type: 'report' }, count: 2 },
      { reason: 'bus_timeout', scope: { type: 'series', series_id: 'p1' }, count: 1 },
      { reason: 'crc_fault', scope: { type: 'series_metric', series_id: 'p1', metric: 'temp_c' }, count: 1 },
      { reason: 'other_fault', scope: { type: 'series_metric', series_id: 'p2', metric: 'temp_c' }, count: 1 }
    ];
    const matched = matchingSourceExclusions(sourceProv, 'p1', 'temp_c');
    expect(matched.map(m => m.reason)).toEqual(['bus_timeout', 'crc_fault']);
    expect(matchingSourceExclusions(null, 'p1', 'temp_c')).toEqual([]);
  });

  test('estimateMetricCadence evaluates cadence bounds and insufficient sample states', () => {
    expect(estimateMetricCadence([])).toEqual(expect.objectContaining({ available: false, reason: 'insufficient_intervals' }));
    expect(estimateMetricCadence([{ tsMs: 1000 }])).toEqual(expect.objectContaining({ available: false }));
    const shortList = [{ tsMs: 1000 }, { tsMs: 2000 }];
    expect(estimateMetricCadence(shortList).reason).toBe('insufficient_intervals');

    const tooFast = [
      { tsMs: 0 }, { tsMs: 10000 }, { tsMs: 20000 }, { tsMs: 30000 }
    ];
    expect(estimateMetricCadence(tooFast)).toEqual(expect.objectContaining({
      available: false,
      reason: 'cadence_out_of_range'
    }));

    const valid = [
      { tsMs: 0 }, { tsMs: 900000 }, { tsMs: 1800000 }, { tsMs: 2700000 }
    ];
    expect(estimateMetricCadence(valid)).toEqual(expect.objectContaining({
      available: true,
      cadence_ms: 900000,
      cadence_minutes: 15
    }));
  });

  test('buildMetricSeries returns composite result with all canonical channels', () => {
    const base = Date.parse('2026-08-24T10:00:00.000Z');
    const rows = [
      { timestamp: new Date(base).toISOString(), readings: { p1: { temp_c: 24.0 } } },
      { timestamp: new Date(base + 900000).toISOString(), readings: { p1: { temp_c: 24.5 } } },
      { timestamp: new Date(base + 1800000).toISOString(), readings: { p1: { temp_c: 25.0 } } },
      { timestamp: new Date(base + 2700000).toISOString(), readings: { p1: { temp_c: 25.5 } } }
    ];
    const window = {
      start_ms: base,
      end_ms: base + 3600000,
      duration_ms: 3600000,
      is_rolling: false
    };
    const series = buildMetricSeries({
      history: { rows },
      seriesId: 'p1',
      metric: 'temp_c',
      window,
      timezone: 'UTC'
    });
    expect(series.samples).toHaveLength(4);
    expect(series.cadence.available).toBe(true);
    expect(series.cadence.cadence_minutes).toBe(15);
    expect(series.supportedIntervals.length).toBeGreaterThanOrEqual(1);
    expect(series.duration.available).toBe(true);
    expect(series.hygiene.valid_samples).toBe(4);
    expect(series.exclusion_details.total_excluded).toBe(0);
    expect(series.coverage_gap_provenance).toEqual([]);
  });

  test('formatExclusionAndGapMarkdown renders disclosures when no exclusions present', () => {
    const windowEvidence = {
      series: [
        {
          name: 'Probe 1',
          metrics: {
            temp_c: { hygiene: { exclusion_details: { by_reason: {} } } },
            humidity_pct: { hygiene: { exclusion_details: { by_reason: {} } } }
          }
        }
      ],
      coverage_gap_provenance: []
    };
    const md = formatExclusionAndGapMarkdown(windowEvidence);
    expect(md).toContain('**Reading exclusions:** None');
    expect(md).toContain('**Calculation impact:**');
    expect(md).toContain('**Coverage hold semantics:**');
    expect(md).toContain('**Pairing semantics:**');
    expect(md).toContain('No instrumentation gap barriers');
  });

  test('covers all branches: scope matching, unknown events, existing source reasons, and windowless extraction', () => {
    // matchingSourceExclusions invalid scopes
    expect(matchingSourceExclusions([
      { scope: null },
      { scope: 'string' },
      { scope: { type: 'unknown_type' } },
      null,
      123
    ], 'p1', 'temp_c')).toEqual([]);

    // buildExclusionDetails with an unknown reason in scoped inExcluded
    const scopedWithUnknown = {
      inRecords: [],
      inExcluded: [
        { tsMs: 1000, reason: 'unknown_raw_event_z' },
        { tsMs: 1500, reason: 'unknown_raw_event_a' },
        { tsMs: Date.parse('2026-08-24T07:00:00.000Z'), reason: 'heater_active' },
        { tsMs: Date.parse('2026-08-24T08:00:00.000Z'), reason: 'heater_active' },
        { tsMs: Date.parse('2026-08-24T09:30:00.000Z'), reason: 'heater_active' }
      ]
    };
    const deduped = { duplicateCount: 0, conflictCount: 0, duplicateEvents: [], conflictEvents: [] };
    const details = buildExclusionDetails({
      scoped: scopedWithUnknown,
      deduped,
      seriesId: 'p1',
      metric: 'temp_c'
    });
    expect(details.by_reason.unknown_raw_event_z).toBeDefined();
    expect(details.unknown_reasons.map(u => u.reason)).toEqual(['unknown_raw_event_a', 'unknown_raw_event_z']);
    expect(details.by_reason.heater_active.count).toBe(3);
    expect(details.by_reason.heater_active.first_at).toBe('2026-08-24T07:00:00.000Z');
    expect(details.by_reason.heater_active.last_at).toBe('2026-08-24T09:30:00.000Z');

    // extractMetricRows without window parameter
    const allRows = extractMetricRows({
      history: {
        rows: [
          { timestamp: '2026-08-24T10:00:00Z', readings: { p1: { temp_c: 24.0 } } }
        ]
      },
      seriesId: 'p1',
      metric: 'temp_c'
    });
    expect(allRows.samples).toHaveLength(1);
    expect(allRows.hygiene.total_rows).toBe(1);

    // buildCoverageGapProvenance without window parameter
    const allGaps = buildCoverageGapProvenance({
      rows: [
        { timestamp: '2026-08-24T10:00:00Z', instrumentation_gap: true }
      ]
    });
    expect(allGaps).toHaveLength(1);

    // formatExclusionAndGapMarkdown with present exclusions and gaps
    const mdWithExclusions = formatExclusionAndGapMarkdown({
      series: [
        {
          name: 'Probe 1',
          metrics: {
            temp_c: {
              hygiene: {
                exclusion_details: {
                  by_reason: {
                    heater_active: {
                      reason: 'heater_active',
                      count: 1,
                      first_at: '2026-08-24T10:00:00.000Z',
                      last_at: '2026-08-24T10:00:00.000Z',
                      description: 'Heater active'
                    },
                    out_of_range: {
                      reason: 'out_of_range',
                      count: 2,
                      first_at: '2026-08-24T10:00:00.000Z',
                      last_at: '2026-08-24T10:30:00.000Z',
                      description: 'Out of range'
                    }
                  }
                }
              }
            }
          }
        }
      ],
      coverage_gap_provenance: [
        {
          reason: 'offline',
          count: 1,
          first_at: '2026-08-24T10:00:00.000Z',
          last_at: '2026-08-24T10:00:00.000Z'
        },
        {
          reason: 'reboot',
          count: 2,
          first_at: '2026-08-24T11:00:00.000Z',
          last_at: '2026-08-24T11:30:00.000Z'
        }
      ]
    });
    expect(mdWithExclusions).toContain('heater_active');
    expect(mdWithExclusions).toContain('out_of_range');
    expect(mdWithExclusions).toContain('`offline`');
    expect(mdWithExclusions).toContain('`reboot`');

    // extractGapReason fallbacks
    expect(extractGapReason({ instrumentation_gap: { reason: '' } })).toBe('unspecified');
    expect(extractGapReason({ instrumentation_gap: { reason: 123 } })).toBe('unspecified');
    expect(extractGapReason({ gap_reason: '   ' })).toBe('unspecified');
    expect(extractGapReason({ instrumentation_gap: '   ' })).toBe('unspecified');

    // buildReasonSummary with non-finite events
    const summaryNonFinite = buildReasonSummary('test', [{ tsMs: NaN }]);
    expect(summaryNonFinite.first_at).toBeNull();

    // buildExclusionDetails with timestamp updates
    const detailsTimestampBranch = buildExclusionDetails({
      scoped: {
        inRecords: [],
        inExcluded: [
          { tsMs: Date.parse('2026-08-24T10:00:00.000Z'), reason: 'heater_active' },
          { tsMs: Date.parse('2026-08-24T12:00:00.000Z'), reason: 'heater_active' }
        ]
      },
      deduped: { duplicateCount: 0, conflictCount: 0, duplicateEvents: [], conflictEvents: [] },
      seriesId: 'p1',
      metric: 'temp_c'
    });
    expect(detailsTimestampBranch.by_reason.heater_active.first_at).toBe('2026-08-24T10:00:00.000Z');
    expect(detailsTimestampBranch.by_reason.heater_active.last_at).toBe('2026-08-24T12:00:00.000Z');

    // formatExclusionAndGapMarkdown probe name fallbacks and no-timestamp ranges
    const mdFallbacks = formatExclusionAndGapMarkdown({
      series: [
        {
          series_id: 's_only',
          metrics: {
            temp_c: {
              hygiene: {
                exclusion_details: {
                  by_reason: {
                    custom_no_time: {
                      reason: 'custom_no_time',
                      count: 1,
                      first_at: null,
                      last_at: null,
                      description: 'desc'
                    }
                  }
                }
              }
            }
          }
        },
        {
          recorded_label: 'rec_label',
          metrics: {}
        }
      ],
      coverage_gap_provenance: [
        {
          reason: 'gap_no_time',
          count: 1,
          first_at: null,
          last_at: null
        }
      ]
    });
    expect(mdFallbacks).toContain('s\\_only');
    expect(mdFallbacks).toContain('gap_no_time');

    // unavailableMetricDuration
    const unavail = unavailableMetricDuration({ duration_ms: 1000 }, { reason: 'insufficient_intervals' });
    expect(unavail.duration.available).toBe(false);

    expect(extractGapReason({ gap_reason: 123 })).toBe('unspecified');
    expect(buildCoverageGapProvenance({ rows: [null, { readings: {} }] })).toEqual([]);

    const detailsDefaults = buildExclusionDetails({
      scoped: {
        inExcluded: [
          { tsMs: Date.parse('2026-08-24T06:00:00.000Z'), reason: 'heater_active' },
          { tsMs: Date.parse('2026-08-24T05:00:00.000Z'), reason: 'heater_active' },
          { tsMs: Date.parse('2026-08-24T13:00:00.000Z'), reason: 'heater_active' }
        ]
      },
      deduped: { duplicateCount: 0, conflictCount: 0 },
      seriesId: 'p1',
      metric: 'temp_c'
    });
    expect(detailsDefaults.by_reason.heater_active.first_at).toBe('2026-08-24T05:00:00.000Z');
    expect(detailsDefaults.by_reason.heater_active.last_at).toBe('2026-08-24T13:00:00.000Z');

    const defaultSummary = buildReasonSummary('test_default');
    expect(defaultSummary.scope).toBe('series_metric');
    expect(defaultSummary.source_stage).toBe('analyzer');
    expect(defaultSummary.pairing).toBe('metric_independent');

    // sanitizeMarkdownInline hardening: backticks, brackets/links, emphasis, pipes, HTML, newlines
    expect(sanitizeMarkdownInline(null)).toBe('');
    expect(sanitizeMarkdownInline(undefined)).toBe('');
    expect(sanitizeMarkdownInline('`code`')).toBe("'code'");
    expect(sanitizeMarkdownInline('[link](http://test.com)')).toBe('\\[link\\](http://test.com)');
    expect(sanitizeMarkdownInline('*bold* and _italic_ and ~strike~')).toBe('\\*bold\\* and \\_italic\\_ and \\~strike\\~');
    expect(sanitizeMarkdownInline('col1 | col2')).toBe('col1 \\| col2');
    expect(sanitizeMarkdownInline('<script>alert("xss")</script>')).toBe('&lt;script&gt;alert("xss")&lt;/script&gt;');
    expect(sanitizeMarkdownInline('line1\nline2\r\nline3\tline4')).toBe('line1 line2 line3 line4');

    // normalizeSourceExclusionProvenance: exact public fields, validation, stripping extras, deterministic sort
    expect(normalizeSourceExclusionProvenance(null)).toEqual([]);
    expect(normalizeSourceExclusionProvenance('not-array')).toEqual([]);

    const rawProv = [
      null,
      123,
      { reason: '' }, // empty reason
      { reason: 'a'.repeat(200) }, // oversized reason
      { reason: 'valid_reason', count: 0 }, // non-positive count
      { reason: 'valid_reason', count: -1 },
      { reason: 'valid_reason', count: 1.5 },
      { reason: 'valid_reason', count: '5' },
      { reason: 'valid_reason', count: 1, scope: null }, // missing scope
      { reason: 'valid_reason', count: 1, scope: { type: 'unknown_scope' } },
      { reason: 'valid_reason', count: 1, scope: { type: 'series' } }, // missing series_id
      { reason: 'valid_reason', count: 1, scope: { type: 'series_metric' } }, // missing series_id on series_metric
      { reason: 'valid_reason', count: 1, scope: { type: 'series_metric', series_id: 'p1' } }, // missing metric
      { reason: 'valid_reason', count: 1, scope: { type: 'report' }, first_at: 12345 }, // non-string first_at
      { reason: 'valid_reason', count: 1, scope: { type: 'report' }, last_at: 12345 }, // non-string last_at
      { reason: 'valid_reason', count: 1, scope: { type: 'report' }, first_at: 'bad-date' }, // invalid first_at
      { reason: 'valid_reason', count: 1, scope: { type: 'report' }, last_at: 'bad-date' }, // invalid last_at
      { reason: 'valid_reason', count: 1, scope: { type: 'report' }, first_at: '2026-08-24T12:00:00Z', last_at: '2026-08-24T10:00:00Z' }, // inverted timestamps
      { reason: 'valid_reason', count: 1, scope: { type: 'report' }, source_stage: 'bad stage with spaces!' }, // unsafe source_stage
      { reason: 'valid_reason', count: 1, scope: { type: 'report' }, source_stage: 's'.repeat(100) }, // oversized source_stage
      { reason: 'valid_reason', count: 1, scope: { type: 'report' }, source_stage: '' }, // explicitly blank source_stage
      { reason: 'valid_reason', count: 1, scope: { type: 'report' }, source_stage: false }, // explicitly non-string source_stage
      // Valid entries with extra/dangerous fields to strip
      {
        reason: 'unparseable_time',
        scope: { type: 'report' },
        count: 5,
        source_stage: 'restored_sensor_cache',
        private_secret: 'hidden_token',
        raw_events: [1, 2, 3]
      },
      {
        reason: 'custom_unknown_hardware_fault',
        scope: { type: 'series', series_id: 'p1' },
        count: 2,
        first_at: '2026-08-24T10:00:00.000Z',
        last_at: '2026-08-24T11:00:00.000Z',
        source_stage: 'pi_sensor_history',
        injected_sql: 'DROP TABLE'
      },
      {
        reason: 'custom_unknown_hardware_fault',
        scope: { type: 'series', series_id: 'p2' },
        count: 1,
        source_stage: 'loader'
      },
      {
        reason: 'custom_unknown_hardware_fault',
        scope: { type: 'series_metric', series_id: 'p1', metric: 'humidity_pct' },
        count: 1,
        source_stage: 'loader'
      },
      {
        reason: 'custom_unknown_hardware_fault',
        scope: { type: 'series_metric', series_id: 'p1', metric: 'temp_c' },
        count: 1,
        source_stage: 'loader'
      },
      {
        reason: 'unparseable_time',
        scope: { type: 'report' },
        count: 1,
        source_stage: 'pi_sensor_history'
      }
    ];

    const normalized = normalizeSourceExclusionProvenance(rawProv);
    expect(normalized).toHaveLength(6);

    // Strips extra/private fields
    expect(normalized[0]).toEqual({
      reason: 'custom_unknown_hardware_fault',
      scope: { type: 'series', series_id: 'p1' },
      count: 2,
      source_stage: 'pi_sensor_history',
      first_at: '2026-08-24T10:00:00.000Z',
      last_at: '2026-08-24T11:00:00.000Z'
    });
    expect(normalized[0].private_secret).toBeUndefined();
    expect(normalized[0].raw_events).toBeUndefined();

    // Deterministic sorting: custom_unknown (series), custom_unknown (series_metric), unparseable_time (report)
    expect(normalized.map(n => `${n.reason}:${n.scope.type}`)).toEqual([
      'custom_unknown_hardware_fault:series',
      'custom_unknown_hardware_fault:series',
      'custom_unknown_hardware_fault:series_metric',
      'custom_unknown_hardware_fault:series_metric',
      'unparseable_time:report',
      'unparseable_time:report'
    ]);
    expect(['z_reason', 'ä_reason', 'A_reason'].sort(compareUtf8)).toEqual([
      'A_reason', 'z_reason', 'ä_reason'
    ]);

    // buildCoverageGapProvenance with multiple gap rows where earlier timestamp comes later in array
    const gapProvMulti = buildCoverageGapProvenance({
      rows: [
        { ts: '2026-08-24T12:00:00Z', instrumentation_gap: true },
        { observed_at_utc: '2026-08-24T10:00:00Z', instrumentation_gap: true },
        { observed_at_utc: '2026-08-24T14:00:00Z', instrumentation_gap: true },
        { ts: '2026-08-24T16:00:00Z', instrumentation_gap: true } // outside window
      ]
    }, { start_ms: Date.parse('2026-08-24T09:00:00Z'), end_ms: Date.parse('2026-08-24T15:00:00Z') });
    expect(gapProvMulti[0].first_at).toBe('2026-08-24T10:00:00.000Z');
    expect(gapProvMulti[0].last_at).toBe('2026-08-24T14:00:00.000Z');

    // buildCoverageGapProvenance with empty history envelope or null or numeric timestamp
    expect(buildCoverageGapProvenance({})).toEqual([]);
    expect(buildCoverageGapProvenance(null)).toEqual([]);
    expect(buildCoverageGapProvenance({ rows: [{ timestamp: 1788282000000, instrumentation_gap: true }] })).toHaveLength(1);

    // buildExclusionDetails without sourceExclusions argument
    const detailsNoSrc = buildExclusionDetails({
      scoped: {},
      deduped: { duplicateCount: 0, conflictCount: 0 },
      seriesId: 'p1',
      metric: 'temp_c'
    });
    expect(detailsNoSrc.total_excluded).toBe(0);

    // sanitizeMarkdownCodeSpan
    expect(sanitizeMarkdownCodeSpan(null)).toBe('');
    expect(sanitizeMarkdownCodeSpan(undefined)).toBe('');

    // normalizeSourceExclusionProvenance single date fields
    const singleDates = normalizeSourceExclusionProvenance([
      { reason: 'r1', count: 1, scope: { type: 'report' }, first_at: '2026-08-24T10:00:00Z' },
      { reason: 'r2', count: 1, scope: { type: 'report' }, last_at: '2026-08-24T12:00:00Z' }
    ]);
    expect(singleDates[0].first_at).toBe('2026-08-24T10:00:00.000Z');
    expect(singleDates[0].last_at).toBeUndefined();
    expect(singleDates[1].last_at).toBe('2026-08-24T12:00:00.000Z');
    expect(singleDates[1].first_at).toBeUndefined();

    // deduplicateAndFilterSamples conflict branch
    const conflictSamples = deduplicateAndFilterSamples([
      { tsMs: 1000, tsIso: '2026-08-24T10:00:00.000Z', value: 24 },
      { tsMs: 1000, tsIso: '2026-08-24T10:00:00.000Z', value: 25 }
    ]);
    expect(conflictSamples.conflictCount).toBe(2);
    expect(conflictSamples.samples).toHaveLength(0);

    // formatExclusionAndGapMarkdown range from ... to ...
    const mdRange = formatExclusionAndGapMarkdown({
      series: [
        {
          name: 'Probe 1',
          metrics: {
            temp_c: {
              hygiene: {
                exclusion_details: {
                  by_reason: {
                    out_of_range: {
                      reason: 'out_of_range',
                      count: 2,
                      first_at: '2026-08-24T10:00:00.000Z',
                      last_at: '2026-08-24T11:00:00.000Z',
                      description: 'Range'
                    }
                  }
                }
              }
            }
          }
        }
      ]
    });
    expect(mdRange).toContain('from 2026-08-24T10:00:00.000Z to 2026-08-24T11:00:00.000Z');

    // formatExclusionAndGapMarkdown without series property
    expect(formatExclusionAndGapMarkdown({})).toContain('**Reading exclusions:** None');
  });

  test('async series seam operations yield in bounded batches and maintain exact equivalence', async () => {
    let yields = 0;
    const yieldFn = jest.fn(async () => { yields++; });

    // 1. parseMetricRowsAsync coverage of candidate exclusions and batching
    const candidateRows = [
      null,
      { timestamp: 'not-a-date', readings: { p1: { temp_c: 24 } } },
      { timestamp: '2026-08-24T10:00:00Z', instrumentation_gap: true, readings: {} },
      { timestamp: '2026-08-24T10:05:00Z', heater_active: true, readings: { p1: { temp_c: 24 } } },
      { timestamp: '2026-08-24T10:10:00Z', readings: { other: { temp_c: 24 } } },
      { timestamp: '2026-08-24T10:15:00Z', readings: { p1: { temp_c: null } } },
      { timestamp: '2026-08-24T10:20:00Z', readings: { p1: { temp_c: NaN } } },
      { timestamp: '2026-08-24T10:25:00Z', readings: { p1: { temp_c: 150 } } },
      { timestamp: '2026-08-24T10:28:00Z', readings: { p1: { humidity_pct: 120 } } },
      { timestamp: '2026-08-24T10:30:00Z', readings: { p1: { temp_c: 24.5, humidity_pct: 60 } } }
    ];

    const historyObj = { rows: candidateRows };
    const asyncParsed = await parseMetricRowsAsync({
      history: historyObj,
      seriesId: 'p1',
      metric: 'temp_c',
      yieldEventLoop: yieldFn,
      batchSize: 2
    });
    expect(asyncParsed.records).toHaveLength(1);
    expect(asyncParsed.records[0].value).toBe(24.5);
    expect(yields).toBeGreaterThan(0);

    // Cache hit branch
    const cachedParsed = await parseMetricRowsAsync({
      history: historyObj,
      seriesId: 'p1',
      metric: 'temp_c'
    });
    expect(cachedParsed).toBe(asyncParsed);

    // Humidity out of range branch in parseMetricRowsAsync
    const humHistory = { rows: candidateRows };
    const humParsed = await parseMetricRowsAsync({
      history: humHistory,
      seriesId: 'p1',
      metric: 'humidity_pct',
      yieldEventLoop: yieldFn,
      batchSize: 2
    });
    expect(humParsed.records).toHaveLength(1);
    expect(humParsed.records[0].value).toBe(60);

    // Sync parseMetricRows with humidity out of range
    const humSyncParsed = parseMetricRows({
      history: { rows: candidateRows },
      seriesId: 'p1',
      metric: 'humidity_pct'
    });
    expect(humSyncParsed.records).toHaveLength(1);
    expect(humSyncParsed.records[0].value).toBe(60);

    // 2. extractMetricRowsAsync without window and with successor
    const windowless = await extractMetricRowsAsync({
      history: { rows: [{ timestamp: '2026-08-24T10:00:00Z', readings: { p1: { temp_c: 24.0 } } }] },
      seriesId: 'p1',
      metric: 'temp_c',
      yieldEventLoop: yieldFn,
      batchSize: 1
    });
    expect(windowless.samples).toHaveLength(1);
    expect(windowless.predecessor).toBeUndefined();

    // extractMetricRowsAsync with predecessor and successor
    const windowWithSuccessor = await extractMetricRowsAsync({
      history: {
        rows: [
          { timestamp: '2026-08-24T08:00:00Z', readings: { p1: { temp_c: 23.0 } } },
          { timestamp: '2026-08-24T10:00:00Z', readings: { p1: { temp_c: 24.0 } } },
          { timestamp: '2026-08-24T14:00:00Z', readings: { p1: { temp_c: 25.0 } } }
        ]
      },
      seriesId: 'p1',
      metric: 'temp_c',
      window: { start_ms: Date.parse('2026-08-24T09:00:00Z'), end_ms: Date.parse('2026-08-24T12:00:00Z'), is_rolling: false },
      yieldEventLoop: yieldFn,
      batchSize: 1
    });
    expect(windowWithSuccessor.predecessor).toBeDefined();
    expect(windowWithSuccessor.successor).toBeDefined();

    // scopeSamplesToWindowAsync with excluded events batch yielding
    const scopeWithExcl = await scopeSamplesToWindowAsync(
      {
        records: [],
        excludedEvents: [
          { tsMs: 1000, reason: 'heater_active' }
        ]
      },
      { start_ms: 500, end_ms: 1500, is_rolling: false },
      { yieldEventLoop: yieldFn, batchSize: 1 }
    );
    expect(scopeWithExcl.inExcluded).toHaveLength(1);

    // 3. buildMetricIntervalsAsync with clipping edge cases (before start, after end, clipStart >= clipEnd)
    const baseMs = 10000;
    const intervalRes = await buildMetricIntervalsAsync({
      samples: [
        { tsMs: 1000, value: 20 },
        { tsMs: 2000, value: 20 }, // t2 <= windowStartMs (10000)
        { tsMs: 11000, value: 22 },
        { tsMs: 12000, value: 22 },
        { tsMs: 20000, value: 25 }, // t1 >= windowEndMs (15000)
        { tsMs: 21000, value: 25 }
      ],
      cadenceMs: 300000,
      barrierTimestamps: new Set([11500]),
      windowStartMs: 10000,
      windowEndMs: 15000,
      yieldEventLoop: yieldFn,
      batchSize: 1
    });
    expect(intervalRes.internalGaps.length).toBeGreaterThan(0);

    // Empty interval samples where minPairMs === null
    const emptyIntervalAsync = await buildMetricIntervalsAsync({
      samples: [],
      cadenceMs: 300000,
      windowStartMs: 10000,
      windowEndMs: 15000,
      yieldEventLoop: yieldFn
    });
    expect(emptyIntervalAsync.knownDurationMs).toBe(0);
    expect(emptyIntervalAsync.leadingGapMs).toBe(5000);

    const emptyIntervalSync = buildMetricIntervals({
      samples: [],
      cadenceMs: 300000,
      windowStartMs: 10000,
      windowEndMs: 15000
    });
    expect(emptyIntervalSync.knownDurationMs).toBe(0);
    expect(emptyIntervalSync.leadingGapMs).toBe(5000);

    // 4. buildMetricSeriesAsync when cadence is unavailable
    const sparseHistory = {
      rows: [
        { timestamp: '2026-08-24T10:00:00Z', readings: { p1: { temp_c: 24 } } }
      ]
    };
    const sparseSeries = await buildMetricSeriesAsync({
      history: sparseHistory,
      seriesId: 'p1',
      metric: 'temp_c',
      window: { start_ms: Date.parse('2026-08-24T00:00:00Z'), end_ms: Date.parse('2026-08-24T23:59:59Z'), duration_ms: 86400000 },
      timezone: 'UTC',
      yieldEventLoop: yieldFn
    });
    expect(sparseSeries.cadence.available).toBe(false);
    expect(sparseSeries.duration.available).toBe(false);

    // Async gap provenance yields during the raw-history filter and during the later
    // aggregation pass, including skipped invalid/out-of-window rows.
    const gapWindow = {
      start_ms: Date.parse('2026-08-24T10:00:00Z'),
      end_ms: Date.parse('2026-08-24T11:00:00Z'),
      is_rolling: false
    };
    const gapRows = [
      { timestamp: 'not-a-date', instrumentation_gap: true },
      { timestamp: '2026-08-24T09:00:00Z', instrumentation_gap: true },
      { timestamp: '2026-08-24T10:30:00Z', instrumentation_gap: { reason: 'wifi_drop' } },
      { timestamp: '2026-08-24T10:45:00Z', instrumentation_gap: { reason: 'wifi_drop' } }
    ];
    const syncGapProvenance = buildCoverageGapProvenance({ rows: gapRows }, gapWindow);
    const gapYield = jest.fn(async () => {});
    const asyncGapProvenance = await buildCoverageGapProvenanceAsync(
      { rows: gapRows },
      gapWindow,
      { yieldEventLoop: gapYield, batchSize: 2 }
    );
    expect(asyncGapProvenance).toEqual(syncGapProvenance);
    expect(asyncGapProvenance).toEqual([expect.objectContaining({ reason: 'wifi_drop', count: 2 })]);
    expect(gapYield).toHaveBeenCalledTimes(6);

    const intervalYield = jest.fn(async () => {});
    await buildMetricIntervalsAsync({
      samples: [{ tsMs: 1000, value: 20 }, { tsMs: 2000, value: 21 }, { tsMs: 3000, value: 22 }],
      cadenceMs: 300000,
      windowStartMs: 10000,
      windowEndMs: 15000,
      yieldEventLoop: intervalYield,
      batchSize: 1
    });
    expect(intervalYield).toHaveBeenCalledTimes(3);
  });

  test('barrier timestamps handle frozen Sets, avoid mutating caller Sets, and recompute on same-size Set mutation', () => {
    const { buildMetricIntervals } = require('../lib/sensor-report-series');
    const samples = [
      { tsMs: 1000, value: 20 },
      { tsMs: 2000, value: 21 },
      { tsMs: 3000, value: 22 }
    ];

    // Frozen Set
    const frozenBarriers = Object.freeze(new Set([1500]));
    const resFrozen = buildMetricIntervals({
      samples,
      cadenceMs: 2000,
      barrierTimestamps: frozenBarriers,
      windowStartMs: 500,
      windowEndMs: 3500
    });
    expect(resFrozen.internalGaps.length).toBe(1);
    expect(resFrozen.internalGaps[0].startMs).toBe(1000);
    expect(resFrozen.internalGaps[0].endMs).toBe(2000);

    // Same-size Set mutation: replace 1500 with 2500 (size is still 1)
    const mutableSet = new Set([1500]);
    const res1 = buildMetricIntervals({
      samples,
      cadenceMs: 2000,
      barrierTimestamps: mutableSet,
      windowStartMs: 500,
      windowEndMs: 3500
    });
    expect(res1.internalGaps[0].startMs).toBe(1000);

    mutableSet.delete(1500);
    mutableSet.add(2500); // Same size (1), different barrier timestamp
    const res2 = buildMetricIntervals({
      samples,
      cadenceMs: 2000,
      barrierTimestamps: mutableSet,
      windowStartMs: 500,
      windowEndMs: 3500
    });
    // Gap should now be at [2000, 3000], not stale [1000, 2000]
    expect(res2.internalGaps[0].startMs).toBe(2000);
    expect(res2.internalGaps[0].endMs).toBe(3000);
    expect(mutableSet.has(2500)).toBe(true);
    expect(mutableSet.size).toBe(1);
  });

  test('scopeSamplesToWindow efficiently handles large duplicate timestamp groups preserving order', async () => {
    const { scopeSamplesToWindow, scopeSamplesToWindowAsync } = require('../lib/sensor-report-series');
    const window = {
      start_ms: 10000,
      end_ms: 20000,
      is_rolling: false
    };

    // Duplicate timestamps before window
    const records = [];
    for (let i = 0; i < 50; i++) {
      records.push({ tsMs: 5000, value: i, id: `before-${i}` });
    }
    // Samples inside window
    for (let i = 0; i < 10; i++) {
      records.push({ tsMs: 10000 + i * 1000, value: 100 + i, id: `in-${i}` });
    }
    // Duplicate timestamps after window
    for (let i = 0; i < 50; i++) {
      records.push({ tsMs: 25000, value: 200 + i, id: `after-${i}` });
    }

    const parsed = {
      records,
      excludedEvents: []
    };

    const syncScoped = scopeSamplesToWindow(parsed, window);
    expect(syncScoped.predecessorGroup).toHaveLength(50);
    expect(syncScoped.predecessorGroup[0].id).toBe('before-0');
    expect(syncScoped.predecessorGroup[49].id).toBe('before-49');
    expect(syncScoped.successorGroup).toHaveLength(50);
    expect(syncScoped.successorGroup[0].id).toBe('after-0');
    expect(syncScoped.successorGroup[49].id).toBe('after-49');

    let yields = 0;
    const asyncScoped = await scopeSamplesToWindowAsync(parsed, window, {
      batchSize: 10,
      yieldEventLoop: async () => { yields++; }
    });
    expect(yields).toBeGreaterThan(0);
    expect(asyncScoped.predecessorGroup).toEqual(syncScoped.predecessorGroup);
    expect(asyncScoped.successorGroup).toEqual(syncScoped.successorGroup);

    // Empty array and non-iterable barrierTimestamps branches
    const resEmptyArray = buildMetricIntervals({
      samples: [{ tsMs: 1000, value: 20 }, { tsMs: 2000, value: 21 }],
      cadenceMs: 2000,
      barrierTimestamps: [],
      windowStartMs: 500,
      windowEndMs: 2500
    });
    expect(resEmptyArray.supportedIntervals.length).toBe(1);

    const resNonIterable = buildMetricIntervals({
      samples: [{ tsMs: 1000, value: 20 }, { tsMs: 2000, value: 21 }],
      cadenceMs: 2000,
      barrierTimestamps: 12345,
      windowStartMs: 500,
      windowEndMs: 2500
    });
    expect(resNonIterable.supportedIntervals.length).toBe(1);

    const { availableMetricDurationAsync } = require('../lib/sensor-report-series');
    const windowClamp = {
      start_ms: 1000,
      end_ms: 5000,
      effective_start_ms: 2000
    };
    const cadenceAvail = { available: true, cadence_ms: 1000 };
    const durRes = await availableMetricDurationAsync({
      samples: [{ tsMs: 1500, value: 20 }, { tsMs: 2500, value: 21 }, { tsMs: 3500, value: 22 }],
      predecessor: null,
      successor: null,
      barrierTimestamps: new Set(),
      cadence: cadenceAvail,
      window: windowClamp,
      dayIntervals: [],
      timezone: 'UTC'
    });
    expect(durRes.duration.available).toBe(true);
    expect(durRes.subIntervals).toBeDefined();
  });
});
