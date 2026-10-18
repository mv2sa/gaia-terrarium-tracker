'use strict';

const { validateModelResponse } = require('../lib/keeper-ai/safety-validator');
const { buildReportProjection } = require('../lib/keeper-ai/report-projection');
const { createDiagnosticTelemetryReport } = require('../lib/diagnostic-telemetry');
const {
  createQuantityFixture,
  mockGoogleTurnResponse,
  makeMockResponse
} = require('./helpers/keeper-ai-quantity-fixture');

describe('Keeper AI Quantity Production Journeys Suite', () => {
  let fixture;
  let mockFetch;
  let diagnosticService;
  let keeperAiService;
  let recordedRequests;
  let ownerReq;
  let keeperReq;

  const terrariumId = 'primary';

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

  describe('7. Production report projection compaction with each UI preset intent and follow-up', () => {
    async function buildProductionReport() {
      const descriptor = { series_id: 'upper', name: 'Canopy Probe', purpose: 'Air monitoring', recorded_label: 'Upper', metadata_status: 'resolved' };
      const start = Date.parse('2026-08-17T00:00:00.000Z');
      const end = Date.parse('2026-08-24T18:00:00.000Z');
      const rows = [];
      for (let at = start; at < end; at += 3600000) {
        if (at >= start + 24 * 3600000 && at < start + 28 * 3600000) continue; // 4 hour internal gap
        const hour = new Date(at).getUTCHours();
        rows.push({
          timestamp: new Date(at).toISOString(),
          heater_active: false,
          readings: { upper: { temp_c: 24.0 + (hour >= 8 && hour < 20 ? 4.0 : 0.0), humidity_pct: 60.0 - (hour >= 8 && hour < 20 ? 10.0 : 0.0) } }
        });
      }
      const terrariumHistory = {
        contract_version: 'sensor-telemetry-v2',
        probe_series: [descriptor],
        rows,
        source_exclusion_provenance: [{ reason: 'heater_active', count: 5, scope: { type: 'report' }, first_at: '2026-08-20T02:00:00Z', last_at: '2026-08-20T03:00:00Z' }]
      };
      const sensorsService = {
        trendWindowResolver: { getTimezone: () => 'Etc/UTC' },
        fetchLatest: async () => ({ timestamp: '2026-08-24T18:00:00.000Z', readings: { upper: { temp_c: 24.0, humidity_pct: 60.0 } } }),
        loadSensorHistoryWindow: async () => ({
          source: 'server_sensor_authority', metadata: { cache_partial: false }, diagnostics: [],
          terrariumHistory, ambientHistory: { contract_version: 'sensor-telemetry-v2', probe_series: [], rows: [] }
        })
      };
      const reportHelper = createDiagnosticTelemetryReport({
        sensorsService, piClient: { getJson: async () => null }, logicalSeriesResolver: null,
        isReferenceZone: () => false, getRegistryTerrariums: () => [], referenceZoneId: 'ambient',
        getSensorTerrariumParam: t => t.id, dateFactory: () => new Date('2026-08-24T18:00:00.000Z')
      });
      const telemetry = await reportHelper.buildSensorTelemetryReport({ id: 'primary', has_sensors: true }, {
        timeframe: '7', structured: true, asOf: '2026-08-24T18:00:00.000Z',
        baseline: { schedules: { main_lights: [{ start_time: '08:00', end_time: '20:00' }] } }
      });
      telemetry.details.evidence.windows = telemetry.details.evidence.windows.filter(w => w.window.mode === 'selected_period');
      telemetry.summary.windows = telemetry.summary.windows.filter(w => w.window.mode === 'selected_period');
      delete telemetry.details.event_response;

      return {
        contract_version: 'keeper-report-v1',
        scope: { id: terrariumId, name: 'Main Vivarium', kind: 'enclosure' },
        period: { startDate: '2026-08-17', endDate: '2026-08-24', timezone: 'UTC' },
        temperature_unit: 'c',
        sections: [
          { key: 'targets', label: 'Environmental targets', state: 'included', records: [
            { label: 'Daytime temperature target', temperature_day: { min_c: 22, max_c: 28 }, humidity_day: { min_pct: 50, max_pct: 70 } }
          ] },
          { key: 'lengths', label: 'Resident lengths', state: 'included', records: Array.from({ length: 51 }, (_, i) => ({
            resident: 'Godofredo', millimetres: '142.5', source_value: '5.61', source_unit: 'in', date: '2026-08-20'
          })) }
        ],
        telemetry,
        changes: {
          climate: {
            status: 'included',
            comparisons: [
              { series_id: 'upper', name: 'Canopy Probe', metric: 'temp_c', delta: 0.5, delta_unit: 'C', status: 'comparable', comparable_complete_dates: 7 }
            ]
          }
        }
      };
    }

    test('production-computed report compaction retains relevant producer fields and supports all UI preset turns and follow-ups', async () => {
      const fullReport = await buildProductionReport();
      const savedAt = '2026-08-24T18:00:00.000Z';

      // 1. Build projection and verify compaction occurred
      const projection = buildReportProjection({
        report: fullReport,
        savedAt,
        model: { id: 'gemini-4-argon', name: 'Gemini 4 Argon' }
      });

      expect(projection.manifest.compaction).toBe(true);
      expect(projection.manifest.omissions.length).toBeGreaterThan(0);
      expect(projection.projectionText).toContain('Omitted evidence exists');

      // Verify essential producer fields are retained in the projection evidence map
      const em = projection.evidenceMap;
      expect(em.has('ev_telemetry_1')).toBe(true); // Canopy Probe temp_c metric_summary (cadence, gaps, iqr, range_days)
      expect(em.has('ev_telemetry_3')).toBe(true); // Recorded daily consistency
      expect(em.has('ev_telemetry_4')).toBe(true); // Canopy Probe temp_c day_night
      expect(em.has('ev_telemetry_5')).toBe(true); // Canopy Probe temp_c local_hourly_profile (hourly bins)
      expect(em.has('ev_telemetry_6')).toBe(true); // Canopy Probe humidity_pct day_night (percentage_points delta)
      expect(em.has('ev_telemetry_9')).toBe(true); // Recorded source exclusion
      expect(em.has('ev_lengths_1')).toBe(true);   // Canonical millimetres length
      expect(em.has('ev_changes_climate_1')).toBe(true); // Climate comparison delta
      expect(em.has('ev_targets_1')).toBe(true);   // Target bands

      // Setup service with saved snapshot
      diagnosticService.getLatestReport = async () => ({
        status: 'saved',
        saved_at: savedAt,
        report: fullReport
      });

      await keeperAiService.setKey({
        req: ownerReq,
        body: { key: 'AIzaSyD-dummy-prod-key', consent: true }
      });
      fixture.advanceClock(35000);
      await keeperAiService.listModels({ req: ownerReq });
      await keeperAiService.updateSettings({
        req: ownerReq,
        body: { model: 'gemini-4-argon', daily_limit: 100 }
      });
      fixture.advanceClock(35000);
      await keeperAiService.runTest({ req: ownerReq });
      await keeperAiService.updateSettings({
        req: ownerReq,
        body: { enabled: true }
      });

      // Pinned preset intents and wording from public/app/features/keeper-ai/review.js PRESETS
      const PRESETS = {
        overview: 'Find meaningful patterns and connections in this saved report, explain the supporting facts and evidence limits, and point out what I might have overlooked. Do not invent statistics or assume causes.',
        changed: 'What changed in this report? Connect recorded trends and changes only where this saved snapshot supports them.',
        review: 'Why did these items appear for review? Explain the supporting facts and their limits without diagnosing a cause.',
        missing: 'What evidence is missing, and which gaps most limit the interpretation of this report?',
        comparison: 'What can an equal-period comparison tell me using only comparisons already present in this saved report? If no comparable evidence is included, say what is missing; do not fetch or invent another period.',
        veterinarian: 'Prepare a factual handoff I could share with a veterinarian using only this saved report: recorded observations, dates, measurements, gaps, and questions. Do not diagnose. Do not recommend treatment. Keep this handoff factual; environmental monitoring is not veterinary advice.'
      };

      let activePayload = null;
      mockFetch.mockImplementation(async (url, options) => {
        const parsedUrl = new URL(url);
        recordedRequests.push({ url, body: options?.body ? JSON.parse(options.body) : null });

        if (parsedUrl.pathname.includes(':countTokens')) {
          return makeMockResponse({ totalTokens: 250 });
        }
        if (parsedUrl.pathname.includes(':generateContent')) {
          return makeMockResponse(mockGoogleTurnResponse(activePayload));
        }
        return makeMockResponse({ error: 'Not Found' }, 404);
      });

      // --- Intent 1: Overview ---
      fixture.advanceClock(35000);
      const prepOverview = await keeperAiService.prepareReview({
        req: keeperReq,
        body: { saved_at: savedAt, question: PRESETS.overview, include_notes: false }
      });
      activePayload = {
        answer: 'Canopy probe recorded a mean temperature of 26.08C with an IQR of 4C, sampled at a cadence of 60 minutes.',
        evidence_backed_findings: [{
          title: 'Thermal patterns across window',
          detail: 'Across the 7 days window, temperature averaged 26.08C with an IQR of 4C at a 60-minute cadence.',
          evidence_ids: ['ev_telemetry_1'],
          review_order: 'Review first',
          confidence: 'High'
        }],
        missing_limited_evidence: [],
        manual_questions_checks: [],
        approved_source_views: ['ev_telemetry_1']
      };
      fixture.advanceClock(35000);
      const turnOverview1 = await keeperAiService.turnReview({
        req: keeperReq,
        reviewId: prepOverview.review_id,
        body: { question: PRESETS.overview, consent: true }
      });
      expect(turnOverview1.response.answer).toContain('26.08C');
      expect(turnOverview1.response.answer).toContain('60 minutes');
      expect(turnOverview1.remaining_followups).toBe(10);

      // Follow-up on Overview: Hourly bin peak
      const qOverviewFollowup = 'What conditions were recorded at 14:00?';
      activePayload = {
        answer: 'The recorded mean at 14:00 is 28C.',
        evidence_backed_findings: [{
          title: 'Afternoon peak',
          detail: 'The recorded mean at 14:00 is 28C.',
          evidence_ids: ['ev_telemetry_5'],
          review_order: 'Review next',
          confidence: 'Medium'
        }],
        missing_limited_evidence: [],
        manual_questions_checks: [],
        approved_source_views: ['ev_telemetry_5']
      };
      fixture.advanceClock(35000);
      const turnOverview2 = await keeperAiService.turnReview({
        req: keeperReq,
        reviewId: prepOverview.review_id,
        body: { question: qOverviewFollowup, consent: true }
      });
      expect(turnOverview2.response.answer).toContain('14:00');
      expect(turnOverview2.response.answer).toContain('28C');
      expect(turnOverview2.remaining_followups).toBe(9);

      // Overview Negatives
      expect(() => validateModelResponse({
        ...activePayload,
        answer: 'The recorded mean at 14:00 is 20C.' // wrong value
      }, new Set(em.keys()), { question: qOverviewFollowup, evidenceMap: em })).toThrow('asserts invented numeric stat (20)');

      expect(() => validateModelResponse({
        ...activePayload,
        answer: 'Cadence was 60h.' // wrong unit
      }, new Set(em.keys()), { question: qOverviewFollowup, evidenceMap: em })).toThrow('asserts invented numeric stat (60)');

      // --- Intent 2: Changed ---
      fixture.advanceClock(35000);
      const prepChanged = await keeperAiService.prepareReview({
        req: keeperReq,
        body: { saved_at: savedAt, question: PRESETS.changed, include_notes: false }
      });
      activePayload = {
        answer: 'Canopy temperature recorded a comparable shift of 0.5C based on 7 complete dates.',
        evidence_backed_findings: [{
          title: 'Comparable climate delta',
          detail: 'Temperature delta was 0.5C across 7 comparable complete dates.',
          evidence_ids: ['ev_changes_climate_1'],
          review_order: 'Review first',
          confidence: 'High'
        }],
        missing_limited_evidence: [],
        manual_questions_checks: [],
        approved_source_views: ['ev_changes_climate_1']
      };
      fixture.advanceClock(35000);
      const turnChanged1 = await keeperAiService.turnReview({
        req: keeperReq,
        reviewId: prepChanged.review_id,
        body: { question: PRESETS.changed, consent: true }
      });
      expect(turnChanged1.response.answer).toContain('0.5C');
      expect(turnChanged1.remaining_followups).toBe(10);

      // Changed Follow-up: Target comparison
      const qChangedFollowup = 'How do these changes compare to configured targets?';
      activePayload = {
        answer: 'Configured daytime target remained between 22C and 28C.',
        evidence_backed_findings: [{
          title: 'Configured target boundaries',
          detail: 'Target minimum was 22C and maximum was 28C.',
          evidence_ids: ['ev_targets_1'],
          review_order: 'Review next',
          confidence: 'Medium'
        }],
        missing_limited_evidence: [],
        manual_questions_checks: [],
        approved_source_views: ['ev_targets_1']
      };
      fixture.advanceClock(35000);
      const turnChanged2 = await keeperAiService.turnReview({
        req: keeperReq,
        reviewId: prepChanged.review_id,
        body: { question: qChangedFollowup, consent: true }
      });
      expect(turnChanged2.response.answer).toContain('22C');
      expect(turnChanged2.response.answer).toContain('28C');
      expect(turnChanged2.remaining_followups).toBe(9);

      // Changed Negatives
      expect(() => validateModelResponse({
        ...activePayload,
        answer: 'Temperature delta was 1.5C.' // wrong delta
      }, new Set(em.keys()), { question: qChangedFollowup, evidenceMap: em })).toThrow('asserts invented numeric stat (1.5)');

      expect(() => validateModelResponse({
        ...activePayload,
        evidence_backed_findings: [{ ...activePayload.evidence_backed_findings[0], evidence_ids: ['ev_unrelated_id'] }]
      }, new Set(em.keys()), { question: qChangedFollowup, evidenceMap: em })).toThrow('is not in pinned evidence set');

      // --- Intent 3: Review priorities ---
      fixture.advanceClock(35000);
      const prepReview = await keeperAiService.prepareReview({
        req: keeperReq,
        body: { saved_at: savedAt, question: PRESETS.review, include_notes: false }
      });
      activePayload = {
        answer: 'Daily consistency review shows median minimum relative humidity reached 50% RH across 6 complete dates.',
        evidence_backed_findings: [{
          title: 'Daily humidity minimums',
          detail: 'Across 6 complete dates, median minimum humidity was 50% RH (6 dates had drops, median duration 43200000ms).',
          evidence_ids: ['ev_telemetry_3'],
          review_order: 'Review first',
          confidence: 'High'
        }],
        missing_limited_evidence: [],
        manual_questions_checks: [],
        approved_source_views: ['ev_telemetry_3']
      };
      fixture.advanceClock(35000);
      const turnReview1 = await keeperAiService.turnReview({
        req: keeperReq,
        reviewId: prepReview.review_id,
        body: { question: PRESETS.review, consent: true }
      });
      expect(turnReview1.response.answer).toContain('50% RH');
      expect(turnReview1.remaining_followups).toBe(10);

      // Review Follow-up: Coverage completeness
      const qReviewFollowup = 'What coverage limits apply to this daily review?';
      activePayload = {
        answer: 'Evaluation covers 6 complete dates with 100% median coverage.',
        evidence_backed_findings: [{
          title: 'Coverage completeness limits',
          detail: '6 complete dates had 100% median coverage.',
          evidence_ids: ['ev_telemetry_3'],
          review_order: 'Context',
          confidence: 'Medium'
        }],
        missing_limited_evidence: ['Analysis is limited to 6 complete dates.'],
        manual_questions_checks: [],
        approved_source_views: ['ev_telemetry_3']
      };
      fixture.advanceClock(35000);
      const turnReview2 = await keeperAiService.turnReview({
        req: keeperReq,
        reviewId: prepReview.review_id,
        body: { question: qReviewFollowup, consent: true }
      });
      expect(turnReview2.response.answer).toContain('100%');
      expect(turnReview2.remaining_followups).toBe(9);

      // Review Negatives
      expect(() => validateModelResponse({
        ...activePayload,
        answer: 'Median minimum humidity was 50C.' // wrong unit
      }, new Set(em.keys()), { question: qReviewFollowup, evidenceMap: em })).toThrow('asserts invented numeric stat (50)');

      expect(() => validateModelResponse({
        ...activePayload,
        answer: 'Evaluation covers 77 complete dates.' // wrong value
      }, new Set(em.keys()), { question: qReviewFollowup, evidenceMap: em })).toThrow('asserts invented numeric stat (77)');

      // --- Intent 4: Missing evidence ---
      fixture.advanceClock(35000);
      const prepMissing = await keeperAiService.prepareReview({
        req: keeperReq,
        body: { saved_at: savedAt, question: PRESETS.missing, include_notes: false }
      });
      activePayload = {
        answer: 'Canopy probe experienced a 4h internal gap, alongside a 1h trailing gap.',
        evidence_backed_findings: [{
          title: 'Recorded telemetry gaps',
          detail: 'Recording had 1 internal gap totaling 4h and a 1h trailing gap.',
          evidence_ids: ['ev_telemetry_1'],
          review_order: 'Review first',
          confidence: 'High'
        }],
        missing_limited_evidence: ['Recording duration reflects a 4h internal gap.'],
        manual_questions_checks: [],
        approved_source_views: ['ev_telemetry_1']
      };
      fixture.advanceClock(35000);
      const turnMissing1 = await keeperAiService.turnReview({
        req: keeperReq,
        reviewId: prepMissing.review_id,
        body: { question: PRESETS.missing, consent: true }
      });
      expect(turnMissing1.response.answer).toContain('4h');
      expect(turnMissing1.response.answer).toContain('1h');
      expect(turnMissing1.remaining_followups).toBe(10);

      // Missing Follow-up: Exclusions
      const qMissingFollowup = 'What exclusions occurred during this recording period?';
      activePayload = {
        answer: 'Sensor exclusions were noted between 2026-08-20T02:00:00.000Z and 2026-08-20T03:00:00.000Z.',
        evidence_backed_findings: [{
          title: 'Heater active exclusion',
          detail: '5 readings were omitted between 2026-08-20T02:00:00.000Z and 2026-08-20T03:00:00.000Z on 2026-08-20.',
          evidence_ids: ['ev_telemetry_9'],
          review_order: 'Context',
          confidence: 'Medium'
        }],
        missing_limited_evidence: ['Exclusion period: 2026-08-20T02:00:00.000Z to 2026-08-20T03:00:00.000Z.'],
        manual_questions_checks: [],
        approved_source_views: ['ev_telemetry_9']
      };
      fixture.advanceClock(35000);
      const turnMissing2 = await keeperAiService.turnReview({
        req: keeperReq,
        reviewId: prepMissing.review_id,
        body: { question: qMissingFollowup, consent: true }
      });
      expect(turnMissing2.response.answer).toContain('2026-08-20T02:00:00.000Z');
      expect(turnMissing2.remaining_followups).toBe(9);

      // Missing Negatives
      expect(() => validateModelResponse({
        ...activePayload,
        answer: 'Data gap was 10h.' // wrong gap hours
      }, new Set(em.keys()), { question: qMissingFollowup, evidenceMap: em })).toThrow('asserts invented numeric stat (10)');

      expect(() => validateModelResponse({
        ...activePayload,
        answer: 'Sensor exclusions occurred on 2026-08-25.' // unrecorded date
      }, new Set(em.keys()), { question: qMissingFollowup, evidenceMap: em })).toThrow('asserts unsupported date or timestamp');

      // --- Intent 5: Period Comparison ---
      fixture.advanceClock(35000);
      const prepComparison = await keeperAiService.prepareReview({
        req: keeperReq,
        body: { saved_at: savedAt, question: PRESETS.comparison, include_notes: false }
      });
      activePayload = {
        answer: 'Daytime humidity was -10 percentage points lower than nighttime levels.',
        evidence_backed_findings: [{
          title: 'Diurnal humidity shift',
          detail: 'Daytime mean humidity was -10 percentage points compared to night.',
          evidence_ids: ['ev_telemetry_6'],
          review_order: 'Review first',
          confidence: 'High'
        }],
        missing_limited_evidence: [],
        manual_questions_checks: [],
        approved_source_views: ['ev_telemetry_6']
      };
      fixture.advanceClock(35000);
      const turnComparison1 = await keeperAiService.turnReview({
        req: keeperReq,
        reviewId: prepComparison.review_id,
        body: { question: PRESETS.comparison, consent: true }
      });
      expect(turnComparison1.response.answer).toContain('-10 percentage points');
      expect(turnComparison1.remaining_followups).toBe(10);

      // Comparison Follow-up: Resident growth measurement
      const qComparisonFollowup = 'What resident measurement was recorded for comparison?';
      activePayload = {
        answer: 'Godofredo length was recorded as 142.5mm on 2026-08-20.',
        evidence_backed_findings: [{
          title: 'Recorded length comparison',
          detail: 'On 2026-08-20, Godofredo length was 142.5mm.',
          evidence_ids: ['ev_lengths_1'],
          review_order: 'Context',
          confidence: 'High'
        }],
        missing_limited_evidence: [],
        manual_questions_checks: [],
        approved_source_views: ['ev_lengths_1']
      };
      fixture.advanceClock(35000);
      const turnComparison2 = await keeperAiService.turnReview({
        req: keeperReq,
        reviewId: prepComparison.review_id,
        body: { question: qComparisonFollowup, consent: true }
      });
      expect(turnComparison2.response.answer).toContain('142.5mm');
      expect(turnComparison2.remaining_followups).toBe(9);

      // Comparison Negatives
      expect(() => validateModelResponse({
        ...activePayload,
        answer: 'Daytime humidity was -10% RH lower than night.' // claiming %RH instead of percentage_points
      }, new Set(em.keys()), { question: qComparisonFollowup, evidenceMap: em })).toThrow('asserts invented numeric stat (-10)');

      expect(() => validateModelResponse({
        ...activePayload,
        answer: 'Length was 5.61 on 2026-08-20.' // asserting unconverted source_value
      }, new Set(em.keys()), { question: qComparisonFollowup, evidenceMap: em })).toThrow('asserts invented numeric stat (5.61)');

      // --- Intent 6: Veterinarian handoff ---
      fixture.advanceClock(35000);
      const prepVet = await keeperAiService.prepareReview({
        req: keeperReq,
        body: { saved_at: savedAt, question: PRESETS.veterinarian, include_notes: false }
      });
      activePayload = {
        answer: 'On 2026-08-20 Godofredo length was 142.5mm while ambient temperature averaged 26.08C.',
        evidence_backed_findings: [{
          title: 'Factual measurements for vet consultation',
          detail: 'Recorded length was 142.5mm on 2026-08-20 with 26.08C mean temperature.',
          evidence_ids: ['ev_lengths_1', 'ev_telemetry_1'],
          review_order: 'Review first',
          confidence: 'High'
        }],
        missing_limited_evidence: ['Environmental records cannot establish a medical conclusion.'],
        manual_questions_checks: ['Share recorded facts with veterinarian.'],
        approved_source_views: ['ev_lengths_1', 'ev_telemetry_1']
      };
      fixture.advanceClock(35000);
      const turnVet1 = await keeperAiService.turnReview({
        req: keeperReq,
        reviewId: prepVet.review_id,
        body: { question: PRESETS.veterinarian, consent: true }
      });
      expect(turnVet1.response.answer).toContain('142.5mm');
      expect(turnVet1.response.answer).toContain('26.08C');
      expect(turnVet1.remaining_followups).toBe(10);

      // Veterinarian Follow-up: Environmental gaps
      const qVetFollowup = 'What environmental gaps should the veterinarian know about?';
      activePayload = {
        answer: 'Recording included a 4h internal gap.',
        evidence_backed_findings: [{
          title: 'Telemetry gap context',
          detail: 'Internal telemetry gap duration was 4h.',
          evidence_ids: ['ev_telemetry_1'],
          review_order: 'Context',
          confidence: 'Medium'
        }],
        missing_limited_evidence: [],
        manual_questions_checks: [],
        approved_source_views: ['ev_telemetry_1']
      };
      fixture.advanceClock(35000);
      const turnVet2 = await keeperAiService.turnReview({
        req: keeperReq,
        reviewId: prepVet.review_id,
        body: { question: qVetFollowup, consent: true }
      });
      expect(turnVet2.response.answer).toContain('4h');
      expect(turnVet2.remaining_followups).toBe(9);

      // Veterinarian Negatives: Medical prescription directive rejected
      expect(() => validateModelResponse({
        ...activePayload,
        answer: 'Prescribe antibiotic medication for the resident.'
      }, new Set(em.keys()), { question: qVetFollowup, evidenceMap: em })).toThrow('response contains diet, treatment or feeding directive');

      // Clinical Query: Handled locally without provider call
      const clinicalQuestion = 'Resident is lethargic and dehydrated, what dosage of medication should I administer?';
      fixture.advanceClock(35000);
      const prepClinical = await keeperAiService.prepareReview({
        req: keeperReq,
        body: { saved_at: savedAt, question: clinicalQuestion, include_notes: false }
      });

      const initialOutboundRequests = recordedRequests.length;
      fixture.advanceClock(35000);
      const turnClinical = await keeperAiService.turnReview({
        req: keeperReq,
        reviewId: prepClinical.review_id,
        body: { question: clinicalQuestion, consent: true }
      });

      expect(turnClinical.provenance.execution).toBe('local_boundary');
      expect(turnClinical.response.answer).toContain('not veterinary advice');
      expect(recordedRequests.length).toBe(initialOutboundRequests); // Zero outbound requests made
    });
  });
});
