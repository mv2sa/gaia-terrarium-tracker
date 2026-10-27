'use strict';

const { copyEvidenceValue } = require('../lib/keeper-ai/evidence-value');
const { dateBounds, priority, createOmissionLedger } = require('../lib/keeper-ai/projection-budget');
const { buildReportProjection } = require('../lib/keeper-ai/report-projection');
const { extractSignedNumbers, verifyNumericFacts, verifyAnswerNumericClaims } = require('../lib/keeper-ai/safety-quantity');

describe('Keeper AI evidence projection and quantity safety contracts', () => {
  describe('Evidence value array boundary omission and nested note scrubbing', () => {
    test('copyEvidenceValue tracks from and to date bounds in omitted array tails', () => {
      const omittedEvents = [];
      const arrayWithDates = [
        ...Array.from({ length: 50 }, (_, i) => ({ id: i })),
        { date: '2026-10-10' },
        { date: '2026-10-05' },
        { date: '2026-10-20' },
        { not_a_date: 123 }
      ];

      copyEvidenceValue(arrayWithDates, {
        arrayLimit: 50,
        onOmit: (omitted) => omittedEvents.push(omitted)
      });

      expect(omittedEvents).toHaveLength(1);
      expect(omittedEvents[0].count).toBe(4);
      expect(omittedEvents[0].from).toBe('2026-10-05');
      expect(omittedEvents[0].to).toBe('2026-10-20');
    });

    test('copyEvidenceValue onOmit path handles both root and nested note properties', () => {
      const omittedPaths = [];
      const inputWithNotes = {
        notes: 'Root note text',
        nested: {
          keeper_note: 'Nested note text'
        }
      };

      copyEvidenceValue(inputWithNotes, {
        includeNotes: false,
        onOmit: (omitted) => omittedPaths.push(omitted.path)
      });

      expect(omittedPaths).toContain('notes');
      expect(omittedPaths).toContain('nested.keeper_note');
    });
  });

  describe('Projection budget date bounds ordering and priority classification', () => {
    test('dateBounds handles items with descending and out-of-order dates', () => {
      const items = [
        { date: '2026-10-15' },
        { date: '2026-10-01' },
        { date: '2026-10-25' },
        { date: 12345 } // non-string ignored
      ];

      const bounds = dateBounds(items, 0, (item) => item.date);
      expect(bounds.from).toBe('2026-10-01');
      expect(bounds.to).toBe('2026-10-25');
    });

    test('priority classifies metric summaries by selected_period window', () => {
      expect(priority('ev_telemetry_1', { type: 'metric_summary', window: { id: 'selected_period' } })).toBe(2);
      expect(priority('ev_telemetry_2', { type: 'metric_summary', window: { id: 'baseline_period' } })).toBe(3);
      expect(priority('ev_telemetry_3', { type: 'metric_summary', window: null })).toBe(3);
      expect(priority('ev_changes_climate_1', {})).toBe(1);
      expect(priority('ev_schedules_1', {})).toBe(1);
      expect(priority('ev_targets_1', {})).toBe(0);
      expect(priority('ev_report_period', {})).toBe(0);
      expect(priority('ev_other_4', {})).toBe(4);
      expect(priority('ev_profile_5', { type: 'local_hourly_profile' })).toBe(5);
    });

    test('createOmissionLedger handles groups exceeding 100 limit', () => {
      const ledger = createOmissionLedger();
      for (let i = 0; i < 105; i++) {
        ledger.add({ path: `section_path_${i}`, count: 1 });
      }
      const descs = ledger.descriptions();
      expect(descs.some((d) => d.startsWith('Additional bounded evidence'))).toBe(true);
    });
  });

  describe('Report projection prompt byte limit enforcement', () => {
    test('buildReportProjection throws PROJECTION_TOO_LARGE when essential lines exceed PROMPT_LIMIT_BYTES', () => {
      // Large scope name in report header makes lines exceed PROMPT_LIMIT_BYTES (32000)
      const hugeReport = {
        scope: {
          id: 'terra_huge_prompt',
          name: 'EssentialScopeName_' + 'Z'.repeat(33000)
        },
        sections: []
      };

      expect(() => buildReportProjection({
        report: hugeReport,
        savedAt: '2026-10-15T00:00:00Z'
      })).toThrow(expect.objectContaining({
        code: 'PROJECTION_TOO_LARGE'
      }));
    });
  });

  describe('Safety quantity unit normalization and schedule time verification', () => {
    test('extractSignedNumbers converts fahrenheit to f unit', () => {
      const numbers = extractSignedNumbers('Target was 85fahrenheit during day.');
      expect(numbers).toHaveLength(1);
      expect(numbers[0].val).toBe(85);
      expect(numbers[0].unit).toBe('f');
    });

    test('verifyNumericFacts extracts and validates schedule clock tokens', () => {
      const evidenceMap = new Map();
      evidenceMap.set('ev_sched', {
        id: 'ev_sched',
        value: {
          schedules: {
            misting: [{ start_time: '08:30', end_time: '18:00' }]
          }
        }
      });

      // Valid schedule times cited in finding
      expect(() => verifyNumericFacts({
        title: 'Misting schedule',
        detail: 'Misting runs from 08:30 to 18:00 daily.',
        evidence_ids: ['ev_sched']
      }, evidenceMap)).not.toThrow();

      // Unsupported invented schedule time throws
      expect(() => verifyNumericFacts({
        title: 'Misting schedule',
        detail: 'Misting runs at 21:45 nightly.',
        evidence_ids: ['ev_sched']
      }, evidenceMap)).toThrow('asserts unsupported schedule time');
    });

    test('verifyAnswerNumericClaims validates clock schedule tokens in answer', () => {
      const evidenceMap = new Map();
      evidenceMap.set('ev_sched', {
        id: 'ev_sched',
        value: {
          start_time: '09:00'
        }
      });

      expect(() => verifyAnswerNumericClaims(
        'Light activates at 09:00.',
        [{ evidence_ids: ['ev_sched'] }],
        evidenceMap
      )).not.toThrow();

      expect(() => verifyAnswerNumericClaims(
        'Light activates at 23:30.',
        [{ evidence_ids: ['ev_sched'] }],
        evidenceMap
      )).toThrow('asserts unsupported schedule time');

      // Non-matching clock field value covers line 46 || [] branch
      const evNoClock = new Map([
        ['ev_noclock', { id: 'ev_noclock', value: { schedules: { misting: [{ start_time: 'not-a-clock' }] } } }]
      ]);
      expect(() => verifyNumericFacts({ title: 'T', detail: 'Observing misting.', evidence_ids: ['ev_noclock'] }, evNoClock)).not.toThrow();
    });
  });
});
