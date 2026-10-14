'use strict';

const { projectConfigurationChanges, formatDefaultSummary } = require('../lib/report-changes');
const { buildComparisonRow, buildReferenceComparisonsContainer } = require('../lib/report-changes-climate');
const { prepareMetricSeries } = require('../lib/sensor-report-event-metrics');

const period = { startMs: Date.parse('2026-03-01T00:00:00Z'), endMs: Date.parse('2026-03-03T00:00:00Z'), timezone: 'UTC' };

test('neither partial-value sanitization nor a dishonest writer summary can leak removed fields', () => {
  const changeLog = [
    { timestamp: '2026-03-02T00:00:00Z', category: 'plants', path: 'plants.ground', action: 'added', old_value: null,
      new_value: { name: 'Fern', photo_path: '/home/SYNTH/p.jpg', api_token: 'SYNTH_TOK' },
      summary: 'Added plants: /home/SYNTH/p.jpg SYNTH_TOK' },
    { timestamp: '2026-03-02T01:00:00Z', category: 'schedule', path: 'schedules.ventilation.fans', action: 'changed',
      old_value: 'Morning #1', new_value: 'Evening <5cm', summary: 'UNTRUSTED_DISAGREEING_SUMMARY' }
  ];
  const original = JSON.stringify(changeLog);
  const result = projectConfigurationChanges({ changeLog, period });
  expect(result.events[0]).toMatchObject({ new_value: null, new_value_available: false, new_value_state: 'withheld' });
  const encoded = JSON.stringify(result);
  for (const marker of ['SYNTH_TOK', '/home/SYNTH', 'UNTRUSTED_DISAGREEING_SUMMARY']) expect(encoded).not.toContain(marker);
  expect(result.events[1].summary).toBe('Changed schedules.ventilation.fans: Morning #1 → Evening <5cm');
  expect(JSON.stringify(changeLog)).toBe(original);
});

test('generated summaries use bounded, sanitized recorded values and distinguish null/unset/unavailable', () => {
  const recorded = value => ({ state: 'recorded', value });
  expect(formatDefaultSummary('changed', 'schedules.fan', recorded(null), recorded(true))).toBe('Changed schedules.fan: null → true');
  expect(formatDefaultSummary('removed', 'plants[0]', recorded({ name: 'Fern' }), { state: 'unset' })).toBe('Removed plants[0]: {"name":"Fern"}');
  expect(formatDefaultSummary('added', 'plants[0]', { state: 'unset' }, recorded('a'.repeat(141)))).toBe(`Added plants[0]: ${'a'.repeat(140)}…`);
});

test('year-range comparisons use date indexes, not full-array filters or interval traversal per date', () => {
  const start = Date.parse('2024-01-01T00:00:00Z');
  const hour = 3600000;
  const samples = Array.from({ length: 366 * 24 + 1 }, (_, index) => ({ tsMs: start + index * hour, value: 20 }));
  const intervals = samples.slice(0, -1).map(sample => ({ startMs: sample.tsMs, endMs: sample.tsMs + hour, value: sample.value }));
  const series = prepareMetricSeries({ samples, supportedIntervals: intervals, cadence: { available: true } });
  Object.defineProperty(series, '_lineage', { value: { entries: samples.map(sample => ({ tsMs: sample.tsMs,
    producer_id: 'synthetic-producer', calibration_revision_id: 'synthetic-calibration', available: true })), unlineagedCount: 0 } });
  const sampleFilter = jest.spyOn(samples, 'filter');
  const intervalSome = jest.spyOn(series.supportedIntervals, 'some');
  const intervalIteration = jest.spyOn(series.supportedIntervals, Symbol.iterator);
  try {
    const row = buildComparisonRow({ descriptor: { series_id: 'probe-one', name: 'Recorded probe' }, metric: 'temp_c',
      seriesData: series, period: { startMs: start, endMs: start + 366 * 24 * hour, timezone: 'UTC' }, timezone: 'UTC' });
    expect(row.status).toBe('available');
    expect(row.expected_complete_dates).toBe(366);
    expect(row.from.n).toBe(24);
    expect(row.to.n).toBe(24);
    expect(sampleFilter).not.toHaveBeenCalled();
    expect(intervalSome).not.toHaveBeenCalled();
    expect(intervalIteration).not.toHaveBeenCalled();
  } finally { jest.restoreAllMocks(); }
});

test('unsupported manufactured intervals do not invent a contributing sample', () => {
  const seriesData = { cadence: { available: true }, samples: [], supportedIntervals: [
    { startMs: period.startMs, endMs: period.startMs + 60000, value: 20 },
    { startMs: period.startMs + 86400000, endMs: period.startMs + 86460000, value: 21 }
  ] };
  const row = buildComparisonRow({ descriptor: { series_id: 'probe-one' }, metric: 'temp_c', seriesData, period });
  expect(row.status).toBe('unavailable');
  expect(row.comparable_complete_dates).toBe(0);
  expect(row.delta).toBeNull();
});

