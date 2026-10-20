'use strict';

// Mechanical split from keeper-ai-quantity-false-rejections: list-marker (5) and explicit
// delimiter (9) regressions. Assertions are moved verbatim; no runtime behavior is changed.

const { validateModelResponse } = require('../lib/keeper-ai/safety-validator');
const { computePointStats } = require('../lib/sensor-report-daily-evidence');
const {
  verifyNumericFacts,
  extractSignedNumbers
} = require('../lib/keeper-ai/safety-quantity');

describe('Keeper AI Quantity & False-Rejection Regressions Suite', () => {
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

    test('accepts syntactic list markers before varied statistic headings in every prose section', () => {
      const ids = new Set(['ev_probe']);
      const at = (location, text) => {
        const response = {
          answer: 'Mean temperature was 24.5C.',
          evidence_backed_findings: [{ title: 'Heading', detail: 'Mean temperature was 24.5C.',
            evidence_ids: ['ev_probe'], review_order: 'Context', confidence: 'High' }],
          missing_limited_evidence: [], manual_questions_checks: [], approved_source_views: ['ev_probe']
        };
        if (location === 'answer') response.answer = text;
        if (location === 'title') response.evidence_backed_findings[0].title = text;
        if (location === 'detail') response.evidence_backed_findings[0].detail = text;
        if (location === 'missing') response.missing_limited_evidence = [text];
        if (location === 'manual') response.manual_questions_checks = [text];
        return response;
      };
      const headings = [
        '1. Mean recorded temperature was 24.5C.',
        '1. Maximum daytime temperature was 24.5C.',
        '2. Median overnight temperature was 24.5C.',
        '3. Average canopy temperature was 24.5C.',
        '4. Minimum reported temperature was 24.5C.'
      ];
      for (const location of ['answer', 'title', 'detail', 'missing', 'manual']) {
        for (const heading of headings) {
          expect(() => validateModelResponse(at(location, heading), ids,
            { question: 'Overview?', evidenceMap })).not.toThrow();
        }
        expect(() => validateModelResponse(at(location, '99. min interval was 24.5C.'), ids,
          { question: 'Overview?', evidenceMap })).toThrow('asserts invented numeric stat (99)');
      }
    });

    test('retains a numeric claim whose list prefix is not a measurement heading', () => {
      expect(() => verifyNumericFacts(
        { title: 'Interval', detail: '99. min interval was 24.5C.', evidence_ids: ['ev_probe'] }, evidenceMap
      )).toThrow('asserts invented numeric stat (99)');
      expect(() => verifyNumericFacts(
        { title: 'Interval', detail: '99. min duration was 24.5C.', evidence_ids: ['ev_probe'] }, evidenceMap
      )).toThrow('asserts invented numeric stat (99)');
    });
  });

  describe('9. Explicit units across markdown, bracket, and unicode range delimiters', () => {
    const stats = computePointStats([25.13, 29.21]);
    const mean = stats.mean;
    const evidenceMap = new Map([['ev_point', {
      id: 'ev_point', value: { metric: 'temp_c', sample_stats: stats, cadence: { cadence_minutes: 60 } }
    }]]);
    const ids = new Set(['ev_point']);
    const validAnswer = `Mean temperature was ${mean}C.`;
    const validDetail = `Mean temperature was ${mean}C.`;

    function responseAt(location, text) {
      const response = {
        answer: validAnswer,
        evidence_backed_findings: [{ title: 'Mean temperature', detail: validDetail,
          evidence_ids: ['ev_point'], review_order: 'Context', confidence: 'High' }],
        missing_limited_evidence: [],
        manual_questions_checks: [],
        approved_source_views: ['ev_point']
      };
      if (location === 'answer') response.answer = text;
      if (location === 'title') response.evidence_backed_findings[0].title = text;
      if (location === 'detail') response.evidence_backed_findings[0].detail = text;
      if (location === 'missing') response.missing_limited_evidence = [text];
      if (location === 'manual') response.manual_questions_checks = [text];
      return response;
    }

    function expectAllSectionsRejected(claim) {
      for (const location of ['answer', 'title', 'detail', 'missing', 'manual']) {
        expect(() => validateModelResponse(responseAt(location, claim), ids,
          { question: 'Overview?', evidenceMap })).toThrow();
      }
    }

    function expectAllSectionsAccepted(text) {
      for (const location of ['answer', 'title', 'detail', 'missing', 'manual']) {
        expect(() => validateModelResponse(responseAt(location, text), ids,
          { question: 'Overview?', evidenceMap })).not.toThrow();
      }
    }

    test('rejects an explicit hours unit hidden by markdown closing delimiters in all five prose sections', () => {
      expectAllSectionsRejected(`Mean temperature was **${mean}h**.`);
      expectAllSectionsRejected(`Mean temperature was *${mean}h*.`);
      expectAllSectionsRejected(`Mean temperature was _${mean}h_.`);
      expectAllSectionsRejected(`Mean temperature was \`${mean}h\`.`);
    });

    test('rejects lost first range units across en dash, em dash, and unicode minus boundaries', () => {
      expectAllSectionsRejected('Temperature range was 60C\u201329.21C.');
      expectAllSectionsRejected('Temperature range was 60C\u201429.21C.');
      expectAllSectionsRejected('Temperature range was 60C\u221229.21C.');
    });

    test('rejects hyphenated unsupported explicit units instead of falling back to unitless', () => {
      expectAllSectionsRejected('Cadence was 60-seconds.');
      expectAllSectionsRejected('Cadence was 60-seconds**.**');
    });

    test('keeps correct parentheses, ordinary wrong units, signs, and unicode-minus controls', () => {
      expectAllSectionsAccepted(`Mean temperature was (${mean}C).`);
      expectAllSectionsAccepted(`Mean temperature was **${mean}C**.`);
      expectAllSectionsAccepted(`Mean temperature was \`${mean}C\`.`);
      expectAllSectionsAccepted(`Temperature range was ${stats.min}C\u2013${stats.max}C.`);
      expectAllSectionsRejected(`Mean temperature was (${mean}h).`);
      expectAllSectionsRejected(`Mean temperature was ${mean}% RH.`);
      expectAllSectionsRejected(`Mean temperature was \u2212${mean}C.`);
    });

    test('identity clause and raw safety still run around a delimiter-hidden unit', () => {
      const identityMap = new Map([['ev_probe', {
        id: 'ev_probe', value: { type: 'metric_summary', name: 'Probe 37', metric: 'temp_c', sample_stats: { mean } }
      }]]);
      const identityResponse = text => ({
        answer: text,
        evidence_backed_findings: [{ title: 'Mean', detail: `Mean temperature was ${mean}C.`,
          evidence_ids: ['ev_probe'], review_order: 'Context', confidence: 'High' }],
        missing_limited_evidence: [], manual_questions_checks: [], approved_source_views: ['ev_probe']
      });
      expect(() => validateModelResponse(identityResponse(`The sensor named "Probe 37" recorded **${mean}h**.`),
        new Set(['ev_probe']), { question: 'Overview?', evidenceMap: identityMap })).toThrow();
      expect(() => validateModelResponse(identityResponse('The sensor named "Probe 37" is verified safe.'),
        new Set(['ev_probe']), { question: 'Overview?', evidenceMap: identityMap }))
        .toThrow('forbidden setup-certainty');
    });

    test('markup trimming never turns identifier keys or low-threshold labels into numbers', () => {
      expect(extractSignedNumbers('Durations below the lt_80 threshold and lt_80_ms values.')).toEqual([]);
      expect(extractSignedNumbers('A field_27 identifier is not a measurement.')).toEqual([]);
    });
  });
});
