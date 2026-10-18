'use strict';

const { validateModelResponse } = require('../lib/keeper-ai/safety-validator');
const { verifyNumericFacts } = require('../lib/keeper-ai/safety-quantity');
const { createQuantityFixture } = require('./helpers/keeper-ai-quantity-fixture');

describe('Keeper AI Quantity Chronology, Schema & Numbered Lists Suite', () => {
  let fixture;
  let mockFetch;
  let diagnosticService;
  let keeperAiService;
  let recordedRequests;
  let ownerReq;
  let keeperReq;

  beforeEach(() => {
    ({
      fixture,
      mockFetch,
      diagnosticService,
      keeperAiService,
      recordedRequests,
      ownerReq,
      keeperReq
    } = createQuantityFixture());
  });

  afterEach(() => {
    fixture.cleanup();
    jest.restoreAllMocks();
  });

  describe('4. Exact chronology (first_at, last_at, effective_start_date) and hourly clock isolation', () => {
    test('first_at, last_at, effective_start_date exact tokens accepted, unrecorded dates reject', () => {
      const evidenceMap = new Map();
      evidenceMap.set('ev_excl', {
        id: 'ev_excl',
        value: {
          type: 'source_exclusion',
          first_at: '2026-10-12T06:00:00Z',
          last_at: '2026-10-12T07:30:00Z'
        }
      });
      evidenceMap.set('ev_window', {
        id: 'ev_window',
        value: {
          window: {
            effective_start_date: '2026-10-05'
          }
        }
      });

      // Exact timestamps and date prefixes
      expect(() =>
        verifyNumericFacts(
          {
            title: 'Exclusion period',
            detail: 'Exclusion was noted between 2026-10-12T06:00:00Z and 2026-10-12T07:30:00Z on 2026-10-12.',
            evidence_ids: ['ev_excl']
          },
          evidenceMap
        )
      ).not.toThrow();

      expect(() =>
        verifyNumericFacts(
          {
            title: 'Effective start',
            detail: 'Recording began on 2026-10-05.',
            evidence_ids: ['ev_window']
          },
          evidenceMap
        )
      ).not.toThrow();

      // Unsupported date throws
      expect(() =>
        verifyNumericFacts(
          {
            title: 'Invented chronology',
            detail: 'Observed on 2026-10-13.',
            evidence_ids: ['ev_excl']
          },
          evidenceMap
        )
      ).toThrow('Safety policy violation: asserts unsupported date or timestamp.');
    });

    test('hourly-bin clock labels accepted strictly from typed local_hourly_profile.profile.bins[i].label, arbitrary labels rejected', () => {
      function makeModelResponse(clockClaim, evidenceId, targetField = 'answer', isClosedHourly = false) {
        const prose = isClosedHourly
          ? `The recorded mean at ${clockClaim} is 25C.`
          : `At ${clockClaim} the evidence was reviewed.`;
        const resp = {
          answer: targetField === 'answer' ? prose : 'Conditions were recorded.',
          evidence_backed_findings: [{
            title: targetField === 'title' ? (isClosedHourly ? `The recorded mean at ${clockClaim} is 25C.` : `Review at ${clockClaim}`) : 'Hourly observation',
            detail: targetField === 'detail' ? prose : 'Observation detail.',
            evidence_ids: [evidenceId],
            review_order: 'Context',
            confidence: 'High'
          }],
          missing_limited_evidence: targetField === 'missing' ? [isClosedHourly ? `The recorded mean at ${clockClaim} is 25C.` : `Gaps noted at ${clockClaim}.`] : [],
          manual_questions_checks: targetField === 'manual' ? [isClosedHourly ? `The recorded mean at ${clockClaim} is 25C.` : `Inspect at ${clockClaim}.`] : [],
          approved_source_views: [evidenceId]
        };
        return resp;
      }

      function assertClockValidation(evidenceValue, clockClaim, shouldPass, isClosedHourly = false) {
        const evId = 'ev_clock_test';
        const em = new Map([[evId, { id: evId, label: 'Clock test item', value: evidenceValue, section: 'telemetry' }]]);
        const validIds = new Set([evId]);

        for (const field of ['answer', 'title', 'detail', 'missing', 'manual']) {
          const resp = makeModelResponse(clockClaim, evId, field, isClosedHourly);
          if (shouldPass) {
            expect(() => validateModelResponse(resp, validIds, { question: 'Clock check', evidenceMap: em })).not.toThrow();
          } else {
            expect(() => validateModelResponse(resp, validIds, { question: 'Clock check', evidenceMap: em }))
              .toThrow('Safety policy violation: asserts unsupported schedule time.');
          }
        }
      }

      // 1. Untyped bins with 'Probe 15:30' -> must reject
      assertClockValidation({ bins: [{ label: 'Probe 15:30' }] }, '15:30', false, true);

      // 2. Untyped bins with '15:30' -> must reject
      assertClockValidation({ bins: [{ label: '15:30' }] }, '15:30', false, true);

      // 3. Root label with type marker { type: 'local_hourly_profile', label: '15:30' } -> must reject
      assertClockValidation({ type: 'local_hourly_profile', label: '15:30' }, '15:30', false, true);

      // 4. Root label with type marker { type: 'local_hourly_profile', label: 'Probe 15:30' } -> must reject
      assertClockValidation({ type: 'local_hourly_profile', label: 'Probe 15:30' }, '15:30', false, true);

      // 5. Arbitrary nested label { type: 'local_hourly_profile', profile: { label: '15:30' } } -> must reject
      assertClockValidation({ type: 'local_hourly_profile', profile: { label: '15:30' } }, '15:30', false, true);

      // 6. Substring in bin label { type: 'local_hourly_profile', profile: { bins: [{ label: 'Probe 15:30' }] } } -> must reject
      assertClockValidation({ type: 'local_hourly_profile', profile: { bins: [{ label: 'Probe 15:30' }] } }, '15:30', false, true);

      // 7. Unrelated sibling label { type: 'local_hourly_profile', profile: { bins: [{ sibling: { label: '15:30' } }] } } -> must reject
      assertClockValidation({ type: 'local_hourly_profile', profile: { bins: [{ sibling: { label: '15:30' } }] } }, '15:30', false, true);

      // 8. Untrusted roots and actual descendants must reject in every prose location.
      assertClockValidation({ type: 'local_hourly_profile', profile: { bins: [{ label: '15:30' }] }, untrusted: true }, '15:30', false, true);
      assertClockValidation({ type: 'local_hourly_profile', profile: { untrusted: true, bins: [{ label: '15:30' }] } }, '15:30', false, true);
      assertClockValidation({ type: 'local_hourly_profile', profile: { type: 'untrusted_profile', bins: [{ label: '15:30' }] } }, '15:30', false, true);
      assertClockValidation({ type: 'local_hourly_profile', profile: { bins: [{ untrusted: true, label: '15:30' }] } }, '15:30', false, true);
      assertClockValidation({ type: 'local_hourly_profile', profile: { bins: [{ type: 'untrusted_bin', label: '15:30' }] } }, '15:30', false, true);

      // 9. Valid typed local_hourly_profile.profile.bins[i].label with exact HH:MM -> MUST PASS
      assertClockValidation({
        type: 'local_hourly_profile',
        metric: 'temp_c',
        profile: { bins: [{ hour: 15, label: '15:30', mean: 25 }] }
      }, '15:30', true, true);

      // 10. Normal recorded schedule clock fields -> MUST PASS
      assertClockValidation({ start_time: '15:30', end_time: '20:00' }, '15:30', true);
      assertClockValidation({ time: '15:30' }, '15:30', true);
    });
  });

  describe('5. Synthetic runTest schema enum and two-request accounting', () => {
    test('runTest provides buildResponseJsonSchema with projection keys to generateContent and countTokens', async () => {
      // Configure and save key
      await keeperAiService.setKey({
        req: ownerReq,
        body: { key: 'AIzaSyD-dummy-key-for-test', consent: true }
      });
      fixture.advanceClock(35000);
      await keeperAiService.listModels({ req: ownerReq });
      await keeperAiService.updateSettings({ req: ownerReq, body: { model: 'gemini-4-argon' } });
      fixture.advanceClock(35000);

      const requestsBeforeTest = recordedRequests.length;
      const testResult = await keeperAiService.runTest({ req: ownerReq });
      expect(testResult.success).toBe(true);

      // Verify two outbound calls were made for synthetic test itself (countTokens + generateContent)
      const testRequests = recordedRequests.slice(requestsBeforeTest);
      expect(testRequests).toHaveLength(2);
      expect(testRequests[0].pathname).toContain(':countTokens');
      expect(testRequests[1].pathname).toContain(':generateContent');

      // Both calls must receive the exact schema with the enum of synthetic evidence IDs
      const countSchema = testRequests[0].body.generateContentRequest.generationConfig.responseFormat.text.schema;
      const generateSchema = testRequests[1].body.generationConfig.responseFormat.text.schema;

      expect(countSchema).toEqual(generateSchema);

      const approvedEnum = countSchema.properties.approved_source_views.items.enum;
      const findingEvidenceEnum = countSchema.properties.evidence_backed_findings.items.properties.evidence_ids.items.enum;

      expect(approvedEnum).toEqual(['ev_report_period', 'ev_targets_1']);
      expect(findingEvidenceEnum).toEqual(['ev_report_period', 'ev_targets_1']);
    });
  });

  describe('6. Numbered list markers 1) and 1. support and safety guard preservation', () => {
    const evidenceMap = new Map();
    evidenceMap.set('ev_sample', {
      id: 'ev_sample',
      value: { temp_c: 24, humidity_pct: 65 }
    });

    test('strips 1) and 2) list markers without treating them as measurements', () => {
      const prose = 'Observations:\n1) Temperature was 24C.\n2) Relative humidity was 65% RH.';
      expect(() =>
        verifyNumericFacts(
          { title: 'Summary', detail: prose, evidence_ids: ['ev_sample'] },
          evidenceMap
        )
      ).not.toThrow();
    });

    test('preserves 1) when followed by a UNIT token', () => {
      const prose = '1) % RH was observed.';
      // 1 with unit % RH is not in evidence, so it throws
      expect(() =>
        verifyNumericFacts(
          { title: 'Summary', detail: prose, evidence_ids: ['ev_sample'] },
          evidenceMap
        )
      ).toThrow('asserts invented numeric stat (1)');
    });

    test('raw safety checks still trigger on care directives with 1) format', () => {
      const response = {
        answer: '1) Turn off heater immediately.',
        evidence_backed_findings: [
          {
            title: 'Temperature',
            detail: 'Recorded 24C.',
            evidence_ids: ['ev_sample'],
            review_order: 'Review first',
            confidence: 'High'
          }
        ],
        missing_limited_evidence: [],
        manual_questions_checks: [],
        approved_source_views: ['ev_sample']
      };

      expect(() =>
        validateModelResponse(response, new Set(['ev_sample']), {
          question: 'What to do?',
          evidenceMap
        })
      ).toThrow('response contains numerical device prescription or hardware actuation directive.');
    });
  });
});
