'use strict';

// Production-shaped quantity journey. Every telemetry value is computed by the real producers
// (createDiagnosticTelemetryReport, buildClimateComparisonsContainer, projectConfigurationChanges)
// over a numeric-name probe, fractional readings, a real gap, calibration/source lineage changes
// and calibration/source-change exclusion provenance. No producer section is filtered, deleted or
// hand-simplified; compaction is the projection's own bounded omission ledger.
// Provider responses are deterministic hand-authored fixtures, not evidence of provider reliability.

const { validateModelResponse } = require('../lib/keeper-ai/safety-validator');
const { buildReportProjection } = require('../lib/keeper-ai/report-projection');
const { extractScalarInventory } = require('../lib/keeper-ai/scalar-inventory');
const { createDiagnosticTelemetryReport } = require('../lib/diagnostic-telemetry');
const { buildClimateComparisonsContainer } = require('../lib/report-changes-climate');
const { projectConfigurationChanges } = require('../lib/report-changes');
const {
  createQuantityFixture,
  mockGoogleTurnResponse,
  makeMockResponse
} = require('./helpers/keeper-ai-quantity-fixture');

const PRESETS = {
  overview: 'Find meaningful patterns and connections in this saved report, explain the supporting facts and evidence limits, and point out what I might have overlooked. Do not invent statistics or assume causes.',
  changed: 'What changed in this report? Connect recorded trends and changes only where this saved snapshot supports them.',
  review: 'Why did these items appear for review? Explain the supporting facts and their limits without diagnosing a cause.',
  missing: 'What evidence is missing, and which gaps most limit the interpretation of this report?',
  comparison: 'What can an equal-period comparison tell me using only comparisons already present in this saved report? If no comparable evidence is included, say what is missing; do not fetch or invent another period.',
  veterinarian: 'Prepare a factual handoff I could share with a veterinarian using only this saved report: recorded observations, dates, measurements, gaps, and questions. Do not diagnose. Do not recommend treatment. Keep this handoff factual; environmental monitoring is not veterinary advice.'
};

function reportResponse(payload) {
  return {
    answer: payload.answer,
    evidence_backed_findings: payload.findings,
    missing_limited_evidence: payload.missing || [],
    manual_questions_checks: payload.checks || [],
    approved_source_views: payload.views || [...new Set(payload.findings.flatMap(f => f.evidence_ids))]
  };
}

