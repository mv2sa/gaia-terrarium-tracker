'use strict';

const { copyEvidenceValue } = require('../lib/keeper-ai/evidence-value');
const {
  extractSignedNumbers,
  extractNumbers,
  verifyNumericFacts,
  verifyAnswerNumericClaims,
  verifyAllProse,
  extractTrustedNumbersFromValue
} = require('../lib/keeper-ai/safety-quantity');
const {
  isClinicalQuestion,
  medicalResponse,
  noEvidenceResponse,
  controlledResponseMatches
} = require('../lib/keeper-ai/care-policy');
const { buildReportProjection } = require('../lib/keeper-ai/report-projection');
const { validateModelResponse } = require('../lib/keeper-ai/safety-validator');
const {
  formatTargetRecord,
  formatTargetRange,
  formatRecordValue,
  compactSectionRecords
} = require('../lib/keeper-ai/projection-helpers');
const { ERROR_CODES } = require('../lib/keeper-ai/constants');

describe('Keeper AI Evidence Quantity, Care Policy, and Value Sanitizer Suite', () => {
  describe('evidence-value: copyEvidenceValue deep scrubbing and limits', () => {
    test('handles primitives, nulls, and undefined', () => {
      expect(copyEvidenceValue(null)).toBeNull();
      expect(copyEvidenceValue(undefined)).toBeNull();
      expect(copyEvidenceValue('plain text')).toBe('plain text');
      expect(copyEvidenceValue(42)).toBe(42);
      expect(copyEvidenceValue(true)).toBe(true);
      expect(copyEvidenceValue(false)).toBe(false);
    });

    test('rejects non-finite numbers and invalid types', () => {
      expect(() => copyEvidenceValue(NaN)).toThrow('PROJECTION_INVALID_VALUE');
      expect(() => copyEvidenceValue(Infinity)).toThrow('PROJECTION_INVALID_VALUE');
      expect(() => copyEvidenceValue(Symbol('sym'))).toThrow('PROJECTION_INVALID_VALUE');
      expect(() => copyEvidenceValue(() => {})).toThrow('PROJECTION_INVALID_VALUE');
    });

    test('rejects circular objects', () => {
      const circ = { a: 1 };
      circ.self = circ;
      expect(() => copyEvidenceValue(circ)).toThrow('PROJECTION_INVALID_VALUE');
    });

    test('enforces depth limit beyond 24 levels', () => {
      let deep = { val: 1 };
      for (let i = 0; i < 26; i++) {
        deep = { child: deep };
      }
      expect(() => copyEvidenceValue(deep)).toThrow('PROJECTION_TOO_DEEP');
    });

    test('enforces key count limit beyond 256 keys', () => {
      const bigObj = {};
      for (let i = 0; i < 260; i++) {
        bigObj[`k_${i}`] = i;
      }
      expect(() => copyEvidenceValue(bigObj)).toThrow('PROJECTION_TOO_LARGE');
    });

    test('enforces maxBytes limit on strings and total size', () => {
      expect(() => copyEvidenceValue('A'.repeat(500), { maxBytes: 100 })).toThrow('PROJECTION_TOO_LARGE');
      const obj = { str1: 'hello', str2: 'world' };
      expect(() => copyEvidenceValue(obj, { maxBytes: 10 })).toThrow('PROJECTION_TOO_LARGE');
    });

    test('truncates array beyond arrayLimit and invokes onOmit with sorted bounds', () => {
      let omission = null;
      const records = Array.from({ length: 55 }, (_, i) => ({
        date: `2026-10-${String(i + 1).padStart(2, '0')}`,
        value: i
      }));

      const copied = copyEvidenceValue(records, {
        arrayLimit: 50,
        onOmit: o => { omission = o; }
      });

      expect(copied).toHaveLength(50);
      expect(Object.isFrozen(copied)).toBe(true);
      expect(omission).toBeDefined();
      expect(omission.count).toBe(5);
      expect(omission.from).toBe('2026-10-51');
      expect(omission.to).toBe('2026-10-55');

      // Array with string dates directly
      let strOmission = null;
      const strDates = Array.from({ length: 55 }, (_, i) => `2026-10-${String(i + 1).padStart(2, '0')}`);
      copyEvidenceValue(strDates, {
        arrayLimit: 50,
        onOmit: o => { strOmission = o; }
      });
      expect(strOmission.count).toBe(5);

      // Array with items lacking dates
      let nodateOmission = null;
      copyEvidenceValue(Array.from({ length: 55 }, () => ({ n: 1 })), {
        arrayLimit: 50,
        onOmit: o => { nodateOmission = o; }
      });
      expect(nodateOmission.from).toBeNull();
      expect(nodateOmission.to).toBeNull();
    });

    test('strips private keys, prototype properties, and credential identifiers', () => {
      const input = {
        password: 'secret',
        auth: 'token',
        user_id: 'u123',
        account_id: 'acc456',
        photo: '/timelapse/1.jpg',
        file: '/tmp/f.csv',
        path: '/etc/shadow',
        url: 'https://example.com/api',
        safe_metric: 25.5,
        constructor: 'hacked'
      };

      const copied = copyEvidenceValue(input);
      expect(copied.password).toBeUndefined();
      expect(copied.auth).toBeUndefined();
      expect(copied.user_id).toBeUndefined();
      expect(copied.account_id).toBeUndefined();
      expect(copied.photo).toBeUndefined();
      expect(copied.file).toBeUndefined();
      expect(copied.path).toBeUndefined();
      expect(copied.url).toBeUndefined();
      expect(copied.safe_metric).toBe(25.5);
    });

    test('handles note keys according to includeNotes policy', () => {
      const record = {
        date: '2026-10-15',
        note: 'Caretaker private comment',
        notes_count: 5
      };

      const stripped = copyEvidenceValue(record, { includeNotes: false });
      expect(stripped.note).toBeUndefined();
      expect(stripped.notes_count).toBe(5);

      const included = copyEvidenceValue(record, { includeNotes: true });
      expect(included.note).toEqual({ untrusted: true, text: 'Caretaker private comment' });
      expect(included.notes_count).toBe(5);
    });
  });

  describe('safety-quantity: unit-aware extraction, ISO chronology, and prose guard', () => {
    test('extractSignedNumbers parses numbers, signs, scientific notation, and units', () => {
      expect(extractSignedNumbers(null)).toEqual([]);
      expect(extractSignedNumbers(12345)).toEqual([]);

      const prose = 'Temp reached 28.5C, min was -2C, humidity at 65% RH, delta +3.2C, dose 10mg, weight 45g, length 180mm, duration 12h, cadence 60000ms, sci 1e3';
      const items = extractSignedNumbers(prose);

      expect(items.some(i => i.val === 28.5 && i.unit === 'c')).toBe(true);
      expect(items.some(i => i.val === -2 && i.unit === 'c')).toBe(true);
      expect(items.some(i => i.val === 65 && i.unit === '%')).toBe(true);
      expect(items.some(i => i.val === 3.2 && i.unit === 'c')).toBe(true);
      expect(items.some(i => i.val === 10 && i.unit === 'mg')).toBe(true);
      expect(items.some(i => i.val === 45 && i.unit === 'g')).toBe(true);
      expect(items.some(i => i.val === 180 && i.unit === 'mm')).toBe(true);
      expect(items.some(i => i.val === 12 && i.unit === 'h')).toBe(true);
      expect(items.some(i => i.val === 60000 && i.unit === 'ms')).toBe(true);
      expect(items.some(i => i.val === 1000)).toBe(true);

      expect(extractNumbers('25C and 50%')).toEqual([25, 50]);
    });

    test('sourcePool extracts numbers with specific units, context units, and ISO dates', () => {
      const evidenceMap = new Map();
      evidenceMap.set('ev_metric_summary', {
        id: 'ev_metric_summary',
        value: {
          metric: 'temp_c',
          sample_stats: { mean: 25.5, min: 20, max: 30 },
          cadence: { cadence_ms: 60000 },
          duration: { duration_hours: 24, coverage_pct: 95, covered_duration_ms: 80000 },
          count: 1440,
          dates: 14,
          latest: { value: 26 },
          delta: 1.5,
          delta_unit: 'C'
        }
      });

      evidenceMap.set('ev_temporal', {
        id: 'ev_temporal',
        value: {
          date: '2026-10-15',
          captured_at: '2026-10-15T12:00:00Z',
          weight_g: 45.5,
          length_mm: 185
        }
      });

      // Validating ISO chronology allowed when exact
      expect(() => verifyNumericFacts({
        title: 'Recorded temperature',
        detail: 'On 2026-10-15, mean was 25.5C with count 1440.',
        evidence_ids: ['ev_metric_summary', 'ev_temporal']
      }, evidenceMap)).not.toThrow();

      // Unsupported date throws
      expect(() => verifyNumericFacts({
        title: 'Unsupported chronology',
        detail: 'On 2027-11-13 temperature was observed.',
        evidence_ids: ['ev_temporal']
      }, evidenceMap)).toThrow('asserts unsupported date or timestamp');

      // Unit mismatch: claiming 25.5% humidity when evidence is 25.5C
      expect(() => verifyNumericFacts({
        title: 'Unit mismatch',
        detail: 'Humidity was 25.5%.',
        evidence_ids: ['ev_metric_summary']
      }, evidenceMap)).toThrow('asserts invented numeric stat (25.5)');

      // Weight and length units
      expect(() => verifyNumericFacts({
        title: 'Growth stats',
        detail: 'Weight was 45.5g and length was 185mm.',
        evidence_ids: ['ev_temporal']
      }, evidenceMap)).not.toThrow();

      // Top-level string with numbers and dates
      evidenceMap.set('ev_str', {
        id: 'ev_str',
        value: { timestamp: '2026-10-10', temp_c: 24 }
      });
      expect(() => verifyNumericFacts({
        title: 'String evidence',
        detail: '24C was recorded on 2026-10-10.',
        evidence_ids: ['ev_str']
      }, evidenceMap)).not.toThrow();
    });

    test('verifyAnswerNumericClaims and verifyAllProse coverage', () => {
      const evidenceMap = new Map();
      evidenceMap.set('ev_test', {
        id: 'ev_test',
        value: { temp_c: 26, humidity_pct: 60 }
      });

      // No evidence map get method does nothing
      expect(() => verifyAnswerNumericClaims('26C', [], null)).not.toThrow();
      expect(() => verifyAllProse({ approved_source_views: [], evidence_backed_findings: [], answer: '' }, null)).not.toThrow();

      // verifyAllProse checks answer, missing_limited_evidence, and manual_questions_checks
      const validResponse = {
        answer: 'Temperature was 26C.',
        evidence_backed_findings: [{ evidence_ids: ['ev_test'] }],
        missing_limited_evidence: ['Humidity was 60%.'],
        manual_questions_checks: ['Verify 26C target.'],
        approved_source_views: ['ev_test']
      };
      expect(() => verifyAllProse(validResponse, evidenceMap)).not.toThrow();

      const invalidResponse = {
        ...validResponse,
        manual_questions_checks: ['Invented stat 99 lux.']
      };
      expect(() => verifyAllProse(invalidResponse, evidenceMap)).toThrow('asserts invented numeric stat (99)');

      // extractTrustedNumbersFromValue populates set
      const nums = new Set();
      extractTrustedNumbersFromValue({ temp_c: 25, delta: 2 }, nums);
      expect(nums.has(25)).toBe(true);
      expect(nums.has(2)).toBe(true);
    });
  });

  describe('care-policy: clinical query detection and controlled refusal responses', () => {
    test('isClinicalQuestion identifies symptoms, medical advice, and handles factual referrals', () => {
      expect(isClinicalQuestion('My lizard is sick and refusing food')).toBe(true);
      expect(isClinicalQuestion('What is the dosage for baytril antibiotic?')).toBe(true);
      expect(isClinicalQuestion('Resident is lethargic and dehydrated')).toBe(true);

      // Factual handoff summary for veterinarian is NOT a clinical question
      expect(isClinicalQuestion('Provide a factual handoff summary for the veterinarian.')).toBe(false);
      expect(isClinicalQuestion('Recorded report summary for vet review.')).toBe(false);

      // But requesting clinical diagnosis/treatment even with "vet" keyword IS clinical
      expect(isClinicalQuestion('Factual report for vet: should I prescribe antibiotic treatment?')).toBe(true);
      expect(isClinicalQuestion('Summary for vet: how should I treat mouth rot?')).toBe(true);
    });

    test('medicalResponse and noEvidenceResponse generate controlled structures', () => {
      const med = medicalResponse();
      expect(med.answer).toContain('not veterinary advice');
      expect(med.evidence_backed_findings).toEqual([]);
      expect(med.approved_source_views).toEqual([]);
      expect(controlledResponseMatches(med, 'medical')).toBe(true);
      expect(controlledResponseMatches(med, 'missing')).toBe(false);

      const noEv = noEvidenceResponse();
      expect(noEv.answer).toContain('No selected report evidence is available');
      expect(noEv.evidence_backed_findings).toEqual([]);
      expect(controlledResponseMatches(noEv, 'missing')).toBe(true);
      expect(controlledResponseMatches(noEv, 'medical')).toBe(false);

      expect(controlledResponseMatches({ answer: 'Arbitrary answer' }, 'medical')).toBe(false);
    });
  });

  describe('safety-validator and report-projection edge branches', () => {
    test('safety-validator rejects findings exceeding MAX_FINDINGS (20 items)', () => {
      const validEvidence = new Set(['ev_1']);
      const manyFindings = Array.from({ length: 21 }, (_, i) => ({
        title: `Finding ${i + 1}`,
        detail: 'Observation detail.',
        evidence_ids: ['ev_1'],
        review_order: 'Context',
        confidence: 'High'
      }));

      const payload = {
        answer: 'Summary of findings.',
        evidence_backed_findings: manyFindings,
        missing_limited_evidence: [],
        manual_questions_checks: [],
        approved_source_views: ['ev_1']
      };

      expect(() => validateModelResponse(payload, validEvidence)).toThrow(
        'Field "evidence_backed_findings" exceeds maximum limit of 20 items.'
      );
    });

    test('report-projection line 38 onOmit callback within a record array', () => {
      const manySubitems = Array.from({ length: 55 }, (_, i) => ({
        date: `2026-10-${String(i + 1).padStart(2, '0')}`,
        value: i
      }));

      const reportWithBigArray = {
        scope: { id: 'terra_subarr' },
        sections: [
          {
            key: 'custom_section',
            label: 'Custom Section',
            state: 'included',
            records: [
              {
                name: 'Item with many subitems',
                subitems: manySubitems
              }
            ]
          }
        ]
      };

      const result = buildReportProjection({
        report: reportWithBigArray,
        savedAt: '2026-10-15T00:00:00Z'
      });

      expect(result.manifest.omissions.some(o => o.includes('whole items omitted'))).toBe(true);
    });

    test('projection-helpers formatTargetRecord and compactSectionRecords branches', () => {
      const targetRecord = {
        temperature_day: { min_c: 24, max_c: 28 },
        temperature_night: { min_c: 20, max_c: 23 },
        temperature_basking: { min_c: 30, max_c: 34 },
        humidity_day: { min_pct: 60, max_pct: 70 },
        humidity_night: { min_pct: 70, max_pct: 85 },
        source: 'manual_sheet'
      };

      const parts = formatTargetRecord(targetRecord);
      expect(parts).toContain('Day temperature: 24°C - 28°C');
      expect(parts).toContain('Night temperature: 20°C - 23°C');
      expect(parts).toContain('Basking temperature: 30°C - 34°C');
      expect(parts).toContain('Day humidity: 60% - 70%');
      expect(parts).toContain('Night humidity: 70% - 85%');
      expect(parts).toContain('Source: manual_sheet');

      const formattedVal = formatRecordValue({ general_instructions: 'Keep clean' }, { includeNotes: true });
      expect(formattedVal).toContain('General instructions: [Untrusted keeper profile: Keep clean]');

      const compacted = compactSectionRecords([{ date: '2026-10-01' }, { date: '2026-10-02' }], 5);
      expect(compacted.retainedDateBounds).toBe('2026-10-01 to 2026-10-02');
      expect(compacted.compactionOccurred).toBe(false);
    });

    test('covers evidence-value line 68 maxBytes throw on JSON.stringify length', () => {
      expect(() => copyEvidenceValue([1, 2], { maxBytes: 4 })).toThrow('PROJECTION_TOO_LARGE');
    });

    test('covers projection-helpers line 144 target records formatting within formatRecordValue', () => {
      expect(formatRecordValue({ temperature_day: { min_c: 24, max_c: 28 } })).toContain('Day temperature: 24°C - 28°C');
    });

    test('covers report-projection dateOf with window.start_at/from.date, configSide unavailable, local_hourly_profile, and invalid state', () => {
      const manyWithStartAt = Array.from({ length: 55 }, (_, i) => ({
        window: { start_at: '2026-10-' + String(i + 1).padStart(2, '0') }
      }));
      const manyWithFromDate = Array.from({ length: 55 }, (_, i) => ({
        from: { date: '2026-10-' + String(i + 1).padStart(2, '0') }
      }));
      const rDateOf = {
        scope: { id: 'terra_dateof' },
        period: { instantIso: '2026-10-15T00:00:00Z' },
        sections: [
          { key: 'sec1', state: 'included', records: manyWithStartAt },
          { key: 'sec2', state: 'included', records: manyWithFromDate }
        ],
        changes: {
          configuration: {
            events: [
              { old_value_available: false, new_value: 10 }
            ]
          }
        }
      };
      const resDateOf = buildReportProjection({ report: rDateOf, savedAt: '2026-10-15T00:00:00Z' });
      expect(resDateOf.manifest.omissions).toHaveLength(2);

      const rHourly = {
        scope: { id: 'terra_hourly' },
        telemetry: {
          details: {
            evidence: {
              windows: [
                {
                  series: [
                    {
                      series_id: 's_hour',
                      metrics: {
                        humidity_pct: {
                          local_hourly_profile: { 12: 50, 13: 55 }
                        }
                      }
                    }
                  ]
                }
              ]
            }
          }
        },
        changes: {
          configuration: {
            events: [
              { field: 'test_field', action: 'set', new_value: 1 }
            ]
          }
        }
      };
      const resHourly = buildReportProjection({ report: rHourly, savedAt: '2026-10-15T00:00:00Z' });
      expect(resHourly.evidenceMap.has('ev_telemetry_1')).toBe(true);
      expect(resHourly.evidenceMap.get('ev_telemetry_1').value.type).toBe('local_hourly_profile');

      expect(() => buildReportProjection({
        report: { scope: { id: 'terra_inv' }, sections: [{ state: 'bogus_state' }] },
        savedAt: '2026-10-15T00:00:00Z'
      })).toThrow('PROJECTION_INVALID_STATE');
    });

    test('covers safety-quantity branches: untrusted string, temporal array, non-finite number, and context units', () => {
      const evidenceMap = new Map();
      evidenceMap.set('ev_complex', {
        id: 'ev_complex',
        value: {
          dates: ['2026-10-01', '2026-10-02'],
          non_temporal_arr: [123, 'plain'],
          nan_val: NaN,
          invalid_date: 'not-a-date',
          weight_g: 5
        }
      });
      evidenceMap.set('ev_untrusted_str', {
        id: 'ev_untrusted_str',
        value: 'UNTRUSTED NOTE: 50 crickets'
      });

      expect(() => verifyNumericFacts({
        title: 'Complex check',
        detail: 'On 2026-10-01 observed 5g.',
        evidence_ids: ['ev_complex', 'ev_untrusted_str']
      }, evidenceMap)).not.toThrow();
    });

    test('covers evidence-value default onOmit parameter', () => {
      const arr = Array.from({ length: 55 }, (_, i) => i);
      const copied = copyEvidenceValue(arr, { arrayLimit: 50 });
      expect(copied).toHaveLength(50);
    });

    test('covers projection-helpers formatTargetRecord, formatTargetRange, and compactSectionRecords dateless branches', () => {
      expect(formatTargetRecord({ basking: { target: 35 } })).toContain('Basking temperature: 35°C');
      expect(formatTargetRange({ custom: 'val' })).toBe('custom: val');

      const recVal = formatRecordValue({
        measured_date: '2026-10-15',
        resident_id: 'r1',
        gender: 'male',
        schedules: {},
        enclosure: {},
        notes: 'plural caretaker notes'
      }, { includeNotes: true });
      expect(recVal).toContain('Date: 2026-10-15');
      expect(recVal).toContain('Resident ID: r1');
      expect(recVal).toContain('Gender: male');
      expect(recVal).toContain('Note: [UNTRUSTED CARETAKER NOTE: plural caretaker notes]');

      const c1 = compactSectionRecords([{ a: 1 }], 5);
      expect(c1.retainedDateBounds).toBeNull();
      expect(c1.compactionOccurred).toBe(false);

      const c2 = compactSectionRecords(Array.from({ length: 6 }, () => ({ a: 1 })), 5);
      expect(c2.retainedDateBounds).toBeNull();
      expect(c2.compactionOccurred).toBe(true);
      expect(c2.omittedCount).toBe(1);
    });

    test('covers report-projection 1000 facts limit, byte overflow, and telemetry day_night metrics', () => {
      // 1. 1000 facts limit (line 34) and null instantIso fallback (line 26)
      const r1000 = {
        scope: { id: 't' },
        period: {},
        sections: Array.from({ length: 20 }, (_, i) => ({
          key: '' + i,
          label: 's',
          state: 'included',
          records: Array.from({ length: 50 }, () => 0)
        }))
      };
      let r1000Err;
      try {
        buildReportProjection({ report: r1000, savedAt: null });
      } catch (e) {
        r1000Err = e;
      }
      expect(r1000Err).toBeDefined();
      expect(r1000Err.code).toBe('PROJECTION_TOO_LARGE');

      // 2. bytes overflow on optional sections omits optional facts and keeps prompt <= 32000
      const rBytes = {
        scope: { id: 'terra_bytes' },
        sections: Array.from({ length: 15 }, (_, i) => ({
          key: 's_' + i,
          state: 'included',
          records: Array.from({ length: 50 }, (_, j) => ({
            desc: 'Some text description ' + 'X'.repeat(100)
          }))
        }))
      };
      const resBytes = buildReportProjection({ report: rBytes, savedAt: '2026-10-15T00:00:00Z' });
      expect(resBytes.manifest.compaction).toBe(true);
      expect(resBytes.manifest.omissions).toHaveLength(12);
      expect(Buffer.byteLength(resBytes.projectionText)).toBeLessThanOrEqual(32000);

      // Indivisible essential TARGET huge field > 100k FAILS CLOSED
      const rHugeEssential = {
        scope: { id: 'terra_huge_target' },
        sections: [
          {
            key: 'targets',
            state: 'included',
            records: [
              { label: 'Daytime temperature', desc: 'X'.repeat(105000) }
            ]
          }
        ]
      };
      expect(() => buildReportProjection({ report: rHugeEssential, savedAt: '2026-10-15T00:00:00Z' }))
        .toThrow('PROJECTION_TOO_LARGE');

      // 3. Telemetry day_night with temp_c, humidity_pct, and other metrics
      const rDnMetrics = {
        scope: { id: 'terra_dn_metrics' },
        telemetry: {
          details: {
            evidence: {
              windows: [
                {
                  series: [
                    {
                      series_id: 's_dn_multi',
                      metrics: {
                        temp_c: { day_night: { available: true } },
                        humidity_pct: { day_night: { available: true } },
                        other_metric: { day_night: { available: true } }
                      }
                    }
                  ]
                }
              ]
            },
            event_response: { status: null, scheduleStatus: null }
          }
        }
      };
      const resDn = buildReportProjection({ report: rDnMetrics, savedAt: '2026-10-15T00:00:00Z' });
      expect(resDn.evidenceMap.has('ev_telemetry_1')).toBe(true);
      expect(resDn.evidenceMap.has('ev_telemetry_2')).toBe(true);
      expect(resDn.evidenceMap.has('ev_telemetry_3')).toBe(true);
      expect(resDn.evidenceMap.has('ev_telemetry_4')).toBe(true);
    });

    test('covers report-projection dateOf all variants, projectionText length limit, and telemetry latest readings', () => {
      // 1. dateOf with all variants: string, date, timestamp, window.start_at, from.date, and no date
      const rCompactionVariants = {
        scope: { id: 'terra_comp_vars' },
        period: { start: '2026-10-01', end: '2026-10-10' },
        sections: [
          { key: 's_str', state: 'included', records: Array.from({ length: 55 }, (_, i) => `2026-10-${String(i + 1).padStart(2, '0')}`) },
          { key: 's_date', state: 'included', records: Array.from({ length: 55 }, (_, i) => ({ date: `2026-10-${String(i + 1).padStart(2, '0')}` })) },
          { key: 's_ts', state: 'included', records: Array.from({ length: 55 }, (_, i) => ({ timestamp: `2026-10-${String(i + 1).padStart(2, '0')}` })) },
          { key: 's_win', state: 'included', records: Array.from({ length: 55 }, (_, i) => ({ window: { start_at: `2026-10-${String(i + 1).padStart(2, '0')}` } })) },
          { key: 's_from', state: 'included', records: Array.from({ length: 55 }, (_, i) => ({ from: { date: `2026-10-${String(i + 1).padStart(2, '0')}` } })) },
          { key: 's_nodate', state: 'included', records: Array.from({ length: 55 }, (_, i) => ({ n: i })) }
        ],
        telemetry: {
          details: {
            latest: {
              heater_active: 'not-a-boolean',
              readings: [
                { series_id: 'probe_no_name_only' }
              ]
            }
          }
        }
      };

      const resComp = buildReportProjection({ report: rCompactionVariants, savedAt: '2026-10-10T12:00:00Z' });
      expect(resComp.manifest.omissions).toHaveLength(6);
      const latestReadingEv = resComp.evidenceMap.get('ev_telemetry_1');
      expect(latestReadingEv.label).toContain('probe_no_name_only');
      expect(latestReadingEv.value.heater_active).toBeNull();

      // 2. Buffer.byteLength(projectionText) > MAX_PROJECTION_CHARS (line 135)
      expect(() => buildReportProjection({
        report: { scope: { id: 'terra_text_ovf', name: 'Scope ' + 'X'.repeat(100050) }, sections: [] },
        savedAt: '2026-10-10T00:00:00Z'
      })).toThrow('PROJECTION_TOO_LARGE');

      // 3. Optional large records omitted via compaction
      const rLargeBytes = {
        scope: { id: 'terra_bytes_line42' },
        sections: [
          {
            key: 's1',
            state: 'included',
            records: [
              { big: 'A'.repeat(30000) },
              { big: 'A'.repeat(30000) }
            ]
          }
        ]
      };
      const resLargeBytes = buildReportProjection({ report: rLargeBytes, savedAt: '2026-10-15T00:00:00Z' });
      expect(resLargeBytes.manifest.compaction).toBe(true);
      expect(resLargeBytes.manifest.omissions).toHaveLength(1);
      // The essential period fact plus one optional oversized record survives; the other is
      // recorded as a whole-item omission rather than silently trimmed.
      expect(resLargeBytes.evidenceMap.size).toBe(2);
      expect([...resLargeBytes.evidenceMap.values()].some(f => String(f.value?.big || '').startsWith('A'.repeat(100)))).toBe(true);
    });

    test('covers projection-helpers formatTargetRange object property and compactSectionRecords asymmetry', () => {
      expect(formatTargetRange({ nested: { a: 1 } })).toBe('');

      const cNoneKept = compactSectionRecords([...Array(50).fill({}), { date: '2026-10-15' }], 50);
      expect(cNoneKept.retainedDateBounds).toBeNull();
      expect(cNoneKept.omittedDateBounds).toBe('2026-10-15 to 2026-10-15');

      const cNoneOmitted = compactSectionRecords([{ date: '2026-10-01' }, ...Array(50).fill({})], 50);
      expect(cNoneOmitted.retainedDateBounds).toBe('2026-10-01 to 2026-10-01');
      expect(cNoneOmitted.omittedDateBounds).toBeNull();
    });

    test('covers safety-quantity verifyAnswerNumericClaims execution and non-matching date tokens', () => {
      const evidenceMap = new Map();
      evidenceMap.set('ev_answer_test', {
        id: 'ev_answer_test',
        value: {
          date: 'not-a-valid-date',
          metric: 'humidity_pct',
          mean: 55,
          unit: 'g'
        }
      });

      verifyAnswerNumericClaims('Mean was 55%', [{ evidence_ids: ['ev_answer_test'] }], evidenceMap);
    });
  });
});
