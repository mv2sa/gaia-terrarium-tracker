'use strict';

const { createGoogleClient } = require('../lib/keeper-ai/google-client');
const { ERROR_CODES, RESPONSE_JSON_SCHEMA } = require('../lib/keeper-ai/constants');
const {
  fakeResponse,
  dummyKey,
  dummyModel,
  sampleContents
} = require('./helpers/keeper-ai-google-fixture');

describe('Keeper AI Google Contract Regression - Security, Pre-Dispatch, and Protocol', () => {
  describe('8. Security: header secret, no query, raw error never returned', () => {
    test('sends API key in x-goog-api-key header, never in URL query parameter', async () => {
      let requestUrl;
      let requestHeaders;
      const mockFetch = jest.fn().mockImplementationOnce(async (url, opts) => {
        requestUrl = url;
        requestHeaders = opts.headers;
        return fakeResponse({
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"answer":"ok"}' }] } }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 }
        });
      });

      const client = createGoogleClient({ fetch: mockFetch });
      await client.generateContent({
        key: dummyKey,
        model: dummyModel,
        contents: sampleContents
      });

      expect(requestUrl).not.toContain(dummyKey);
      expect(requestUrl).not.toContain('key=');
      expect(requestHeaders['x-goog-api-key']).toBe(dummyKey);
    });

    test('HTTP error response with sensitive raw body returns static sanitized error message', async () => {
      const sensitiveLeak = `Error with key ${dummyKey} at /var/run/secrets/token and host 10.0.0.1`;
      const mockFetch = jest.fn().mockResolvedValueOnce({
        ok: false,
        status: 403,
        text: async () => sensitiveLeak
      });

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
      expect(thrown.message).toBe('Google API generation failed (403).');
      expect(thrown.message).not.toContain(dummyKey);
      expect(thrown.message).not.toContain('/var/run');
      expect(thrown.message).not.toContain('10.0.0.1');
      expect(thrown.status).toBe(403);
      expect(thrown.code).toBe('GOOGLE_API_ERROR');
    });

    test('network exception returns static sanitized error message without leaking error internals', async () => {
      const mockFetch = jest.fn().mockRejectedValueOnce(
        new Error(`connect ECONNREFUSED 127.0.0.1:443 with ${dummyKey}`)
      );

      const client = createGoogleClient({ fetch: mockFetch });
      let thrown;
      try {
        await client.listModels(dummyKey);
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toBeDefined();
      expect(thrown.message).toBe('Google API network error.');
      expect(thrown.message).not.toContain('ECONNREFUSED');
      expect(thrown.message).not.toContain(dummyKey);
      expect(thrown.code).toBe('NETWORK_ERROR');
    });
  });

  describe('9. Caller abort cancels stalled reader robustly', () => {
    test('caller AbortSignal cancels active reader without waiting for cancel promise', async () => {
      let cancelCalled = false;
      const reader = {
        read: () => new Promise(() => {}),
        cancel: () => {
          cancelCalled = true;
          return new Promise(() => {});
        }
      };

      const mockFetch = jest.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        body: { getReader: () => reader }
      });

      const abortController = new AbortController();
      const client = createGoogleClient({ fetch: mockFetch, timeoutMs: 5000 });

      const callPromise = client.generateContent({
        key: dummyKey,
        model: dummyModel,
        contents: sampleContents,
        signal: abortController.signal
      });

      await new Promise(r => setTimeout(r, 10));

      abortController.abort();

      let thrown;
      try {
        await callPromise;
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toBeDefined();
      expect(thrown.code).toBe('REQUEST_ABORTED');
      expect(thrown.message).toBe('Google API request aborted.');
      expect(cancelCalled).toBe(true);
    });
  });

  describe('10. fallback.text not called without valid Content-Length header', () => {
    test('rejects non-streaming response without invoking text() when Content-Length is missing', async () => {
      const textFn = jest.fn().mockResolvedValue('{"answer":"ok"}');
      const mockFetch = jest.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: {
          get: () => null
        },
        body: null,
        text: textFn
      });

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
      expect(thrown.message).toContain('Content-Length header required');
      expect(textFn).not.toHaveBeenCalled();
    });

    test('rejects non-streaming response without invoking text() when Content-Length is invalid', async () => {
      const textFn = jest.fn().mockResolvedValue('{"answer":"ok"}');
      const mockFetch = jest.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: {
          get: (name) => (name.toLowerCase() === 'content-length' ? 'invalid-number' : null)
        },
        body: null,
        text: textFn
      });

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
      expect(thrown.message).toContain('Invalid Content-Length header');
      expect(textFn).not.toHaveBeenCalled();
    });
  });

  describe('11. Pre-dispatch validation blocks beforeRequest and outbound fetch', () => {
    test('countTokens rejects undefined contents before beforeRequest', async () => {
      const beforeRequest = jest.fn();
      const mockFetch = jest.fn();
      const client = createGoogleClient({ fetch: mockFetch });

      await expect(client.countTokens({
        key: dummyKey,
        model: dummyModel,
        beforeRequest
      })).rejects.toThrow('Contents array is required and must not be empty.');

      expect(beforeRequest).not.toHaveBeenCalled();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    test('generateContent rejects media inlineData part before beforeRequest', async () => {
      const beforeRequest = jest.fn();
      const mockFetch = jest.fn();
      const client = createGoogleClient({ fetch: mockFetch });

      await expect(client.generateContent({
        key: dummyKey,
        model: dummyModel,
        contents: [{
          role: 'user',
          parts: [{ text: 'caption', inlineData: { mimeType: 'image/png', data: 'abc' } }]
        }],
        beforeRequest
      })).rejects.toThrow('only plain text parts are permitted');

      expect(beforeRequest).not.toHaveBeenCalled();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    test('generateContent rejects non-allowed role before beforeRequest', async () => {
      const beforeRequest = jest.fn();
      const mockFetch = jest.fn();
      const client = createGoogleClient({ fetch: mockFetch });

      await expect(client.generateContent({
        key: dummyKey,
        model: dummyModel,
        contents: [{ role: 'assistant', parts: [{ text: 'hello' }] }],
        beforeRequest
      })).rejects.toThrow('must be "user" or "model"');

      expect(beforeRequest).not.toHaveBeenCalled();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    test('generateContent rejects invalid systemInstruction before beforeRequest', async () => {
      const beforeRequest = jest.fn();
      const mockFetch = jest.fn();
      const client = createGoogleClient({ fetch: mockFetch });

      await expect(client.generateContent({
        key: dummyKey,
        model: dummyModel,
        contents: sampleContents,
        systemInstruction: { text: '' },
        beforeRequest
      })).rejects.toThrow('SystemInstruction text must not be empty.');

      expect(beforeRequest).not.toHaveBeenCalled();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    test('aborted signal rejects REQUEST_ABORTED before beforeRequest', async () => {
      const beforeRequest = jest.fn();
      const mockFetch = jest.fn();
      const controller = new AbortController();
      controller.abort();

      const client = createGoogleClient({ fetch: mockFetch });

      await expect(client.generateContent({
        key: dummyKey,
        model: dummyModel,
        contents: sampleContents,
        signal: controller.signal,
        beforeRequest
      })).rejects.toThrow('Google API request aborted.');

      expect(beforeRequest).not.toHaveBeenCalled();
      expect(mockFetch).not.toHaveBeenCalled();

      await expect(client.countTokens({
        key: dummyKey,
        model: dummyModel,
        contents: sampleContents,
        signal: controller.signal,
        beforeRequest
      })).rejects.toThrow('Google API request aborted.');

      expect(beforeRequest).not.toHaveBeenCalled();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    test('circular schema rejects before beforeRequest', async () => {
      const beforeRequest = jest.fn();
      const mockFetch = jest.fn();
      const circularSchema = { type: 'object' };
      circularSchema.self = circularSchema;

      const client = createGoogleClient({ fetch: mockFetch });

      await expect(client.generateContent({
        key: dummyKey,
        model: dummyModel,
        contents: sampleContents,
        schema: circularSchema,
        beforeRequest
      })).rejects.toThrow('Failed to serialize generateContent payload as JSON.');

      expect(beforeRequest).not.toHaveBeenCalled();
      expect(mockFetch).not.toHaveBeenCalled();

      await expect(client.countTokens({
        key: dummyKey,
        model: dummyModel,
        contents: sampleContents,
        schema: circularSchema,
        beforeRequest
      })).rejects.toThrow('Failed to serialize countTokens payload as JSON.');

      expect(beforeRequest).not.toHaveBeenCalled();
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe('12. Malicious finishReason and modelVersion strings never in output or errors', () => {
    test('malicious finishReason returns static error and sanitized UNKNOWN enum', async () => {
      const maliciousReason = '<script>alert("finishReason")</script>';
      const mockFetch = jest.fn().mockResolvedValueOnce(
        fakeResponse({
          candidates: [{ finishReason: maliciousReason, content: { parts: [{ text: '{}' }] } }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 }
        })
      );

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
      expect(thrown.message).toBe('Candidate generation finished with non-STOP finishReason.');
      expect(thrown.message).not.toContain('<script>');
      expect(thrown.finishReason).toBe('UNKNOWN');
    });

    test('malicious modelVersion returns null instead of passing string through', async () => {
      const maliciousVersion = '<script>eval("malicious")</script>';
      const mockFetch = jest.fn().mockResolvedValueOnce(
        fakeResponse({
          modelVersion: maliciousVersion,
          candidates: [{
            finishReason: 'STOP',
            content: { parts: [{ text: '{"answer":"safe"}' }] }
          }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 }
        })
      );

      const client = createGoogleClient({ fetch: mockFetch });
      const result = await client.generateContent({
        key: dummyKey,
        model: dummyModel,
        contents: sampleContents
      });

      expect(result.modelVersion).toBeNull();
      expect(result.rawText).toBeUndefined();
      expect(result.parsedJson).toEqual({ answer: 'safe' });
    });
  });

  describe('13. Known happy path with real WHATWG Response and Argon LOW protocol', () => {
    test('successfully executes with real WHATWG Response stream and Argon LOW thinkingLevel', async () => {
      let capturedBody;
      const expectedAnswer = { answer: 'Daytime temperature target is 26C.', evidence_backed_findings: [] };
      const responsePayload = JSON.stringify({
        candidates: [{
          finishReason: 'STOP',
          content: { parts: [{ text: JSON.stringify(expectedAnswer) }] }
        }],
        usageMetadata: {
          promptTokenCount: 150,
          candidatesTokenCount: 65,
          thoughtsTokenCount: 20,
          totalTokenCount: 235
        },
        modelVersion: 'gemini-4-argon-001'
      });

      const mockFetch = jest.fn().mockImplementation(async (url, opts) => {
        capturedBody = JSON.parse(opts.body);
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(responsePayload));
            controller.close();
          }
        });
        return new Response(stream, {
          status: 200,
          headers: {
            'Content-Type': 'application/json'
          }
        });
      });

      const client = createGoogleClient({ fetch: mockFetch });
      const beforeRequest = jest.fn();

      const result = await client.generateContent({
        key: dummyKey,
        model: 'gemini-4-argon',
        contents: sampleContents,
        systemInstruction: 'Enclosure guide',
        schema: RESPONSE_JSON_SCHEMA,
        thinkingConfig: { thinkingLevel: 'LOW' },
        beforeRequest
      });

      expect(beforeRequest).toHaveBeenCalledTimes(1);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(capturedBody.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'LOW' });
      expect(capturedBody.generationConfig.responseFormat.text.schema).toEqual(RESPONSE_JSON_SCHEMA);
      expect(capturedBody.store).toBe(false);

      expect(result.parsedJson).toEqual(expectedAnswer);
      expect(result.modelVersion).toBe('gemini-4-argon-001');
      expect(result.usageMetadata).toEqual({
        promptTokenCount: 150,
        candidatesTokenCount: 65,
        thoughtsTokenCount: 20,
        totalTokenCount: 235,
        thinkingTokenCount: 20
      });
      expect(result.rawText).toBeUndefined();
    });
  });
});
