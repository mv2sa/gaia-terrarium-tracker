'use strict';

const { validateModelResponse } = require('../lib/keeper-ai/safety-validator');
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
});
