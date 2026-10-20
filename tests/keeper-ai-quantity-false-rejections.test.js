'use strict';

const { validateModelResponse } = require('../lib/keeper-ai/safety-validator');
const { buildReportProjection } = require('../lib/keeper-ai/report-projection');
const { projectConfigurationChanges } = require('../lib/report-changes');
const { computePointStats } = require('../lib/sensor-report-daily-evidence');
const { summarizeCrossProbeSpread } = require('../lib/sensor-report-daily-consistency');
const {
  verifyNumericFacts,
  verifyAnswerNumericClaims
} = require('../lib/keeper-ai/safety-quantity');

describe('Keeper AI Quantity & False-Rejection Regressions Suite', () => {
  describe('1. Answer citation via approved_source_views vs finding-local citations', () => {
    const evidenceMap = new Map();
    evidenceMap.set('ev_temp_1', {
      id: 'ev_temp_1',
      label: 'Probe temperature',
      value: { metric: 'temp_c', sample_stats: { mean: 24 } },
      section: 'telemetry'
    });
    evidenceMap.set('ev_hum_1', {
      id: 'ev_hum_1',
      label: 'Probe humidity',
      value: { metric: 'humidity_pct', sample_stats: { mean: 65 } },
      section: 'telemetry'
    });

    const validEvidenceIds = new Set(['ev_temp_1', 'ev_hum_1']);

    test('accepts answer citing humidity 65% when cited in approved_source_views and findings cite temp 24C', () => {
      const response = {
        answer: 'Temperature mean was 24C while ambient humidity was 65% RH.',
        evidence_backed_findings: [
          {
            title: 'Temperature status',
            detail: 'Observed mean was 24C.',
            evidence_ids: ['ev_temp_1'],
            review_order: 'Review first',
            confidence: 'High'
          }
        ],
        missing_limited_evidence: ['Humidity was stable at 65% RH.'],
        manual_questions_checks: ['Check temperature near 24C.'],
        approved_source_views: ['ev_hum_1']
      };

      expect(() =>
        validateModelResponse(response, validEvidenceIds, { question: 'Status?', evidenceMap })
      ).not.toThrow();
    });

    test('rejects finding detail that borrows humidity 65% without citing ev_hum_1 locally', () => {
      const response = {
        answer: 'Temperature mean was 24C while humidity was 65% RH.',
        evidence_backed_findings: [
          {
            title: 'Temperature status',
            detail: 'Observed mean was 24C and humidity was 65% RH.',
            evidence_ids: ['ev_temp_1'],
            review_order: 'Review first',
            confidence: 'High'
          }
        ],
        missing_limited_evidence: [],
        manual_questions_checks: [],
        approved_source_views: ['ev_hum_1']
      };

      expect(() =>
        validateModelResponse(response, validEvidenceIds, { question: 'Status?', evidenceMap })
      ).toThrow('Safety policy violation: asserts invented numeric stat (65).');
    });

    test('rejects uncited numeric claims in answer even if present in pinned evidence not cited', () => {
      const response = {
        answer: 'Temperature mean was 24C and humidity was 65% RH.',
        evidence_backed_findings: [
          {
            title: 'Temperature status',
            detail: 'Observed mean was 24C.',
            evidence_ids: ['ev_temp_1'],
            review_order: 'Review first',
            confidence: 'High'
          }
        ],
        missing_limited_evidence: [],
        manual_questions_checks: [],
        approved_source_views: [] // ev_hum_1 is NOT cited!
      };

      expect(() =>
        validateModelResponse(response, validEvidenceIds, { question: 'Status?', evidenceMap })
      ).toThrow('Safety policy violation: asserts invented numeric stat (65).');
    });

    test('verifyAnswerNumericClaims helper continues to enforce finding-only citations for legacy consumers', () => {
      const findings = [
        { evidence_ids: ['ev_temp_1'] }
      ];
      // 24C cited in findings passes
      expect(() => verifyAnswerNumericClaims('Mean was 24C.', findings, evidenceMap)).not.toThrow();
      // 65% not in findings fails under verifyAnswerNumericClaims
      expect(() => verifyAnswerNumericClaims('Humidity was 65%.', findings, evidenceMap)).toThrow(
        'Safety policy violation: asserts invented numeric stat (65).'
      );
    });
  });

  describe('2. Producer-backed closed typed sourcePool mappings', () => {
    test('cadence_minutes and minutes unit support (minutes, min, -minute, mins)', () => {
      const evidenceMap = new Map();
      evidenceMap.set('ev_cadence', {
        id: 'ev_cadence',
        value: {
          metric: 'temp_c',
          cadence: { cadence_minutes: 15, cadence_ms: 900000 }
        }
      });

      const validVariants = [
        'Cadence was 15 minutes.',
        'Cadence was 15 min.',
        'Cadence was 15-minute intervals.',
        'Cadence was 15 mins.'
      ];

      for (const prose of validVariants) {
        expect(() =>
          verifyNumericFacts(
            { title: 'Cadence fact', detail: prose, evidence_ids: ['ev_cadence'] },
            evidenceMap
          )
        ).not.toThrow();
      }

      // Wrong unit or value
      expect(() =>
        verifyNumericFacts(
          { title: 'Cadence', detail: 'Cadence was 15 hours.', evidence_ids: ['ev_cadence'] },
          evidenceMap
        )
      ).toThrow('asserts invented numeric stat (15)');

      expect(() =>
        verifyNumericFacts(
          { title: 'Cadence', detail: 'Cadence was 20 minutes.', evidence_ids: ['ev_cadence'] },
          evidenceMap
        )
      ).toThrow('asserts invented numeric stat (20)');
    });

    test('duration gap fields: leading_gap_hours, trailing_gap_hours, total_hours, max_hours and ms counterparts', () => {
      const evidenceMap = new Map();
      evidenceMap.set('ev_gap', {
        id: 'ev_gap',
        value: {
          metric: 'temp_c',
          duration: {
            leading_gap_hours: 1.5,
            trailing_gap_hours: 0.5,
            leading_gap_ms: 5400000,
            trailing_gap_ms: 1800000,
            internal_gaps: {
              count: 3,
              total_hours: 4.0,
              max_hours: 2.0,
              total_ms: 14400000,
              max_ms: 7200000
            }
          }
        }
      });

      expect(() =>
        verifyNumericFacts(
          {
            title: 'Gap summary',
            detail: 'Leading gap was 1.5h and trailing gap was 0.5h.',
            evidence_ids: ['ev_gap']
          },
          evidenceMap
        )
      ).not.toThrow();

      expect(() =>
        verifyNumericFacts(
          {
            title: 'Internal gaps',
            detail: 'There were 3 internal gaps totaling 4.0h with a max gap of 2.0h.',
            evidence_ids: ['ev_gap']
          },
          evidenceMap
        )
      ).not.toThrow();

      expect(() =>
        verifyNumericFacts(
          {
            title: 'Millisecond intervals',
            detail: 'Leading gap was 5400000ms, max internal gap was 7200000ms.',
            evidence_ids: ['ev_gap']
          },
          evidenceMap
        )
      ).not.toThrow();

      // Invented gap value
      expect(() =>
        verifyNumericFacts(
          { title: 'Gaps', detail: 'Leading gap was 3.5h.', evidence_ids: ['ev_gap'] },
          evidenceMap
        )
      ).toThrow('asserts invented numeric stat (3.5)');
    });

    test('sample_stats.iqr uses metric unit (c for temperature, % for humidity)', () => {
      const evidenceMap = new Map();
      evidenceMap.set('ev_temp_iqr', {
        id: 'ev_temp_iqr',
        value: {
          metric: 'temp_c',
          sample_stats: { mean: 25.0, iqr: 2.4 }
        }
      });
      evidenceMap.set('ev_hum_iqr', {
        id: 'ev_hum_iqr',
        value: {
          metric: 'humidity_pct',
          sample_stats: { mean: 60.0, iqr: 5.5 }
        }
      });

      expect(() =>
        verifyNumericFacts(
          { title: 'Temp IQR', detail: 'Temperature IQR was 2.4C.', evidence_ids: ['ev_temp_iqr'] },
          evidenceMap
        )
      ).not.toThrow();

      expect(() =>
        verifyNumericFacts(
          { title: 'Humidity IQR', detail: 'Humidity IQR was 5.5% RH.', evidence_ids: ['ev_hum_iqr'] },
          evidenceMap
        )
      ).not.toThrow();

      // Cross-metric unit mismatch
      expect(() =>
        verifyNumericFacts(
          { title: 'Temp IQR', detail: 'Temperature IQR was 2.4%.', evidence_ids: ['ev_temp_iqr'] },
          evidenceMap
        )
      ).toThrow('asserts invented numeric stat (2.4)');
    });

    test('window.range_days is unitless count', () => {
      const evidenceMap = new Map();
      evidenceMap.set('ev_win', {
        id: 'ev_win',
        value: {
          window: { range_days: 7 }
        }
      });

      expect(() =>
        verifyNumericFacts(
          { title: 'Window span', detail: 'Data window spans 7 days.', evidence_ids: ['ev_win'] },
          evidenceMap
        )
      ).not.toThrow();

      // Invented count or unit
      expect(() =>
        verifyNumericFacts(
          { title: 'Window span', detail: 'Data window spans 8 days.', evidence_ids: ['ev_win'] },
          evidenceMap
        )
      ).toThrow('asserts invented numeric stat (8)');

      expect(() =>
        verifyNumericFacts(
          { title: 'Window span', detail: 'Window was 7C.', evidence_ids: ['ev_win'] },
          evidenceMap
        )
      ).toThrow('asserts invented numeric stat (7)');
    });

    test('profile day/night diurnal_delta: humidity differences percentage_points vs temperature metric unit', () => {
      const evidenceMap = new Map();
      evidenceMap.set('ev_hum_delta', {
        id: 'ev_hum_delta',
        value: {
          metric: 'humidity_pct',
          profile: {
            day: { mean: 55.0, iqr: 3.0 },
            night: { mean: 70.0, iqr: 4.0 },
            diurnal_delta: {
              day_mean_minus_night_mean: -15.0,
              day_median_minus_night_median: -14.5
            }
          }
        }
      });

      evidenceMap.set('ev_temp_delta', {
        id: 'ev_temp_delta',
        value: {
          metric: 'temp_c',
          profile: {
            day: { mean: 28.0 },
            night: { mean: 22.0 },
            diurnal_delta: {
              day_mean_minus_night_mean: 6.0
            }
          }
        }
      });

      // Humidity difference in percentage_points passes
      expect(() =>
        verifyNumericFacts(
          {
            title: 'Humidity shift',
            detail: 'Daytime humidity dropped by -15.0 percentage points compared to night.',
            evidence_ids: ['ev_hum_delta']
          },
          evidenceMap
        )
      ).not.toThrow();

      // Humidity difference as % or %RH REJECTS
      expect(() =>
        verifyNumericFacts(
          {
            title: 'Humidity shift',
            detail: 'Daytime humidity dropped by -15.0% RH compared to night.',
            evidence_ids: ['ev_hum_delta']
          },
          evidenceMap
        )
      ).toThrow('asserts invented numeric stat (-15.0)');

      // Temperature diurnal delta retains Celsius unit
      expect(() =>
        verifyNumericFacts(
          {
            title: 'Temperature diurnal difference',
            detail: 'Day temperature exceeded night by 6.0C.',
            evidence_ids: ['ev_temp_delta']
          },
          evidenceMap
        )
      ).not.toThrow();
    });

    test('profile.bins mean stats retain metric units', () => {
      const evidenceMap = new Map();
      evidenceMap.set('ev_hourly', {
        id: 'ev_hourly',
        value: {
          metric: 'temp_c',
          type: 'local_hourly_profile',
          profile: {
            bins: [
              {
                hour: 14,
                label: '14:00',
                sample_count: 24,
                mean: 27.5,
                median: 27.2,
                min: 25.0,
                max: 29.5,
                iqr: 1.8,
                known_duration_hours: 1
              }
            ]
          }
        }
      });

      expect(() =>
        verifyNumericFacts(
          {
            title: 'Hourly peak',
            detail: 'The recorded mean at 14:00 is 27.5C.',
            evidence_ids: ['ev_hourly']
          },
          evidenceMap
        )
      ).not.toThrow();

      // Claiming wrong unit on bin mean
      expect(() =>
        verifyNumericFacts(
          {
            title: 'Hourly peak',
            detail: 'The recorded mean at 14:00 is 27.5% RH.',
            evidence_ids: ['ev_hourly']
          },
          evidenceMap
        )
      ).toThrow('asserts invented numeric stat (27.5)');
    });

    test('daily_consistency: median_min_rh %RH, coverage pct, and duration ms', () => {
      const evidenceMap = new Map();
      evidenceMap.set('ev_consistency', {
        id: 'ev_consistency',
        value: {
          type: 'daily_consistency',
          median_min_rh: 48.5,
          min_min_rh: 42.0,
          max_min_rh: 55.0,
          covered_complete_dates: 7,
          dates_with_any_lt_80: 4,
          median_coverage_pct: 98.5,
          median_duration_lt_80_ms: 3600000
        }
      });

      expect(() =>
        verifyNumericFacts(
          {
            title: 'Consistency evidence',
            detail: 'Median min humidity was 48.5% RH with coverage 98.5% across 7 complete dates (4 dates had drops below threshold, median duration 3600000ms).',
            evidence_ids: ['ev_consistency']
          },
          evidenceMap
        )
      ).not.toThrow();

      // Wrong unit on median_min_rh
      expect(() =>
        verifyNumericFacts(
          {
            title: 'Consistency evidence',
            detail: 'Median min humidity was 48.5C.',
            evidence_ids: ['ev_consistency']
          },
          evidenceMap
        )
      ).toThrow('asserts invented numeric stat (48.5)');
    });
  });

  describe('3. Canonical decimal-string millimetres mapped mm, not source_value conversion', () => {
    test('resident length millimetres is mapped to mm, source_value is not mapped', () => {
      const evidenceMap = new Map();
      evidenceMap.set('ev_len', {
        id: 'ev_len',
        value: {
          resident: 'Godofredo',
          millimetres: '142.5',
          source_value: '5.61',
          source_unit: 'in',
          measured_date: '2026-10-10'
        }
      });

      // Canonical 142.5mm passes
      expect(() =>
        verifyNumericFacts(
          {
            title: 'Recorded snout-to-vent length',
            detail: 'On 2026-10-10 Godofredo length was 142.5mm.',
            evidence_ids: ['ev_len']
          },
          evidenceMap
        )
      ).not.toThrow();

      // Unconverted source_value (5.61) or converted inches to cm (14.25cm) rejects
      expect(() =>
        verifyNumericFacts(
          {
            title: 'Length claim',
            detail: 'Length was 5.61 on 2026-10-10.',
            evidence_ids: ['ev_len']
          },
          evidenceMap
        )
      ).toThrow('asserts invented numeric stat (5.61)');

      expect(() =>
        verifyNumericFacts(
          {
            title: 'Length claim',
            detail: 'Length was 14.25cm on 2026-10-10.',
            evidence_ids: ['ev_len']
          },
          evidenceMap
        )
      ).toThrow('asserts invented numeric stat (14.25)');
    });
  });

  describe('4. Closed numeric sensor identity references', () => {
    function identityMap(name = 'Probe 37') {
      const map = new Map();
      map.set('ev_probe', {
        id: 'ev_probe',
        value: { type: 'metric_summary', series_id: 'probe-37', name, metric: 'temp_c', unit: 'C',
          sample_stats: { mean: 24.5 }, cadence: { cadence_minutes: 60 } }
      });
      return map;
    }

    test('accepts only the exact recorded sensor-name clause and keeps its digits out of measurement validation', () => {
      const evidenceMap = identityMap('Probe 37 (west)');
      expect(() => verifyNumericFacts(
        { title: 'Probe mean', detail: 'The sensor named "Probe 37 (west)" recorded a mean of 24.5C.', evidence_ids: ['ev_probe'] },
        evidenceMap
      )).not.toThrow();
    });

    test('rejects a bare or lookalike sensor name and a name digit asserted as a measurement', () => {
      const evidenceMap = identityMap();
      expect(() => verifyNumericFacts(
        { title: 'Bare name', detail: 'Probe 37 recorded a mean of 24.5C.', evidence_ids: ['ev_probe'] }, evidenceMap
      )).toThrow('asserts invented numeric stat (37)');
      expect(() => verifyNumericFacts(
        { title: 'Lookalike', detail: 'The sensor named "Probe 38" recorded a mean of 24.5C.', evidence_ids: ['ev_probe'] }, evidenceMap
      )).toThrow('asserts invented numeric stat (38)');
      expect(() => verifyNumericFacts(
        { title: 'Name as quantity', detail: 'The sensor named "Probe 37" recorded 37C.', evidence_ids: ['ev_probe'] }, evidenceMap
      )).toThrow('asserts invented numeric stat (37)');
    });

    test('raw safety policy still evaluates the full prose around the identity clause', () => {
      expect(() => validateModelResponse({
        answer: 'The sensor named "Probe 37" is verified safe at 24.5C.',
        evidence_backed_findings: [{ title: 'Status', detail: 'The sensor named "Probe 37" recorded 24.5C.',
          evidence_ids: ['ev_probe'], review_order: 'Context', confidence: 'High' }],
        missing_limited_evidence: [], manual_questions_checks: [], approved_source_views: ['ev_probe']
      }, new Set(['ev_probe']), { question: 'Status?', evidenceMap: identityMap() }))
        .toThrow('forbidden setup-certainty');
    });

    test('empty, whitespace, overlong, and duplicate identity names stay bounded', () => {
      const map = new Map([
        ['ev_empty', { id: 'ev_empty', value: { type: 'metric_summary', name: '   ', metric: 'temp_c', sample_stats: { mean: 24.5 } } }],
        ['ev_long', { id: 'ev_long', value: { type: 'metric_summary', name: `Probe ${'X'.repeat(120)} 99`, metric: 'temp_c', sample_stats: { mean: 24.5 } } }],
        ['ev_dup_a', { id: 'ev_dup_a', value: { type: 'metric_summary', name: 'Probe 37', metric: 'temp_c', sample_stats: { mean: 24.5 } } }],
        ['ev_dup_b', { id: 'ev_dup_b', value: { type: 'metric_summary', name: 'Probe 37', metric: 'temp_c', sample_stats: { mean: 24.5 } } }]
      ]);
      expect(() => verifyNumericFacts({
        title: 'Mean', detail: 'The sensor named "Probe 37" recorded a mean of 24.5C.',
        evidence_ids: ['ev_empty', 'ev_long', 'ev_dup_a', 'ev_dup_b']
      }, map)).not.toThrow();
      expect(() => verifyNumericFacts({
        title: 'Mean', detail: `The sensor named "${`Probe ${'X'.repeat(120)} 99`}" recorded a mean of 24.5C.`,
        evidence_ids: ['ev_long']
      }, map)).toThrow('asserts invented numeric stat (99)');
    });
  });

  describe('5. Quantity heading list prefixes', () => {
    const evidenceMap = new Map([['ev_probe', {
      id: 'ev_probe', value: { type: 'metric_summary', name: 'Probe 37', metric: 'temp_c', unit: 'C', sample_stats: { mean: 24.5 } }
    }]]);

    test('accepts narrow heading prefixes on measurement list items', () => {
      for (const detail of ['1. Min air temperature was 24.5C.', '1. Min. temperature was 24.5C.',
        '2. Mean air temperature was 24.5C.', '3. Maximum temperature was 24.5C.']) {
        expect(() => verifyNumericFacts({ title: 'Heading', detail, evidence_ids: ['ev_probe'] }, evidenceMap)).not.toThrow();
      }
    });

    test('retains a numeric claim whose list prefix is not a measurement heading', () => {
      expect(() => verifyNumericFacts(
        { title: 'Interval', detail: '99. min interval was 24.5C.', evidence_ids: ['ev_probe'] }, evidenceMap
      )).toThrow('asserts invented numeric stat (99)');
    });
  });

  describe('6. Actual point stats: boundaries, signs, punctuation, and unsupported units', () => {
    const stats = computePointStats([25.13, 29.21]);
    const evidenceMap = new Map([['ev_point', {
      id: 'ev_point', value: { metric: 'temp_c', sample_stats: stats, cadence: { cadence_minutes: 60 } }
    }]]);
    const fact = detail => ({ title: 'Point stats', detail, evidence_ids: ['ev_point'] });

    test('accepts the exact typed mean, range endpoints, and cadence boundary', () => {
      for (const detail of [
        `Mean temperature was ${stats.mean}C.`,
        `Temperature range was ${stats.min}C to ${stats.max}C.`,
        'Cadence was 60 minutes.',
        'Cadence was 60-minute intervals.'
      ]) expect(() => verifyNumericFacts(fact(detail), evidenceMap)).not.toThrow();
    });

    test('rejects a unit hidden by punctuation or an unsupported explicit unit', () => {
      expect(() => verifyNumericFacts(fact(`Mean temperature was (${stats.mean}h).`), evidenceMap))
        .toThrow(`asserts invented numeric stat (${stats.mean})`);
      expect(() => verifyNumericFacts(fact('Cadence was 60 seconds.'), evidenceMap))
        .toThrow('asserts invented numeric stat (60)');
      expect(() => verifyNumericFacts(fact('Cadence was 1 hour.'), evidenceMap))
        .toThrow('asserts invented numeric stat (1)');
    });

    test('rejects Unicode-minus sign changes, lost range units, and conversions', () => {
      expect(() => verifyNumericFacts(fact(`Mean temperature was \u2212${stats.mean}C.`), evidenceMap))
        .toThrow(`asserts invented numeric stat (-${stats.mean})`);
      expect(() => verifyNumericFacts(fact('Temperature range was 60C-29.21C.'), evidenceMap))
        .toThrow('asserts invented numeric stat (60)');
      expect(() => verifyNumericFacts(fact('Mean temperature was 80.86F.'), evidenceMap))
        .toThrow('asserts invented numeric stat (80.86)');
    });

    test('rejects approximate rounding and an invented max', () => {
      expect(() => verifyNumericFacts(fact(`Mean temperature was ${Math.round(stats.mean)}C.`), evidenceMap))
        .toThrow(`asserts invented numeric stat (${Math.round(stats.mean)})`);
      expect(() => verifyNumericFacts(fact('Maximum temperature was 30C.'), evidenceMap))
        .toThrow('asserts invented numeric stat (30)');
    });
  });

  describe('7. Actual configuration timer duration projection', () => {
    const period = { startMs: Date.parse('2026-08-17T00:00:00Z'), endMs: Date.parse('2026-08-24T00:00:00Z') };

    function configurationEvidence() {
      const configuration = projectConfigurationChanges({
        changeLog: [{
          timestamp: '2026-08-20T10:00:00Z', category: 'schedule',
          path: 'schedules.mist_king[0].duration_minutes', action: 'changed', old_value: 2.5, new_value: 3.5
        }],
        period
      });
      expect(configuration.status).toBe('available');
      const projection = buildReportProjection({
        report: { scope: { id: 'primary', name: 'Main Vivarium' }, period: { startDate: '2026-08-17', endDate: '2026-08-24' },
          temperature_unit: 'c', sections: [], changes: { configuration } },
        savedAt: '2026-08-24T00:00:00Z'
      });
      const fact = projection.evidenceMap.get('ev_changes_config_1');
      expect(fact).toBeDefined();
      return new Map([['ev_changes_config_1', fact]]);
    }

    test('maps only the validated timer duration field to minutes', () => {
      const map = configurationEvidence();
      const fact = map.get('ev_changes_config_1');
      expect(fact.value.old).toEqual({ state: 'recorded', value: 2.5, display: null, unit: 'min' });
      expect(fact.value.new).toEqual({ state: 'recorded', value: 3.5, display: null, unit: 'min' });
      expect(() => verifyNumericFacts({
        title: 'Timer duration', detail: 'The timer duration changed from 2.5 minutes to 3.5 minutes.',
        evidence_ids: ['ev_changes_config_1']
      }, map)).not.toThrow();
    });

    test('rejects a wrong unit or unknown-field numeric unit on the same configuration event', () => {
      const map = configurationEvidence();
      expect(() => verifyNumericFacts({
        title: 'Timer duration', detail: 'The timer duration changed from 2.5C to 3.5C.',
        evidence_ids: ['ev_changes_config_1']
      }, map)).toThrow('asserts invented numeric stat (2.5)');
      expect(() => verifyNumericFacts({
        title: 'Timer duration', detail: 'The timer duration changed to 3.5 seconds.',
        evidence_ids: ['ev_changes_config_1']
      }, map)).toThrow('asserts invented numeric stat (3.5)');
    });
  });

  describe('8. Actual daily-consistency spread fields', () => {
    const summary = summarizeCrossProbeSpread({
      completeDates: [
        { cross_probe_spread: { has_covered_data: true, overlap_coverage_pct: 100, max_spread_c: 1.5 } },
        { cross_probe_spread: { has_covered_data: true, overlap_coverage_pct: 90, max_spread_c: 1.1 } }
      ],
      expectedCompleteDates: 2,
      totalProbesCount: 2,
      validTempProbesCount: 2
    });
    const evidenceMap = new Map([['ev_spread', {
      id: 'ev_spread', value: { type: 'daily_consistency', ...summary, expected_dates: 3 }
    }]]);
    const fact = detail => ({ title: 'Cross-probe spread', detail, evidence_ids: ['ev_spread'] });

    test('maps median/min/max spread to Celsius and expected_dates to a unitless count', () => {
      expect(() => verifyNumericFacts(fact(
        'The probes differed by a median maximum spread of 1.5C with a minimum spread of 1.1C across 3 recorded dates.'
      ), evidenceMap)).not.toThrow();
    });

    test('rejects a spread in the wrong unit and an invented expected date count', () => {
      expect(() => verifyNumericFacts(fact('The median maximum spread was 1.5% RH.'), evidenceMap))
        .toThrow('asserts invented numeric stat (1.5)');
      expect(() => verifyNumericFacts(fact('The report expected 8 recorded dates.'), evidenceMap))
        .toThrow('asserts invented numeric stat (8)');
    });
  });
});