test('a configuration lookup failure remains unavailable even when reference identity cannot be established', () => {
  const result = buildReferenceComparisonsContainer({ referenceZone: null, referenceLoadStatus: 'unavailable' });
  expect(result).toMatchObject({ status: 'unavailable', source_id: null, source_name: null, comparisons: [] });
  expect(result.reason).not.toBe('not_configured');
});

test('otherwise comparable measurements never invent absent lineage provenance', () => {
  const samples = [{ tsMs: period.startMs, value: 20 }, { tsMs: period.startMs + 86400000, value: 21 }];
  const seriesData = { cadence: { available: true }, samples,
    supportedIntervals: samples.map(sample => ({ startMs: sample.tsMs, endMs: sample.tsMs + 60000, value: sample.value })) };
  const row = buildComparisonRow({ descriptor: { series_id: 'probe-one' }, metric: 'temp_c', seriesData, period });
  expect(row.comparable_complete_dates).toBe(2);
  expect(row.status).toBe('unavailable');
  expect(row.reason).toBe('series_continuity_unavailable');
  expect(row.delta).toBeNull();
});

test('paths with directory separators or non-property syntax are excluded without leaking', () => {
  const changeLog = [
    { timestamp: '2026-03-02T00:00:00Z', category: 'hardware', path: 'enclosure./home/private-install/name', action: 'changed',
      old_value: 'old', new_value: 'new' }
  ];
  const result = projectConfigurationChanges({ changeLog, period });
  expect(result.events).toHaveLength(0);
  expect(result.provenance.excluded_count).toBe(1);
  const json = JSON.stringify(result);
  expect(json).not.toContain('private-install');
});

test('unlineaged readings outside the contributing range do not poison an otherwise continuous comparison', () => {
  const day1 = period.startMs;
  const day2 = period.startMs + 86400000;
  const samples = [{ tsMs: day1 + 1000, value: 20 }, { tsMs: day2 + 1000, value: 22 }];
  const intervals = [
    { startMs: day1 + 1000, endMs: day1 + 60000, value: 20 },
    { startMs: day2 + 1000, endMs: day2 + 60000, value: 22 }
  ];
  const seriesData = prepareMetricSeries({ samples, supportedIntervals: intervals, cadence: { available: true } });
  Object.defineProperty(seriesData, '_lineage', {
    value: {
      entries: [
        // Prior-day reading outside the period lacks lineage
        { tsMs: period.startMs - 86400000, producer_id: null, calibration_revision_id: null, available: false, conflict: false },
        // Readings inside the contributing days are continuous
        { tsMs: day1 + 1000, producer_id: 'prod-1', calibration_revision_id: 'cal-1', available: true, conflict: false },
        { tsMs: day2 + 1000, producer_id: 'prod-1', calibration_revision_id: 'cal-1', available: true, conflict: false }
      ],
      unlineagedCount: 1
    }
  });
  const row = buildComparisonRow({ descriptor: { series_id: 'probe-1', name: 'Probe 1' }, metric: 'temp_c', seriesData, period });
  expect(row.status).toBe('available');
  expect(row.continuity).toBe('continuous');
  expect(row.delta).toBe(2);
});

test('reference container falls back to ambientHistory.probe_series when ambientEvidence is null', () => {
  const { buildReferenceComparisonsContainer } = require('../lib/report-changes-climate');
  const res = buildReferenceComparisonsContainer({
    referenceZone: { id: 'ref-zone', name: 'Reference Zone' },
    referenceLoadStatus: 'available',
    ambientEvidence: null,
    ambientHistory: {
      probe_series: [{ series_id: 'amb-1', name: 'Ambient Probe' }]
    },
    period,
    timezone: 'UTC'
  });
  expect(res.status).toBe('unavailable');
  expect(res.comparisons).toHaveLength(2);
  expect(res.comparisons[0].series_id).toBe('amb-1');

  const resEmpty = buildReferenceComparisonsContainer({
    referenceZone: { id: 'ref-zone', name: 'Reference Zone' },
    referenceLoadStatus: 'available',
    ambientEvidence: null,
    ambientHistory: null,
    period,
    timezone: 'UTC'
  });
  expect(resEmpty.status).toBe('unavailable');
  expect(resEmpty.reason).toBe('source_unavailable');

  const resDeselectedNoLog = projectConfigurationChanges({
    changeLog: null,
    period,
    inclusions: { includeSchedules: false, includeSubstrate: false, includeCleanupCrew: false, includePlants: false }
  });
  expect(resDeselectedNoLog.status).toBe('not_included');
  expect(resDeselectedNoLog.provenance.retained_count).toBe(0);
});
