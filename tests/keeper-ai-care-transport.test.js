'use strict';

const { createGoogleClient } = require('../lib/keeper-ai/google-client');
const { CARE_ERROR_CODES, CARE_LIMITS } = require('../lib/keeper-ai/care/contract');
const { fakeResponse, dummyKey } = require('./helpers/keeper-ai-google-fixture');
const { createSampleCareResponse } = require('./helpers/keeper-ai-care-fixture');

describe('Keeper AI Care Transport & Protocol Tests', () => {
  describe('1. Payload assembly, tools, thinking level, and count parity', () => {
    test('builds Care payload with HIGH thinking, google_search tool, native cap, no JSON schema, and achieves count parity', async () => {
      let countRequestBody;
      let generateRequestBody;

      const mockFetch = jest.fn()
        .mockImplementationOnce(async (url, opts) => {
          countRequestBody = JSON.parse(opts.body);
          return fakeResponse({ totalTokens: 120 });
        })
        .mockImplementationOnce(async (url, opts) => {
          generateRequestBody = JSON.parse(opts.body);
          return fakeResponse(createSampleCareResponse());
        });

      const client = createGoogleClient({ fetch: mockFetch });

      const countResult = await client.countCareTokens({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps',
        careComparison: 'Current basking 35C and humidity 35% with api_key=12345'
      });

      const generateResult = await client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps',
        careComparison: 'Current basking 35C and humidity 35% with api_key=12345'
      });

      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(countResult.totalTokens).toBe(120);
      expect(generateResult.content).toBeDefined();

      const countReq = countRequestBody.generateContentRequest;
      expect(countReq).toBeDefined();
      expect(countReq.model).toBe('models/gemini-4-flash');
      expect(generateRequestBody.model).toBeUndefined();

      // Count parity: config must be identical
      expect(countReq.contents).toEqual(generateRequestBody.contents);
      expect(countReq.systemInstruction).toEqual(generateRequestBody.systemInstruction);
      expect(countReq.generationConfig).toEqual(generateRequestBody.generationConfig);
      expect(countReq.tools).toEqual(generateRequestBody.tools);

      // Verify generationConfig
      expect(countReq.generationConfig.maxOutputTokens).toBe(CARE_LIMITS.MODEL_4_NATIVE_OUTPUT_CAP);
      expect(countReq.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'HIGH' });
      expect(countReq.generationConfig.responseFormat).toBeUndefined();

      // Verify tools
      expect(countReq.tools).toEqual([{ google_search: {} }]);

      // Verify store: false only in generation
      expect(generateRequestBody.store).toBe(false);

      // Verify redaction in user content
      const userText = generateRequestBody.contents[0].parts[0].text;
      expect(userText).toContain('Pogona vitticeps');
      expect(userText).not.toContain('12345');
      expect(userText).toContain('[redacted-key]');
    });

    test('sends species alone for research and only supplied comparison text for comparison', async () => {
      const fetch = jest.fn().mockImplementation(async () => fakeResponse(createSampleCareResponse()));
      const client = createGoogleClient({ fetch });
      const options = { key: dummyKey, model: 'gemini-4-flash', species: 'Synthetic gecko' };
      await client.generateCareContent(options);
      await client.generateCareContent({ ...options, careComparison: 'Synthetic saved care sheet' });
      const bodies = fetch.mock.calls.map(([, init]) => JSON.parse(init.body));
      expect(bodies[0].contents).toEqual([{ role: 'user', parts: [{ text: 'Species: Synthetic gecko' }] }]);
      expect(bodies[1].contents).toEqual([{ role: 'user', parts: [{
        text: 'Species: Synthetic gecko\n\nCare comparison context:\nSynthetic saved care sheet'
      }] }]);
      expect(bodies.every(body => body.store === false)).toBe(true);
      await expect(client.generateCareContent({ ...options, history: ['synthetic private history'] }))
        .rejects.toMatchObject({ code: CARE_ERROR_CODES.CARE_INVALID_RESPONSE });
      expect(fetch).toHaveBeenCalledTimes(2);
    });

    test('invokes beforeRequest exactly once per HTTP call for countCareTokens and generateCareContent', async () => {
      let beforeCount = 0;
      const beforeRequest = jest.fn().mockImplementation(async () => {
        beforeCount++;
      });

      const mockFetch = jest.fn()
        .mockResolvedValueOnce(fakeResponse({ totalTokens: 50 }))
        .mockResolvedValueOnce(fakeResponse(createSampleCareResponse()));

      const client = createGoogleClient({ fetch: mockFetch });

      await client.countCareTokens({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps',
        beforeRequest
      });

      expect(beforeCount).toBe(1);

      await client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps',
        beforeRequest
      });

      expect(beforeCount).toBe(2);
      expect(beforeRequest).toHaveBeenCalledTimes(2);
    });
  });

  describe('2. Model family compatibility and native output capacity', () => {
    test('gemini-4 uses native output cap 32768 single hop when no advertised limit', async () => {
      let capturedBody;
      const mockFetch = jest.fn().mockImplementationOnce(async (url, opts) => {
        capturedBody = JSON.parse(opts.body);
        return fakeResponse(createSampleCareResponse());
      });

      const client = createGoogleClient({ fetch: mockFetch });
      await client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-pro',
        species: 'Pogona vitticeps'
      });

      expect(capturedBody.generationConfig.maxOutputTokens).toBe(32768);
    });

    test('gemini-3 uses advertised native output cap when provided', async () => {
      let capturedBody;
      const mockFetch = jest.fn().mockImplementationOnce(async (url, opts) => {
        capturedBody = JSON.parse(opts.body);
        return fakeResponse(createSampleCareResponse({
          usageMetadata: {
            promptTokenCount: 100,
            toolUsePromptTokenCount: 0,
            thoughtsTokenCount: 100,
            candidatesTokenCount: 6000,
            totalTokenCount: 6200
          }
        }));
      });

      const client = createGoogleClient({ fetch: mockFetch });
      await client.generateCareContent({
        key: dummyKey,
        model: { id: 'gemini-3-flash', outputTokenLimit: 8192 },
        species: 'Pogona vitticeps'
      });

      expect(capturedBody.generationConfig.maxOutputTokens).toBe(8192);
    });

    test('gemini-3 without advertised output cap throws CARE_NATIVE_CAPABILITY_UNKNOWN', async () => {
      const mockFetch = jest.fn();
      const client = createGoogleClient({ fetch: mockFetch });

      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-3-flash',
        species: 'Pogona vitticeps'
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_NATIVE_CAPABILITY_UNKNOWN
      });

      expect(mockFetch).not.toHaveBeenCalled();
    });

    test.each(['gemini-1.5-pro', 'gemini-2.0-flash', 'gemini-2.5-flash'])(
      'rejects model %s with CARE_HIGH_UNSUPPORTED',
      async (modelName) => {
        const mockFetch = jest.fn();
        const client = createGoogleClient({ fetch: mockFetch });

        await expect(client.generateCareContent({
          key: dummyKey,
          model: modelName,
          species: 'Pogona vitticeps'
        })).rejects.toMatchObject({
          code: CARE_ERROR_CODES.CARE_HIGH_UNSUPPORTED
        });

        expect(mockFetch).not.toHaveBeenCalled();
      }
    );

    test('rejects unrecognized model family with CARE_NATIVE_CAPABILITY_UNKNOWN', async () => {
      const mockFetch = jest.fn();
      const client = createGoogleClient({ fetch: mockFetch });

      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'unknown-llm-v1',
        species: 'Pogona vitticeps'
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_NATIVE_CAPABILITY_UNKNOWN
      });

      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe('3. Combined output tokens > 2000 accepted in Care, rejected in Report', () => {
    test('Care accepts combined output tokens 2500 (candidates 2200 + thoughts 300)', async () => {
      const mockFetch = jest.fn().mockResolvedValueOnce(
        fakeResponse(createSampleCareResponse({
          usageMetadata: {
            promptTokenCount: 100,
            toolUsePromptTokenCount: 100,
            thoughtsTokenCount: 300,
            candidatesTokenCount: 2200,
            totalTokenCount: 2700
          }
        }))
      );

      const client = createGoogleClient({ fetch: mockFetch });
      const result = await client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps'
      });

      expect(result.usageMetadata.candidatesTokenCount).toBe(2200);
      expect(result.usageMetadata.thoughtsTokenCount).toBe(300);
      expect(result.usageMetadata.toolUsePromptTokenCount).toBe(100);
      expect(result.usageMetadata.totalTokenCount).toBe(2700);
    });

    test('Report generateContent still rejects combined output > 2000', async () => {
      const mockFetch = jest.fn().mockResolvedValueOnce(
        fakeResponse({
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"answer":"ok"}' }] } }],
          usageMetadata: {
            promptTokenCount: 100,
            candidatesTokenCount: 1900,
            thoughtsTokenCount: 200,
            totalTokenCount: 2200
          }
        })
      );

      const client = createGoogleClient({ fetch: mockFetch });
      await expect(client.generateContent({
        key: dummyKey,
        model: 'gemini-2.5-flash',
        contents: [{ role: 'user', parts: [{ text: 'Synthesize report.' }] }]
      })).rejects.toThrow('exceed maximum limit of 2000');
    });

    test('Care rejects when output exceeds model native output capacity', async () => {
      const mockFetch = jest.fn().mockResolvedValueOnce(
        fakeResponse(createSampleCareResponse({
          usageMetadata: {
            promptTokenCount: 100,
            toolUsePromptTokenCount: 0,
            thoughtsTokenCount: 5000,
            candidatesTokenCount: 4000,
            totalTokenCount: 9100
          }
        }))
      );

      const client = createGoogleClient({ fetch: mockFetch });
      let thrown;
      try {
        await client.generateCareContent({
          key: dummyKey,
          model: { id: 'gemini-3-flash', outputTokenLimit: 8192 },
          species: 'Pogona vitticeps'
        });
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toBeDefined();
      expect(thrown.code).toBe(CARE_ERROR_CODES.CARE_OUTPUT_INCOMPLETE);
      expect(thrown.usageMetadata).toBeDefined();
      expect(thrown.usageMetadata.totalTokenCount).toBe(9100);
    });
  });

  describe('4. Empty or forged grounding metadata', () => {
    test('rejects missing groundingMetadata entirely', async () => {
      const sample = createSampleCareResponse();
      delete sample.candidates[0].groundingMetadata;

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

    test('rejects empty grounding chunks array', async () => {
      const mockFetch = jest.fn().mockResolvedValueOnce(
        fakeResponse(createSampleCareResponse({ chunks: [] }))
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

    test('rejects empty grounding supports array', async () => {
      const mockFetch = jest.fn().mockResolvedValueOnce(
        fakeResponse(createSampleCareResponse({ supports: [] }))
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

    test('rejects forged source index pointing out of bounds', async () => {
      const text = 'Valid care text.';
      const supports = [
        {
          groundingChunkIndices: [99], // Out of bounds!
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
  });

  describe('5. URI security validation in grounding sources', () => {
    test.each([
      ['non-https scheme', 'http://example.com/care'],
      ['data URI scheme', 'data:text/html,malicious'],
      ['javascript scheme', 'javascript:alert(1)'],
      ['localhost hostname', 'https://localhost/care'],
      ['local domain', 'https://terratracker.local/care'],
      ['loopback IPv4', 'https://127.0.0.1/care'],
      ['private IPv4 (10.x)', 'https://10.0.0.1/care'],
      ['private IPv4 (172.16.x)', 'https://172.16.0.1/care'],
      ['private IPv4 (192.168.x)', 'https://192.168.1.1/care'],
      ['loopback IPv6', 'https://[::1]/care'],
      ['userinfo in URI', 'https://user:password@example.com/care'],
      ['credential query param (key)', 'https://example.com/care?key=secret123'],
      ['credential query param (api_key)', 'https://example.com/care?api_key=secret123'],
      ['credential query param (token)', 'https://example.com/care?token=secret123'],
      ['credential query param (auth)', 'https://example.com/care?auth=secret123'],
      ['credential query param (password)', 'https://example.com/care?password=secret123'],
      ['credential query param (secret)', 'https://example.com/care?secret=secret123']
    ])('rejects invalid or unsafe source URI: %s (%s)', async (_, uri) => {
      const mockFetch = jest.fn().mockResolvedValueOnce(
        fakeResponse(createSampleCareResponse({
          chunks: [{ web: { uri, title: 'Insecure source' } }]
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

    test('permits Google opaque proxy HTTPS and sets verified_publisher to false', async () => {
      const proxyUri = 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/ABC123XYZ';
      const mockFetch = jest.fn().mockResolvedValueOnce(
        fakeResponse(createSampleCareResponse({
          chunks: [{ web: { uri: proxyUri, title: 'Google Vertex Search Proxy' } }]
        }))
      );

      const client = createGoogleClient({ fetch: mockFetch });
      const result = await client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps'
      });

      expect(result.sources).toEqual([
        {
          id: 'G1',
          title: 'Google Vertex Search Proxy',
          uri: proxyUri,
          verified_publisher: false
        }
      ]);
    });
  });

  describe('5. Non-STOP finish reasons fail immediately without retry and attach sanitized usage', () => {
    test.each(['MAX_TOKENS', 'SAFETY', 'RECITATION', 'OTHER'])(
      'finishReason %s throws CARE_OUTPUT_INCOMPLETE without retry and attaches usage',
      async (finishReason) => {
        const mockFetch = jest.fn().mockResolvedValueOnce(
          fakeResponse(createSampleCareResponse({ finishReason }))
        );

        const client = createGoogleClient({ fetch: mockFetch });
        let thrown;
        try {
          await client.generateCareContent({
            key: dummyKey,
            model: 'gemini-4-flash',
            species: 'Pogona vitticeps'
          });
        } catch (err) {
          thrown = err;
        }

        expect(thrown).toBeDefined();
        expect(thrown.code).toBe(CARE_ERROR_CODES.CARE_OUTPUT_INCOMPLETE);
        expect(thrown.finishReason).toBe(finishReason);
        expect(thrown.usageMetadata).toBeDefined();
        expect(thrown.usageMetadata.totalTokenCount).toBe(2700);
        expect(mockFetch).toHaveBeenCalledTimes(1); // No retry!
      }
    );
  });

  describe('6. Transport errors and abort/timeout handling', () => {
    test('native Care generation defaults to 60 seconds while countCareTokens and Reports stay at 30 seconds', async () => {
      jest.useFakeTimers();
      try {
        const response = Promise.withResolvers();
        const delayedFetch = jest.fn(() => response.promise);
        const careClient = createGoogleClient({ fetch: delayedFetch });
        const carePromise = careClient.generateCareContent({
          key: dummyKey, model: 'gemini-4-flash', species: 'Pogona vitticeps'
        });
        const careSuccess = expect(carePromise).resolves.toHaveProperty('content');
        await jest.advanceTimersByTimeAsync(31_000);
        expect(delayedFetch.mock.calls[0][1].signal.aborted).toBe(false);
        response.resolve(fakeResponse(createSampleCareResponse()));
        await careSuccess;
        expect(delayedFetch).toHaveBeenCalledTimes(1);

        const heldFetch = jest.fn(() => new Promise(() => {}));
        const boundedClient = createGoogleClient({ fetch: heldFetch });
        const careTimeout = boundedClient.generateCareContent({
          key: dummyKey, model: 'gemini-4-flash', species: 'Pogona vitticeps'
        });
        const careTimedOut = expect(careTimeout).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT' });
        await Promise.resolve();
        await jest.advanceTimersByTimeAsync(59_999);
        expect(heldFetch.mock.calls[0][1].signal.aborted).toBe(false);
        await jest.advanceTimersByTimeAsync(1);
        await careTimedOut;
        expect(heldFetch).toHaveBeenCalledTimes(1);
        expect(heldFetch.mock.calls[0][1].signal.aborted).toBe(true);

        const regularFetch = jest.fn(() => new Promise(() => {}));
        const regularClient = createGoogleClient({ fetch: regularFetch });
        const tokenTimeout = regularClient.countCareTokens({
          key: dummyKey, model: 'gemini-4-flash', species: 'Pogona vitticeps'
        });
        const tokenTimedOut = expect(tokenTimeout).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT' });
        await Promise.resolve();
        await jest.advanceTimersByTimeAsync(30_000);
        await tokenTimedOut;

        const reportTimeout = regularClient.generateContent({
          key: dummyKey, model: 'gemini-2.5-flash',
          contents: [{ role: 'user', parts: [{ text: 'Report' }] }]
        });
        const reportTimedOut = expect(reportTimeout).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT' });
        await Promise.resolve();
        await jest.advanceTimersByTimeAsync(30_000);
        await reportTimedOut;
      } finally {
        jest.useRealTimers();
      }
    });

    test('caller signal abort throws REQUEST_ABORTED', async () => {
      const abortController = new AbortController();
      abortController.abort();

      const mockFetch = jest.fn();
      const client = createGoogleClient({ fetch: mockFetch });

      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps',
        signal: abortController.signal
      })).rejects.toMatchObject({
        code: 'REQUEST_ABORTED'
      });

      expect(mockFetch).not.toHaveBeenCalled();
    });

    test('timeout throws REQUEST_TIMEOUT using existing transport without fixed sleeps', async () => {
      let fetchStartedResolve;
      const fetchStarted = new Promise(resolve => {
        fetchStartedResolve = resolve;
      });

      const mockFetch = jest.fn((url, { signal } = {}) => {
        fetchStartedResolve();
        return new Promise((_, reject) => {
          if (signal) {
            signal.addEventListener('abort', () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            }, { once: true });
          }
        });
      });

      const client = createGoogleClient({ fetch: mockFetch, timeoutMs: 20 });

      const requestPromise = client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps'
      });

      await fetchStarted;

      await expect(requestPromise).rejects.toMatchObject({
        code: 'REQUEST_TIMEOUT',
        message: 'Google API request timed out.'
      });
    });

    test('HTTP error response sanitizes message and does not leak key or raw payload', async () => {
      const mockFetch = jest.fn().mockResolvedValueOnce({
        ok: false,
        status: 500,
        text: async () => `Server error with key=${dummyKey} at /internal/path`
      });

      const client = createGoogleClient({ fetch: mockFetch });
      let thrown;
      try {
        await client.generateCareContent({
          key: dummyKey,
          model: 'gemini-4-flash',
          species: 'Pogona vitticeps'
        });
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toBeDefined();
      expect(thrown.code).toBe('GOOGLE_API_ERROR');
      expect(thrown.message).not.toContain(dummyKey);
      expect(thrown.message).not.toContain('/internal/path');
    });
  });

  describe('7. Comprehensive request builder and options validation', () => {
    test('rejects unknown request options or unexpected overloads', async () => {
      const client = createGoogleClient({ fetch: jest.fn() });
      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps',
        unknownKey: 'forbidden'
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_INVALID_RESPONSE
      });
    });

    test('rejects when species is missing or empty', async () => {
      const client = createGoogleClient({ fetch: jest.fn() });
      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash'
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_INVALID_RESPONSE
      });

      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: '   '
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_INVALID_RESPONSE
      });
    });

    test('rejects unusable redacted-only species identifier without silent substitution', async () => {
      const client = createGoogleClient({ fetch: jest.fn() });
      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'user@example.com' // Redacts to [redacted-email]
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_INVALID_RESPONSE
      });

      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: '/var/secrets/key.pem' // Redacts to [redacted-path]
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_INVALID_RESPONSE
      });
    });

    test('rejects non-string careComparison', async () => {
      const client = createGoogleClient({ fetch: jest.fn() });
      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps',
        careComparison: 12345
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_INVALID_RESPONSE
      });
    });

    test('accepts custom systemInstruction as string', async () => {
      let capturedBody;
      const mockFetch = jest.fn().mockImplementationOnce(async (url, opts) => {
        capturedBody = JSON.parse(opts.body);
        return fakeResponse(createSampleCareResponse());
      });

      const client = createGoogleClient({ fetch: mockFetch });
      await client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps',
        systemInstruction: 'Strict university veterinary care guide only.'
      });

      expect(capturedBody.systemInstruction).toEqual({ parts: [{ text: 'Strict university veterinary care guide only.' }] });
    });

    test.each([
      ['empty string', '   '],
      ['object with parts', { parts: [{ text: 'Unexpected object structure.' }] }],
      ['non-string/non-object', 999]
    ])('rejects invalid or non-string systemInstruction: %s', async (_, invalidInstruction) => {
      const client = createGoogleClient({ fetch: jest.fn() });
      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps',
        systemInstruction: invalidInstruction
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_INVALID_RESPONSE
      });
    });

    test('Family 4 native output cap honors min(advertised, 32768)', async () => {
      let capturedBody;
      const mockFetch = jest.fn().mockImplementation(async (url, opts) => {
        capturedBody = JSON.parse(opts.body);
        return fakeResponse(createSampleCareResponse());
      });

      const client = createGoogleClient({ fetch: mockFetch });

      // Lower advertised cap (e.g. 16384) -> uses 16384
      await client.generateCareContent({
        key: dummyKey,
        model: { id: 'gemini-4-flash', outputTokenLimit: 16384 },
        species: 'Pogona vitticeps'
      });
      expect(capturedBody.generationConfig.maxOutputTokens).toBe(16384);

      // Higher advertised cap (e.g. 65536) -> capped at 32768
      await client.generateCareContent({
        key: dummyKey,
        model: { id: 'gemini-4-flash', outputTokenLimit: 65536 },
        species: 'Pogona vitticeps'
      });
      expect(capturedBody.generationConfig.maxOutputTokens).toBe(32768);
    });

    test('validates inputTokenLimit when provided', async () => {
      const client = createGoogleClient({ fetch: jest.fn() });

      // Valid input token limit
      let capturedBody;
      const mockFetch = jest.fn().mockImplementationOnce(async (url, opts) => {
        capturedBody = JSON.parse(opts.body);
        return fakeResponse(createSampleCareResponse());
      });
      const clientWithFetch = createGoogleClient({ fetch: mockFetch });
      await clientWithFetch.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps',
        inputTokenLimit: 100000
      });
      expect(capturedBody).toBeDefined();

      // Invalid input token limit (negative / 0 / non-integer)
      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps',
        inputTokenLimit: -50
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_NATIVE_CAPABILITY_UNKNOWN
      });
    });

    test('rejects missing or empty model identifier or model identifier with queries/slashes', async () => {
      const client = createGoogleClient({ fetch: jest.fn() });
      await expect(client.generateCareContent({
        key: dummyKey,
        model: '',
        species: 'Pogona vitticeps'
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_NATIVE_CAPABILITY_UNKNOWN
      });

      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash?version=1',
        species: 'Pogona vitticeps'
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_NATIVE_CAPABILITY_UNKNOWN
      });

      await expect(client.generateCareContent({
        key: dummyKey,
        model: 'gemini-4-flash/inject',
        species: 'Pogona vitticeps'
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_NATIVE_CAPABILITY_UNKNOWN
      });
    });

    test('rejects missing API key', async () => {
      const client = createGoogleClient({ fetch: jest.fn() });
      await expect(client.generateCareContent({
        key: '',
        model: 'gemini-4-flash',
        species: 'Pogona vitticeps'
      })).rejects.toThrow('Google API key is required.');
    });
  });
});
