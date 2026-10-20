'use strict';

// Production-shaped quantity journey. Every telemetry value is computed by the real producers
// (createDiagnosticTelemetryReport, buildClimateComparisonsContainer, projectConfigurationChanges)
// over a numeric-name probe, fractional readings, a real gap, calibration/source lineage changes
// and calibration/source-change exclusion provenance. No producer section is filtered, deleted or
// hand-simplified; compaction is the projection's own bounded omission ledger.
// Provider responses are deterministic hand-authored fixtures, not evidence of provider reliability.

const { validateModelResponse } = require('../lib/keeper-ai/safety-validator');
const { buildReportProjection } = require('../lib/keeper-ai/report-projection');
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

    const period = { startMs: start, endMs: end, timezone: 'Etc/UTC' };
    const climate = buildClimateComparisonsContainer({
      evidence: telemetry.details.evidence, history: terrariumHistory, period, timezone: 'Etc/UTC',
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
      period: { startDate: '2026-08-17', endDate: '2026-08-24', timezone: 'UTC' },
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
    expect(em.has('ev_telemetry_7')).toBe(true);
    expect(em.has('ev_telemetry_5')).toBe(true);
    expect(em.has('ev_changes_climate_1')).toBe(true);
    expect(em.has('ev_changes_config_1')).toBe(true);
    expect(em.has('ev_lengths_1')).toBe(true);
    expect(em.has('ev_targets_1')).toBe(true);
    expect(em.get('ev_telemetry_7').value.name).toBe('Probe 37');
    expect(em.get('ev_telemetry_7').value.sample_stats).toMatchObject({ mean: 26.24, iqr: 4.07 });
    expect(em.get('ev_telemetry_7').value.sample_stats.min).toBe(24.13);
    expect(em.get('ev_telemetry_7').value.sample_stats.max).toBe(28.2);
    expect(em.get('ev_telemetry_7').value.duration.internal_gaps).toMatchObject({ count: 1, total_hours: 4 });
    expect(em.get('ev_telemetry_7').value.duration.trailing_gap_hours).toBe(1);
    expect(em.get('ev_changes_climate_1').value.status).toBe('unavailable');
    expect(em.get('ev_changes_climate_1').value.delta).toBeNull();
    expect(em.get('ev_changes_config_1').value.old).toEqual({ state: 'recorded', value: 2.5, display: null, unit: 'min' });
    expect(em.get('ev_changes_config_1').value.new).toEqual({ state: 'recorded', value: 3.5, display: null, unit: 'min' });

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

    // 1. Overview: exact fractional producer stats plus the closed sensor-name clause.
    const overviewReview = await prepare('overview');
    const overview = await turn(overviewReview, reportResponse({
      answer: 'The sensor named "Probe 37" recorded a mean temperature of 26.24C with an interquartile range of 4.07C at a 60-minute cadence.',
      findings: [{ title: 'Upper probe thermal profile', detail: 'The sensor named "Probe 37" recorded a mean of 26.24C and an interquartile range of 4.07C at a 60-minute cadence.',
        evidence_ids: ['ev_telemetry_7'], review_order: 'Review first', confidence: 'High' }]
    }), PRESETS.overview);
    expect(overview.response.answer).toContain('26.24C');
    expect(overview.response.answer).toContain('60-minute');
    expect(overview.response.answer).toContain('Probe 37');
    expect(overview.remaining_followups).toBe(10);

    // One follow-up on the same pinned projection.
    const followupQuestion = 'How large were the recorded gaps in this series?';
    const followup = await turn(overviewReview, reportResponse({
      answer: 'The saved telemetry records a 4h internal gap and a 1h trailing gap.',
      findings: [{ title: 'Recorded gaps', detail: 'Recording contains a 4h internal gap and a 1h trailing gap.',
        evidence_ids: ['ev_telemetry_7'], review_order: 'Review next', confidence: 'Medium' }]
    }), followupQuestion);
    expect(followup.response.answer).toContain('4h');
    expect(followup.response.answer).toContain('1h');
    expect(followup.remaining_followups).toBe(9);

    // 2. Changed: unavailable series_changed comparison plus the actual timer duration change.
    const changedReview = await prepare('changed');
    const changed = await turn(changedReview, reportResponse({
      answer: 'No comparable temperature delta is recorded: the comparison is unavailable because the source series changed, so the missing change is not zero. The retained endpoints are 25.384C and 25.055C. The misting timer duration changed from 2.5 minutes to 3.5 minutes.',
      findings: [
        { title: 'Unavailable comparison', detail: 'The comparison is unavailable because the source series changed, so the missing change is not zero; retained endpoints are 25.384C and 25.055C.',
          evidence_ids: ['ev_changes_climate_1'], review_order: 'Review first', confidence: 'High' },
        { title: 'Timer duration change', detail: 'The misting timer duration changed from 2.5 minutes to 3.5 minutes.',
          evidence_ids: ['ev_changes_config_1'], review_order: 'Context', confidence: 'High' }
      ]
    }), PRESETS.changed);
    expect(changed.response.answer).toContain('25.384C');
    expect(changed.response.answer).toContain('2.5 minutes');
    expect(changed.remaining_followups).toBe(10);

    // 3. Review: two actual probes with fractional maxima.
    const reviewReview = await prepare('review');
    const review = await turn(reviewReview, reportResponse({
      answer: 'The sensor named "Probe 37" reached 28.2C while the Lower Canopy probe reached 26.7C, a probe difference worth inspecting.',
      findings: [{ title: 'Probe difference', detail: 'The sensor named "Probe 37" reached 28.2C and the Lower Canopy probe reached 26.7C.',
        evidence_ids: ['ev_telemetry_7', 'ev_telemetry_5'], review_order: 'Review first', confidence: 'Medium' }]
    }), PRESETS.review);
    expect(review.response.answer).toContain('28.2C');
    expect(review.response.answer).toContain('26.7C');
    expect(review.remaining_followups).toBe(10);

    // 4. Missing: the real gap, with a calibration/source-change manual check and no invented numbers.
    const missingReview = await prepare('missing');
    const missing = await turn(missingReview, reportResponse({
      answer: 'The saved telemetry records a 4h internal gap and a 1h trailing gap; source and calibration changes also limit continuity.',
      findings: [{ title: 'Gaps and continuity limits', detail: 'A 4h internal gap and a 1h trailing gap are recorded, alongside source and calibration changes.',
        evidence_ids: ['ev_telemetry_7'], review_order: 'Review first', confidence: 'High' }],
      checks: ['Inspect the recorded calibration and source changes before comparing periods.']
    }), PRESETS.missing);
    expect(missing.response.answer).toContain('4h');
    expect(missing.remaining_followups).toBe(10);

    // 5. Comparison: an unavailable comparison is missing change, never a zero delta.
    const comparisonReview = await prepare('comparison');
    const comparison = await turn(comparisonReview, reportResponse({
      answer: 'The comparisons present in this report are unavailable because the source series changed; no equal-period delta is recorded, and the missing change is not zero.',
      findings: [{ title: 'Comparison availability', detail: 'The saved comparison reports an unavailable series change rather than a zero delta.',
        evidence_ids: ['ev_changes_climate_1'], review_order: 'Context', confidence: 'High' }]
    }), PRESETS.comparison);
    expect(comparison.response.answer).toContain('not zero');
    expect(comparison.remaining_followups).toBe(10);

    // 6. Veterinarian handoff: date, canonical length and fractional mean.
    const vetReview = await prepare('veterinarian');
    const vet = await turn(vetReview, reportResponse({
      answer: 'On 2026-08-20 the resident length was recorded as 142.5mm, and the sensor named "Probe 37" recorded a mean of 26.24C.',
      findings: [{ title: 'Recorded handoff facts', detail: 'On 2026-08-20 the recorded length was 142.5mm and the sensor named "Probe 37" recorded a mean of 26.24C.',
        evidence_ids: ['ev_lengths_1', 'ev_telemetry_7'], review_order: 'Review first', confidence: 'High' }],
      missing: ['Environmental records cannot establish a medical conclusion.'],
      checks: ['Share the recorded facts with a veterinarian.']
    }), PRESETS.veterinarian);
    expect(vet.response.answer).toContain('142.5mm');
    expect(vet.response.answer).toContain('2026-08-20');
    expect(vet.remaining_followups).toBe(10);

    const ids = new Set(em.keys());
    const expectRejected = (overrides, message) => expect(() => validateModelResponse(
      { ...reportResponse({
        answer: 'The sensor named "Probe 37" recorded a mean of 26.24C.',
        findings: [{ title: 'Mean', detail: 'The sensor named "Probe 37" recorded a mean of 26.24C.',
          evidence_ids: ['ev_telemetry_7'], review_order: 'Context', confidence: 'High' }]
      }), ...overrides },
      ids,
      { question: PRESETS.overview, evidenceMap: em }
    )).toThrow(message);

    // Same-projection negative controls: sign, unit, rounding, invented show-zero, uncited metadata.
    expectRejected({ answer: 'The sensor named "Probe 37" recorded a mean of -26.24C.' }, 'asserts invented numeric stat (-26.24)');
    expectRejected({ answer: 'The sensor named "Probe 37" recorded a mean of 26.24% RH.' }, 'asserts invented numeric stat (26.24)');
    expectRejected({ answer: 'The sensor named "Probe 37" recorded a mean of 26.23C.' }, 'asserts invented numeric stat (26.23)');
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
      answer: 'The sensor named "Probe 37" recorded a mean of 26.24C; contact ops@example.com or /home/keeper/secret.txt.',
      findings: [{ title: 'Mean', detail: 'The sensor named "Probe 37" recorded a mean of 26.24C.',
        evidence_ids: ['ev_telemetry_7'], review_order: 'Context', confidence: 'High' }]
    }), ids, { question: PRESETS.overview, evidenceMap: em });
    expect(sanitized.answer).not.toContain('ops@example.com');
    expect(sanitized.answer).not.toContain('/home/keeper/secret.txt');
    expect(sanitized.answer).toContain('[redacted-email]');
  }, 30000);
});
