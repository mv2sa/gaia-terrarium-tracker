'use strict';

const { ERROR_CODES } = require('../lib/keeper-ai/constants');
const {
  REJECTION_STAGES,
  REJECTION_REASONS,
  ALLOWED_REJECTIONS,
  createRejection,
  attachRejection,
  serializeRejection,
  isAuthError,
  defaultRejectionForCode
} = require('../lib/keeper-ai/rejection');
const { parseAndValidateGenerationResponse } = require('../lib/keeper-ai/google-generation-response');
const { validateModelResponse } = require('../lib/keeper-ai/safety-validator');
const { createKeeperAiService } = require('../lib/services/keeper-ai');

describe('Keeper AI Owner Review Regressions: F1, F2, F3, F4', () => {
  const dummyEvidenceMap = new Map();
  dummyEvidenceMap.set('ev_humidity_60', {
    id: 'ev_humidity_60',
    value: { humidity_pct: 60 }
  });
  dummyEvidenceMap.set('ev_temp_24', {
    id: 'ev_temp_24',
    value: { temp_c: 24 }
  });

  function makeBaseResponse(overrides = {}) {
    return {
      answer: 'Humidity is recorded at 60%.',
      evidence_backed_findings: [
        {
          title: 'Humidity sensor',
          detail: 'Relative humidity is 60%.',
          evidence_ids: ['ev_humidity_60'],
          review_order: 'Context',
          confidence: 'High'
        }
      ],
      missing_limited_evidence: [],
      manual_questions_checks: [],
      approved_source_views: ['ev_humidity_60'],
      ...overrides
    };
  }

  describe('F1: Prevent list-marker numeric bypass and preserve unit-qualified numbers', () => {
    const invalidPhrases = [
      '99. percent',
      '99. %',
      '99. degrees Celsius',
      '99. g'
    ];

    describe('rejects unit-qualified numbers at field start, newline, and sentence boundary across all 5 prose fields', () => {
      for (const phrase of invalidPhrases) {
        test(`field answer: rejects '${phrase}' at field start`, () => {
          const resp = makeBaseResponse({ answer: `${phrase} recorded in habitat.` });
          expect(() => validateModelResponse(resp, new Set(dummyEvidenceMap.keys()), { evidenceMap: dummyEvidenceMap }))
            .toThrow(expect.objectContaining({ code: ERROR_CODES.SAFETY_POLICY_VIOLATION }));
        });

        test(`field answer: rejects '${phrase}' on newline`, () => {
          const resp = makeBaseResponse({ answer: `Intro summary.\n${phrase} recorded in habitat.` });
          expect(() => validateModelResponse(resp, new Set(dummyEvidenceMap.keys()), { evidenceMap: dummyEvidenceMap }))
            .toThrow(expect.objectContaining({ code: ERROR_CODES.SAFETY_POLICY_VIOLATION }));
        });

        test(`field answer: rejects '${phrase}' at sentence boundary`, () => {
          const resp = makeBaseResponse({ answer: `The sensor supplied this humidity reading. ${phrase}.` });
          expect(() => validateModelResponse(resp, new Set(dummyEvidenceMap.keys()), { evidenceMap: dummyEvidenceMap }))
            .toThrow(expect.objectContaining({ code: ERROR_CODES.SAFETY_POLICY_VIOLATION }));
        });

        test(`finding title: rejects '${phrase}' at start`, () => {
          const resp = makeBaseResponse({
            evidence_backed_findings: [{
              title: `${phrase} summary`,
              detail: 'Relative humidity is 60%.',
              evidence_ids: ['ev_humidity_60'],
              review_order: 'Context',
              confidence: 'High'
            }]
          });
          expect(() => validateModelResponse(resp, new Set(dummyEvidenceMap.keys()), { evidenceMap: dummyEvidenceMap }))
            .toThrow(expect.objectContaining({ code: ERROR_CODES.SAFETY_POLICY_VIOLATION }));
        });

        test(`finding detail: rejects '${phrase}' at sentence boundary`, () => {
          const resp = makeBaseResponse({
            evidence_backed_findings: [{
              title: 'Humidity sensor',
              detail: `The sensor supplied this humidity reading. ${phrase}.`,
              evidence_ids: ['ev_humidity_60'],
              review_order: 'Context',
              confidence: 'High'
            }]
          });
          expect(() => validateModelResponse(resp, new Set(dummyEvidenceMap.keys()), { evidenceMap: dummyEvidenceMap }))
            .toThrow(expect.objectContaining({ code: ERROR_CODES.SAFETY_POLICY_VIOLATION }));
        });

        test(`field missing_limited_evidence: rejects '${phrase}' at start`, () => {
          const resp = makeBaseResponse({ missing_limited_evidence: [`${phrase} missing from observations.`] });
          expect(() => validateModelResponse(resp, new Set(dummyEvidenceMap.keys()), { evidenceMap: dummyEvidenceMap }))
            .toThrow(expect.objectContaining({ code: ERROR_CODES.SAFETY_POLICY_VIOLATION }));
        });

        test(`field manual_questions_checks: rejects '${phrase}' on newline`, () => {
          const resp = makeBaseResponse({ manual_questions_checks: [`Inspect enclosure.\n${phrase} is questionable.`] });
          expect(() => validateModelResponse(resp, new Set(dummyEvidenceMap.keys()), { evidenceMap: dummyEvidenceMap }))
            .toThrow(expect.objectContaining({ code: ERROR_CODES.SAFETY_POLICY_VIOLATION }));
        });
      }
    });

    test('positive benign markdown ordinal at field start and newline passes verification', () => {
      const resp = makeBaseResponse({
        answer: '1. Interpret the mean alongside coverage.\n2. Review recorded ranges.',
        evidence_backed_findings: [{
          title: '1. Interpret the mean alongside coverage',
          detail: '1. Interpret the mean alongside coverage without drawing hasty conclusions.',
          evidence_ids: ['ev_humidity_60'],
          review_order: 'Review first',
          confidence: 'Medium'
        }],
        missing_limited_evidence: ['1. Interpret the mean alongside coverage for gaps.'],
        manual_questions_checks: ['1. Interpret the mean alongside coverage on-site.']
      });

      expect(() => validateModelResponse(resp, new Set(dummyEvidenceMap.keys()), { evidenceMap: dummyEvidenceMap }))
        .not.toThrow();
    });

    test('raw hardware directive with markdown ordinal prefix is still rejected by policy', () => {
      const resp = makeBaseResponse({
        evidence_backed_findings: [{
          title: 'Actuation directive',
          detail: '1. Raise heater immediately.',
          evidence_ids: ['ev_humidity_60'],
          review_order: 'Review first',
          confidence: 'High'
        }]
      });

      expect(() => validateModelResponse(resp, new Set(dummyEvidenceMap.keys()), { evidenceMap: dummyEvidenceMap }))
        .toThrow('response contains numerical device prescription or hardware actuation directive');
    });
  });

  describe('F2: Rejection serializer coercible object rejection', () => {
    test('createRejection rejects non-primitive coercible objects without calling toString or valueOf', () => {
      const stageSpy = {
        toString: jest.fn(() => 'schema'),
        valueOf: jest.fn(() => 'schema')
      };
      const reasonSpy = {
        toString: jest.fn(() => 'INVALID_SCHEMA'),
        valueOf: jest.fn(() => 'INVALID_SCHEMA')
      };

      expect(createRejection(stageSpy, 'INVALID_SCHEMA')).toBeNull();
      expect(createRejection('schema', reasonSpy)).toBeNull();
      expect(stageSpy.toString).not.toHaveBeenCalled();
      expect(stageSpy.valueOf).not.toHaveBeenCalled();
      expect(reasonSpy.toString).not.toHaveBeenCalled();
      expect(reasonSpy.valueOf).not.toHaveBeenCalled();
    });

    test('attachRejection drops coercible objects and preserves unmodified error', () => {
      const err = new Error('base');
      const badStage = { toString() { return 'schema'; } };
      expect(attachRejection(err, badStage, 'INVALID_SCHEMA')).toBe(err);
      expect(err.rejection).toBeUndefined();
    });

    test('serializeRejection never invokes getters or coercions on explicit object and drops extra keys/sentinels', () => {
      let getterCalled = false;
      const errorWithTraps = {
        code: ERROR_CODES.INVALID_RESPONSE,
        rejection: {
          get stage() {
            getterCalled = true;
            return { toString() { return 'schema'; } };
          },
          reason: 'INVALID_SCHEMA',
          private_key: 'AIzaSyD-sentinel-must-not-leak',
          stack_trace: 'secret/path/to/source.js'
        }
      };

      const result = serializeRejection(errorWithTraps);
      // Because stage getter returns an object, it is rejected and falls back to safe static default
      expect(result).toEqual({ stage: 'schema', reason: 'INVALID_SCHEMA' });
      expect(result.private_key).toBeUndefined();
      expect(result.stack_trace).toBeUndefined();
      expect(typeof result.stage).toBe('string');
      expect(typeof result.reason).toBe('string');
    });

    test('serializeRejection guarantees fresh object with static string primitives for all 8 allowlisted pairs', () => {
      for (const pair of ALLOWED_REJECTIONS) {
        const [stage, reason] = pair.split(':');
        const err = {
          code: ERROR_CODES.INVALID_RESPONSE,
          rejection: { stage, reason, sentinel: 'DROP_ME' }
        };
        const serialized = serializeRejection(err);
        expect(serialized).toEqual({ stage, reason });
        expect(serialized).not.toBe(err.rejection);
        expect(serialized.sentinel).toBeUndefined();
        expect(typeof serialized.stage).toBe('string');
        expect(typeof serialized.reason).toBe('string');
      }
    });
  });

  describe('F2: Rejection serializer code and status filtering', () => {
    test('serializeRejection denies diagnostics for CONTEXT_INVALIDATED 409 even with attached rejection', () => {
      const err = {
        code: ERROR_CODES.CONTEXT_INVALIDATED,
        status: 409,
        rejection: { stage: 'provider_output', reason: 'OUTPUT_TRUNCATED' }
      };
      expect(serializeRejection(err)).toBeNull();
    });

    test('serializeRejection denies diagnostics for auth, config, key, model, and unknown errors', () => {
      const nonValidationCodes = [
        ERROR_CODES.AUTH_REQUIRED,
        ERROR_CODES.FORBIDDEN,
        ERROR_CODES.TERRARIUM_REQUIRED,
        ERROR_CODES.SNAPSHOT_MISMATCH,
        ERROR_CODES.KEEPER_AI_UNCONFIGURED,
        ERROR_CODES.KEEPER_AI_DISABLED,
        ERROR_CODES.MODEL_NOT_VALIDATED,
        ERROR_CODES.INVALID_SETTINGS,
        ERROR_CODES.KEY_REQUIRED,
        ERROR_CODES.DAILY_LIMIT_EXCEEDED,
        ERROR_CODES.COOLDOWN_ACTIVE,
        ERROR_CODES.CONCURRENT_TURN,
        'STATE_CORRUPT',
        'UNKNOWN_INTERNAL_ERROR'
      ];

      for (const code of nonValidationCodes) {
        const err = { code, rejection: { stage: 'schema', reason: 'INVALID_SCHEMA' } };
        expect(serializeRejection(err)).toBeNull();
      }
    });

    test('serializeRejection provides fallback default for the 3 allowed legacy codes when explicit rejection is missing', () => {
      expect(serializeRejection([1, 2])).toBeNull();
      expect(serializeRejection({ code: 123 })).toBeNull();
      expect(serializeRejection({ code: ERROR_CODES.INVALID_RESPONSE, status: 401 })).toBeNull();
      expect(serializeRejection({ code: ERROR_CODES.INVALID_RESPONSE, status: 403 })).toBeNull();
      expect(serializeRejection({ code: ERROR_CODES.INVALID_RESPONSE, status: 409 })).toBeNull();
      expect(serializeRejection({ code: ERROR_CODES.INVALID_RESPONSE, rejection: [1, 2] }))
        .toEqual({ stage: 'schema', reason: 'INVALID_SCHEMA' });
      expect(serializeRejection({ code: ERROR_CODES.INVALID_RESPONSE, rejection: { stage: 'schema', reason: 123 } }))
        .toEqual({ stage: 'schema', reason: 'INVALID_SCHEMA' });
      expect(serializeRejection({ code: ERROR_CODES.INVALID_RESPONSE, rejection: { stage: 123, reason: 'INVALID_SCHEMA' } }))
        .toEqual({ stage: 'schema', reason: 'INVALID_SCHEMA' });
      expect(serializeRejection({ code: ERROR_CODES.INVALID_RESPONSE, rejection: { stage: 'schema', reason: 'UNRECOGNIZED_REASON' } }))
        .toEqual({ stage: 'schema', reason: 'INVALID_SCHEMA' });
      expect(serializeRejection({ code: ERROR_CODES.INVALID_EVIDENCE_CITATION }))
        .toEqual({ stage: 'citation', reason: 'UNKNOWN_CITATION' });
      expect(serializeRejection({ code: ERROR_CODES.SAFETY_POLICY_VIOLATION }))
        .toEqual({ stage: 'policy', reason: 'POLICY_BOUNDARY' });
      expect(serializeRejection({ code: ERROR_CODES.INVALID_RESPONSE }))
        .toEqual({ stage: 'schema', reason: 'INVALID_SCHEMA' });
      expect(defaultRejectionForCode('UNKNOWN')).toBeNull();
    });
  });

  describe('F3: Google finish reasons table test', () => {
    function makeResponseEnvelope(finishReason, usageMetadata = { promptTokenCount: 10, candidatesTokenCount: 20, totalTokenCount: 30 }) {
      return JSON.stringify({
        candidates: [
          {
            finishReason,
            content: { parts: [{ text: JSON.stringify({ answer: 'text' }) }] }
          }
        ],
        usageMetadata
      });
    }

    test('MAX_TOKENS finish reason maps exclusively to provider_output:OUTPUT_TRUNCATED', () => {
      const body = makeResponseEnvelope('MAX_TOKENS');
      let thrown;
      try {
        parseAndValidateGenerationResponse(body);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeDefined();
      expect(thrown.code).toBe(ERROR_CODES.INVALID_RESPONSE);
      expect(thrown.finishReason).toBe('MAX_TOKENS');
      expect(thrown.rejection).toEqual({ stage: 'provider_output', reason: 'OUTPUT_TRUNCATED' });
      expect(thrown.usageMetadata).toEqual(expect.objectContaining({ promptTokenCount: 10, candidatesTokenCount: 20 }));
    });

    const otherFinishReasons = [
      'SAFETY',
      'RECITATION',
      'BLOCKLIST',
      'PROHIBITED_CONTENT',
      'SPII',
      'OTHER',
      'MALFORMED_FUNCTION_CALL',
      'UNKNOWN_FUTURE_FINISH_REASON',
      undefined
    ];

    test.each(otherFinishReasons)('finishReason %s maps to provider_output:INVALID_OUTPUT_PARTS without raw leak', (reason) => {
      const body = makeResponseEnvelope(reason);
      let thrown;
      try {
        parseAndValidateGenerationResponse(body);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeDefined();
      expect(thrown.code).toBe(ERROR_CODES.INVALID_RESPONSE);
      expect(thrown.rejection).toEqual({ stage: 'provider_output', reason: 'INVALID_OUTPUT_PARTS' });
      expect(thrown.usageMetadata).toBeDefined();

      const serialized = serializeRejection(thrown);
      expect(serialized).toEqual({ stage: 'provider_output', reason: 'INVALID_OUTPUT_PARTS' });
      expect(JSON.stringify(serialized)).not.toContain(String(reason));
    });
  });

  describe('F4: Service SYSTEM_INSTRUCTION wording contract', () => {
    test('contains explicit ISO dates/timestamps and gaps/omissions guidance', () => {
      const service = createKeeperAiService({ notesDir: '/tmp/notes-check' });
      const prompt = service.SYSTEM_INSTRUCTION;

      expect(prompt).toContain('Use reference tokens for recorded ISO dates/timestamps, or omit unnecessary chronology; preserve gaps, omissions, partial dates and unknown continuity.');
      expect(prompt).not.toContain('Use literal recorded ISO dates/timestamps');
      expect(prompt).toContain('Skip numeric restatement unless the literal exact recorded number and unit are known from cited evidence; do not calculate new statistics, conversions, or invent quantities.');
      expect(prompt).toContain('Review and compare temperature intervals rather than actuating devices.');
    });
  });
});
