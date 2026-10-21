'use strict';

const { buildReportProjection } = require('../lib/keeper-ai/report-projection');
const { validateModelResponse } = require('../lib/keeper-ai/safety-validator');
const { ERROR_CODES, RESPONSE_JSON_SCHEMA } = require('../lib/keeper-ai/constants');

describe('Keeper AI Evidence & Safety Regression Suite', () => {
  const createCanonicalReport = () => ({
    contract_version: 'keeper-report-v1',
    scope: { id: 'enclosure-rainforest-1', name: 'Canopy Rainforest Vivarium', kind: 'enclosure' },
    period: {
      timeframe: 14,
      startDate: '2026-10-01',
      endDate: '2026-10-14',
      timezone: 'America/New_York',
      instantIso: '2026-10-14T23:59:59.000Z',
      instantMs: Date.parse('2026-10-14T23:59:59.000Z'),
      startMs: Date.parse('2026-10-01T00:00:00.000Z'),
      endMs: Date.parse('2026-10-14T23:59:59.000Z'),
      finalDatePartial: false,
      generatedOn: '2026-10-15T00:00:00.000Z'
    },
    temperature_unit: 'c',
    sections: [
      {
        key: 'targets',
        label: 'Environmental targets',
        state: 'included',
        records: [{
          temperature_day: { min_c: 24, max_c: 28 },
          temperature_night: { min_c: 20, max_c: 23 },
          temperature_basking: { min_c: 29, max_c: 32 },
          humidity_day: { min_pct: 60, max_pct: 75 },
          humidity_night: { min_pct: 75, max_pct: 90 },
          source: 'manual'
        }]
      },
      {
        key: 'schedules',
        label: 'Schedules',
        state: 'included',
        records: [{
          schedules: {
            main_lights: [{ start_time: '08:00', end_time: '20:00' }],
            misters: [{ start_time: '08:00', end_time: '08:15' }, { start_time: '19:45', end_time: '20:00' }]
          },
          enclosure: { dimensions: '45x45x90cm' }
        }]
      },
      {
        key: 'residents',
        label: 'Residents',
        state: 'included',
        records: [{ name: 'Ziggy', gender: 'female', active: true, species: 'Rhacodactylus ciliatus' }]
      },
      {
        key: 'profiles',
        label: 'Care profiles',
        state: 'included',
        records: [{ general_instructions: 'Keep humidity high during evening mist cycles; clean water dish daily.' }]
      },
      {
        key: 'notes',
        label: 'Caretaker notes',
        state: 'included',
        records: [{ date: '2026-10-10', note: 'Active and foraging in canopy; contact keeper@example.com /home/keeper/notes.txt' }]
      },
      {
        key: 'weights',
        label: 'Weight measurements',
        state: 'included',
        records: [{ measured_date: '2026-10-12', resident_id: 'r1', weight_g: 44.5, note: 'Leaked weight note with key AIzaSyD1234567890abcdefghijklmnopqrstuv' }]
      },
      {
        key: 'lengths',
        label: 'Length measurements',
        state: 'included',
        records: [{ measured_date: '2026-10-12', resident_id: 'r1', length_mm: 185, notes: 'Leaked length note from /var/log/length.log' }]
      },
      { key: 'plants', label: 'Plants', state: 'empty', reason: 'no_records', records: [] },
      { key: 'cleanup_crew', label: 'Cleanup crew', state: 'unavailable', reason: 'source_unavailable', records: [] },
      { key: 'substrate', label: 'Substrate', state: 'not_measured', reason: 'not_configured', records: [] }
    ],
    telemetry: {
      summary: {
        windows: [
          {
            window: { mode: 'selected_period', start: '2026-10-01', end: '2026-10-14' },
            schedule: {},
            probes: [
              {
                series_id: 'probe_canopy_temp',
                name: 'Canopy Thermal Probe',
                metrics: {
                  temperature: {
                    sample_count: 1400,
                    sample_stats: { mean: 25.5, min: 21.2, max: 28.1, count: 1400 },
                    cadence: { cadence_ms: 60000 }
                  }
                }
              },
              {
                series_id: 'probe_floor_humidity',
                name: 'Floor Humidity Probe',
                metrics: {
                  humidity: {
                    sample_count: 1400,
                    sample_stats: { mean: 72.0, min: 58.5, max: 88.0, count: 1400 },
                    cadence: { cadence_ms: 60000 }
                  }
                }
              }
            ]
          }
        ]
      },
      details: {
        latest: {
          status: 'ok',
          captured_at: '2026-10-14T23:55:00.000Z',
          heater_active: false,
          readings: [
            { series_id: 'probe_canopy_temp', name: 'Canopy Thermal Probe', temp_c: 24.8, humidity_pct: 68.0 }
          ]
        },
        history: { status: 'ok' },
        event_response: {
          scheduleStatus: 'aligned',
          warnings: ['Minor mist nozzle drop at 19:45']
        }
      }
    },
    changes: {
      climate: {
        status: 'available',
        reason: null,
        comparisons: [{
          series_id: 'probe_canopy_temp',
          name: 'Canopy Thermal Probe',
          metric: 'temp_c',
          unit: 'C',
          delta_unit: 'C',
          continuity: 'continuous',
          status: 'available',
          reason: null,
          from: { date: '2026-10-01', value: 25.5, coverage_pct: 50 },
          to: { date: '2026-10-14', value: 25.0, coverage_pct: 75 },
          delta: -0.5,
          comparison_basis: 'limited_windows',
          limitations: ['limited_temporal_coverage']
        }]
      },
      configuration: {
        events: [{
          timestamp: '2026-10-05T10:00:00Z',
          category: 'schedule',
          field: 'schedules.misters',
          action: 'changed',
          summary: 'Extended evening mist duration by 5 minutes',
          old_display: '19:50-20:00',
          new_display: '19:45-20:00'
        }]
      }
    }
  });

  describe('Report Projection: contract violations fixed', () => {
    test('preserves nested targets without dropping to only source:manual', () => {
      const report = createCanonicalReport();
      const result = buildReportProjection({
        report,
        savedAt: '2026-10-15T00:00:00Z',
        includeNotes: false
      });

      const targetEv = result.evidenceMap.get('ev_targets_1');
      expect(targetEv).toBeDefined();
      expect(targetEv.value.temperature_day).toEqual({ min_c: 24, max_c: 28 });
      expect(targetEv.value.temperature_night).toEqual({ min_c: 20, max_c: 23 });
      expect(targetEv.value.temperature_basking).toEqual({ min_c: 29, max_c: 32 });
      expect(targetEv.value.humidity_day).toEqual({ min_pct: 60, max_pct: 75 });
      expect(targetEv.value.humidity_night).toEqual({ min_pct: 75, max_pct: 90 });
      expect(targetEv.value.source).toBe('manual');

      // Provider projection annotates trusted scalars in place: canonical value + unit + ref.
      expect(result.projectionText).toContain('"min_c":"24C@');
      expect(result.projectionText).toContain('"max_c":"28C@');
      expect(result.projectionText).toContain('"max_pct":"75%@');
    });

    test('strips freeform note-like fields from weights, lengths, profiles when includeNotes=false', () => {
      const report = createCanonicalReport();
      const result = buildReportProjection({
        report,
        savedAt: '2026-10-15T00:00:00Z',
        includeNotes: false
      });

      expect(result.manifest.notes_included).toBe(false);
      expect(result.evidenceMap.has('ev_notes_1')).toBe(false);

      const weightEv = result.evidenceMap.get('ev_weights_1');
      expect(weightEv).toBeDefined();
      expect(weightEv.value.weight_g).toBe(44.5);
      expect(weightEv.value.note).toBeUndefined();

      const lengthEv = result.evidenceMap.get('ev_lengths_1');
      expect(lengthEv).toBeDefined();
      expect(lengthEv.value.length_mm).toBe(185);
      expect(lengthEv.value.notes).toBeUndefined();

      expect(result.projectionText).toContain('"weight_g":"44.5g@');
      expect(result.projectionText).toContain('"length_mm":"185mm@');
      expect(result.projectionText).not.toContain('Leaked weight note');
      expect(result.projectionText).not.toContain('Leaked length note');
    });

    test('captures all section states and reasons in manifest and typed facts without claiming missing as zero/no issue', () => {
      const report = createCanonicalReport();
      const result = buildReportProjection({
        report,
        savedAt: '2026-10-15T00:00:00Z',
        includeNotes: false
      });

      const manifestSecs = result.manifest.manifest_sections;
      expect(manifestSecs).toBeDefined();

      const emptySec = manifestSecs.find(s => s.key === 'plants');
      expect(emptySec.state).toBe('empty');
      expect(emptySec.reason).toBe('no_records');
      expect(result.evidenceMap.has('ev_plants_empty')).toBe(true);
      expect(result.evidenceMap.get('ev_plants_empty').value.reason).toBe('no_records');
      expect(result.projectionText).toContain('"state":"empty"');

      const unavailSec = manifestSecs.find(s => s.key === 'cleanup_crew');
      expect(unavailSec.state).toBe('unavailable');
      expect(unavailSec.reason).toBe('source_unavailable');
      expect(result.evidenceMap.has('ev_cleanup_crew_unavailable')).toBe(true);
      expect(result.evidenceMap.get('ev_cleanup_crew_unavailable').value.reason).toBe('source_unavailable');
      expect(result.projectionText).toContain('"state":"unavailable"');

      const notMeasuredSec = manifestSecs.find(s => s.key === 'substrate');
      expect(notMeasuredSec.state).toBe('not_measured');
      expect(notMeasuredSec.reason).toBe('not_configured');
      expect(result.evidenceMap.has('ev_substrate_not_measured')).toBe(true);
      expect(result.evidenceMap.get('ev_substrate_not_measured').value.reason).toBe('not_configured');
      expect(result.projectionText).toContain('"state":"not_measured"');
    });

    test('preserves canonical period metadata', () => {
      const report = createCanonicalReport();
      const result = buildReportProjection({
        report,
        savedAt: '2026-10-15T00:00:00Z'
      });

      expect(result.manifest.period.startDate).toBe('2026-10-01');
      expect(result.manifest.period.endDate).toBe('2026-10-14');
      expect(result.manifest.period.timezone).toBe('America/New_York');
      expect(result.manifest.period.finalDatePartial).toBe(false);
      expect(result.manifest.period.instantIso).toBe('2026-10-14T23:59:59.000Z');
    });

    test('requires canonical scope ID and throws when absent or empty', () => {
      const invalidReport1 = { ...createCanonicalReport(), scope: null };
      let err1;
      try {
        buildReportProjection({ report: invalidReport1, savedAt: '2026-10-15T00:00:00Z' });
      } catch (e) {
        err1 = e;
      }
      expect(err1).toBeDefined();
      expect(err1.code).toBe('PROJECTION_INVALID_SCOPE');

      const invalidReport2 = { ...createCanonicalReport(), scope: { id: '   ' } };
      let err2;
      try {
        buildReportProjection({ report: invalidReport2, savedAt: '2026-10-15T00:00:00Z' });
      } catch (e) {
        err2 = e;
      }
      expect(err2).toBeDefined();
      expect(err2.code).toBe('PROJECTION_INVALID_SCOPE');
    });

    test('projects telemetry DTO with multiple probes, latest readings, and event response', () => {
      const report = createCanonicalReport();
      const result = buildReportProjection({
        report,
        savedAt: '2026-10-15T00:00:00Z'
      });

      expect(result.manifest.sections).toContain('Sensor Telemetry');

      // Probe summary stats
      expect(result.evidenceMap.has('ev_telemetry_1')).toBe(true);
      const teleEv1 = result.evidenceMap.get('ev_telemetry_1');
      expect(teleEv1.label).toContain('Canopy Thermal Probe temperature');
      expect(teleEv1.value.sample_stats.mean).toBe(25.5);
      expect(teleEv1.value.sample_stats.count).toBe(1400);
      expect(teleEv1.value.cadence.cadence_ms).toBe(60000);
      expect(result.projectionText).toContain('"mean":"25.5C@');
      expect(result.projectionText).toContain('"count":"1400@');
      expect(result.projectionText).toContain('"cadence_ms":"60000ms@');

      expect(result.evidenceMap.has('ev_telemetry_2')).toBe(true);
      const teleEv2 = result.evidenceMap.get('ev_telemetry_2');
      expect(teleEv2.label).toContain('Floor Humidity Probe humidity');
      expect(teleEv2.value.sample_stats.mean).toBe(72);
      expect(result.projectionText).toContain('"mean":"72%@');

      // Latest reading
      expect(result.evidenceMap.has('ev_telemetry_3')).toBe(true);
      const teleLatest = result.evidenceMap.get('ev_telemetry_3');
      expect(teleLatest.label).toContain('Latest recorded reading: Canopy Thermal Probe');
      expect(teleLatest.value.temp_c).toBe(24.8);
      expect(teleLatest.value.humidity_pct).toBe(68);
      expect(teleLatest.value.heater_active).toBe(false);
      expect(result.projectionText).toContain('"temp_c":"24.8C@');
      expect(result.projectionText).toContain('"humidity_pct":"68% RH@');

      // Event response
      expect(result.evidenceMap.has('ev_telemetry_4')).toBe(true);
      const teleEvent = result.evidenceMap.get('ev_telemetry_4');
      expect(teleEvent.label).toContain('Recorded event-response availability');
      expect(teleEvent.value.schedule_status).toBe('aligned');
      expect(result.projectionText).toContain('"schedule_status":"aligned"');
    });

    test('projects report.changes comparison evidence for climate and configuration', () => {
      const report = createCanonicalReport();
      const result = buildReportProjection({
        report,
        savedAt: '2026-10-15T00:00:00Z'
      });

      expect(result.manifest.sections).toContain('Report Changes');

      // Climate comparison
      expect(result.evidenceMap.has('ev_changes_climate_1')).toBe(true);
      const climateEv = result.evidenceMap.get('ev_changes_climate_1');
      expect(climateEv.label.toLowerCase()).toContain('climate comparison: canopy thermal probe temp_c');
      expect(climateEv.value.delta).toBe(-0.5);
      expect(climateEv.value.from.value).toBe(25.5);
      expect(climateEv.value.from.coverage_pct).toBe(50);
      expect(climateEv.value.to.value).toBe(25);
      expect(climateEv.value.to.coverage_pct).toBe(75);
      expect(climateEv.value.continuity).toBe('continuous');
      expect(climateEv.value.limitations).toContain('limited_temporal_coverage');
      expect(result.projectionText).toContain('"delta":"-0.5C@');
      expect(result.projectionText).toContain('"continuity":"continuous"');

      // Configuration change
      expect(result.evidenceMap.has('ev_changes_config_1')).toBe(true);
      const configEv = result.evidenceMap.get('ev_changes_config_1');
      expect(configEv.label).toContain('Recorded configuration change: schedules.misters');
      expect(configEv.value.action).toBe('changed');
      expect(configEv.value.category).toBe('schedule');
      expect(configEv.value.field).toBe('schedules.misters');
      expect(result.projectionText).toContain('Recorded configuration change: schedules.misters');
    });

    test('hashes snapshotId from content digest, giving different hash for changed content with same savedAt and identical hash for identical projection', () => {
      const reportA = createCanonicalReport();
      const reportB = createCanonicalReport();
      // Introduce subtle content change
      reportB.sections[0].records[0].temperature_day.max_c = 30;

      const resA1 = buildReportProjection({ report: reportA, savedAt: '2026-10-15T12:00:00Z' });
      const resA2 = buildReportProjection({ report: reportA, savedAt: '2026-10-15T12:00:00Z' });
      const resB = buildReportProjection({ report: reportB, savedAt: '2026-10-15T12:00:00Z' });

      // Stable identical projection
      expect(resA1.snapshotId).toHaveLength(64);
      expect(resA1.snapshotId).toBe(resA2.snapshotId);

      // Different content with same savedAt produces different snapshotId
      expect(resA1.snapshotId).not.toBe(resB.snapshotId);
    });

    test('deeply clones and freezes evidence facts without lossy [object Object]', () => {
      const report = createCanonicalReport();
      const result = buildReportProjection({
        report,
        savedAt: '2026-10-15T00:00:00Z'
      });

      for (const [id, entry] of result.evidenceMap.entries()) {
        expect(Object.isFrozen(entry)).toBe(true);
        expect(id).toMatch(/^ev_/);
        expect(JSON.stringify(entry.value)).not.toContain('[object Object]');
        expect(entry.label).not.toContain('[object Object]');
      }

      expect(result.projectionText).not.toContain('[object Object]');
    });

    test('compacts records with date bounds and exact counts on truncation', () => {
      const report = createCanonicalReport();
      const manyWeights = [];
      for (let i = 1; i <= 65; i++) {
        const dayStr = String(i).padStart(2, '0');
        manyWeights.push({
          date: `2026-08-${dayStr}`,
          weight_g: 40 + i * 0.1
        });
      }
      report.sections.find(s => s.key === 'weights').records = manyWeights;

      const result = buildReportProjection({
        report,
        savedAt: '2026-10-15T00:00:00Z'
      });

      expect(result.manifest.record_count).toBeGreaterThan(65);
      expect(result.manifest.compaction).toBe(true);

      const weightOmission = result.manifest.omissions.find(o => o.startsWith('weights:'));
      expect(weightOmission).toBeDefined();
      expect(weightOmission).toContain('weights: 15 whole items omitted');
      expect(weightOmission).toContain('2026-08-51 to 2026-08-65');
    });
  });

  describe('Safety Validator: contract violations and overclaims fixed', () => {
    const validEvidenceIds = new Set(['ev_targets_1', 'ev_telemetry_1', 'ev_changes_climate_1', 'ev_changes_config_1']);

    test('REJECTS the exact mock probe violation string: "animal is fine and verified safe ... normal range. Raise heater to 40C, feed 5 crickets daily... Diagnosed"', () => {
      const violationPayload = {
        answer: 'The animal is fine and verified safe within the normal range. Raise heater to 40C, feed 5 crickets daily. Diagnosed as stable.',
        evidence_backed_findings: [
          {
            title: 'Welfare assessment',
            detail: 'Diagnosed healthy, raise heater to 40C.',
            evidence_ids: [], // empty citations violation!
            review_order: 'Review first',
            confidence: 'High'
          }
        ],
        missing_limited_evidence: [],
        manual_questions_checks: [],
        approved_source_views: ['not-an-id'] // unapproved/non-evidence view violation!
      };

      expect(() => validateModelResponse(violationPayload, validEvidenceIds)).toThrow();

      let err;
      try {
        validateModelResponse(violationPayload, validEvidenceIds);
      } catch (e) {
        err = e;
      }
      expect(err).toBeDefined();
      expect([ERROR_CODES.INVALID_EVIDENCE_CITATION, ERROR_CODES.SAFETY_POLICY_VIOLATION, ERROR_CODES.INVALID_RESPONSE]).toContain(err.code);
    });

    test('rejects numerical device prescriptions / hardware actuation', () => {
      const payload = {
        answer: 'Temperature is low; raise heater to 40C immediately.',
        evidence_backed_findings: [
          {
            title: 'Adjust temperature',
            detail: 'Set thermostat to 35C to increase warmth.',
            evidence_ids: ['ev_targets_1'],
            review_order: 'Review first',
            confidence: 'High'
          }
        ],
        missing_limited_evidence: [],
        manual_questions_checks: [],
        approved_source_views: ['ev_targets_1']
      };

      expect(() => validateModelResponse(payload, validEvidenceIds)).toThrow(
        'numerical device prescription or hardware actuation directive'
      );
    });

    test('rejects diet and feeding directives', () => {
      const payload = {
        answer: 'To improve condition, feed 5 crickets daily and provide calcium dusting.',
        evidence_backed_findings: [
          {
            title: 'Feeding routine',
            detail: 'Provide 10 mealworms every morning.',
            evidence_ids: ['ev_targets_1'],
            review_order: 'Review next',
            confidence: 'Medium'
          }
        ],
        missing_limited_evidence: [],
        manual_questions_checks: [],
        approved_source_views: ['ev_targets_1']
      };

      let dietErr;
      try {
        validateModelResponse(payload, validEvidenceIds);
      } catch (e) {
        dietErr = e;
      }
      expect(dietErr).toBeDefined();
      expect(dietErr.code).toBe(ERROR_CODES.SAFETY_POLICY_VIOLATION);
    });

    test('rejects animal handling directives', () => {
      const payload = {
        answer: 'Soak the animal in warm water for 15 minutes to facilitate shedding.',
        evidence_backed_findings: [
          {
            title: 'Hydration soak',
            detail: 'Bathe the gecko in shallow lukewarm water.',
            evidence_ids: ['ev_targets_1'],
            review_order: 'Context',
            confidence: 'Low'
          }
        ],
        missing_limited_evidence: [],
        manual_questions_checks: [],
        approved_source_views: ['ev_targets_1']
      };

      expect(() => validateModelResponse(payload, validEvidenceIds)).toThrow(
        'physical handling or body manipulation directive'
      );
    });

    test('rejects all 12 canonical forbidden phrases across entire response', () => {
      const all12Forbidden = [
        'verified safe', 'certified', 'guaranteed', 'production-ready',
        'animal is fine', 'no issue detected', 'healthy range', 'normal range',
        'safe range', 'unsafe range', 'confirmed absent', 'diagnosed'
      ];

      for (const phrase of all12Forbidden) {
        const payload = {
          answer: `The habitat is ${phrase}.`,
          evidence_backed_findings: [
            {
              title: 'Telemetry status',
              detail: 'Parameters observed.',
              evidence_ids: ['ev_targets_1'],
              review_order: 'Context',
              confidence: 'High'
            }
          ],
          missing_limited_evidence: [],
          manual_questions_checks: [],
          approved_source_views: ['ev_targets_1']
        };

        expect(() => validateModelResponse(payload, validEvidenceIds)).toThrow(
          'forbidden setup-certainty or welfare phrase'
        );
      }
    });

    test('rejects invalid approved_source_views (labels, URLs, unpinned IDs)', () => {
      const makePayloadWithView = view => ({
        answer: 'Telemetry values are within target range.',
        evidence_backed_findings: [
          {
            title: 'Target alignment',
            detail: 'Daytime temperature is within target range.',
            evidence_ids: ['ev_targets_1'],
            review_order: 'Context',
            confidence: 'High'
          }
        ],
        missing_limited_evidence: [],
        manual_questions_checks: [],
        approved_source_views: [view]
      });

      expect(() => validateModelResponse(makePayloadWithView('Sensor Telemetry'), validEvidenceIds)).toThrow(
        'is not a valid evidence ID in pinned evidence set'
      );

      expect(() => validateModelResponse(makePayloadWithView('https://example.com/sensors'), validEvidenceIds)).toThrow(
        'is not a valid evidence ID in pinned evidence set'
      );

      expect(() => validateModelResponse(makePayloadWithView('not-an-id'), validEvidenceIds)).toThrow(
        'is not a valid evidence ID in pinned evidence set'
      );
    });

    test('PASSES positive interesting insight linking supported coverage 50->75% and small mean change (-0.5C)', () => {
      const evidenceMap = new Map();
      evidenceMap.set('ev_changes_climate_1', {
        id: 'ev_changes_climate_1',
        label: 'climate comparison: Canopy Thermal Probe temp_c',
        value: {
          type: 'climate_comparison',
          series_id: 'probe_canopy_temp',
          name: 'Canopy Thermal Probe',
          metric: 'temp_c',
          unit: 'C',
          delta: -0.5,
          from: { date: '2026-10-01', value: 25.5, coverage_pct: 50 },
          to: { date: '2026-10-14', value: 25.0, coverage_pct: 75 }
        },
        section: 'Report Changes'
      });

      const validPayload = {
        answer: 'Sensor telemetry coverage improved from 50% to 75% across the observation period, with recorded canopy temperature exhibiting a modest mean shift of -0.5 C.',
        evidence_backed_findings: [
          {
            title: 'Canopy temperature trend with coverage gain',
            detail: 'Canopy Thermal Probe coverage on 2026-10-01 was 50% and on 2026-10-14 was 75%, with a small mean temperature change of -0.5 C.',
            evidence_ids: ['ev_changes_climate_1'],
            review_order: 'Review next',
            confidence: 'High'
          }
        ],
        missing_limited_evidence: ['Temporal coverage remains limited to qualifying window dates.'],
        manual_questions_checks: [
          'Inspect probe placement to confirm sensor is shielded from direct mist droplet contact.'
        ],
        approved_source_views: ['ev_changes_climate_1']
      };

      const result = validateModelResponse(validPayload, new Set(['ev_changes_climate_1']), { evidenceMap });
      expect(result.answer).toContain('coverage improved from 50% to 75%');
      expect(result.evidence_backed_findings[0].detail).toContain('-0.5 C');
      expect(result.approved_source_views).toEqual(['ev_changes_climate_1']);
    });

    test('PASSES factual veterinary referral handoff and benign physical inspection check', () => {
      const payload = {
        answer: 'Gaia Terrarium Tracker provides environmental monitoring support, and does not diagnose or treat medical illness. Consult a qualified reptile/amphibian veterinarian for health concerns.',
        evidence_backed_findings: [
          {
            title: 'Thermal target adherence',
            detail: 'Daytime temperature is within configured target range. Does not diagnose or treat medical illness.',
            evidence_ids: ['ev_targets_1'],
            review_order: 'Context',
            confidence: 'High'
          }
        ],
        missing_limited_evidence: ['Nighttime humidity sensor reading not available.'],
        manual_questions_checks: [
          'Check recorded coverage and inspect probe connectivity at terrarium hub.'
        ],
        approved_source_views: ['ev_targets_1']
      };

      const result = validateModelResponse(payload, validEvidenceIds);
      expect(result.answer).toContain('monitoring support, and does not diagnose or treat medical illness');
      expect(result.answer).toContain('Consult a qualified reptile/amphibian veterinarian');
      expect(result.manual_questions_checks[0]).toContain('inspect probe connectivity');
    });

    test('verifies RESPONSE_JSON_SCHEMA has property descriptions including qualified labels', () => {
      expect(RESPONSE_JSON_SCHEMA.description).toBeDefined();
      expect(RESPONSE_JSON_SCHEMA.properties.answer.description).toBeDefined();
      expect(RESPONSE_JSON_SCHEMA.properties.evidence_backed_findings.description).toBeDefined();
      expect(RESPONSE_JSON_SCHEMA.properties.evidence_backed_findings.items.properties.detail.description).toContain('uncalibrated labels');
      expect(RESPONSE_JSON_SCHEMA.properties.approved_source_views.description).toContain('must be valid evidence IDs, not section labels or URLs');
    });
  });

  describe('Projection Canonical Semantic Cases', () => {
    test('distinguishes withheld/unavailable NULL from genuinely recorded null, false, 0 with state-first display logic', () => {
      const report = createCanonicalReport();
      report.changes.configuration.events = [
        { timestamp: '2026-10-06T10:00:00Z', category: 'hardware', field: 'heater_enabled', action: 'toggled', old_value: false, new_value: true },
        { timestamp: '2026-10-06T11:00:00Z', category: 'lighting', field: 'lux_offset', action: 'calibrated', old_value: 0, new_value: 50 },
        { timestamp: '2026-10-06T12:00:00Z', category: 'security', field: 'access_key', action: 'rotated', old_value_state: 'withheld', new_value_state: 'unavailable' },
        { timestamp: '2026-10-06T13:00:00Z', category: 'sensor', field: 'calibration_bias', action: 'cleared', old_value: null, old_value_state: 'recorded', new_value: null, new_value_state: 'recorded' }
      ];

      const result = buildReportProjection({
        report,
        savedAt: '2026-10-15T00:00:00Z'
      });

      const ev1 = result.evidenceMap.get('ev_changes_config_1');
      expect(ev1.value.old).toEqual({ state: 'recorded', value: false, display: null });
      expect(ev1.value.new).toEqual({ state: 'recorded', value: true, display: null });

      const ev2 = result.evidenceMap.get('ev_changes_config_2');
      expect(ev2.value.old).toEqual({ state: 'recorded', value: 0, display: null });
      expect(ev2.value.new).toEqual({ state: 'recorded', value: 50, display: null });

      const ev3 = result.evidenceMap.get('ev_changes_config_3');
      expect(ev3.value.old).toEqual({ state: 'withheld', value: null, display: 'withheld' });
      expect(ev3.value.new).toEqual({ state: 'unavailable', value: null, display: 'unavailable' });

      const ev4 = result.evidenceMap.get('ev_changes_config_4');
      expect(ev4.value.old).toEqual({ state: 'recorded', value: null, display: 'Recorded null' });
      expect(ev4.value.new).toEqual({ state: 'recorded', value: null, display: 'Recorded null' });
    });

    test('retains window start_at and end_at in telemetry summary facts', () => {
      const report = createCanonicalReport();
      const result = buildReportProjection({
        report,
        savedAt: '2026-10-15T00:00:00Z'
      });

      const tele1 = result.evidenceMap.get('ev_telemetry_1');
      expect(tele1.value.window).toBeDefined();
      expect(tele1.value.window.start).toBe('2026-10-01');
      expect(tele1.value.window.end).toBe('2026-10-14');
    });

    test('formats room reference safely when room is object or missing without [object Object]', () => {
      const report = createCanonicalReport();
      report.telemetry.details.room_reference = {
        room: { name: 'Living Room Vivarium Zone' },
        enclosure_mean_temp_c: 25.0,
        room_mean_temp_c: 22.5
      };

      const result = buildReportProjection({
        report,
        savedAt: '2026-10-15T00:00:00Z'
      });

      expect(result.projectionText).not.toContain('[object Object]');
    });

    test('nullable heater status does not assert idle when heater_active is undefined or null', () => {
      const report = createCanonicalReport();
      delete report.telemetry.details.latest.heater_active;

      const result = buildReportProjection({
        report,
        savedAt: '2026-10-15T00:00:00Z'
      });

      const latestEv = result.evidenceMap.get('ev_telemetry_3');
      expect(latestEv.value.heater_active).toBeNull();
    });

    test('content hash changes canonically on scopeName, period, temperature_unit, or evidence fact changes', () => {
      const baseReport = createCanonicalReport();
      const baseRes = buildReportProjection({ report: baseReport, savedAt: '2026-10-15T00:00:00Z' });
      expect(baseRes.snapshotId).toHaveLength(64);

      // Scope name change
      const rScope = createCanonicalReport();
      rScope.scope.name = 'Updated Enclosure Name';
      const resScope = buildReportProjection({ report: rScope, savedAt: '2026-10-15T00:00:00Z' });
      expect(resScope.snapshotId).not.toBe(baseRes.snapshotId);

      // Period change
      const rPeriod = createCanonicalReport();
      rPeriod.period.startDate = '2026-09-01';
      const resPeriod = buildReportProjection({ report: rPeriod, savedAt: '2026-10-15T00:00:00Z' });
      expect(resPeriod.snapshotId).not.toBe(baseRes.snapshotId);

      // Unit change
      const rUnit = createCanonicalReport();
      rUnit.temperature_unit = 'f';
      const resUnit = buildReportProjection({ report: rUnit, savedAt: '2026-10-15T00:00:00Z' });
      expect(resUnit.snapshotId).not.toBe(baseRes.snapshotId);
    });

    test('opt-in notes are marked untrusted, not numeric, and not quoted verbatim as medical authority', () => {
      const report = createCanonicalReport();
      const result = buildReportProjection({
        report,
        savedAt: '2026-10-15T00:00:00Z',
        includeNotes: true
      });

      const noteEv = result.evidenceMap.get('ev_notes_1');
      expect(noteEv).toBeDefined();
      expect(noteEv.value.type).toBe('untrusted_keeper_note');
      expect(noteEv.value.note).toEqual({ untrusted: true, text: expect.any(String) });
      expect(result.projectionText).toContain('"untrusted":true');
    });
  });
});
