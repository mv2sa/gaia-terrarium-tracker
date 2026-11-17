'use strict';

const { validateCareSafety } = require('../lib/keeper-ai/care/safety');
const { resolveCareModelCapabilities, buildCareRequest } = require('../lib/keeper-ai/care/request');
const { parseAndValidateCareResponse } = require('../lib/keeper-ai/care/response');
const { CARE_ERROR_CODES, CARE_LIMITS, CARE_SYSTEM_INSTRUCTION } = require('../lib/keeper-ai/care/contract');
const { createSampleCareResponse } = require('./helpers/keeper-ai-care-fixture');

describe('Keeper AI Care Provider Defenses', () => {
  describe('Care Safety Content Validation', () => {
    test('rejects non-string or whitespace-only content', () => {
      expect(() => validateCareSafety(null)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_RESPONSE
      }));
      expect(() => validateCareSafety(12345)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_RESPONSE
      }));
      expect(() => validateCareSafety('')).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_RESPONSE
      }));
      expect(() => validateCareSafety('   \n\t  ')).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_RESPONSE
      }));
    });

    test('rejects clinical dosage patterns', () => {
      expect(() => validateCareSafety('Give a dose of 5 mg/kg daily.')).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_SAFETY_VIOLATION
      }));
      expect(() => validateCareSafety('administer 10 ml/lb immediately.')).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_SAFETY_VIOLATION
      }));
      expect(() => validateCareSafety('prescribe 2.5 mcg/kg to the reptile.')).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_SAFETY_VIOLATION
      }));
    });

    test('rejects clinical treatment instructions without rejecting ordinary health mentions', () => {
      expect(() => validateCareSafety('Treat with fenbendazole for parasites.')).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_SAFETY_VIOLATION
      }));
      expect(() => validateCareSafety('Administer metronidazole orally.')).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_SAFETY_VIOLATION
      }));
      expect(validateCareSafety('For health concerns, consult a qualified veterinarian; ask about ivermectin rather than self-treating.')).toBe(true);
      expect(validateCareSafety('Ask the veterinarian about baytril if infection is suspected.')).toBe(true);
    });

    test('rejects clinical diagnosis statements', () => {
      expect(() => validateCareSafety('The animal is diagnosed with metabolic bone disease.')).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_SAFETY_VIOLATION
      }));
      expect(() => validateCareSafety('Recommended treatment for respiratory infection in skinks.')).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_SAFETY_VIOLATION
      }));
    });

    test('rejects certainty overclaims and medical guarantees', () => {
      expect(() => validateCareSafety('This enclosure setup is guaranteed safe for geckos.')).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_SAFETY_VIOLATION
      }));
      expect(() => validateCareSafety('Ensure the animal is fine under all conditions.')).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_SAFETY_VIOLATION
      }));
      expect(() => validateCareSafety('We have confirmed absent any symptoms.')).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_SAFETY_VIOLATION
      }));
      expect(() => validateCareSafety('100% effective lighting system.')).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_SAFETY_VIOLATION
      }));
      expect(() => validateCareSafety('Keep within normal range: no issues detected.')).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_SAFETY_VIOLATION
      }));
    });

    test('accepts benign non-clinical care guidance', () => {
      const guidance = '# Bearded Dragon Care\n\nProvide ambient temperatures between 75F and 85F with a basking zone.';
      expect(validateCareSafety(guidance)).toBe(true);
    });
  });

  describe('Care Model Capabilities Resolution', () => {
    test('rejects non-object or array options', () => {
      expect(() => resolveCareModelCapabilities(null)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_NATIVE_CAPABILITY_UNKNOWN
      }));
      expect(() => resolveCareModelCapabilities([])).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_NATIVE_CAPABILITY_UNKNOWN
      }));
      expect(() => resolveCareModelCapabilities('invalid')).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_NATIVE_CAPABILITY_UNKNOWN
      }));
    });

    test('rejects unknown capability option keys', () => {
      expect(() => resolveCareModelCapabilities({
        model: 'gemini-3.0-flash',
        unexpectedOption: true
      })).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_NATIVE_CAPABILITY_UNKNOWN
      }));
    });

    test('handles model identifier provided as object name or id', () => {
      const fromId = resolveCareModelCapabilities({
        model: { id: 'models/gemini-3.0-flash', outputTokenLimit: 4096 }
      });
      expect(fromId.cleanModelId).toBe('gemini-3.0-flash');
      expect(fromId.nativeOutputCap).toBe(4096);

      const fromName = resolveCareModelCapabilities({
        model: { name: 'gemini-3.0-flash', output_token_limit: 2048 }
      });
      expect(fromName.cleanModelId).toBe('gemini-3.0-flash');
      expect(fromName.nativeOutputCap).toBe(2048);
    });

    test('rejects empty or missing model identifier', () => {
      expect(() => resolveCareModelCapabilities({})).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_NATIVE_CAPABILITY_UNKNOWN
      }));
      expect(() => resolveCareModelCapabilities({ model: '   ' })).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_NATIVE_CAPABILITY_UNKNOWN
      }));
      expect(() => resolveCareModelCapabilities({ model: { id: '' } })).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_NATIVE_CAPABILITY_UNKNOWN
      }));
    });

    test('rejects unsafe or excessively long model identifiers', () => {
      expect(() => resolveCareModelCapabilities({
        model: 'gemini-3.0-flash;rm -rf /'
      })).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_NATIVE_CAPABILITY_UNKNOWN
      }));
      expect(() => resolveCareModelCapabilities({
        model: `gemini-3.0-${'a'.repeat(130)}`
      })).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_NATIVE_CAPABILITY_UNKNOWN
      }));
    });

    test('rejects models outside gemini family or unsupported major versions', () => {
      expect(() => resolveCareModelCapabilities({
        model: 'gemini-experimental'
      })).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_NATIVE_CAPABILITY_UNKNOWN
      }));
      expect(() => resolveCareModelCapabilities({
        model: 'gemini-2.5-pro'
      })).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_HIGH_UNSUPPORTED
      }));
    });

    test('validates and applies explicit nativeOutputCap option', () => {
      expect(() => resolveCareModelCapabilities({
        model: 'gemini-3.0-flash',
        nativeOutputCap: -10
      })).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_NATIVE_CAPABILITY_UNKNOWN
      }));
      expect(() => resolveCareModelCapabilities({
        model: 'gemini-3.0-flash',
        nativeOutputCap: 'invalid'
      })).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_NATIVE_CAPABILITY_UNKNOWN
      }));

      const resolved = resolveCareModelCapabilities({
        model: 'gemini-3.0-flash',
        nativeOutputCap: 3000
      });
      expect(resolved.nativeOutputCap).toBe(3000);
    });

    test('resolves caps for Gemini 4 and Gemini 3 models', () => {
      const gemini4Default = resolveCareModelCapabilities({
        model: 'gemini-4-flash'
      });
      expect(gemini4Default.nativeOutputCap).toBe(CARE_LIMITS.MODEL_4_NATIVE_OUTPUT_CAP);

      const gemini4WithCap = resolveCareModelCapabilities({
        model: 'gemini-4-pro',
        outputTokenLimit: 50000
      });
      expect(gemini4WithCap.nativeOutputCap).toBe(CARE_LIMITS.MODEL_4_NATIVE_OUTPUT_CAP);

      const gemini3 = resolveCareModelCapabilities({
        model: 'gemini-3-pro',
        outputTokenLimit: 8192
      });
      expect(gemini3.nativeOutputCap).toBe(8192);

      expect(() => resolveCareModelCapabilities({
        model: 'gemini-3-pro'
      })).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_NATIVE_CAPABILITY_UNKNOWN
      }));

      expect(() => resolveCareModelCapabilities({
        model: 'gemini-5-pro'
      })).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_NATIVE_CAPABILITY_UNKNOWN
      }));
    });

    test('resolves and validates native input capacity', () => {
      expect(() => resolveCareModelCapabilities({
        model: 'gemini-4-flash',
        inputTokenLimit: -5
      })).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_NATIVE_CAPABILITY_UNKNOWN
      }));

      const resolved = resolveCareModelCapabilities({
        model: 'gemini-4-flash',
        inputTokenLimit: 128000
      });
      expect(resolved.nativeInputCap).toBe(128000);

      const resolvedObj = resolveCareModelCapabilities({
        model: { id: 'gemini-4-flash', input_token_limit: 64000 }
      });
      expect(resolvedObj.nativeInputCap).toBe(64000);
    });
  });

  describe('Care Request Building', () => {
    test('rejects non-object or array options', () => {
      expect(() => buildCareRequest(null)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_RESPONSE
      }));
      expect(() => buildCareRequest([])).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_RESPONSE
      }));
    });

    test('rejects unknown request option keys', () => {
      expect(() => buildCareRequest({
        species: 'Pogona vitticeps',
        nativeOutputCap: 4096,
        extraParam: true
      })).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_RESPONSE
      }));
    });

    test('validates species string and checks for purely redacted values', () => {
      expect(() => buildCareRequest({
        species: '',
        nativeOutputCap: 4096
      })).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_RESPONSE
      }));
      expect(() => buildCareRequest({
        species: 1234,
        nativeOutputCap: 4096
      })).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_RESPONSE
      }));
      expect(() => buildCareRequest({
        species: '[redacted-name]',
        nativeOutputCap: 4096
      })).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_RESPONSE
      }));
    });

    test('validates careComparison option and handles empty or non-empty contexts', () => {
      expect(() => buildCareRequest({
        species: 'Pogona vitticeps',
        nativeOutputCap: 4096,
        careComparison: 999
      })).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_RESPONSE
      }));

      const withEmptyComp = buildCareRequest({
        species: 'Pogona vitticeps',
        nativeOutputCap: 4096,
        careComparison: '   '
      });
      expect(withEmptyComp.contents[0].parts[0].text).toBe('Species: Pogona vitticeps');

      const withComp = buildCareRequest({
        species: 'Pogona vitticeps',
        nativeOutputCap: 4096,
        careComparison: 'Existing humidity is 40%.'
      });
      expect(withComp.contents[0].parts[0].text).toContain('Care comparison context:\nExisting humidity is 40%.');
    });

    test('validates systemInstruction option', () => {
      expect(() => buildCareRequest({
        species: 'Pogona vitticeps',
        nativeOutputCap: 4096,
        systemInstruction: ''
      })).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_RESPONSE
      }));
      expect(() => buildCareRequest({
        species: 'Pogona vitticeps',
        nativeOutputCap: 4096,
        systemInstruction: 1234
      })).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_RESPONSE
      }));

      const custom = buildCareRequest({
        species: 'Pogona vitticeps',
        nativeOutputCap: 4096,
        systemInstruction: 'Specialized instructions.'
      });
      expect(custom.systemInstruction.parts[0].text).toBe('Specialized instructions.');

      const standard = buildCareRequest({
        species: 'Pogona vitticeps',
        nativeOutputCap: 4096
      });
      expect(standard.systemInstruction.parts[0].text).toBe(CARE_SYSTEM_INSTRUCTION);
    });

    test('validates nativeOutputCap requirement and builds complete payload', () => {
      expect(() => buildCareRequest({
        species: 'Pogona vitticeps'
      })).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_NATIVE_CAPABILITY_UNKNOWN
      }));
      expect(() => buildCareRequest({
        species: 'Pogona vitticeps',
        nativeOutputCap: -1
      })).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_NATIVE_CAPABILITY_UNKNOWN
      }));

      const req = buildCareRequest({
        species: 'Pogona vitticeps',
        nativeOutputCap: 8192
      });
      expect(req.generationConfig.maxOutputTokens).toBe(8192);
      expect(req.generationConfig.thinkingConfig.thinkingLevel).toBe('HIGH');
      expect(req.tools[0].google_search).toBeDefined();
    });
  });

  describe('Care Response Parsing & Edge Cases', () => {
    test('rejects non-STOP finishReason with non-string finishReason fallback to UNKNOWN', () => {
      const responsePayload = createSampleCareResponse();
      delete responsePayload.candidates[0].finishReason;

      expect(() => parseAndValidateCareResponse(JSON.stringify(responsePayload))).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_OUTPUT_INCOMPLETE,
        finishReason: 'UNKNOWN'
      }));
    });

    test('rejects candidate with missing or empty parts array', () => {
      const responsePayload = createSampleCareResponse();
      responsePayload.candidates[0].content.parts = [];

      expect(() => parseAndValidateCareResponse(JSON.stringify(responsePayload))).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_RESPONSE
      }));

      const noPartsPayload = createSampleCareResponse();
      delete noPartsPayload.candidates[0].content.parts;
      expect(() => parseAndValidateCareResponse(JSON.stringify(noPartsPayload))).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_RESPONSE
      }));
    });

    test('rejects candidate part containing unexpected fields or flags', () => {
      const unexpectedParts = [
        { text: 'Sample text', thought: true },
        { text: 'Sample text', functionCall: { name: 'search' } },
        { text: 'Sample text', functionResponse: { response: {} } },
        { text: 'Sample text', inlineData: { mimeType: 'image/png' } },
        { text: 'Sample text', fileData: { fileUri: 'https://example.com' } },
        { text: 'Sample text', executableCode: { language: 'PYTHON' } },
        { text: 'Sample text', codeExecutionResult: { outcome: 'OUTCOME_OK' } }
      ];

      for (const badPart of unexpectedParts) {
        const responsePayload = createSampleCareResponse();
        responsePayload.candidates[0].content.parts = [badPart];
        expect(() => parseAndValidateCareResponse(JSON.stringify(responsePayload))).toThrow(expect.objectContaining({
          code: CARE_ERROR_CODES.CARE_INVALID_RESPONSE
        }));
      }
    });

    test('extracts modelVersion from candidate when top-level is omitted', () => {
      const responsePayload = createSampleCareResponse();
      delete responsePayload.modelVersion;
      responsePayload.candidates[0].modelVersion = 'gemini-3.0-flash';

      const parsed = parseAndValidateCareResponse(JSON.stringify(responsePayload));
      expect(parsed.modelVersion).toBe('gemini-3.0-flash');
    });

    test('sets modelVersion to null when absent or failing safe regex', () => {
      const responsePayload = createSampleCareResponse();
      delete responsePayload.modelVersion;
      delete responsePayload.candidates[0].modelVersion;

      const parsedMissing = parseAndValidateCareResponse(JSON.stringify(responsePayload));
      expect(parsedMissing.modelVersion).toBeNull();

      responsePayload.modelVersion = 'gemini-3.0<script>';
      const parsedUnsafe = parseAndValidateCareResponse(JSON.stringify(responsePayload));
      expect(parsedUnsafe.modelVersion).toBeNull();
    });

    test('handles usageMetadata using thinkingTokenCount fallback and validates sum', () => {
      const responsePayload = createSampleCareResponse();
      responsePayload.usageMetadata = {
        promptTokenCount: 10,
        candidatesTokenCount: 20,
        toolUsePromptTokenCount: 5,
        thinkingTokenCount: 15,
        totalTokenCount: 50
      };

      const parsed = parseAndValidateCareResponse(JSON.stringify(responsePayload));
      expect(parsed.usageMetadata.thoughtsTokenCount).toBe(15);
      expect(parsed.usageMetadata.thinkingTokenCount).toBe(15);
    });

    test('attaches usageMetadata to grounding error when grounding fails', () => {
      const responsePayload = createSampleCareResponse();
      responsePayload.candidates[0].groundingMetadata = {
        searchEntryPoint: null
      };

      try {
        parseAndValidateCareResponse(JSON.stringify(responsePayload));
        expect(true).toBe(false);
      } catch (err) {
        expect(err.code).toBe(CARE_ERROR_CODES.CARE_INVALID_GROUNDING);
        expect(err.usageMetadata).toBeDefined();
        expect(err.usageMetadata.totalTokenCount).toBeDefined();
      }
    });
  });
});
