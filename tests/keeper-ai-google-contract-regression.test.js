'use strict';

const { createGoogleClient } = require('../lib/keeper-ai/google-client');
const { ERROR_CODES, LIMITS, RESPONSE_JSON_SCHEMA } = require('../lib/keeper-ai/constants');
const {
  fakeResponse,
  dummyKey,
  dummyModel,
  sampleContents,
  sampleSystemInstruction
} = require('./helpers/keeper-ai-google-fixture');

describe('Keeper AI Google Contract Regression - Transport, Counts, and Bounds', () => {
  describe('1. Catalog pagination: 5 pages 5 increments / repeat / cap fail prevents next fetch', () => {
    test('calls beforeRequest exactly 5 times across 5 catalog pages without nextToken', async () => {
      let beforeRequestCount = 0;
      const beforeRequest = jest.fn().mockImplementation(async () => {
        beforeRequestCount++;
      });

      const pages = [
        { models: [{ name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent', 'countTokens'], inputTokenLimit: 1000000, outputTokenLimit: 8192 }], nextPageToken: 'tok-2' },
        { models: [{ name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent', 'countTokens'], inputTokenLimit: 2000000, outputTokenLimit: 8192 }], nextPageToken: 'tok-3' },
        { models: [{ name: 'models/gemini-1.5-flash', supportedGenerationMethods: ['generateContent', 'countTokens'], inputTokenLimit: 1000000, outputTokenLimit: 8192 }], nextPageToken: 'tok-4' },
        { models: [{ name: 'models/gemini-1.5-pro', supportedGenerationMethods: ['generateContent', 'countTokens'], inputTokenLimit: 2000000, outputTokenLimit: 8192 }], nextPageToken: 'tok-5' },
        { models: [{ name: 'models/gemini-2.0-flash', supportedGenerationMethods: ['generateContent', 'countTokens'], inputTokenLimit: 1000000, outputTokenLimit: 8192 }] }
      ];

      let pageIndex = 0;
      const mockFetch = jest.fn().mockImplementation(async () => {
        const page = pages[pageIndex++];
        return fakeResponse(page);
      });

      const client = createGoogleClient({ fetch: mockFetch });
      const result = await client.listModels(dummyKey, { beforeRequest });

      expect(mockFetch).toHaveBeenCalledTimes(5);
      expect(beforeRequest).toHaveBeenCalledTimes(5);
      expect(beforeRequestCount).toBe(5);
      expect(result.models.map(m => m.id)).toEqual([
        'gemini-2.5-flash',
        'gemini-2.5-pro',
        'gemini-1.5-flash',
        'gemini-1.5-pro',
        'gemini-2.0-flash'
      ]);
    });

    test('repeated pageToken detected as cycle, throws error, and prevents next fetch', async () => {
      let beforeRequestCount = 0;
      const beforeRequest = jest.fn().mockImplementation(async () => {
        beforeRequestCount++;
      });

      const page1 = {
        models: [{ name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent', 'countTokens'], inputTokenLimit: 100000, outputTokenLimit: 4000 }],
        nextPageToken: 'cycle-token'
      };
      const page2 = {
        models: [{ name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent', 'countTokens'], inputTokenLimit: 100000, outputTokenLimit: 4000 }],
        nextPageToken: 'cycle-token'
      };

      const mockFetch = jest.fn()
        .mockResolvedValueOnce(fakeResponse(page1))
        .mockResolvedValueOnce(fakeResponse(page2));

      const client = createGoogleClient({ fetch: mockFetch });
      let thrown;
      try {
        await client.listModels(dummyKey, { beforeRequest });
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toBeDefined();
      expect(thrown.code).toBe(ERROR_CODES.INVALID_RESPONSE);
      expect(thrown.message).toContain('cycle');
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(beforeRequestCount).toBe(2);
    });

    test('exceeding 5 page cap with remaining nextPageToken throws error and prevents 6th fetch', async () => {
      let beforeRequestCount = 0;
      const beforeRequest = jest.fn().mockImplementation(async () => {
        beforeRequestCount++;
      });

      const makePage = (num, hasNext) => ({
        models: [{
          name: `models/gemini-page-${num}`,
          supportedGenerationMethods: ['generateContent', 'countTokens'],
          inputTokenLimit: 100000,
          outputTokenLimit: 4000
        }],
        ...(hasNext ? { nextPageToken: `tok-${num + 1}` } : {})
      });

      const mockFetch = jest.fn()
        .mockResolvedValueOnce(fakeResponse(makePage(1, true)))
        .mockResolvedValueOnce(fakeResponse(makePage(2, true)))
        .mockResolvedValueOnce(fakeResponse(makePage(3, true)))
        .mockResolvedValueOnce(fakeResponse(makePage(4, true)))
        .mockResolvedValueOnce(fakeResponse(makePage(5, true)))
        .mockResolvedValueOnce(fakeResponse(makePage(6, false)));

      const client = createGoogleClient({ fetch: mockFetch });
      let thrown;
      try {
        await client.listModels(dummyKey, { beforeRequest });
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toBeDefined();
      expect(thrown.code).toBe(ERROR_CODES.INVALID_RESPONSE);
      expect(thrown.message).toContain('maximum allowed pages');
      expect(mockFetch).toHaveBeenCalledTimes(5);
      expect(beforeRequestCount).toBe(5);
    });
  });

  describe('2. countTokens: missing/invalid totalTokens reject', () => {
    test.each([
      ['undefined', {}],
      ['null', { totalTokens: null }],
      ['string', { totalTokens: '150' }],
      ['NaN', { totalTokens: NaN }],
      ['negative', { totalTokens: -10 }],
      ['non-integer float', { totalTokens: 42.7 }]
    ])('rejects countTokens when totalTokens is %s', async (_, responseBody) => {
      const mockFetch = jest.fn().mockResolvedValueOnce(fakeResponse(responseBody));

      const client = createGoogleClient({ fetch: mockFetch });
      await expect(client.countTokens({
        key: dummyKey,
        model: dummyModel,
        contents: sampleContents
      })).rejects.toThrow('Invalid totalTokens returned by Google countTokens.');
    });
  });

  describe('3. Exact same assembled payload in countTokens and generateContent', () => {
    test('assembles matching contents, systemInstruction, structured schema, bounds, and embeds model only in count', async () => {
      let countRequestBody;
      let generateRequestBody;

      const mockFetch = jest.fn()
        .mockImplementationOnce(async (url, opts) => {
          countRequestBody = JSON.parse(opts.body);
          return fakeResponse({ totalTokens: 42 });
        })
        .mockImplementationOnce(async (url, opts) => {
          generateRequestBody = JSON.parse(opts.body);
          return fakeResponse({
            candidates: [{
              finishReason: 'STOP',
              content: { parts: [{ text: JSON.stringify({ answer: 'ok', evidence_backed_findings: [], missing_limited_evidence: [], manual_questions_checks: [], approved_source_views: [] }) }] }
            }],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 20, totalTokenCount: 30 }
          });
        });

      const client = createGoogleClient({ fetch: mockFetch });

      await client.countTokens({
        key: dummyKey,
        model: dummyModel,
        contents: sampleContents,
        systemInstruction: sampleSystemInstruction,
        schema: RESPONSE_JSON_SCHEMA
      });

      await client.generateContent({
        key: dummyKey,
        model: dummyModel,
        contents: sampleContents,
        systemInstruction: sampleSystemInstruction,
        schema: RESPONSE_JSON_SCHEMA
      });

      expect(mockFetch).toHaveBeenCalledTimes(2);

      expect(countRequestBody.generateContentRequest).toBeDefined();
      const countReq = countRequestBody.generateContentRequest;

      expect(countReq.model).toBe(`models/${dummyModel}`);
      expect(generateRequestBody.model).toBeUndefined();

      expect(countReq.contents).toEqual(generateRequestBody.contents);
      expect(countReq.systemInstruction).toEqual(generateRequestBody.systemInstruction);
      expect(countReq.generationConfig).toEqual(generateRequestBody.generationConfig);
      expect(countReq.generationConfig.maxOutputTokens).toBe(LIMITS.OUTPUT_TOKENS);
      expect(countReq.generationConfig.responseFormat.text.mimeType).toBe('APPLICATION_JSON');
      expect(countReq.generationConfig.responseFormat.text.schema).toEqual(RESPONSE_JSON_SCHEMA);
      expect(generateRequestBody.store).toBe(false);
    });
  });

  describe('4. ThinkingConfig: LOW with Argon, no 0 default, unknown model omits config', () => {
    test('includes LOW thinkingConfig for Argon model when passed', async () => {
      let capturedBody;
      const mockFetch = jest.fn().mockImplementationOnce(async (url, opts) => {
        capturedBody = JSON.parse(opts.body);
        return fakeResponse({
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"answer":"ok"}' }] } }],
          usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 10, totalTokenCount: 15 }
        });
      });

      const client = createGoogleClient({ fetch: mockFetch });
      await client.generateContent({
        key: dummyKey,
        model: 'gemini-4-argon',
        contents: sampleContents,
        thinkingConfig: { thinkingLevel: 'LOW' }
      });

      expect(capturedBody.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'LOW' });
    });

    test('omits thinkingConfig when thinkingConfig is undefined (no thinkingBudget: 0 default)', async () => {
      let capturedBody;
      const mockFetch = jest.fn().mockImplementationOnce(async (url, opts) => {
        capturedBody = JSON.parse(opts.body);
        return fakeResponse({
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"answer":"ok"}' }] } }],
          usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 10, totalTokenCount: 15 }
        });
      });

      const client = createGoogleClient({ fetch: mockFetch });
      await client.generateContent({
        key: dummyKey,
        model: 'gemini-unknown-model',
        contents: sampleContents
      });

      expect(capturedBody.generationConfig.thinkingConfig).toBeUndefined();
    });
  });

  describe('5. ThoughtsTokenCount: 99 recorded and actual output+thoughts > 2000 rejected', () => {
    test('records thoughtsTokenCount 99 accurately in usageMetadata', async () => {
      const mockFetch = jest.fn().mockResolvedValueOnce(fakeResponse({
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"answer":"ok"}' }] } }],
        usageMetadata: {
          promptTokenCount: 100,
          candidatesTokenCount: 200,
          thoughtsTokenCount: 99,
          totalTokenCount: 399
        }
      }));

      const client = createGoogleClient({ fetch: mockFetch });
      const result = await client.generateContent({
        key: dummyKey,
        model: dummyModel,
        contents: sampleContents
      });

      expect(result.usageMetadata.promptTokenCount).toBe(100);
      expect(result.usageMetadata.candidatesTokenCount).toBe(200);
      expect(result.usageMetadata.thoughtsTokenCount).toBe(99);
      expect(result.usageMetadata.thinkingTokenCount).toBe(99);
      expect(result.usageMetadata.totalTokenCount).toBe(399);
    });

    test('rejects when candidatesTokenCount + thoughtsTokenCount exceeds 2000 even with STOP finishReason', async () => {
      const mockFetch = jest.fn().mockResolvedValueOnce(fakeResponse({
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"answer":"ok"}' }] } }],
        usageMetadata: {
          promptTokenCount: 100,
          candidatesTokenCount: 1950,
          thoughtsTokenCount: 99,
          totalTokenCount: 2149
        }
      }));

      const client = createGoogleClient({ fetch: mockFetch });
      let thrown;
      try {
        await client.generateContent({
          key: dummyKey,
          model: dummyModel,
          contents: sampleContents
        });
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toBeDefined();
      expect(thrown.code).toBe(ERROR_CODES.INVALID_RESPONSE);
      expect(thrown.message).toContain('exceed maximum limit of 2000');
      expect(thrown.usageMetadata).toEqual({
        promptTokenCount: 100,
        candidatesTokenCount: 1950,
        thoughtsTokenCount: 99,
        totalTokenCount: 2149,
        thinkingTokenCount: 99
      });
    });
  });

  describe('6. Candidate validation: STOP with unexpected parts rejected', () => {
    test.each([
      ['multiple text parts', [{ text: '{"answer":"1"}' }, { text: '{"answer":"2"}' }]],
      ['tool functionCall part', [{ functionCall: { name: 'getWeather' } }]],
      ['returned thought part', [{ thought: true, text: 'my reasoning' }]],
      ['inlineData media part', [{ inlineData: { mimeType: 'image/png', data: 'abc' } }]],
      ['empty parts array', []]
    ])('rejects STOP candidate with %s', async (_, parts) => {
      const mockFetch = jest.fn().mockResolvedValueOnce(fakeResponse({
        candidates: [{ finishReason: 'STOP', content: { parts } }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 20, totalTokenCount: 30 }
      }));

      const client = createGoogleClient({ fetch: mockFetch });
      let thrown;
      try {
        await client.generateContent({
          key: dummyKey,
          model: dummyModel,
          contents: sampleContents
        });
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toBeDefined();
      expect(thrown.code).toBe(ERROR_CODES.INVALID_RESPONSE);
      expect(thrown.usageMetadata).toEqual({
        promptTokenCount: 10,
        candidatesTokenCount: 20,
        thoughtsTokenCount: 0,
        totalTokenCount: 30,
        thinkingTokenCount: 0
      });
    });
  });

  describe('7. Timeout deadline: decode hung stream & fake.text reject deadline', () => {
    test('hung stream reader.read() triggers overall timeout deadline and rejects with REQUEST_TIMEOUT', async () => {
      const reader = {
        read: () => new Promise(() => {}),
        cancel: jest.fn().mockResolvedValue(undefined)
      };

      const mockFetch = jest.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        body: { getReader: () => reader }
      });

      const client = createGoogleClient({ fetch: mockFetch, timeoutMs: 30 });
      let thrown;
      try {
        await client.generateContent({
          key: dummyKey,
          model: dummyModel,
          contents: sampleContents
        });
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toBeDefined();
      expect(thrown.code).toBe('REQUEST_TIMEOUT');
      expect(thrown.message).toBe('Google API request timed out.');
      expect(reader.cancel).toHaveBeenCalled();
    });

    test('hung response.text() triggers overall timeout deadline and rejects with REQUEST_TIMEOUT', async () => {
      const mockFetch = jest.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: {
          get: (name) => (name.toLowerCase() === 'content-length' ? '100' : null)
        },
        body: null,
        text: () => new Promise(() => {})
      });

      const client = createGoogleClient({ fetch: mockFetch, timeoutMs: 30 });
      let thrown;
      try {
        await client.generateContent({
          key: dummyKey,
          model: dummyModel,
          contents: sampleContents
        });
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toBeDefined();
      expect(thrown.code).toBe('REQUEST_TIMEOUT');
      expect(thrown.message).toBe('Google API request timed out.');
    });
  });
});
