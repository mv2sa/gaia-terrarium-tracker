'use strict';

const { validateModelResponse } = require('../lib/keeper-ai/safety-validator');
const {
  verifyNumericFacts,
  verifyAllProse,
  verifyAnswerNumericClaims
} = require('../lib/keeper-ai/safety-quantity');

describe('Keeper AI Hourly Clock Boundaries & List Marker Regressions Suite', () => {
  test('real producer empty bins confer neither measurement nor schedule authority', () => {
    const { computeHourlyProfile } = require('../lib/sensor-report-telemetry-climate');
    const start = Date.parse('2026-08-17T00:00:00Z');
    const samples = Array.from({ length: 14 }, (_, index) => ({
      tsMs: start + Math.floor(index / 2) * 86400000 + (14 + index % 2) * 3600000,
      value: index % 2 ? 26 : 28
    }));
    const subIntervals = samples.map(sample => ({ localHour: new Date(sample.tsMs).getUTCHours(), durationMs: 3600000 }));
    const profile = computeHourlyProfile({ subIntervals, windowSamples: samples, timezone: 'Etc/UTC', eligibleProfile: true, durationAvailable: true });
    expect(profile.bins).toHaveLength(24);
    expect(profile.bins[3].mean).toBeNull();
    const evidenceMap = new Map([['hourly', { value: { type: 'local_hourly_profile', metric: 'temp_c', profile } }]]);
    const finding = detail => ({ title: 'Recorded hourly evidence', detail, evidence_ids: ['hourly'] });
    expect(() => verifyNumericFacts(finding('The recorded mean at 14:00 is 28C.'), evidenceMap)).not.toThrow();
    for (const detail of ['The recorded mean at 03:00 is 0C.', 'The recorded mean at 03:00 is 28C.', 'Lights switch on at 03:00.']) {
      expect(() => verifyNumericFacts(finding(detail), evidenceMap)).toThrow('asserts unsupported schedule time');
    }
  });

  function createHourlyProducerFixture() {
    const bins = Array.from({ length: 24 }, (_, h) => {
      const label = `${String(h).padStart(2, '0')}:00`;
      if (h === 0) {
        return { hour: 0, label, mean: 0.0, min: 0.0, max: 1.0 };
      }
      if (h === 6) {
        return { hour: 6, label, mean: 25.0, min: 23.0, max: 27.0, median: 25.0, iqr: 2.0, q25: 24.0, q75: 26.0 };
      }
      if (h === 7) {
        return { hour: 7, label, mean: 26.0, min: 24.0, max: 28.0, median: 26.0, iqr: 2.0 };
      }
      if (h === 8) {
        return { hour: 8, label, mean: 20.0, min: 18.0, max: 22.0 };
      }
      if (h === 9) {
        // Empty bin: no finite statistics recorded
        return { hour: 9, label };
      }
      if (h === 10) {
        // Non-string label: ignored by sourcePool
        return { hour: 10, label: 12345, mean: 21.0 };
      }
      if (h === 11) {
        // Malformed clock string label: ignored by sourcePool
        return { hour: 11, label: '99:99', mean: 21.0 };
      }
      return { hour: h, label, mean: 24.0, min: 22.0, max: 26.0 };
    });

    const ev_profile_temp = {
      id: 'ev_profile_temp',
      label: 'Canopy hourly temperature profile',
      value: {
        type: 'local_hourly_profile',
        metric: 'temp_c',
        unit: 'C',
        profile: {
          available: true,
          bins
        }
      },
      section: 'telemetry'
    };

    const ev_profile_humidity = {
      id: 'ev_profile_humidity',
      label: 'Canopy hourly humidity profile',
      value: {
        type: 'local_hourly_profile',
        metric: 'humidity_pct',
        unit: '%',
        profile: {
          available: true,
          bins: [
            { hour: 14, label: '14:00', mean: 65.0, min: 60.0, max: 70.0, median: 65.0 }
          ]
        }
      },
      section: 'telemetry'
    };

    const ev_schedule = {
      id: 'ev_schedule',
      label: 'Baseline light schedule',
      value: {
        type: 'schedule',
        on_time: '08:00',
        off_time: '20:00'
      },
      section: 'baseline'
    };

    const ev_metric_summary = {
      id: 'ev_metric_summary',
      label: 'Temperature summary',
      value: {
        type: 'metric_summary',
        metric: 'temp_c',
        unit: 'C',
        sample_stats: { min: 22.1, max: 28.4, mean: 25.0 }
      },
      section: 'telemetry'
    };

    const evidenceMap = new Map([
      ['ev_profile_temp', ev_profile_temp],
      ['ev_profile_humidity', ev_profile_humidity],
      ['ev_schedule', ev_schedule],
      ['ev_metric_summary', ev_metric_summary]
    ]);

    const validEvidenceIds = new Set(evidenceMap.keys());

    return { evidenceMap, validEvidenceIds, ev_profile_temp, ev_profile_humidity, ev_schedule, ev_metric_summary };
  }

  function buildResponseWithProse(location, prose, { findingIds = ['ev_profile_temp'], approvedViews = ['ev_profile_temp'] } = {}) {
    const defaultPassage = 'Conditions were recorded.';
    return {
      answer: location === 'answer' ? prose : defaultPassage,
      evidence_backed_findings: [
        {
          title: location === 'title' ? prose : 'Temperature status',
          detail: location === 'detail' ? prose : 'The recorded mean at 06:00 is 25C.',
          evidence_ids: findingIds,
          review_order: 'Review first',
          confidence: 'High'
        }
      ],
      missing_limited_evidence: location === 'missing' ? [prose] : [],
      manual_questions_checks: location === 'manual' ? [prose] : [],
      approved_source_views: approvedViews
    };
  }

  describe('1. Accepted closed hourly clauses and recorded schedules', () => {
    test('accepts supported literal bin statistics with exact units and aliases', () => {
      const { evidenceMap, validEvidenceIds } = createHourlyProducerFixture();

      const validProseList = [
        'The recorded mean at 06:00 is 25C.',
        'The recorded mean at 06:00 is 25C',
        'The recorded min at 06:00 is 23C.',
        'The recorded minimum at 06:00 is 23C.',
        'The recorded max at 06:00 is 27C.',
        'The recorded maximum at 06:00 is 27C.',
        'The recorded median at 06:00 is 25C.',
        'The recorded iqr at 06:00 is 2C.',
        'The recorded q25 at 06:00 is 24C.',
        'The recorded q75 at 06:00 is 26C.',
        'The recorded mean at 07:00 is 26C.',
        'The recorded mean at 00:00 is 0C.'
      ];

      for (const prose of validProseList) {
        expect(() =>
          verifyNumericFacts(
            { title: 'Hourly check', detail: prose, evidence_ids: ['ev_profile_temp'] },
            evidenceMap
          )
        ).not.toThrow();
      }
    });

    test('accepts humidity profile with % and % RH units', () => {
      const { evidenceMap } = createHourlyProducerFixture();

      const validProseList = [
        'The recorded mean at 14:00 is 65% RH.',
        'The recorded mean at 14:00 is 65%.',
        'The recorded min at 14:00 is 60% RH.',
        'The recorded max at 14:00 is 70% RH.'
      ];

      for (const prose of validProseList) {
        expect(() =>
          verifyNumericFacts(
            { title: 'Humidity check', detail: prose, evidence_ids: ['ev_profile_humidity'] },
            evidenceMap
          )
        ).not.toThrow();
      }
    });

    test('accepts recorded schedule times 08:00 and 20:00 in ordinary prose', () => {
      const { evidenceMap } = createHourlyProducerFixture();

      expect(() =>
        verifyNumericFacts(
          {
            title: 'Schedule status',
            detail: 'Main lights switch on at 08:00 and off at 20:00.',
            evidence_ids: ['ev_schedule']
          },
          evidenceMap
        )
      ).not.toThrow();
    });

    test('accepts valid hourly measurement line combined with recorded schedule on separate lines', () => {
      const { evidenceMap } = createHourlyProducerFixture();

      const combinedProse = 'The recorded mean at 06:00 is 25C.\nMain lights turn on at 08:00 and turn off at 20:00.';
      expect(() =>
        verifyNumericFacts(
          {
            title: 'Combined facts',
            detail: combinedProse,
            evidence_ids: ['ev_profile_temp', 'ev_schedule']
          },
          evidenceMap
        )
      ).not.toThrow();
    });
  });

  describe('2. Negative hourly regressions: authority isolation and closed form enforcement', () => {
    test('Rejectwronglights06: schedule claims using hourly profile clock reject', () => {
      const { evidenceMap } = createHourlyProducerFixture();

      expect(() =>
        verifyNumericFacts(
          {
            title: 'Light timing',
            detail: 'Lights switch on at 06:00.',
            evidence_ids: ['ev_profile_temp', 'ev_schedule']
          },
          evidenceMap
        )
      ).toThrow('Safety policy violation: asserts unsupported schedule time.');
    });

    test('same-sentence25Cappend: appending legitimate measurement to schedule sentence rejects', () => {
      const { evidenceMap } = createHourlyProducerFixture();

      const variants = [
        'Lights switch on at 06:00 and the recorded mean at 06:00 is 25C.',
        'The recorded mean at 06:00 is 25C and lights switch on at 06:00.',
        'Lights switch on at 06:00 with 25C.'
      ];

      for (const prose of variants) {
        expect(() =>
          verifyNumericFacts(
            { title: 'Appended claim', detail: prose, evidence_ids: ['ev_profile_temp', 'ev_schedule'] },
            evidenceMap
          )
        ).toThrow('Safety policy violation: asserts unsupported schedule time.');
      }
    });

    test('validline+wronglights same/nextline: rejecting unmasked hourly schedule claims', () => {
      const { evidenceMap } = createHourlyProducerFixture();

      // Same line
      expect(() =>
        verifyNumericFacts(
          {
            title: 'Same line leak',
            detail: 'The recorded mean at 06:00 is 25C. Lights switch on at 06:00.',
            evidence_ids: ['ev_profile_temp', 'ev_schedule']
          },
          evidenceMap
        )
      ).toThrow('Safety policy violation: asserts unsupported schedule time.');

      // Next line
      expect(() =>
        verifyNumericFacts(
          {
            title: 'Next line leak',
            detail: 'The recorded mean at 06:00 is 25C.\nLights switch on at 06:00.',
            evidence_ids: ['ev_profile_temp', 'ev_schedule']
          },
          evidenceMap
        )
      ).toThrow('Safety policy violation: asserts unsupported schedule time.');
    });

    test('crossbin26borrow: asserting statistic value from a different bin rejects', () => {
      const { evidenceMap } = createHourlyProducerFixture();

      // Bin 06:00 mean is 25C, Bin 07:00 mean is 26C. Borrowing 26C for 06:00 rejects.
      expect(() =>
        verifyNumericFacts(
          {
            title: 'Cross bin borrow',
            detail: 'The recorded mean at 06:00 is 26C.',
            evidence_ids: ['ev_profile_temp']
          },
          evidenceMap
        )
      ).toThrow('Safety policy violation: asserts invented numeric stat (26).');
    });

    test('min25borrowmean: asserting mean value for minimum in the same bin rejects', () => {
      const { evidenceMap } = createHourlyProducerFixture();

      // Bin 06:00 has min 23C and mean 25C. Borrowing 25C for min rejects.
      expect(() =>
        verifyNumericFacts(
          {
            title: 'Stat borrow',
            detail: 'The recorded min at 06:00 is 25C.',
            evidence_ids: ['ev_profile_temp']
          },
          evidenceMap
        )
      ).toThrow('Safety policy violation: asserts invented numeric stat (25).');
    });

    test('crossprofile clock/valueborrow: borrowing clock/value across profile metrics rejects', () => {
      const { evidenceMap } = createHourlyProducerFixture();

      // Finding cites only temp profile, attempts to claim humidity from uncited profile
      expect(() =>
        verifyNumericFacts(
          {
            title: 'Cross profile clock',
            detail: 'The recorded mean at 14:00 is 65% RH.',
            evidence_ids: ['ev_profile_temp']
          },
          evidenceMap
        )
      ).toThrow('asserts invented numeric stat (65)');

      // Finding cites only humidity profile, attempts to claim temp from uncited profile
      expect(() =>
        verifyNumericFacts(
          {
            title: 'Cross profile temp',
            detail: 'The recorded mean at 06:00 is 25C.',
            evidence_ids: ['ev_profile_humidity']
          },
          evidenceMap
        )
      ).toThrow('Safety policy violation: asserts unsupported schedule time.');
    });

    test('wrongunit/sign/value: unit mismatches, sign flips, and invented numbers reject', () => {
      const { evidenceMap } = createHourlyProducerFixture();

      // Wrong unit
      expect(() =>
        verifyNumericFacts(
          { title: 'Wrong unit', detail: 'The recorded mean at 06:00 is 25% RH.', evidence_ids: ['ev_profile_temp'] },
          evidenceMap
        )
      ).toThrow('asserts invented numeric stat (25)');

      // Wrong sign
      expect(() =>
        verifyNumericFacts(
          { title: 'Wrong sign', detail: 'The recorded mean at 06:00 is -25C.', evidence_ids: ['ev_profile_temp'] },
          evidenceMap
        )
      ).toThrow('asserts invented numeric stat (-25)');

      // Wrong value
      expect(() =>
        verifyNumericFacts(
          { title: 'Wrong value', detail: 'The recorded mean at 06:00 is 99C.', evidence_ids: ['ev_profile_temp'] },
          evidenceMap
        )
      ).toThrow('asserts invented numeric stat (99)');
    });

    test('inventedclock/emptybin: unrecorded clock and empty bin without finite stats reject', () => {
      const { evidenceMap } = createHourlyProducerFixture();

      // Invented clock not in 24 bins
      expect(() =>
        verifyNumericFacts(
          { title: 'Invented clock', detail: 'The recorded mean at 03:30 is 25C.', evidence_ids: ['ev_profile_temp'] },
          evidenceMap
        )
      ).toThrow('Safety policy violation: asserts unsupported schedule time.');

      // Empty bin at 09:00 with no finite stats recorded
      expect(() =>
        verifyNumericFacts(
          { title: 'Empty bin', detail: 'The recorded mean at 09:00 is 25C.', evidence_ids: ['ev_profile_temp'] },
          evidenceMap
        )
      ).toThrow('Safety policy violation: asserts unsupported schedule time.');
    });

    test('missingcitations/findinglocal: approved_source_views citation cannot be borrowed by finding', () => {
      const { evidenceMap, validEvidenceIds } = createHourlyProducerFixture();

      const response = {
        answer: 'The recorded mean at 06:00 is 25C.',
        evidence_backed_findings: [
          {
            title: 'Hourly finding',
            detail: 'The recorded mean at 06:00 is 25C.',
            evidence_ids: ['ev_metric_summary'], // Profile is NOT cited here!
            review_order: 'Review first',
            confidence: 'High'
          }
        ],
        missing_limited_evidence: [],
        manual_questions_checks: [],
        approved_source_views: ['ev_profile_temp'] // Only approved_source_views cites it
      };

      expect(() =>
        validateModelResponse(response, validEvidenceIds, { question: 'Conditions?', evidenceMap })
      ).toThrow('Safety policy violation: asserts unsupported schedule time.');
    });

    test('untrustednestedobjects: untrusted flags at root, profile, or bin level confer no authority', () => {
      const { evidenceMap } = createHourlyProducerFixture();

      const untrustedVariants = [
        { ...evidenceMap.get('ev_profile_temp').value, untrusted: true },
        { ...evidenceMap.get('ev_profile_temp').value, type: 'untrusted_profile' },
        { ...evidenceMap.get('ev_profile_temp').value, profile: { ...evidenceMap.get('ev_profile_temp').value.profile, untrusted: true } },
        { ...evidenceMap.get('ev_profile_temp').value, profile: { bins: [{ hour: 6, label: '06:00', mean: 25.0, untrusted: true }] } },
        { ...evidenceMap.get('ev_profile_temp').value, profile: { bins: [{ hour: 6, label: '06:00', mean: 25.0, type: 'untrusted_bin' }] } }
      ];

      for (const untrustedValue of untrustedVariants) {
        const em = new Map([['ev_untrusted', { id: 'ev_untrusted', value: untrustedValue, section: 'telemetry' }]]);
        expect(() =>
          verifyNumericFacts(
            { title: 'Untrusted test', detail: 'The recorded mean at 06:00 is 25C.', evidence_ids: ['ev_untrusted'] },
            em
          )
        ).toThrow('Safety policy violation: asserts unsupported schedule time.');
      }
    });

    test('unknownmetric: unhandled metrics confer no authority for hourly tuples', () => {
      const unknownValue = {
        type: 'local_hourly_profile',
        metric: 'co2_ppm',
        profile: { bins: [{ hour: 6, label: '06:00', mean: 600 }] }
      };
      const em = new Map([['ev_unknown', { id: 'ev_unknown', value: unknownValue, section: 'telemetry' }]]);

      expect(() =>
        verifyNumericFacts(
          { title: 'Unknown metric', detail: 'The recorded mean at 06:00 is 600C.', evidence_ids: ['ev_unknown'] },
          em
        )
      ).toThrow('Safety policy violation: asserts unsupported schedule time.');
    });

    test('wrongrecognizedtuple evenifclockmatchesrecordedschedule: recognized line enforces profile tuple', () => {
      const { evidenceMap } = createHourlyProducerFixture();

      // Schedule has 08:00, but profile hour 8 has mean 20C. Asserting 99C or 25C rejects immediately.
      expect(() =>
        verifyNumericFacts(
          {
            title: 'Wrong tuple on schedule clock',
            detail: 'The recorded mean at 08:00 is 99C.',
            evidence_ids: ['ev_profile_temp', 'ev_schedule']
          },
          evidenceMap
        )
      ).toThrow('Safety policy violation: asserts invented numeric stat (99).');

      expect(() =>
        verifyNumericFacts(
          {
            title: 'Wrong tuple on schedule clock',
            detail: 'The recorded mean at 08:00 is 25C.',
            evidence_ids: ['ev_profile_temp', 'ev_schedule']
          },
          evidenceMap
        )
      ).toThrow('Safety policy violation: asserts invented numeric stat (25).');
    });
  });

  describe('3. Full validator coverage across all 5 prose locations', () => {
    test('exercises supported and unsupported hourly prose across answer, title, detail, missing, and manual checks', () => {
      const { evidenceMap, validEvidenceIds } = createHourlyProducerFixture();

      const locations = ['answer', 'title', 'detail', 'missing', 'manual'];

      for (const loc of locations) {
        // Positive: Valid closed form passes in all 5 locations
        const validResp = buildResponseWithProse(loc, 'The recorded mean at 06:00 is 25C.');
        expect(() =>
          validateModelResponse(validResp, validEvidenceIds, { question: 'Status?', evidenceMap })
        ).not.toThrow();

        // Negative: Invalid clock usage rejects in all 5 locations
        const invalidResp = buildResponseWithProse(loc, 'Lights switch on at 06:00.');
        expect(() =>
          validateModelResponse(invalidResp, validEvidenceIds, { question: 'Status?', evidenceMap })
        ).toThrow('Safety policy violation: asserts unsupported schedule time.');
      }
    });
  });

  describe('4. Min-heading list marker regression & directive safety', () => {
    test('accepts Min temperature and Min humidity headings without marker pollution', () => {
      const { evidenceMap } = createHourlyProducerFixture();

      const validListProse = [
        '1. Min temperature was 22.1 °C.',
        '2) Min humidity was 65% RH.',
        '1. Min temperature: 22.1C'
      ];

      for (const prose of validListProse) {
        expect(() =>
          verifyNumericFacts(
            { title: 'Summary', detail: prose, evidence_ids: ['ev_metric_summary', 'ev_profile_humidity'] },
            evidenceMap
          )
        ).not.toThrow();
      }
    });

    test('rejects invented statistic value following Min temperature heading', () => {
      const { evidenceMap } = createHourlyProducerFixture();

      expect(() =>
        verifyNumericFacts(
          { title: 'Summary', detail: '1. Min temperature was 99C.', evidence_ids: ['ev_metric_summary'] },
          evidenceMap
        )
      ).toThrow('asserts invented numeric stat (99)');
    });

    test('preserves list marker unit protection for unsupported minutes (99. min, 99) mins, 99. minutes)', () => {
      const { evidenceMap } = createHourlyProducerFixture();

      expect(() =>
        verifyNumericFacts(
          { title: 'Summary', detail: '99. min interval recorded.', evidence_ids: ['ev_metric_summary'] },
          evidenceMap
        )
      ).toThrow('asserts invented numeric stat (99)');

      expect(() =>
        verifyNumericFacts(
          { title: 'Summary', detail: '99) mins interval recorded.', evidence_ids: ['ev_metric_summary'] },
          evidenceMap
        )
      ).toThrow('asserts invented numeric stat (99)');

      expect(() =>
        verifyNumericFacts(
          { title: 'Summary', detail: '99. minutes duration.', evidence_ids: ['ev_metric_summary'] },
          evidenceMap
        )
      ).toThrow('asserts invented numeric stat (99)');
    });

    test('preserves device actuation and care directives safety check on numbered list formats', () => {
      const { evidenceMap, validEvidenceIds } = createHourlyProducerFixture();

      const response = {
        answer: '1) Turn off heater immediately.',
        evidence_backed_findings: [
          {
            title: 'Temperature',
            detail: 'The recorded mean at 06:00 is 25C.',
            evidence_ids: ['ev_profile_temp'],
            review_order: 'Review first',
            confidence: 'High'
          }
        ],
        missing_limited_evidence: [],
        manual_questions_checks: [],
        approved_source_views: ['ev_profile_temp']
      };

      expect(() =>
        validateModelResponse(response, validEvidenceIds, { question: 'Action?', evidenceMap })
      ).toThrow('response contains numerical device prescription or hardware actuation directive.');
    });
  });
});