describe('Keeper AI quantity production journeys (v4 producer fixture)', () => {
  let fixture;
  let mockFetch;
  let diagnosticService;
  let keeperAiService;
  let recordedRequests;
  let ownerReq;
  let keeperReq;

  const terrariumId = 'primary';
  const savedAt = '2026-08-24T18:00:00.000Z';
  const start = Date.parse('2026-08-17T00:00:00.000Z');
  const end = Date.parse('2026-08-24T18:00:00.000Z');

  beforeEach(() => {
    ({
      fixture,
      mockFetch,
      diagnosticService,
      keeperAiService,
      recordedRequests,
      ownerReq,
      keeperReq
    } = createQuantityFixture({ terrariumId }));
  });

  afterEach(() => {
    fixture.cleanup();
    jest.restoreAllMocks();
  });

  async function buildProductionReport() {
    const descriptors = [
      { series_id: 'upper', name: 'Probe 37', purpose: 'Air monitoring', recorded_label: 'Upper', metadata_status: 'resolved' },
      { series_id: 'lower', name: 'Lower Canopy', purpose: 'Air monitoring', recorded_label: 'Lower', metadata_status: 'resolved' }
    ];
    const rows = [];
    for (let at = start; at < end; at += 3600000) {
      if (at >= start + 24 * 3600000 && at < start + 28 * 3600000) continue; // real 4h internal gap
      const hour = new Date(at).getUTCHours();
      const daylight = hour >= 8 && hour < 20;
      const dayIndex = Math.floor((at - start) / 86400000);
      // Calibration/source revisions change mid-window, producing a real series_changed comparison.
      const upperCal = `cal-${dayIndex < 3 ? 1 : 2}`;
      rows.push({
        timestamp: new Date(at).toISOString(),
        heater_active: false,
        readings: {
          upper: {
            temp_c: 24.13 + (daylight ? 4.07 : 0),
            humidity_pct: 61.37 - (daylight ? 11.11 : 0),
            _lineage: {
              temp_c: { available: true, producer_id: 'sensor-a', calibration_revision_id: upperCal },
              humidity_pct: { available: true, producer_id: 'sensor-a', calibration_revision_id: upperCal }
            }
          },
          lower: {
            temp_c: 23.41 + (daylight ? 3.29 : 0),
            humidity_pct: 63.71 - (daylight ? 9.43 : 0),
            _lineage: {
              temp_c: { available: true, producer_id: 'sensor-b', calibration_revision_id: 'cal-b1' },
              humidity_pct: { available: true, producer_id: 'sensor-b', calibration_revision_id: 'cal-b1' }
            }
          }
        }
      });
    }
    const terrariumHistory = {
      contract_version: 'sensor-telemetry-v2',
      probe_series: descriptors,
      rows,
      source_exclusion_provenance: [
        { reason: 'calibration_pending', count: 3, scope: { type: 'report' },
          first_at: '2026-08-20T02:00:00Z', last_at: '2026-08-20T03:00:00Z' },
        { reason: 'source_changed', count: 2, scope: { type: 'series', series_id: 'upper' },
          first_at: '2026-08-21T02:00:00Z', last_at: '2026-08-21T03:00:00Z' }
      ]
    };
    const sensorsService = {
      trendWindowResolver: { getTimezone: () => 'Etc/UTC' },
      fetchLatest: async () => ({
        timestamp: '2026-08-24T18:00:00.000Z',
        readings: { upper: { temp_c: 24.13, humidity_pct: 61.37 }, lower: { temp_c: 23.41, humidity_pct: 63.71 } }
      }),
      loadSensorHistoryWindow: async () => ({
        source: 'server_sensor_authority', metadata: { cache_partial: false }, diagnostics: [],
        terrariumHistory,
        ambientHistory: { contract_version: 'sensor-telemetry-v2', probe_series: [], rows: [] }
      })
    };
    const reportHelper = createDiagnosticTelemetryReport({
      sensorsService, piClient: { getJson: async () => null }, logicalSeriesResolver: null,
      isReferenceZone: () => false, getRegistryTerrariums: () => [], referenceZoneId: 'ambient',
      getSensorTerrariumParam: t => t.id, dateFactory: () => new Date(savedAt)
    });
    const telemetry = await reportHelper.buildSensorTelemetryReport({ id: terrariumId, has_sensors: true }, {
      timeframe: '7', structured: true, asOf: savedAt,
      baseline: { schedules: { main_lights: [{ start_time: '08:00', end_time: '20:00' }] } }
    });

    // Comparisons must use the RAW producer evidence: telemetry.details.evidence is the
    // presentation copy and has already dropped the per-series lineage used for continuity.
    const selected = telemetry.evidence.windows.find(window => window.window.mode === 'selected_period');
    const period = { startMs: selected.window.start_ms, endMs: selected.window.end_ms, timezone: 'Etc/UTC' };
    const climate = buildClimateComparisonsContainer({
      evidence: telemetry.evidence, history: terrariumHistory, period, timezone: 'Etc/UTC',
      terrarium: { has_sensors: true }
    });
    const configuration = projectConfigurationChanges({
      changeLog: [{
        timestamp: '2026-08-20T10:00:00Z', category: 'schedule',
        path: 'schedules.mist_king[0].duration_minutes', action: 'changed', old_value: 2.5, new_value: 3.5
      }],
      period
    });

    return {
      contract_version: 'keeper-report-v1',
      scope: { id: terrariumId, name: 'Main Vivarium', kind: 'enclosure' },
      period: { startDate: selected.window.start_date, endDate: selected.window.end_date, timezone: 'UTC' },
      temperature_unit: 'c',
      sections: [
        { key: 'targets', label: 'Environmental targets', state: 'included', records: [
          { label: 'Daytime temperature target', temperature_day: { min_c: 22.3, max_c: 28.7 }, humidity_day: { min_pct: 50.1, max_pct: 70.3 } }
        ] },
        { key: 'lengths', label: 'Resident lengths', state: 'included', records: Array.from({ length: 51 }, () => ({
          resident: 'Godofredo', millimetres: '142.5', source_value: '5.61', source_unit: 'in', date: '2026-08-20'
        })) },
        { key: 'notes', label: 'Keeper notes', state: 'included', records: [
          { date: '2026-08-21', notes: 'private note /home/keeper/secret.txt ops@example.com' }
        ] }
      ],
      telemetry,
      changes: { climate, configuration }
    };
  }

  test('all six exact presets and a follow-up validate against the same fully-produced projection', async () => {
    const fullReport = await buildProductionReport();
    const projection = buildReportProjection({
      report: fullReport,
      savedAt,
      model: { id: 'gemini-4-argon', name: 'Gemini 4 Argon' }
    });
    const em = projection.evidenceMap;

    // Real compaction over the unfiltered producer payload, with the notes exclusion recorded.
    expect(projection.manifest.compaction).toBe(true);
    expect(projection.manifest.omissions.length).toBeGreaterThan(0);
    expect(projection.projectionText).toContain('Omitted evidence exists');
    // The fixture keeps every producer section; nothing is filtered out to make the guard pass.
    expect(fullReport.telemetry.details.event_response).toBeDefined();
    expect(fullReport.telemetry.details.evidence.windows.some(w => w.daily_consistency)).toBe(true);
    expect(fullReport.telemetry.details.evidence.windows.length).toBeGreaterThanOrEqual(2);
    expect(fullReport.telemetry.details.source_exclusion_provenance).toHaveLength(2);
    const selectedWindow = fullReport.telemetry.evidence.windows.find(window => window.window.mode === 'selected_period');
    expect(fullReport.period.startDate).toBe(selectedWindow.window.start_date);
    expect(fullReport.period.endDate).toBe(selectedWindow.window.end_date);
    const findFact = predicate => {
      const found = [...em].find(([, fact]) => predicate(fact.value));
      expect(found).toBeDefined();
      return found;
    };
    const [upperTempId, upperTemp] = findFact(value => value?.type === 'metric_summary' && value.series_id === 'upper' &&
      value.metric === 'temp_c' && value.window?.mode === 'selected_period');
    const [lowerTempId, lowerTemp] = findFact(value => value?.type === 'metric_summary' && value.series_id === 'lower' &&
      value.metric === 'temp_c' && value.window?.mode === 'selected_period');
    const [configId, config] = findFact(value => value?.type === 'configuration_change');
    const [lengthId, length] = findFact(value => value && typeof value === 'object' && Object.hasOwn(value, 'millimetres'));
    findFact(value => value && typeof value === 'object' && Object.hasOwn(value, 'temperature_day'));
    const [upperComparisonId, upperComparison] = findFact(value => value?.type === 'climate_comparison' &&
      value.series_id === 'upper' && value.metric === 'temp_c');
    const [lowerComparisonId, lowerComparison] = findFact(value => value?.type === 'climate_comparison' &&
      value.series_id === 'lower' && value.metric === 'temp_c');

    expect(upperTemp.value.name).toBe('Probe 37');
    expect(upperTemp.value.sample_stats).toMatchObject({ mean: 26.24, iqr: 4.07 });
    expect(upperTemp.value.sample_stats.min).toBe(24.13);
    expect(upperTemp.value.sample_stats.max).toBe(28.2);
    expect(upperTemp.value.duration.internal_gaps).toMatchObject({ count: 1, total_hours: 4 });
    expect(upperTemp.value.duration.trailing_gap_hours).toBe(1);
    // The raw producer lineage makes the Upper/Probe 37 series genuinely changed, while the
    // stable Lower Canopy series keeps an available comparison.
    expect(upperComparison.value.status).toBe('unavailable');
    expect(upperComparison.value.reason).toBe('series_changed');
    expect(upperComparison.value.continuity).toBe('series_changed');
    expect(upperComparison.value.delta).toBeNull();
    expect(Number.isFinite(upperComparison.value.from.value)).toBe(true);
    expect(Number.isFinite(upperComparison.value.to.value)).toBe(true);
    expect(lowerComparison.value.status).toBe('available');
    expect(lowerComparison.value.reason).toBeNull();
    expect(lowerComparison.value.continuity).toBe('continuous');
    expect(Number.isFinite(lowerComparison.value.delta)).toBe(true);
    expect(config.value.old).toEqual({ state: 'recorded', value: 2.5, display: null, unit: 'min' });
    expect(config.value.new).toEqual({ state: 'recorded', value: 3.5, display: null, unit: 'min' });

    // Notes are genuinely excluded, never deleted from the input fixture.
    expect(fullReport.sections.some(section => section.key === 'notes')).toBe(true);
    expect(em.has('ev_notes_1')).toBe(false);
    expect(projection.projectionText).not.toContain('private note');
    expect(projection.projectionText).not.toContain('/home/keeper');
    expect(projection.projectionText).not.toContain('ops@example.com');

    diagnosticService.getLatestReport = async () => ({ status: 'saved', saved_at: savedAt, report: fullReport });

    await keeperAiService.setKey({ req: ownerReq, body: { key: 'AIzaSyD-dummy-prod-key', consent: true } });
    fixture.advanceClock(35000);
    await keeperAiService.listModels({ req: ownerReq });
    await keeperAiService.updateSettings({ req: ownerReq, body: { model: 'gemini-4-argon', daily_limit: 100 } });
    fixture.advanceClock(35000);
    await keeperAiService.runTest({ req: ownerReq });
    await keeperAiService.updateSettings({ req: ownerReq, body: { enabled: true } });

    let activePayload = null;
    mockFetch.mockImplementation(async (url, options) => {
      const parsedUrl = new URL(url);
      recordedRequests.push({ url, body: options?.body ? JSON.parse(options.body) : null });
      if (parsedUrl.pathname.includes(':countTokens')) return makeMockResponse({ totalTokens: 250 });
      if (parsedUrl.pathname.includes(':generateContent')) return makeMockResponse(mockGoogleTurnResponse(activePayload));
      return makeMockResponse({ error: 'Not Found' }, 404);
    });

    async function prepare(preset, question = PRESETS[preset]) {
      fixture.advanceClock(35000);
      return keeperAiService.prepareReview({
        req: keeperReq, body: { saved_at: savedAt, question, include_notes: false }
      });
    }

    async function turn(prepared, payload, question) {
      activePayload = payload;
      fixture.advanceClock(35000);
      return keeperAiService.turnReview({
        req: keeperReq, reviewId: prepared.review_id, body: { question, consent: true }
      });
    }

    // Values used by the reference-bearing deterministic responses come from actual producer facts.
    // Retained facts no longer carry a duplicate inventory; rederive it deterministically here.
    const tokenFor = (fact, path) => {
      const found = extractScalarInventory(fact.id, fact.value).inventory.find(i => i.path === path);
      expect(found).toBeDefined();
      return found.token;
    };

    const upperStats = upperTemp.value.sample_stats;
    const lowerStats = lowerTemp.value.sample_stats;
    const upperCadence = upperTemp.value.cadence.cadence_minutes;
    const internalGapHours = upperTemp.value.duration.internal_gaps.total_hours;
    const trailingGapHours = upperTemp.value.duration.trailing_gap_hours;
    const lowerChange = lowerComparison.value.delta;
    const lowerComparable = lowerComparison.value.comparable_complete_dates;
    const lowerFrom = lowerComparison.value.from.value;
    const lowerTo = lowerComparison.value.to.value;
    const upperFrom = upperComparison.value.from.value;
    const upperTo = upperComparison.value.to.value;
    const lengthMm = Number(length.value.millimetres);
    const lengthDate = length.value.date;

    const upperMeanTok = tokenFor(upperTemp, 'sample_stats.mean');
    const upperIqrTok = tokenFor(upperTemp, 'sample_stats.iqr');
    const upperMaxTok = tokenFor(upperTemp, 'sample_stats.max');
    const upperCadenceTok = tokenFor(upperTemp, 'cadence.cadence_minutes');
    const internalGapTok = tokenFor(upperTemp, 'duration.internal_gaps.total_hours');
    const trailingGapTok = tokenFor(upperTemp, 'duration.trailing_gap_hours');

    const lowerMaxTok = tokenFor(lowerTemp, 'sample_stats.max');
    const lowerDeltaTok = tokenFor(lowerComparison, 'delta');
    const lowerDatesTok = tokenFor(lowerComparison, 'comparable_complete_dates');
    const lowerFromTok = tokenFor(lowerComparison, 'from.value');
    const lowerToTok = tokenFor(lowerComparison, 'to.value');

    const upperFromTok = tokenFor(upperComparison, 'from.value');
    const upperToTok = tokenFor(upperComparison, 'to.value');

    const configOldTok = tokenFor(config, 'old.value');
    const configNewTok = tokenFor(config, 'new.value');

    const lengthMmTok = tokenFor(length, 'millimetres');
    const lengthDateTok = tokenFor(length, 'date');

    // 1. Overview: exact fractional producer stats via reference tokens plus closed sensor-name clause.
    const overviewReview = await prepare('overview');
    const overview = await turn(overviewReview, reportResponse({
      answer: `The sensor named "Probe 37" recorded a mean temperature of ${upperMeanTok} with an interquartile range of ${upperIqrTok} at a ${upperCadenceTok} cadence.`,
      findings: [{ title: 'Upper probe thermal profile', detail: `The sensor named "Probe 37" recorded a mean of ${upperMeanTok} and an interquartile range of ${upperIqrTok} at a ${upperCadenceTok} cadence.`,
        evidence_ids: [upperTempId], review_order: 'Review first', confidence: 'High' }]
    }), PRESETS.overview);
    expect(overview.response.answer).toContain(`${upperStats.mean}C`);
    expect(overview.response.answer).toContain(`${upperCadence} min`);
    expect(overview.response.answer).toContain('Probe 37');
    expect(overview.response.answer).not.toContain('{{q:');
    expect(overview.response.evidence_backed_findings[0].detail).not.toContain('{{q:');
    expect(overview.remaining_followups).toBeNull();

    // One follow-up on the same pinned projection.
    const followupQuestion = 'How large were the recorded gaps in this series?';
    const followup = await turn(overviewReview, reportResponse({
      answer: `The saved telemetry records a ${internalGapTok} internal gap and a ${trailingGapTok} trailing gap.`,
      findings: [{ title: 'Recorded gaps', detail: `Recording contains a ${internalGapTok} internal gap and a ${trailingGapTok} trailing gap.`,
        evidence_ids: [upperTempId], review_order: 'Review next', confidence: 'Medium' }]
    }), followupQuestion);
    expect(followup.response.answer).toContain(`${internalGapHours}h`);
    expect(followup.response.answer).toContain(`${trailingGapHours}h`);
    expect(followup.response.answer).not.toContain('{{q:');
    expect(followup.remaining_followups).toBeNull();

    // 2. Changed: an available stable-lineage change, a genuine series_changed comparison, and
    // the actual timer duration change.
    const changedReview = await prepare('changed');
    const changed = await turn(changedReview, reportResponse({
      answer: `The Lower Canopy comparison records a ${lowerDeltaTok} temperature change across ${lowerDatesTok} complete dates (from ${lowerFromTok} to ${lowerToTok}). The upper probe comparison is unavailable because the source series changed, so the missing change is not zero; its retained endpoints are ${upperFromTok} and ${upperToTok}. The misting timer duration changed from ${configOldTok} to ${configNewTok}.`,
      findings: [
        { title: 'Stable comparison', detail: `The Lower Canopy comparison records a ${lowerDeltaTok} change across ${lowerDatesTok} complete dates from ${lowerFromTok} to ${lowerToTok}.`,
          evidence_ids: [lowerComparisonId], review_order: 'Review first', confidence: 'High' },
        { title: 'Unavailable comparison', detail: `The upper probe comparison is unavailable because the source series changed, so the missing change is not zero; retained endpoints are ${upperFromTok} and ${upperToTok}.`,
          evidence_ids: [upperComparisonId], review_order: 'Review next', confidence: 'High' },
        { title: 'Timer duration change', detail: `The misting timer duration changed from ${configOldTok} to ${configNewTok}.`,
          evidence_ids: [configId], review_order: 'Context', confidence: 'High' }
      ]
    }), PRESETS.changed);
    expect(changed.response.answer).toContain(`${lowerChange}C`);
    expect(changed.response.answer).toContain(`${upperFrom}C`);
    expect(changed.response.answer).toContain('2.5 min');
    expect(changed.response.answer).not.toContain('{{q:');
    expect(changed.remaining_followups).toBeNull();

    // 3. Review: two actual probes with fractional maxima.
    const reviewReview = await prepare('review');
    const review = await turn(reviewReview, reportResponse({
      answer: `The sensor named "Probe 37" reached ${upperMaxTok} while the Lower Canopy probe reached ${lowerMaxTok}, a probe difference worth inspecting.`,
      findings: [{ title: 'Probe difference', detail: `The sensor named "Probe 37" reached ${upperMaxTok} and the Lower Canopy probe reached ${lowerMaxTok}.`,
        evidence_ids: [upperTempId, lowerTempId], review_order: 'Review first', confidence: 'Medium' }]
    }), PRESETS.review);
    expect(review.response.answer).toContain(`${upperStats.max}C`);
    expect(review.response.answer).toContain(`${lowerStats.max}C`);
    expect(review.response.answer).not.toContain('{{q:');
    expect(review.remaining_followups).toBeNull();

    // 4. Missing: the real gap, with a calibration/source-change manual check and no invented numbers.
    const missingReview = await prepare('missing');
    const missing = await turn(missingReview, reportResponse({
      answer: `The saved telemetry records a ${internalGapTok} internal gap and a ${trailingGapTok} trailing gap; the recorded source or calibration history changed, which limits continuity.`,
      findings: [{ title: 'Gaps and continuity limits', detail: `A ${internalGapTok} internal gap and a ${trailingGapTok} trailing gap are recorded; the recorded source or calibration history changed.`,
        evidence_ids: [upperTempId, upperComparisonId], review_order: 'Review first', confidence: 'High' }],
      checks: ['Inspect the recorded continuity limitation and gaps before comparing periods.']
    }), PRESETS.missing);
    expect(missing.response.answer).toContain(`${internalGapHours}h`);
    expect(missing.response.answer).not.toContain('{{q:');
    expect(missing.remaining_followups).toBeNull();

    // 5. Comparison: an available equal-period change; series_changed is missing change, never zero.
    const comparisonReview = await prepare('comparison');
    const comparison = await turn(comparisonReview, reportResponse({
      answer: `An equal-period temperature comparison records a ${lowerDeltaTok} change across ${lowerDatesTok} complete dates; the upper probe comparison is unavailable because the source series changed, and the missing change is not zero.`,
      findings: [{ title: 'Comparison availability', detail: `An available comparison records a ${lowerDeltaTok} change across ${lowerDatesTok} complete dates; the changed upper probe series has no delta rather than a zero delta.`,
        evidence_ids: [lowerComparisonId, upperComparisonId], review_order: 'Context', confidence: 'High' }]
    }), PRESETS.comparison);
    expect(comparison.response.answer).toContain(`${lowerChange}C`);
    expect(comparison.response.answer).toContain('not zero');
    expect(comparison.response.answer).not.toContain('{{q:');
    expect(comparison.remaining_followups).toBeNull();

    // 6. Veterinarian handoff: date, canonical length and fractional mean.
    const vetReview = await prepare('veterinarian');
    const vet = await turn(vetReview, reportResponse({
      answer: `On ${lengthDateTok} the resident length was recorded as ${lengthMmTok}, and the sensor named "Probe 37" recorded a mean of ${upperMeanTok}.`,
      findings: [{ title: 'Recorded handoff facts', detail: `On ${lengthDateTok} the recorded length was ${lengthMmTok} and the sensor named "Probe 37" recorded a mean of ${upperMeanTok}.`,
        evidence_ids: [lengthId, upperTempId], review_order: 'Review first', confidence: 'High' }],
      missing: ['Environmental records cannot establish a medical conclusion.'],
      checks: ['Share the recorded facts with a veterinarian.']
    }), PRESETS.veterinarian);
    expect(vet.response.answer).toContain(`${lengthMm}mm`);
    expect(vet.response.answer).toContain(lengthDate);
    expect(vet.response.answer).not.toContain('{{q:');
    expect(vet.remaining_followups).toBeNull();

    const ids = new Set(em.keys());
    const expectRejected = (overrides, message) => expect(() => validateModelResponse(
      { ...reportResponse({
        answer: `The sensor named "Probe 37" recorded a mean of ${upperStats.mean}C.`,
        findings: [{ title: 'Mean', detail: `The sensor named "Probe 37" recorded a mean of ${upperStats.mean}C.`,
          evidence_ids: [upperTempId], review_order: 'Context', confidence: 'High' }]
      }), ...overrides },
      ids,
      { question: PRESETS.overview, evidenceMap: em }
    )).toThrow(message);

    // Same-projection negative controls: sign, unit, rounding, invented show-zero, uncited metadata.
    expectRejected({ answer: `The sensor named "Probe 37" recorded a mean of -${upperStats.mean}C.` },
      `asserts invented numeric stat (-${upperStats.mean})`);
    expectRejected({ answer: `The sensor named "Probe 37" recorded a mean of ${upperStats.mean}% RH.` },
      `asserts invented numeric stat (${upperStats.mean})`);
    expectRejected({ answer: `The sensor named "Probe 37" recorded a mean of ${upperStats.mean + 0.01}C.` },
      `asserts invented numeric stat (${upperStats.mean + 0.01})`);
    expectRejected({ answer: 'The recorded comparison delta was 0C.' }, 'asserts invented numeric stat (0)');
    expect(() => validateModelResponse({
      ...reportResponse({
        answer: 'A metadata note explains the mean.',
        findings: [{ title: 'Metadata', detail: 'The saved metadata reports 26.24C.',
          evidence_ids: ['ev_notes_1'], review_order: 'Context', confidence: 'High' }],
        views: []
      })
    }, ids, { question: PRESETS.overview, evidenceMap: em })).toThrow('is not in pinned evidence set');

    // Fabricated clock claims are rejected because no hourly tuple was retained/derived.
    expectRejected({ answer: 'The recorded mean at 14:00 is 26.24C.' }, 'asserts unsupported schedule time');

    // Private prose is sanitized from the returned response; raw validator still sees it safely.
    const sanitized = validateModelResponse(reportResponse({
      answer: `The sensor named "Probe 37" recorded a mean of ${upperStats.mean}C; contact ops@example.com or /home/keeper/secret.txt.`,
      findings: [{ title: 'Mean', detail: `The sensor named "Probe 37" recorded a mean of ${upperStats.mean}C.`,
        evidence_ids: [upperTempId], review_order: 'Context', confidence: 'High' }]
    }), ids, { question: PRESETS.overview, evidenceMap: em });
    expect(sanitized.answer).not.toContain('ops@example.com');
    expect(sanitized.answer).not.toContain('/home/keeper/secret.txt');
    expect(sanitized.answer).toContain('[redacted-email]');
  }, 30000);

  test('written-out literal presets and a computed hourly reference clause still validate through the service', async () => {
    // Real computed producer telemetry for a single probe: small enough that the priority-5
    // hourly profile facts are retained rather than compaction-omitted.
    const probe = { series_id: 'upper', name: 'Probe 37', purpose: 'Air monitoring', recorded_label: 'Upper', metadata_status: 'resolved' };
    const hourlyStart = 1787184000000;
    const hourlyEnd = 1787788800000;
    const rows = [];
    for (let at = hourlyStart; at < hourlyEnd; at += 3600000) {
      const hour = new Date(at).getUTCHours();
      const daylight = hour >= 8 && hour < 20;
      rows.push({ timestamp: new Date(at).toISOString(), heater_active: false,
        readings: { upper: { temp_c: 24.13 + (daylight ? 4.07 : 0), humidity_pct: 61.37 - (daylight ? 11.11 : 0) } } });
    }
    const history = { contract_version: 'sensor-telemetry-v2', probe_series: [probe], rows };
    const sensorsService = {
      trendWindowResolver: { getTimezone: () => 'Etc/UTC' },
      fetchLatest: async () => ({ timestamp: savedAt, readings: { upper: { temp_c: 24.13, humidity_pct: 61.37 } } }),
      loadSensorHistoryWindow: async () => ({ source: 'server_sensor_authority', metadata: { cache_partial: false }, diagnostics: [],
        terrariumHistory: history, ambientHistory: { contract_version: 'sensor-telemetry-v2', probe_series: [], rows: [] } })
    };
    const reportHelper = createDiagnosticTelemetryReport({
      sensorsService, piClient: { getJson: async () => null }, logicalSeriesResolver: null,
      isReferenceZone: () => false, getRegistryTerrariums: () => [], referenceZoneId: 'ambient',
      getSensorTerrariumParam: t => t.id, dateFactory: () => new Date(savedAt)
    });
    const telemetry = await reportHelper.buildSensorTelemetryReport({ id: terrariumId, has_sensors: true }, {
      timeframe: '7', structured: true, asOf: savedAt,
      baseline: { schedules: { main_lights: [{ start_time: '08:00', end_time: '20:00' }] } }
    });
    const selected = telemetry.evidence.windows.find(window => window.window.mode === 'selected_period');
    const fullReport = {
      contract_version: 'keeper-report-v1',
      scope: { id: terrariumId, name: 'Main Vivarium', kind: 'enclosure' },
      period: { startDate: selected.window.start_date, endDate: selected.window.end_date, timezone: 'UTC' },
      temperature_unit: 'c',
      sections: [{ key: 'targets', label: 'Environmental targets', state: 'included',
        records: [{ label: 'Daytime temperature target', temperature_day: { min_c: 22.3, max_c: 28.7 } }] }],
      telemetry
    };
    const projection = buildReportProjection({ report: fullReport, savedAt, model: { id: 'gemini-4-argon', name: 'Gemini 4 Argon' } });
    const em = projection.evidenceMap;

    const hourlyFact = [...em.values()].find(f => f.value?.type === 'local_hourly_profile' &&
      f.value.metric === 'temp_c' && f.value.profile?.bins?.length > 0);
    expect(hourlyFact).toBeDefined();
    const hourlyInv = extractScalarInventory(hourlyFact.id, hourlyFact.value).inventory;
    const firstBin = hourlyInv.find(i => i.kind === 'hourly' && i.stat === 'mean');
    expect(firstBin).toBeDefined();
    const upperTemp = [...em.values()].find(f => f.value?.type === 'metric_summary' && f.value.series_id === 'upper' && f.value.metric === 'temp_c' && f.value.window?.mode === 'selected_period');
    expect(upperTemp).toBeDefined();
    const stats = upperTemp.value.sample_stats;
    const cadence = upperTemp.value.cadence.cadence_minutes;

    const own = ownerReq, keep = keeperReq;
    diagnosticService.getLatestReport = async () => ({ status: 'saved', saved_at: savedAt, report: fullReport });

    await keeperAiService.setKey({ req: own, body: { key: 'AIzaSyD-dummy-literal-key', consent: true } });
    fixture.advanceClock(35000);
    await keeperAiService.listModels({ req: own });
    await keeperAiService.updateSettings({ req: own, body: { model: 'gemini-4-argon', daily_limit: 100 } });
    fixture.advanceClock(35000);
    await keeperAiService.runTest({ req: own });
    await keeperAiService.updateSettings({ req: own, body: { enabled: true } });

    let activePayload = null;
    mockFetch.mockImplementation(async (url, options) => {
      const parsedUrl = new URL(url);
      recordedRequests.push({ url, body: options?.body ? JSON.parse(options.body) : null });
      if (parsedUrl.pathname.includes(':countTokens')) return makeMockResponse({ totalTokens: 250 });
      if (parsedUrl.pathname.includes(':generateContent')) return makeMockResponse(mockGoogleTurnResponse(activePayload));
      return makeMockResponse({ error: 'Not Found' }, 404);
    });

    const prepare = async (preset) => {
      fixture.advanceClock(35000);
      return keeperAiService.prepareReview({ req: keep, body: { saved_at: savedAt, question: PRESETS[preset], include_notes: false } });
    };
    const turn = async (prepared, payload, question) => {
      activePayload = payload;
      fixture.advanceClock(35000);
      return keeperAiService.turnReview({ req: keep, reviewId: prepared.review_id, body: { question, consent: true } });
    };

    // Written-out literal quantities (the pre-reference journey) must keep validating.
    const overviewReview = await prepare('overview');
    const overview = await turn(overviewReview, reportResponse({
      answer: `The sensor named "Probe 37" recorded a mean temperature of ${stats.mean}C with an interquartile range of ${stats.iqr}C at a ${cadence}-minute cadence.`,
      findings: [{ title: 'Upper probe thermal profile', detail: `The sensor named "Probe 37" recorded a mean of ${stats.mean}C with an interquartile range of ${stats.iqr}C.`,
        evidence_ids: [upperTemp.id], review_order: 'Review first', confidence: 'High' }]
    }), PRESETS.overview);
    expect(overview.response.answer).toContain(`${stats.mean}C`);
    expect(overview.response.answer).not.toContain('{{q:');

    // Exact computed hourly reference clause on the same pinned projection.
    const hourlyReview = await prepare('review');
    const clause = `The recorded mean at ${firstBin.clock} is ${firstBin.token}.`;
    const hourly = await turn(hourlyReview, reportResponse({
      answer: `${clause}\nThe remaining profile bins stay recorded in the saved telemetry.`,
      findings: [{ title: 'Recorded hourly bin', detail: clause,
        evidence_ids: [hourlyFact.id], review_order: 'Review first', confidence: 'Medium' }]
    }), PRESETS.review);
    expect(hourly.response.answer).toContain(`The recorded mean at ${firstBin.clock} is ${firstBin.literal}.`);
    expect(hourly.response.answer).not.toContain('{{q:');
    expect(hourly.response.evidence_backed_findings[0].detail).not.toContain('{{q:');
  }, 30000);
});
