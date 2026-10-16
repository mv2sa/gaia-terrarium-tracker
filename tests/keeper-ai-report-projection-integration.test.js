'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSensorsService } = require('../lib/services/sensors');
const { buildReportProjection } = require('../lib/keeper-ai/report-projection');
const { validateModelResponse } = require('../lib/keeper-ai/safety-validator');
const { AS_OF, createService, makePaths } = require('./helpers/report-service-fixture');

describe('Keeper AI real report: coverage-qualified insight, not invented fixture arithmetic', () => {
  let root;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-real-report-')); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  async function generate(lineage) {
    const paths = makePaths(root);
    fs.writeFileSync(paths.baselineJsonFile, JSON.stringify({ environment_targets: {
      temperature_day: { min_c: 24, max_c: 28 }, temperature_basking: { min_c: 29, max_c: 32 },
      humidity_day: { min_pct: 60, max_pct: 75 }, source: 'manual' } }));
    const instant = Date.parse(AS_OF), events = [];
    for (const [start, minutes, temperature] of [[instant - 30 * 3600000, 720, 24], [instant - 9 * 3600000, 540, 24.04]]) {
      for (let minute = 0; minute < minutes; minute++) {
        for (const [raw_unit, raw_value] of [['C', temperature], ['%', 65]]) events.push({
          observed_at_utc: new Date(start + minute * 60000).toISOString(), event_type: 'reading', label: 'upper', raw_unit, raw_value,
          producer_id: 'fixture-producer', ...(lineage ? { calibration_revision_id: 'fixture-calibration' } : {}) });
      }
    }
    const projector = createSensorsService({ selectedSource: 'server', logicalSeriesResolver: { resolveDescriptor: () => ({
      series_id: 'probe-a', name: 'Upper probe', recorded_label: 'upper', purpose: 'ambient', metadata_status: 'resolved' }) } });
    const history = projector.projectCanonicalRows(events, { format: 'v2', terrariumId: paths.terrarium.id });
    const load = jest.fn(async () => ({ source: 'synthetic-authority', diagnostics: [], terrariumHistory: history }));
    const { service } = createService(root, { sensorsService: {
      trendWindowResolver: { getTimezone: () => 'Etc/UTC' }, loadSensorHistoryWindow: load,
      fetchLatest: jest.fn(async () => ({ contract_version: 'sensor-telemetry-v2', timestamp: AS_OF,
        probe_series: history.probe_series, readings: { 'probe-a': { temp_c: 24.04, humidity_pct: 65 } } })) } });
    const result = await service.buildReport(paths, { timeframe: '2' });
    expect(result.status).toBeUndefined();
    expect(result.body.contract_version).toBe('keeper-report-v1');
    const callsBeforeProjection = load.mock.calls.length;
    const projection = buildReportProjection({ report: result.body, savedAt: AS_OF });
    expect(load).toHaveBeenCalledTimes(callsBeforeProjection);
    return { report: result.body, projection };
  }

  test('projects actual limited-window coverage, means, lineage and limitations into a useful synthesis', async () => {
    const { report, projection } = await generate(true);
    const comparison = report.changes.climate.comparisons.find(item => item.metric === 'temp_c');
    expect(comparison).toBeDefined();
    expect(comparison.status).toBe('available');
    expect(comparison.continuity).toBe('continuous');
    expect(comparison.comparison_basis).toBe('limited_windows');
    expect(comparison.coverage_limited).toBe(true);
    expect(comparison.to.partial_date).toBe(true);
    expect(comparison.from.partial_date).toBe(false);
    expect(comparison.limitations.length).toBeGreaterThan(0);
    expect(comparison.from.n).toBeGreaterThan(0);
    expect(comparison.to.n).toBeGreaterThan(0);
    expect(comparison.from.supported_ms).toBeGreaterThan(0);
    expect(comparison.to.supported_ms).toBeGreaterThan(0);
    expect(comparison.from.supported_ms).toBeLessThan(comparison.from.duration_ms);
    expect(comparison.to.supported_ms).toBeLessThanOrEqual(comparison.to.duration_ms);
    expect(comparison.to.coverage_pct).toBeGreaterThan(comparison.from.coverage_pct);
    expect(comparison.from.value).toBeCloseTo(24);
    expect(comparison.to.value).toBeCloseTo(24.04);
    expect(comparison.delta).toBeCloseTo(0.04);
    const entry = [...projection.evidenceMap.values()].find(item => item.value.type === 'climate_comparison' && item.value.metric === 'temp_c');
    expect(entry).toBeDefined();
    expect(entry.value.from).toEqual(comparison.from);
    expect(entry.value.to).toEqual(comparison.to);
    expect(entry.value.delta).toBe(comparison.delta);
    expect(entry.value.limitations).toEqual(comparison.limitations);
    expect(projection.evidenceMap.get('ev_targets_1').value.temperature_basking).toEqual({ min_c: 29, max_c: 32 });
    const answer = { answer: 'Greater measured coverage and a small supported-window mean shift still do not establish whole-period stability. Missing intervals and a partial final date limit the comparison.',
      evidence_backed_findings: [{ title: 'Compare support before interpreting stability', detail: 'The measured windows cover different portions of their dates; a small mean shift cannot describe the unmeasured intervals.',
        evidence_ids: [entry.id], review_order: 'Review first', confidence: 'Medium' }],
      missing_limited_evidence: ['The final date is partial and uncovered intervals remain unknown.'],
      manual_questions_checks: ['Inspect the recorded probe coverage and gaps before drawing a timing conclusion.'], approved_source_views: [entry.id] };
    expect(validateModelResponse(answer, new Set(projection.evidenceMap.keys()), { evidenceMap: projection.evidenceMap }).answer).toBe(answer.answer);
  });

  test('missing recorded lineage remains unavailable rather than inventing continuity or delta', async () => {
    const { report, projection } = await generate(false);
    const comparison = report.changes.climate.comparisons.find(item => item.metric === 'temp_c');
    expect(comparison).toBeDefined();
    expect(comparison.status).toBe('unavailable');
    expect(comparison.delta).toBeNull();
    expect(comparison.continuity).not.toBe('continuous');
    const projected = [...projection.evidenceMap.values()].find(item => item.value.type === 'climate_comparison' && item.value.metric === 'temp_c');
    expect(projected.value.delta).toBeNull();
    expect(projected.value.continuity).toBe(comparison.continuity);
  });
});
