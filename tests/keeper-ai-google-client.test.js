'use strict';

const { createGoogleClient, sanitizeErrorMessage } = require('../lib/keeper-ai/google-client');
const {
  fakeResponse,
  dummyKey,
  dummyModel,
  validContents
} = require('./helpers/keeper-ai-google-fixture');

describe('Keeper AI Google REST Client - Client Core, Catalog, and Count', () => {
  test('sanitizeErrorMessage strips API keys and paths', () => {
    const raw = `Error connecting with AIzaSyD-dummy-test-key-1234567890 at /home/keeper/secret`;
    const cleaned = sanitizeErrorMessage(raw, dummyKey);
    expect(cleaned).not.toContain(dummyKey);
    expect(cleaned).toContain('[REDACTED_KEY]');
    expect(cleaned).toContain('[redacted-path]');

    // Message without key
    expect(sanitizeErrorMessage('Plain message')).toBe('Plain message');

    // Falsy message
    expect(sanitizeErrorMessage(undefined)).toBe('');
    expect(sanitizeErrorMessage(null)).toBe('');
  });

  test('requires fetch implementation and valid apiHost', () => {
    expect(() => createGoogleClient({ fetch: null })).toThrow('fetch implementation is required for Google client');
    expect(() => createGoogleClient({ fetch: () => {}, apiHost: '' })).toThrow('Valid apiHost is required');
    expect(() => createGoogleClient({ fetch: () => {}, apiHost: '   ' })).toThrow('Valid apiHost is required');
    expect(() => createGoogleClient({ fetch: () => {}, apiHost: null })).toThrow('Valid apiHost is required');

    const defaultClient = createGoogleClient();
    expect(defaultClient).toBeDefined();
    expect(typeof defaultClient.listModels).toBe('function');
    expect(typeof defaultClient.countTokens).toBe('function');
    expect(typeof defaultClient.generateContent).toBe('function');
  });

  describe('listModels', () => {
    test('requires API key', async () => {
      const client = createGoogleClient({ fetch: jest.fn() });
      await expect(client.listModels(null)).rejects.toThrow('Google API key is required');
      await expect(client.listModels('')).rejects.toThrow('Google API key is required');
      await expect(client.listModels('   ')).rejects.toThrow('Google API key is required');
    });

    test('fetches and filters candidate models with pagination, deduplicating version and thinking', async () => {
      const page1 = {
        models: [
          {
            name: 'models/gemini-2.5-flash',
            displayName: 'Gemini 2.5 Flash',
            supportedGenerationMethods: ['generateContent', 'countTokens'],
            inputTokenLimit: 1000000,
            outputTokenLimit: 8192
          },
          {
            name: 'models/text-embedding-004',
            displayName: 'Text Embedding 004',
            supportedGenerationMethods: ['embedContent'],
            inputTokenLimit: 2048,
            outputTokenLimit: 0
          },
          {
            name: 'models/gemini-live-2.0',
            displayName: 'Gemini Live',
            supportedGenerationMethods: ['generateContent', 'countTokens'],
            inputTokenLimit: 100000,
            outputTokenLimit: 8192
          },
          {
            name: 'models/gemini-legacy-tiny',
            displayName: 'Tiny Model',
            supportedGenerationMethods: ['generateContent', 'countTokens'],
            inputTokenLimit: 8000,
            outputTokenLimit: 4096
          },
          {
            name: 'models/gemini-image-preview',
            displayName: 'Gemini Image',
            supportedGenerationMethods: ['generateContent', 'countTokens'],
            inputTokenLimit: 100000,
            outputTokenLimit: 4096
          }
        ],
        nextPageToken: 'page2-token'
      };

      const page2 = {
        models: [
          {
            name: 'models/gemini-2.5-pro',
            displayName: 'Gemini 2.5 Pro',
            supportedGenerationMethods: ['generateContent', 'countTokens'],
            inputTokenLimit: 2000000,
            outputTokenLimit: 8192,
            thinking: true
          },
          {
            name: 'models/gemini-2.5-flash',
            displayName: 'Gemini 2.5 Flash Dup',
            supportedGenerationMethods: ['generateContent', 'countTokens'],
            inputTokenLimit: 1000000,
            outputTokenLimit: 8192,
            version: '2.5.0',
            thinking: true
          }
        ]
      };

      const beforeRequest = jest.fn();
      const mockFetch = jest.fn()
        .mockResolvedValueOnce(fakeResponse(page1))
        .mockResolvedValueOnce(fakeResponse(page2));

      const client = createGoogleClient({ fetch: mockFetch });
      const result = await client.listModels(dummyKey, { beforeRequest });

      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(beforeRequest).toHaveBeenCalledTimes(2);
      expect(mockFetch.mock.calls[0][1].headers['x-goog-api-key']).toBe(dummyKey);
      expect(mockFetch.mock.calls[1][0]).toContain('pageToken=page2-token');

      expect(result.models).toEqual([
        {
          id: 'gemini-2.5-flash',
          name: 'Gemini 2.5 Flash',
          input_token_limit: 1000000,
          output_token_limit: 8192,
          version: '2.5.0',
          thinking: true
        },
        {
          id: 'gemini-2.5-pro',
          name: 'Gemini 2.5 Pro',
          input_token_limit: 2000000,
          output_token_limit: 8192,
          thinking: true
        }
      ]);
    });

    test('handles Google API error on listModels with sanitized error and retryAfter header', async () => {
      const mockFetch = jest.fn().mockResolvedValueOnce({
        ok: false,
        status: 403,
        headers: {
          get: (name) => (name.toLowerCase() === 'retry-after' ? '120' : null)
        },
        body: {
          getReader: () => ({ cancel: jest.fn().mockResolvedValue() })
        }
      });

      const client = createGoogleClient({ fetch: mockFetch });
      let thrown;
      try {
        await client.listModels(dummyKey);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeDefined();
      expect(thrown.message).toBe('Google API models listing failed (403).');
      expect(thrown.status).toBe(403);
      expect(thrown.retryAfter).toBe(120);
      expect(thrown.code).toBe('GOOGLE_API_ERROR');
    });

    test('handles HTTP error with invalid retry-after header and no reader', async () => {
      const mockFetch = jest.fn().mockResolvedValueOnce({
        ok: false,
        status: 500,
        headers: {
          get: (name) => (name.toLowerCase() === 'retry-after' ? 'not-a-number' : null)
        },
        body: null
      });

      const client = createGoogleClient({ fetch: mockFetch });
      let thrown;
      try {
        await client.listModels(dummyKey);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeDefined();
      expect(thrown.retryAfter).toBeUndefined();
    });

    test('handles malformed JSON response', async () => {
      const mockFetch = jest.fn().mockResolvedValueOnce(fakeResponse('not json'));

      const client = createGoogleClient({ fetch: mockFetch });
      await expect(client.listModels(dummyKey)).rejects.toThrow('Invalid JSON response from Google models endpoint.');
    });

    test('handles non-object response and invalid models array', async () => {
      const mockFetchArray = jest.fn().mockResolvedValueOnce(fakeResponse(['invalid']));
      const client1 = createGoogleClient({ fetch: mockFetchArray });
      await expect(client1.listModels(dummyKey)).rejects.toThrow('Invalid catalog response structure');

      const mockFetchInvalidModels = jest.fn().mockResolvedValueOnce(fakeResponse({ models: 'not-an-array' }));
      const client2 = createGoogleClient({ fetch: mockFetchInvalidModels });
      await expect(client2.listModels(dummyKey)).rejects.toThrow('Invalid models array in Google API catalog response.');
    });

    test('filters models missing methods, non-gemini names, low output limit, and defaults displayName to id', async () => {
      const page = {
        models: [
          null,
          { name: 'models/gemini-no-display', supportedGenerationMethods: ['generateContent', 'countTokens'], inputTokenLimit: 20000, outputTokenLimit: 3000 },
          { name: 'models/custom-model', supportedGenerationMethods: ['generateContent', 'countTokens'], inputTokenLimit: 20000, outputTokenLimit: 3000 },
          { name: 'models/gemini-low-output', displayName: 'Low Output', supportedGenerationMethods: ['generateContent', 'countTokens'], inputTokenLimit: 20000, outputTokenLimit: 500 },
          { name: 'models/gemini-no-count', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 20000, outputTokenLimit: 3000 },
          { name: 'models/gemini-no-generate', supportedGenerationMethods: ['countTokens'], inputTokenLimit: 20000, outputTokenLimit: 3000 },
          { name: 'models/gemini-string-limit', supportedGenerationMethods: ['generateContent', 'countTokens'], inputTokenLimit: '20000', outputTokenLimit: 3000 }
        ]
      };

      const mockFetch = jest.fn().mockResolvedValueOnce(fakeResponse(page));

      const client = createGoogleClient({ fetch: mockFetch });
      const result = await client.listModels(dummyKey);

      expect(result.models).toEqual([
        {
          id: 'gemini-no-display',
          name: 'gemini-no-display',
          input_token_limit: 20000,
          output_token_limit: 3000
        }
      ]);
    });

    test('rejects catalog page exceeding 100 items', async () => {
      const oversizedPage = {
        models: Array.from({ length: 101 }, (_, i) => ({
          name: `models/gemini-model-${i}`,
          supportedGenerationMethods: ['generateContent', 'countTokens'],
          inputTokenLimit: 20000,
          outputTokenLimit: 3000
        }))
      };

      const mockFetch = jest.fn().mockResolvedValueOnce(fakeResponse(oversizedPage));
      const client = createGoogleClient({ fetch: mockFetch });
      await expect(client.listModels(dummyKey)).rejects.toThrow('Catalog page exceeded maximum items');
    });

    test('rejects nextPageToken exceeding 4KB', async () => {
      const pageWithHugeToken = {
        models: [],
        nextPageToken: 'x'.repeat(4097)
      };

      const mockFetch = jest.fn().mockResolvedValueOnce(fakeResponse(pageWithHugeToken));
      const client = createGoogleClient({ fetch: mockFetch });
      await expect(client.listModels(dummyKey)).rejects.toThrow('nextPageToken exceeded maximum allowed length');
    });
  });

  describe('countTokens', () => {
    test('requires key and model', async () => {
      const client = createGoogleClient({ fetch: jest.fn() });
      await expect(client.countTokens()).rejects.toThrow('Google API key is required');
      await expect(client.countTokens({ key: '', model: 'test' })).rejects.toThrow('Google API key is required');
      await expect(client.countTokens({ key: 'key', model: '' })).rejects.toThrow('Model ID is required for countTokens');
    });

    test('validates contents before outbound', async () => {
      const client = createGoogleClient({ fetch: jest.fn() });
      await expect(client.countTokens({
        key: dummyKey,
        model: dummyModel,
        contents: []
      })).rejects.toThrow('Contents array is required and must not be empty.');

      await expect(client.countTokens({
        key: dummyKey,
        model: dummyModel,
        contents: [{ role: 'user', parts: [] }]
      })).rejects.toThrow('Each content item must contain a non-empty parts array.');

      await expect(client.countTokens({
        key: dummyKey,
        model: dummyModel,
        contents: [null]
      })).rejects.toThrow('Each content item must be an object.');
    });

    test('invokes beforeRequest and posts wrapped generateContentRequest payload', async () => {
      let requestBody;
      const beforeRequest = jest.fn();
      const mockFetch = jest.fn().mockImplementationOnce(async (url, opts) => {
        requestBody = JSON.parse(opts.body);
        return fakeResponse({ totalTokens: 1250 });
      });

      const client = createGoogleClient({ fetch: mockFetch });
      const result = await client.countTokens({
        key: dummyKey,
        model: dummyModel,
        contents: validContents,
        systemInstruction: 'Enclosure assistant system prompt',
        schema: { type: 'object' },
        thinkingConfig: 'LOW',
        beforeRequest
      });

      expect(beforeRequest).toHaveBeenCalledTimes(1);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockFetch.mock.calls[0][1].headers['x-goog-api-key']).toBe(dummyKey);
      expect(requestBody.generateContentRequest.model).toBe(`models/${dummyModel}`);
      expect(requestBody.generateContentRequest.systemInstruction).toEqual({
        parts: [{ text: 'Enclosure assistant system prompt' }]
      });
      expect(requestBody.generateContentRequest.generationConfig.thinkingConfig).toEqual({
        thinkingLevel: 'LOW'
      });
      expect(result.totalTokens).toBe(1250);
    });

    test('handles systemInstruction as object with text property or parts array', async () => {
      let requestBody;
      const mockFetch = jest.fn().mockImplementation(async (url, opts) => {
        requestBody = JSON.parse(opts.body);
        return fakeResponse({ totalTokens: 50 });
      });

      const client = createGoogleClient({ fetch: mockFetch });
      await client.countTokens({
        key: dummyKey,
        model: dummyModel,
        contents: validContents,
        systemInstruction: { text: 'Text prompt' }
      });
      expect(requestBody.generateContentRequest.systemInstruction).toEqual({
        parts: [{ text: 'Text prompt' }]
      });

      await client.countTokens({
        key: dummyKey,
        model: dummyModel,
        contents: validContents,
        systemInstruction: { parts: [{ text: 'Parts prompt' }] }
      });
      expect(requestBody.generateContentRequest.systemInstruction).toEqual({
        parts: [{ text: 'Parts prompt' }]
      });
    });

    test('handles countTokens HTTP error', async () => {
      const mockFetch = jest.fn().mockResolvedValueOnce({
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ error: { message: 'Invalid argument' } })
      });

      const client = createGoogleClient({ fetch: mockFetch });
      await expect(client.countTokens({
        key: dummyKey,
        model: dummyModel,
        contents: validContents
      })).rejects.toThrow('Google API countTokens failed (400).');
    });

    test('handles malformed JSON in countTokens', async () => {
      const mockFetch = jest.fn().mockResolvedValueOnce(fakeResponse('broken json'));

      const client = createGoogleClient({ fetch: mockFetch });
      await expect(client.countTokens({
        key: dummyKey,
        model: dummyModel,
        contents: validContents
      })).rejects.toThrow('Invalid JSON response from Google countTokens.');
    });
  });
});
