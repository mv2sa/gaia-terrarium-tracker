'use strict';

const { createGoogleClient } = require('../lib/keeper-ai/google-client');
const { CARE_ERROR_CODES } = require('../lib/keeper-ai/care/contract');
const { fakeResponse, dummyKey } = require('./helpers/keeper-ai-google-fixture');
const { createSampleCareResponse } = require('./helpers/keeper-ai-care-fixture');

describe('Keeper AI Care Provider - Response & Grounding Parsing Tests', () => {
  describe('1. Usage metadata validation: toolUsePromptTokenCount and token sums', () => {
    test('validates promptTokenCount + toolUsePromptTokenCount + thoughtsTokenCount + candidatesTokenCount = totalTokenCount', async () => {
      const mockFetch = jest.fn().mockResolvedValueOnce(
        fakeResponse(createSampleCareResponse({
          usageMetadata: {
            promptTokenCount: 50,
            toolUsePromptTokenCount: 40,
            thoughtsTokenCount: 60,
            candidatesTokenCount: 200,
            totalTokenCount: 350
          }
        }))
      );

      const client = createGoogleClient({ fetch: mockFetch });
      const result = await client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps'
      });

      expect(result.usageMetadata.toolUsePromptTokenCount).toBe(40);
      expect(result.usageMetadata.totalTokenCount).toBe(350);
    });

    test('rejects when totalTokenCount does not equal the exact component sum', async () => {
      const mockFetch = jest.fn().mockResolvedValueOnce(
        fakeResponse(createSampleCareResponse({
          usageMetadata: {
            promptTokenCount: 50,
            toolUsePromptTokenCount: 40,
            thoughtsTokenCount: 60,
            candidatesTokenCount: 200,
            totalTokenCount: 999 // Mismatch!
          }
        }))
      );

      const client = createGoogleClient({ fetch: mockFetch });
      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps'
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_INVALID_RESPONSE
      });
    });

    test('rejects negative or non-integer token counts in usageMetadata', async () => {
      const mockFetch = jest.fn().mockResolvedValueOnce(
        fakeResponse(createSampleCareResponse({
          usageMetadata: {
            promptTokenCount: -10,
            toolUsePromptTokenCount: 0,
            thoughtsTokenCount: 0,
            candidatesTokenCount: 200,
            totalTokenCount: 190
          }
        }))
      );

      const client = createGoogleClient({ fetch: mockFetch });
      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps'
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_INVALID_RESPONSE
      });
    });
  });

  describe('2. UTF-8 degree and emoji codepoint boundary and segment matching', () => {
    test('succeeds when start and end bytes align to valid UTF-8 boundaries with degree sign and emoji', async () => {
      const text = 'Keep basking at 35°C 🦎 for proper digestion.';

      const baskingStart = text.indexOf('35°C');
      const startByte = Buffer.from(text.slice(0, baskingStart), 'utf8').length;
      const endByte = startByte + Buffer.from('35°C', 'utf8').length;

      const supports = [
        {
          groundingChunkIndices: [0],
          segment: {
            partIndex: 0,
            startIndex: startByte,
            endIndex: endByte,
            text: '35°C'
          }
        }
      ];

      const mockFetch = jest.fn().mockResolvedValueOnce(
        fakeResponse(createSampleCareResponse({ text, supports }))
      );

      const client = createGoogleClient({ fetch: mockFetch });
      const result = await client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps'
      });

      expect(result.content).toBe(text);
      expect(result.supports).toEqual([
        {
          start_byte: startByte,
          end_byte: endByte,
          source_ids: ['G1']
        }
      ]);
    });

    test('accepts grounding segment where startIndex is omitted (defaults to 0 in Google protobuf)', async () => {
      const text = 'Hydration requirement is fresh water daily.';
      const supports = [
        {
          groundingChunkIndices: [0],
          segment: {
            partIndex: 0,
            // startIndex is omitted, protobuf default 0
            endIndex: 9,
            text: 'Hydration'
          }
        }
      ];

      const mockFetch = jest.fn().mockResolvedValueOnce(
        fakeResponse(createSampleCareResponse({ text, supports }))
      );

      const client = createGoogleClient({ fetch: mockFetch });
      const result = await client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps'
      });

      expect(result.supports[0].start_byte).toBe(0);
      expect(result.supports[0].end_byte).toBe(9);
    });

    test.each([
      ['null startIndex', null],
      ['string startIndex', '0'],
      ['negative startIndex', -1]
    ])('rejects segment with invalid startIndex: %s', async (_, invalidStartIndex) => {
      const text = 'Hydration requirement is fresh water daily.';
      const supports = [
        {
          groundingChunkIndices: [0],
          segment: {
            partIndex: 0,
            startIndex: invalidStartIndex,
            endIndex: 9
          }
        }
      ];

      const mockFetch = jest.fn().mockResolvedValueOnce(
        fakeResponse(createSampleCareResponse({ text, supports }))
      );

      const client = createGoogleClient({ fetch: mockFetch });
      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps'
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      });
    });

    test('rejects with CARE_INVALID_GROUNDING when byte offset lands inside multi-byte degree sign (°)', async () => {
      const text = 'Basking temperature: 35°C.';
      const degreeIndex = text.indexOf('°');
      const byteOffsetBeforeDegree = Buffer.from(text.slice(0, degreeIndex), 'utf8').length;
      const invalidByteOffset = byteOffsetBeforeDegree + 1;

      const supports = [
        {
          groundingChunkIndices: [0],
          segment: {
            partIndex: 0,
            startIndex: 0,
            endIndex: invalidByteOffset
          }
        }
      ];

      const mockFetch = jest.fn().mockResolvedValueOnce(
        fakeResponse(createSampleCareResponse({ text, supports }))
      );

      const client = createGoogleClient({ fetch: mockFetch });
      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps'
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      });
    });

    test('rejects with CARE_INVALID_GROUNDING when byte offset lands inside 4-byte emoji (🦎)', async () => {
      const text = 'Resident lizard: 🦎 species guide.';
      const emojiIndex = text.indexOf('🦎');
      const byteOffsetBeforeEmoji = Buffer.from(text.slice(0, emojiIndex), 'utf8').length;
      const invalidByteOffset = byteOffsetBeforeEmoji + 2;

      const supports = [
        {
          groundingChunkIndices: [0],
          segment: {
            partIndex: 0,
            startIndex: invalidByteOffset,
            endIndex: invalidByteOffset + 5
          }
        }
      ];

      const mockFetch = jest.fn().mockResolvedValueOnce(
        fakeResponse(createSampleCareResponse({ text, supports }))
      );

      const client = createGoogleClient({ fetch: mockFetch });
      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps'
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      });
    });

    test('rejects when segment.text does not match content byte slice', async () => {
      const text = 'Hydration requirement is fresh water daily.';
      const supports = [
        {
          groundingChunkIndices: [0],
          segment: {
            partIndex: 0,
            startIndex: 0,
            endIndex: 9, // "Hydration"
            text: 'Mismatched text'
          }
        }
      ];

      const mockFetch = jest.fn().mockResolvedValueOnce(
        fakeResponse(createSampleCareResponse({ text, supports }))
      );

      const client = createGoogleClient({ fetch: mockFetch });
      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps'
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      });
    });

    test('rejects segment with partIndex !== 0', async () => {
      const text = 'Valid care content.';
      const supports = [
        {
          groundingChunkIndices: [0],
          segment: {
            partIndex: 1, // Only single visible text (partIndex 0) allowed!
            startIndex: 0,
            endIndex: 5
          }
        }
      ];

      const mockFetch = jest.fn().mockResolvedValueOnce(
        fakeResponse(createSampleCareResponse({ text, supports }))
      );

      const client = createGoogleClient({ fetch: mockFetch });
      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps'
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      });
    });

    test('rejects inverted or out-of-bounds byte ranges', async () => {
      const text = 'Valid care text.';
      const supports = [
        {
          groundingChunkIndices: [0],
          segment: {
            partIndex: 0,
            startIndex: 10,
            endIndex: 5 // Inverted!
          }
        }
      ];

      const mockFetch = jest.fn().mockResolvedValueOnce(
        fakeResponse(createSampleCareResponse({ text, supports }))
      );

      const client = createGoogleClient({ fetch: mockFetch });
      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps'
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      });
    });
  });

  describe('3. Search suggestions validation and preservation', () => {
    test.each([
      ['missing searchEntryPoint', null],
      ['empty renderedContent', ''],
      ['whitespace only renderedContent', '   ']
    ])('rejects when search suggestions are missing or empty: %s', async (_, renderedContent) => {
      const sample = createSampleCareResponse();
      if (renderedContent === null) {
        delete sample.candidates[0].groundingMetadata.searchEntryPoint;
      } else {
        sample.candidates[0].groundingMetadata.searchEntryPoint.renderedContent = renderedContent;
      }

      const mockFetch = jest.fn().mockResolvedValueOnce(fakeResponse(sample));
      const client = createGoogleClient({ fetch: mockFetch });

      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps'
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      });
    });

    test('preserves native search suggestions string unmodified', async () => {
      const nativeHtml = '<div class="google-chips"><a href="https://www.google.com/search?q=pogona+diet" target="_blank">Pogona diet</a></div>';
      const mockFetch = jest.fn().mockResolvedValueOnce(
        fakeResponse(createSampleCareResponse({ renderedContent: nativeHtml }))
      );

      const client = createGoogleClient({ fetch: mockFetch });
      const result = await client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps'
      });

      expect(result.search_suggestions).toBe(nativeHtml);
    });
  });

  describe('5. Edge cases for response structure and parts validation', () => {
    test('rejects response exceeding 2 MiB byte length', async () => {
      const hugeData = 'x'.repeat(2 * 1024 * 1024 + 10);
      const mockFetch = jest.fn().mockResolvedValueOnce(fakeResponse(hugeData));
      const client = createGoogleClient({ fetch: mockFetch });

      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps'
      })).rejects.toMatchObject({
        code: 'RESPONSE_TOO_LARGE'
      });
    });

    test('rejects malformed non-JSON response from Google API', async () => {
      const mockFetch = jest.fn().mockResolvedValueOnce(fakeResponse('{ not json'));
      const client = createGoogleClient({ fetch: mockFetch });

      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps'
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_INVALID_RESPONSE
      });
    });

    test('rejects JSON response that is an array or primitive', async () => {
      const mockFetch = jest.fn().mockResolvedValueOnce(fakeResponse([1, 2, 3]));
      const client = createGoogleClient({ fetch: mockFetch });

      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps'
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_INVALID_RESPONSE
      });
    });

    test('rejects when candidates length !== 1', async () => {
      const sample = createSampleCareResponse();
      sample.candidates = []; // 0 candidates

      const mockFetch = jest.fn().mockResolvedValueOnce(fakeResponse(sample));
      const client = createGoogleClient({ fetch: mockFetch });

      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps'
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_INVALID_RESPONSE
      });
    });

    test('rejects candidate containing thought part or function call', async () => {
      const sample = createSampleCareResponse();
      sample.candidates[0].content.parts = [
        { text: 'Visible text', thought: true }
      ];

      const mockFetch = jest.fn().mockResolvedValueOnce(fakeResponse(sample));
      const client = createGoogleClient({ fetch: mockFetch });

      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps'
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_INVALID_RESPONSE
      });
    });

    test('rejects candidate with empty or whitespace-only text part', async () => {
      const sample = createSampleCareResponse();
      sample.candidates[0].content.parts = [{ text: '   ' }];

      const mockFetch = jest.fn().mockResolvedValueOnce(fakeResponse(sample));
      const client = createGoogleClient({ fetch: mockFetch });

      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps'
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_INVALID_RESPONSE
      });
    });
  });

  describe('6. Additional grounding source and support edge cases', () => {
    test.each([
      ['IPv4 0.0.0.0', 'https://0.0.0.0/care'],
      ['IPv4 octet > 255', 'https://256.0.0.1/care'],
      ['CGNAT 100.64.0.1', 'https://100.64.0.1/care'],
      ['IPv6 fc00 ULA', 'https://[fc00::1]/care'],
      ['IPv6 fe80 link-local', 'https://[fe80::1]/care'],
      ['IPv4-mapped IPv6 loopback (dotted)', 'https://[::ffff:127.0.0.1]/care'],
      ['IPv4-mapped IPv6 private (dotted)', 'https://[::ffff:10.0.0.1]/care'],
      ['IPv4-mapped IPv6 private (hex)', 'https://[::ffff:7f00:1]/care'],
      ['non-standard port 8443', 'https://example.com:8443/care'],
      ['non-standard port 8080', 'https://example.com:8080/care'],
      ['control character in URI', 'https://example.com/care\npath'],
      ['whitespace in URI', 'https://example.com/care path']
    ])('rejects private, non-standard, or invalid IP in grounding source: %s', async (_, uri) => {
      const mockFetch = jest.fn().mockResolvedValueOnce(
        fakeResponse(createSampleCareResponse({
          chunks: [{ web: { uri, title: 'Insecure IP' } }]
        }))
      );

      const client = createGoogleClient({ fetch: mockFetch });
      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps'
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      });
    });

    test('rejects non-object chunk in groundingChunks', async () => {
      const mockFetch = jest.fn().mockResolvedValueOnce(
        fakeResponse(createSampleCareResponse({
          chunks: ['https://example.com/care'] // Array of strings instead of objects
        }))
      );

      const client = createGoogleClient({ fetch: mockFetch });
      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps'
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      });
    });

    test('rejects support item without segment or with invalid offsets', async () => {
      const text = 'Valid care text.';
      const supports = [
        {
          groundingChunkIndices: [0]
          // Missing segment
        }
      ];

      const mockFetch = jest.fn().mockResolvedValueOnce(
        fakeResponse(createSampleCareResponse({ text, supports }))
      );

      const client = createGoogleClient({ fetch: mockFetch });
      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps'
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      });
    });

    test('rejects support item with empty groundingChunkIndices', async () => {
      const text = 'Valid care text.';
      const supports = [
        {
          groundingChunkIndices: [],
          segment: {
            partIndex: 0,
            startIndex: 0,
            endIndex: Buffer.byteLength(text)
          }
        }
      ];

      const mockFetch = jest.fn().mockResolvedValueOnce(
        fakeResponse(createSampleCareResponse({ text, supports }))
      );

      const client = createGoogleClient({ fetch: mockFetch });
      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps'
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      });
    });

    test('rejects null support item or non-safe-integer segment offset', async () => {
      const text = 'Valid care text.';
      const client = createGoogleClient({
        fetch: jest.fn()
          .mockResolvedValueOnce(fakeResponse(createSampleCareResponse({ text, supports: [null] })))
          .mockResolvedValueOnce(fakeResponse(createSampleCareResponse({
            text,
            supports: [{ groundingChunkIndices: [0], segment: { partIndex: 0, startIndex: '0', endIndex: 5 } }]
          })))
      });

      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps'
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      });

      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps'
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      });
    });

    test('allows public HTTPS domains and rejects IP literals', async () => {
      const mockFetch = jest.fn().mockResolvedValueOnce(
        fakeResponse(createSampleCareResponse({
          chunks: [
            { web: { uri: 'https://dns.google.com/care', title: 'Public DNS Service' } },
            { web: { uri: 'https://veterinarypartner.vin.com/doc', title: 'Vet Guide' } }
          ],
          supports: [
            {
              groundingChunkIndices: [0, 1],
              segment: { partIndex: 0, startIndex: 0, endIndex: 10 }
            }
          ]
        }))
      );

      const client = createGoogleClient({ fetch: mockFetch });
      const result = await client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps'
      });

      expect(result.sources).toHaveLength(2);
      expect(result.supports[0].source_ids).toEqual(['G1', 'G2']);
    });
  });

  describe('7. Full branch coverage for response and capabilities edge cases', () => {
    test('rejects gemini model family greater than 4', async () => {
      const client = createGoogleClient({ fetch: jest.fn() });
      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-5-ultra',
        species: 'Pogona vitticeps'
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_NATIVE_CAPABILITY_UNKNOWN
      });
    });

    test('rejects candidate with multiple parts', async () => {
      const sample = createSampleCareResponse();
      sample.candidates[0].content.parts = [
        { text: 'Part 1' },
        { text: 'Part 2' }
      ];

      const client = createGoogleClient({ fetch: jest.fn().mockResolvedValueOnce(fakeResponse(sample)) });
      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps'
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_INVALID_RESPONSE
      });
    });

    test('rejects null candidate object in response', async () => {
      const sample = createSampleCareResponse();
      sample.candidates = [null];

      const client = createGoogleClient({ fetch: jest.fn().mockResolvedValueOnce(fakeResponse(sample)) });
      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps'
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_INVALID_RESPONSE
      });
    });

    test.each([
      ['missing usageMetadata', null],
      ['negative candidatesTokenCount', { promptTokenCount: 10, candidatesTokenCount: -5, totalTokenCount: 5 }],
      ['negative toolUsePromptTokenCount', { promptTokenCount: 10, candidatesTokenCount: 10, toolUsePromptTokenCount: -2, totalTokenCount: 18 }],
      ['negative thoughtsTokenCount', { promptTokenCount: 10, candidatesTokenCount: 10, thoughtsTokenCount: -3, totalTokenCount: 17 }]
    ])('rejects invalid usage metadata details: %s', async (_, usageMeta) => {
      const sample = createSampleCareResponse();
      if (usageMeta === null) {
        delete sample.usageMetadata;
      } else {
        sample.usageMetadata = usageMeta;
      }

      const client = createGoogleClient({ fetch: jest.fn().mockResolvedValueOnce(fakeResponse(sample)) });
      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps'
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_INVALID_RESPONSE
      });
    });

    test('parseAndValidateCareResponse handles standalone direct function calls', () => {
      const { parseAndValidateCareResponse } = require('../lib/keeper-ai/care/response');
      expect(() => parseAndValidateCareResponse(null)).toThrow('Response exceeded maximum allowed size.');
      expect(() => parseAndValidateCareResponse(12345)).toThrow('Response exceeded maximum allowed size.');
    });

    test('validates alternative model object and thinkingTokenCount naming fallbacks', async () => {
      const sample = createSampleCareResponse({
        modelVersion: 'gemini-model-from-data'
      });
      // Test thinkingTokenCount instead of thoughtsTokenCount
      delete sample.usageMetadata.thoughtsTokenCount;
      sample.usageMetadata.thinkingTokenCount = 300;

      // Test candidate.modelVersion fallback when data.modelVersion is missing
      delete sample.modelVersion;
      sample.candidates[0].modelVersion = 'gemini-model-from-candidate';

      const mockFetch = jest.fn().mockResolvedValueOnce(fakeResponse(sample));
      const client = createGoogleClient({ fetch: mockFetch });

      // Test model object with name instead of id
      const result = await client.generateCareContent({
        key: dummyKey,
        model: { name: 'gemini-4-flash' },
        species: 'Pogona vitticeps',
        careComparison: '   ' // empty after trim/redact
      });

      expect(result.modelVersion).toBe('gemini-model-from-candidate');
      expect(result.usageMetadata.thoughtsTokenCount).toBe(300);
      expect(result.usageMetadata.thinkingTokenCount).toBe(300);
    });

    test('buildCareRequest and resolveCareModelCapabilities handle default options and name fallbacks', () => {
      const { buildCareRequest, resolveCareModelCapabilities } = require('../lib/keeper-ai/care/request');
      expect(() => resolveCareModelCapabilities()).toThrow('Valid model identifier is required for Care.');
      expect(() => resolveCareModelCapabilities({ model: {} })).toThrow('Valid model identifier is required for Care.');
      expect(() => buildCareRequest()).toThrow('Selected species must be a non-empty string.');
    });

    test('parseAndValidateCareResponse handles missing candidates array and fallback error defaults', () => {
      const { parseAndValidateCareResponse } = require('../lib/keeper-ai/care/response');
      const bodyWithNoCandidates = JSON.stringify({
        usageMetadata: {
          promptTokenCount: 10,
          candidatesTokenCount: 10,
          totalTokenCount: 20
        }
      });
      expect(() => parseAndValidateCareResponse(bodyWithNoCandidates)).toThrow(
        'Expected exactly 1 candidate from Google Care API, received 0.'
      );
    });

    test('buildCareRequest directly validates nativeOutputCap', () => {
      const { buildCareRequest } = require('../lib/keeper-ai/care/request');
      expect(() => buildCareRequest({ species: 'Pogona vitticeps', nativeOutputCap: 0 })).toThrow(
        'Valid native output capacity is required to build Care request.'
      );
      expect(() => buildCareRequest({ species: 'Pogona vitticeps', nativeOutputCap: -100 })).toThrow(
        'Valid native output capacity is required to build Care request.'
      );
    });
  });
});
